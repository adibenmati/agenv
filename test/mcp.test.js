// test/mcp.test.js — `agenv mcp`: a real MCP client speaking JSON-RPC over stdio to `node cli.js mcp`, which drives a
// real agenv server found through its endpoint file.
"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { startServer, stopProcess, makeTempHome, request, waitFor } = require("./helpers");

const CLI_JS = path.join(__dirname, "..", "cli.js");
const TOOLS = ["broadcast", "close_session", "create_session", "list_sessions", "read_output", "rename_session", "send_message", "type_input"];
const rmAll = (...dirs) => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } };
const exited = (proc) => new Promise((resolve) => { if (proc.exitCode != null) resolve(); else proc.once("exit", resolve); });
const agenvUrl = (server) => `http://127.0.0.1:${server.port}`;
const api = (server, method, p, body) => request(method, p, { body, port: server.port });

/** A `codex` on PATH that records every line typed into it, so nothing real ever starts. */
function fakeCodexDir(out) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-fake-codex-"));
  fs.writeFileSync(path.join(dir, "codex.js"),
    `const fs = require("fs");\nprocess.stdin.setEncoding("utf8");\nlet buf = "";\n` +
    `process.stdin.on("data", (d) => { buf += d; let i; while ((i = buf.search(/[\\r\\n]/)) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line) fs.appendFileSync(${JSON.stringify(out)}, line + "\\n"); } });\n` +
    `setInterval(() => {}, 1000);\n`);
  fs.writeFileSync(path.join(dir, "codex.cmd"), `@echo off\r\nnode "%~dp0codex.js"\r\n`);
  fs.writeFileSync(path.join(dir, "codex"), `#!/bin/sh\nexec node "$(dirname "$0")/codex.js"\n`, { mode: 0o755 });
  return dir;
}

/**
 * Start `agenv mcp` for `home` and initialize it. The test's own agenv variables are dropped, so a suite run inside an
 * agenv session never reaches that agenv.
 */
async function startMcp(home, env = {}) {
  const base = { ...process.env };
  for (const k of ["AGENV_URL", "AGENV_TOKEN", "AGENV_SESSION_ID", "AGENV_SESSION_TOKEN"]) delete base[k];
  const proc = spawn(process.execPath, [CLI_JS, "mcp"], {
    stdio: ["pipe", "pipe", "pipe"], env: { ...base, AGENV_HOME: home, ...env }, windowsHide: true,
  });
  const lines = [];
  const waiting = new Map();
  let buf = "";
  let stderr = "";
  proc.stderr.on("data", (d) => { stderr += d.toString(); });
  proc.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (!line) continue;
      lines.push(line);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
    }
  });
  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`no answer to ${method}; stderr: ${stderr}`)); }, 20000);
    waiting.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
      else resolve(msg.result);
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  /** A tool call: `{ isError, text, data }`, data being the parsed JSON of a successful result. */
  const call = async (name, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    const text = r.content.map((c) => c.text).join("\n");
    let data;
    if (!r.isError) { try { data = JSON.parse(text); } catch {} }
    return { isError: !!r.isError, text, data };
  };
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agenv-test", version: "0" } });
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const stop = async () => {
    // An MCP client ends the server by closing its stdin; kill only if it ignores that.
    try { proc.stdin.end(); } catch {}
    const t = setTimeout(() => { try { proc.kill(); } catch {} }, 3000);
    await exited(proc);
    clearTimeout(t);
  };
  return { proc, rpc, call, init, lines, stop, stderr: () => stderr };
}

