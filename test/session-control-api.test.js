// test/session-control-api.test.js — what `agenv mcp` relies on: the endpoint file, and the routes that resolve a
// session, read its output and type into it.
"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { startServer, stopProcess, makeTempHome, get, post, waitFor, TOKEN } = require("./helpers");

const SETUP_FIXTURE = path.join(__dirname, "fixtures", "fake-claude-setup-token.js");
const rmAll = (...dirs) => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } };
const exited = (proc) => new Promise((resolve) => { if (proc.exitCode != null) resolve(); else proc.once("exit", resolve); });
const readEndpointFile = (home) => JSON.parse(fs.readFileSync(path.join(home, ".agenv-endpoint.json"), "utf8"));

describe("endpoint file", () => {
  let server, home;
  before(async () => { home = makeTempHome(); server = await startServer({ home }); }, { timeout: 30000 });
  after(async () => { await stopProcess(server.proc); rmAll(home); });

  it("writes the endpoint file once listening", async () => {
    await waitFor(() => fs.existsSync(path.join(home, ".agenv-endpoint.json")), { message: "the endpoint file" });
    const ep = readEndpointFile(home);
    assert.equal(ep.url, `http://127.0.0.1:${server.port}`);
    assert.equal(ep.token, TOKEN);
    assert.equal(typeof ep.pid, "number");
    assert.equal(ep.pid, server.proc.pid);
    assert.equal(typeof ep.version, "string");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(path.join(home, ".agenv-endpoint.json")).mode & 0o777, 0o600);
    }
  });

  it("removes the endpoint file on graceful stop", async () => {
    assert.equal(fs.existsSync(path.join(home, ".agenv-endpoint.json")), true, "it was there to remove");
    assert.equal((await post("/api/shutdown", {})).status, 200);
    await exited(server.proc);
    assert.equal(fs.existsSync(path.join(home, ".agenv-endpoint.json")), false);
  }, { timeout: 15000 });
});

describe("endpoint file after token rotation", () => {
  let server, home;
  before(async () => { home = makeTempHome(); server = await startServer({ home }); }, { timeout: 30000 });
  after(async () => { await stopProcess(server.proc); rmAll(home); });

  it("holds the new token once the old one is replaced", async () => {
    await waitFor(() => fs.existsSync(path.join(home, ".agenv-endpoint.json")), { message: "the endpoint file" });
    assert.equal(readEndpointFile(home).token, TOKEN);
    const r = await post("/api/token/rotate", {});
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.notEqual(r.body.token, TOKEN);
    const ep = await waitFor(() => { const e = readEndpointFile(home); return e.token === r.body.token && e; }, { message: "the endpoint file to get the new token" });
    assert.equal(ep.url, `http://127.0.0.1:${server.port}`);
    assert.equal(ep.pid, server.proc.pid);
    // the old token is dead and the one in the file opens the server
    assert.equal((await get("/api/sessions")).status, 401);
    assert.equal((await get(`/api/sessions?token=${ep.token}`)).status, 200);
  });
});