describe("agenv mcp", () => {
  let server, home, work, codexDir, codexOut, mcp;
  before(async () => {
    home = makeTempHome();
    work = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-mcp-work-"));
    codexOut = path.join(home, "codex-input.txt");
    codexDir = fakeCodexDir(codexOut);
    server = await startServer({ home, env: { PATH: codexDir + path.delimiter + process.env.PATH } });
    await waitFor(() => fs.existsSync(path.join(home, ".agenv-endpoint.json")), { message: "the endpoint file" });
    mcp = await startMcp(home);
  }, { timeout: 40000 });
  after(async () => {
    if (mcp) await mcp.stop();
    await stopProcess(server.proc);
    rmAll(home, work, codexDir);
  });

  it("initializes and lists the eight tools", async () => {
    assert.equal(mcp.init.serverInfo.name, "agenv");
    assert.equal(mcp.init.serverInfo.version, require("../package.json").version);
    const { tools } = await mcp.rpc("tools/list", {});
    assert.deepEqual(tools.map((t) => t.name).sort(), TOOLS);
  });

  it("list_sessions marks the caller", async () => {
    const a = (await api(server, "POST", "/api/sessions", { name: "caller" })).body;
    const b = (await api(server, "POST", "/api/sessions", { name: "other" })).body;
    const inside = await startMcp(home, { AGENV_URL: agenvUrl(server), AGENV_SESSION_ID: String(a.id) });
    try {
      const r = await inside.call("list_sessions");
      assert.equal(r.isError, false, r.text);
      const me = r.data.find((s) => s.id === a.id);
      const them = r.data.find((s) => s.id === b.id);
      assert.equal(me.you, true);
      assert.equal(them.you, false);
      assert.equal(me.name, "caller");
      for (const k of ["id", "name", "folder", "tool", "state", "live", "group", "account", "you"]) assert.ok(k in me, k);
      assert.ok(r.data.every((s) => s.id === a.id || s.you === false));
    } finally {
      await inside.stop();
    }
    await api(server, "DELETE", `/api/sessions/${a.id}`);
    await api(server, "DELETE", `/api/sessions/${b.id}`);
  }, { timeout: 30000 });

  it("create, rename, type, read, close round trip", async () => {
    // Prints READY, then echoes each line back upper-cased: what comes back differs from what was typed.
    fs.writeFileSync(path.join(work, "echo.js"),
      `console.log("READY");\nprocess.stdin.setEncoding("utf8");\nlet buf = "";\n` +
      `process.stdin.on("data", (d) => { buf += d; let i; while ((i = buf.search(/[\\r\\n]/)) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line) console.log("ECHO>" + line.toUpperCase()); } });\n`);
    const created = await mcp.call("create_session", { folder: work, command: "node echo.js", name: "echoer" });
    assert.equal(created.isError, false, created.text);
    assert.equal(created.data.name, "echoer");
    const id = created.data.id;
    assert.equal(typeof id, "number");

    await waitFor(async () => {
      const r = await mcp.call("read_output", { session: "echoer" });
      return !r.isError && r.data.lines.some((l) => l.trim() === "READY");
    }, { timeout: 20000, interval: 300, message: "the echo program to start" });

    const typed = await mcp.call("type_input", { session: "echoer", text: "ping-mcp", enter: true });
    assert.equal(typed.isError, false, typed.text);
    await waitFor(async () => {
      const r = await mcp.call("read_output", { session: String(id), lines: 50 });
      return !r.isError && r.data.lines.some((l) => l.includes("ECHO>PING-MCP"));
    }, { timeout: 15000, interval: 300, message: "the echo of what was typed" });

    const renamed = await mcp.call("rename_session", { session: "echoer", name: "echoer-2" });
    assert.equal(renamed.isError, false, renamed.text);
    let list = (await mcp.call("list_sessions")).data;
    assert.equal(list.find((s) => s.id === id).name, "echoer-2");
    assert.equal(list.find((s) => s.id === id).folder, work);

    const closed = await mcp.call("close_session", { session: "echoer-2" });
    assert.equal(closed.isError, false, closed.text);
    list = (await mcp.call("list_sessions")).data;
    assert.equal(list.some((s) => s.id === id), false);
  }, { timeout: 60000 });

  it("send_message and broadcast reach sessions", async () => {
    const tgt = (await api(server, "POST", "/api/sessions", { name: "reviewer", command: "codex", group: "team" })).body;
    await waitFor(async () => (await api(server, "GET", "/api/sessions")).body.find((s) => s.id === tgt.id && s.tool === "codex"), { message: "codex to be detected" });
    await new Promise((r) => setTimeout(r, 3000));   // let the fake codex start and the terminal go quiet

    const sent = await mcp.call("send_message", { session: "reviewer", text: "please check the diff" });
    assert.equal(sent.isError, false, sent.text);
    assert.ok(["delivered", "queued"].includes(sent.data.status), sent.text);
    await waitFor(() => fs.existsSync(codexOut) && fs.readFileSync(codexOut, "utf8").includes("please check the diff"),
      { timeout: 20000, message: "the message to reach codex" });

    const many = await mcp.call("broadcast", { text: "standup in five", group: "team" });
    assert.equal(many.isError, false, many.text);
    const mine = many.data.find((x) => x.id === tgt.id);
    assert.equal(mine.status, "sent", many.text);
    await waitFor(() => fs.readFileSync(codexOut, "utf8").includes("standup in five"),
      { timeout: 20000, message: "the broadcast to reach codex" });

    const plain = await mcp.call("send_message", { session: "nobody-by-this-name", text: "hi" });
    assert.equal(plain.isError, true);
    assert.match(plain.text, /No session named/);
    await api(server, "DELETE", `/api/sessions/${tgt.id}`);
  }, { timeout: 60000 });

  it("from inside a session, messages go out as that session", async () => {
    // A session that writes down its own id and messaging token, as an MCP started by Claude inside it would see them.
    const envOut = path.join(work, "session-env.json");
    fs.writeFileSync(path.join(work, "dump-env.js"),
      `require("fs").writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({ id: process.env.AGENV_SESSION_ID, token: process.env.AGENV_SESSION_TOKEN }));\n`);
    const caller = (await api(server, "POST", "/api/sessions", { name: "sender", cwd: work, command: "node dump-env.js", group: "crew" })).body;
    const env = await waitFor(() => fs.existsSync(envOut) && JSON.parse(fs.readFileSync(envOut, "utf8")), { timeout: 20000, message: "the session's environment" });
    assert.equal(env.id, String(caller.id));
    assert.ok(env.token);
    const tgt = (await api(server, "POST", "/api/sessions", { name: "crew-codex", command: "codex", group: "crew" })).body;
    await waitFor(async () => (await api(server, "GET", "/api/sessions")).body.find((s) => s.id === tgt.id && s.tool === "codex"), { message: "codex to be detected" });
    await new Promise((r) => setTimeout(r, 3000));

    const inside = await startMcp(home, { AGENV_URL: agenvUrl(server), AGENV_SESSION_ID: env.id, AGENV_SESSION_TOKEN: env.token });
    try {
      const many = await inside.call("broadcast", { text: "crew sync", group: "crew" });
      assert.equal(many.isError, false, many.text);
      assert.equal(many.data.some((x) => x.id === caller.id), false, "the caller is left out: " + many.text);
      assert.equal(many.data.find((x) => x.id === tgt.id).status, "sent", many.text);
      await waitFor(() => fs.readFileSync(codexOut, "utf8").includes("[agenv message from sender] crew sync"),
        { timeout: 20000, message: "the broadcast, labelled with the sender, to reach codex" });

      const self = await inside.call("send_message", { session: "sender", text: "hello me" });
      assert.equal(self.isError, true);
      assert.match(self.text, /cannot message itself/);
    } finally {
      await inside.stop();
    }
    await api(server, "DELETE", `/api/sessions/${caller.id}`);
    await api(server, "DELETE", `/api/sessions/${tgt.id}`);
  }, { timeout: 60000 });

  it("close_session refuses the caller", async () => {
    const me = (await api(server, "POST", "/api/sessions", { name: "me-myself" })).body;
    const inside = await startMcp(home, { AGENV_URL: agenvUrl(server), AGENV_SESSION_ID: String(me.id) });
    try {
      for (const ref of [String(me.id), "me-myself"]) {
        const r = await inside.call("close_session", { session: ref });
        assert.equal(r.isError, true);
        assert.equal(r.text, "That is the session you are running in; close it from agenv instead.");
      }
      const list = (await inside.call("list_sessions")).data;
      assert.ok(list.some((s) => s.id === me.id));
    } finally {
      await inside.stop();
    }
    await api(server, "DELETE", `/api/sessions/${me.id}`);
  }, { timeout: 30000 });

  it("a session identity from another agenv instance is ignored", async () => {
    const me = (await api(server, "POST", "/api/sessions", { name: "not-me" })).body;
    // AGENV_URL names some other agenv, so AGENV_SESSION_ID is not a session of this one.
    const elsewhere = await startMcp(home, { AGENV_URL: "http://127.0.0.1:1", AGENV_SESSION_ID: String(me.id) });
    try {
      const list = (await elsewhere.call("list_sessions")).data;
      assert.ok(list.every((s) => s.you === false), "no you: true");
      const closed = await elsewhere.call("close_session", { session: String(me.id) });
      assert.equal(closed.isError, false, closed.text);
      assert.equal(closed.data.closed, true);

      const me2 = (await api(server, "POST", "/api/sessions", { name: "still-me" })).body;
      // The same address with a trailing slash and as "localhost" is still this agenv: the identity counts.
      const sameMcp = await startMcp(home, { AGENV_URL: agenvUrl(server).replace("127.0.0.1", "localhost") + "/", AGENV_SESSION_ID: String(me2.id) });
      try {
        assert.equal((await sameMcp.call("list_sessions")).data.find((s) => s.id === me2.id).you, true);
        const refused = await sameMcp.call("close_session", { session: String(me2.id) });
        assert.equal(refused.isError, true);
      } finally { await sameMcp.stop(); }
      await api(server, "DELETE", `/api/sessions/${me2.id}`);
    } finally {
      await elsewhere.stop();
    }
  }, { timeout: 40000 });

  it("ambiguous name is an error", async () => {
    const a = (await api(server, "POST", "/api/sessions", { name: "twin" })).body;
    const b = (await api(server, "POST", "/api/sessions", { name: "twin" })).body;
    const r = await mcp.call("read_output", { session: "twin" });
    assert.equal(r.isError, true);
    assert.match(r.text, new RegExp(`\\b${a.id}\\b`));
    assert.match(r.text, new RegExp(`\\b${b.id}\\b`));
    await api(server, "DELETE", `/api/sessions/${a.id}`);
    await api(server, "DELETE", `/api/sessions/${b.id}`);
  }, { timeout: 30000 });

  it("an unknown Claude account is refused with the account names", async () => {
    const r = await mcp.call("create_session", { folder: work, claude_account: "no-such-account" });
    assert.equal(r.isError, true);
    assert.match(r.text, /no-such-account/);
  });

  it("stdout carries only protocol", async () => {
    await mcp.call("list_sessions");
    assert.ok(mcp.lines.length > 0);
    for (const line of mcp.lines) assert.doesNotThrow(() => JSON.parse(line), `not JSON on stdout: ${line}`);
  });
});

describe("agenv mcp when agenv is not running", () => {
  let home, mcp;
  before(async () => { home = makeTempHome(); }, { timeout: 30000 });
  after(async () => { if (mcp) await mcp.stop(); rmAll(home); });

  it("stale endpoint file", async () => {
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
    await exited(dead);
    const net = require("net");
    const port = await new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    fs.writeFileSync(path.join(home, ".agenv-endpoint.json"),
      JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "stale", pid: dead.pid, version: "0" }));
    mcp = await startMcp(home);
    const t0 = Date.now();
    const r = await mcp.call("list_sessions");
    assert.ok(Date.now() - t0 < 3000, "answered within 3 s");
    assert.equal(r.isError, true);
    assert.equal(r.text, "agenv is not running. Start it with `agenv`.");
  }, { timeout: 30000 });

  it("a refused connection (AGENV_URL + AGENV_TOKEN) means not running", async () => {
    const net = require("net");
    const port = await new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    const viaEnv = await startMcp(home, { AGENV_URL: `http://127.0.0.1:${port}`, AGENV_TOKEN: "x" });
    try {
      const r = await viaEnv.call("list_sessions");
      assert.equal(r.isError, true);
      assert.equal(r.text, "agenv is not running. Start it with `agenv`.");
    } finally {
      await viaEnv.stop();
    }
  }, { timeout: 30000 });
});