describe("session control routes", () => {
  let server, home, dir, recDir;
  const make = async (name, script) => {
    const file = path.join(dir, name + ".js");
    fs.writeFileSync(file, script);
    const r = await post("/api/sessions", { name, command: `node "${file}"` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.id;
  };
  const lines = async (id, q = "") => (await get(`/api/sessions/${id}/output${q}`)).body.lines;

  before(async () => {
    home = makeTempHome();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-session-control-"));
    recDir = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-session-control-rec-"));
    fs.writeFileSync(path.join(recDir, "silent"), "");   // the fake sign-in prints no token and stays alive
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude.cmd"), `@echo off\r\nnode "${SETUP_FIXTURE}" %*\r\n`);
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec node "${SETUP_FIXTURE}" "$@"\n`, { mode: 0o755 });
    server = await startServer({
      home, env: { PATH: bin + path.delimiter + process.env.PATH, FAKE_CLAUDE_RECORD: path.join(recDir, "calls.jsonl") },
    });
  }, { timeout: 30000 });
  after(async () => { await stopProcess(server.proc); rmAll(home, dir, recDir); });

  it("resolve by id, by name, ambiguous, unknown", async () => {
    const a = (await post("/api/sessions", { name: "Resolver" })).body;
    const d1 = (await post("/api/sessions", { name: "twin" })).body;
    const d2 = (await post("/api/sessions", { name: "twin" })).body;

    const byId = await get(`/api/sessions/resolve?who=${a.id}`);
    assert.equal(byId.status, 200);
    assert.deepEqual(byId.body, { id: a.id, name: "Resolver" });
    const byHash = await get(`/api/sessions/resolve?who=${encodeURIComponent("#" + a.id)}`);
    assert.equal(byHash.body.id, a.id);
    const byName = await get("/api/sessions/resolve?who=resolver");   // names match without regard to case
    assert.equal(byName.status, 200);
    assert.deepEqual(byName.body, { id: a.id, name: "Resolver" });

    const amb = await get("/api/sessions/resolve?who=twin");
    assert.equal(amb.status, 409);
    assert.ok(amb.body.error.includes(String(d1.id)) && amb.body.error.includes(String(d2.id)), amb.body.error);
    assert.equal((await get("/api/sessions/resolve?who=nobody-here")).status, 404);
    assert.equal((await get("/api/sessions/resolve?who=")).status, 400);
    assert.equal((await get("/api/sessions/resolve")).status, 400);
  });

  it("output returns the last lines without ANSI", async () => {
    const id = await make("out", `for (let i = 1; i <= 300; i++) console.log("\\x1b[31mline " + i + "\\x1b[0m");\nsetInterval(() => {}, 1000);\n`);
    await waitFor(async () => (await lines(id, "?lines=2000")).some((l) => l === "line 300"), { timeout: 20000, message: "the output" });

    const r = await get(`/api/sessions/${id}/output?lines=5`);
    assert.equal(r.status, 200);
    assert.equal(r.body.id, id);
    assert.deepEqual(r.body.lines, ["line 296", "line 297", "line 298", "line 299", "line 300"]);

    const big = await lines(id, "?lines=99999");
    assert.ok(big.length <= 2000);
    assert.equal(big[big.length - 1], "line 300");
    assert.ok(big.every((l) => !l.includes("\x1b") && !l.includes("\r")));
    const dflt = await lines(id);
    assert.ok(dflt.length <= 100 && dflt.length > 50);
    assert.deepEqual(await lines(id, "?lines=0"), ["line 300"]);      // clamped up to 1
    assert.deepEqual(await lines(id, "?lines=abc"), dflt);            // not a number: the default
    assert.equal((await get("/api/sessions/9999/output")).status, 404);
  }, { timeout: 40000 });

  it("output keeps what a carriage return redrew last, and does not cut long lines", async () => {
    const id = await make("redraw", `process.stdout.write("50%\\r100%\\n"); console.log("x".repeat(500)); console.log("END"); setInterval(() => {}, 1000);\n`);
    await waitFor(async () => (await lines(id)).includes("END"), { timeout: 20000, message: "the output" });
    const l = await lines(id);
    assert.ok(l.includes("100%"), JSON.stringify(l));
    assert.ok(!l.some((x) => x.includes("50%")), JSON.stringify(l));
    assert.ok(l.includes("x".repeat(500)), "long lines are not cut");
  }, { timeout: 40000 });

  it("an empty session reference asks which session", async () => {
    const r = await get("/api/sessions/resolve?who=");
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "Say which session");
  });

  it("input types text and optional enter", async () => {
    const id = await make("echoer",
      `process.stdin.setEncoding("utf8"); let b = "";\n` +
      `process.stdin.on("data", (d) => { b += d; let i; while ((i = b.search(/[\\r\\n]/)) >= 0) { const l = b.slice(0, i); b = b.slice(i + 1); if (l) console.log("REPLY<" + l.toUpperCase() + ">"); } });\n` +
      `console.log("READY"); setInterval(() => {}, 1000);\n`);
    await waitFor(async () => (await lines(id)).includes("READY"), { timeout: 20000, message: "the REPL to start" });

    const typed = await post(`/api/sessions/${id}/input`, { text: "echo hi", enter: true });
    assert.equal(typed.status, 200);
    assert.deepEqual(typed.body, { ok: true });
    await waitFor(async () => (await lines(id)).includes("REPLY<ECHO HI>"), { timeout: 10000, message: "the REPL to answer" });

    // Without enter the text is typed but not submitted; a later bare enter submits it
    assert.equal((await post(`/api/sessions/${id}/input`, { text: "half" })).status, 200);
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(!(await lines(id)).some((l) => l.includes("REPLY<HALF>")));
    assert.equal((await post(`/api/sessions/${id}/input`, { text: "", enter: true })).status, 200);
    await waitFor(async () => (await lines(id)).includes("REPLY<HALF>"), { timeout: 10000, message: "the bare enter to submit" });
  }, { timeout: 60000 });

  it("input refuses closed, unknown, ephemeral, bad body", async () => {
    const live = (await post("/api/sessions", { name: "typed-into" })).body;
    const url = (id) => `/api/sessions/${id}/input`;
    assert.equal((await post(url(9999), { text: "x" })).status, 404);
    assert.equal((await post(url(live.id), { text: 5 })).status, 400);
    assert.equal((await post(url(live.id), {})).status, 400);
    assert.equal((await post(url(live.id), { text: "" })).status, 400);
    assert.equal((await post(url(live.id), { text: "", enter: false })).status, 400);
    assert.equal((await post(url(live.id), { enter: true })).status, 400);

    // A sign-in tab is refused for typing and for reading (it prints the token it creates)
    const signIn = await post("/api/claude-accounts/sign-in", { name: "Someone" });
    assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
    const eph = signIn.body.sessionId;
    assert.equal((await post(url(eph), { text: "x" })).status, 403);
    assert.equal((await get(`/api/sessions/${eph}/output`)).status, 403);
  }, { timeout: 30000 });

  it("read-only tunnel blocks input but not reading", async () => {
    const id = (await post("/api/sessions", { name: "guarded" })).body.id;
    assert.equal((await post("/api/ngrok/settings", { readOnly: true })).status, 200);
    try {
      const tunnel = { headers: { "x-forwarded-for": "1.2.3.4" } };
      const r = await post(`/api/sessions/${id}/input`, { text: "x", enter: true }, tunnel);
      assert.equal(r.status, 403, JSON.stringify(r.body));
      assert.match(r.body.error, /Read-only/);
      assert.equal((await get(`/api/sessions/${id}/output`, tunnel)).status, 200);
      assert.equal((await get("/api/sessions/resolve?who=guarded", tunnel)).status, 200);
    } finally {
      await post("/api/ngrok/settings", { readOnly: false });
    }
  });
});

describe("input into a closed session", () => {
  let home, server;
  before(async () => { home = makeTempHome(); }, { timeout: 30000 });
  after(async () => { if (server) await stopProcess(server.proc); rmAll(home); });

  it("is refused with 409: a restored session has no terminal until it is opened", async () => {
    server = await startServer({ home });
    const id = (await post("/api/sessions", { name: "sleeper" })).body.id;
    assert.equal((await post("/api/shutdown", {})).status, 200);
    await exited(server.proc);

    server = await startServer({ home });
    const item = (await get("/api/sessions")).body.find((s) => s.id === id);
    assert.ok(item, "the session is restored");
    assert.equal(item.live, false);
    const r = await post(`/api/sessions/${id}/input`, { text: "x", enter: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, '"sleeper" is closed (it has no running terminal)');
  }, { timeout: 60000 });
});