describe("agenv mcp across an agenv restart", () => {
  let home, server, mcp;
  before(async () => { home = makeTempHome(); }, { timeout: 30000 });
  after(async () => { if (mcp) await mcp.stop(); if (server) await stopProcess(server.proc); rmAll(home); });

  it("picks up a restarted agenv", async () => {
    server = await startServer({ home });
    const endpoint = path.join(home, ".agenv-endpoint.json");
    await waitFor(() => fs.existsSync(endpoint), { message: "the endpoint file" });
    mcp = await startMcp(home);
    assert.equal((await mcp.call("list_sessions")).isError, false);

    assert.equal((await api(server, "POST", "/api/shutdown", {})).status, 200);
    await exited(server.proc);
    const down = await mcp.call("list_sessions");
    assert.equal(down.isError, true);
    assert.match(down.text, /agenv is not running/);

    const firstPort = server.port;
    server = await startServer({ home });
    assert.notEqual(server.port, firstPort);
    await waitFor(() => fs.existsSync(endpoint) && JSON.parse(fs.readFileSync(endpoint, "utf8")).pid === server.proc.pid, { message: "the new endpoint file" });
    const up = await mcp.call("list_sessions");
    assert.equal(up.isError, false, up.text);
    assert.ok(Array.isArray(up.data));
  }, { timeout: 60000 });
});
