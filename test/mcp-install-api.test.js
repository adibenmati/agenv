// test/mcp-install-api.test.js — POST /api/claude/mcp-install registers `agenv mcp` with Claude Code through the claude CLI
"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { startServer, stopProcess, makeTempHome, post } = require("./helpers");

const FAKE = path.join(__dirname, "fixtures", "fake-claude-mcp.js");
let server = null;
let dirs = [];
afterEach(async () => {
  if (server) await stopProcess(server.proc);
  server = null;
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const tmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; };

/** Starts the server with the fake claude; returns the file its argv lines are logged to. */
async function start(env = {}) {
  const log = path.join(tmp("agenv-mcp-install-"), "calls.jsonl");
  const home = makeTempHome();
  dirs.push(home);
  server = await startServer({ home, env: { AGENV_CLAUDE_BIN: FAKE, FAKE_CLAUDE_LOG: log, ...env } });
  return log;
}
const install = () => post("/api/claude/mcp-install", {}, { port: server.port });
const calls = (log) => fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("POST /api/claude/mcp-install", () => {
  it("registers agenv with an absolute command", async () => {
    const log = await start();
    const r = await install();
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    const [removed, added] = calls(log);
    assert.deepEqual(removed, ["mcp", "remove", "--scope", "user", "agenv"]);
    assert.equal(added.length, 9);
    assert.deepEqual(added.slice(0, 6), ["mcp", "add", "--scope", "user", "agenv", "--"]);
    const [node, cli, sub] = added.slice(6);
    assert.ok(path.isAbsolute(node) && fs.existsSync(node), "node path is absolute and exists");
    assert.ok(path.isAbsolute(cli) && fs.existsSync(cli), "cli.js path is absolute and exists");
    assert.equal(path.basename(cli), "cli.js");
    assert.equal(sub, "mcp");
    assert.deepEqual(r.body.command, added);
    assert.match(r.body.output, /Added stdio MCP server agenv/);
  });

  it("still registers when removing the old entry fails (not registered yet)", async () => {
    const log = await start({ FAKE_CLAUDE_FAIL_REMOVE: "1" });
    const r = await install();
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.deepEqual(calls(log).map((c) => c[1]), ["remove", "add"]);
  });

  it("reports a CLI failure", async () => {
    await start({ FAKE_CLAUDE_FAIL: "1" });
    const r = await install();
    assert.equal(r.status, 502);
    assert.equal(r.body.ok, false);
    assert.match(r.body.error, /cannot write config/);
  });

  it("says the old registration was removed when add fails after remove succeeded", async () => {
    await start({ FAKE_CLAUDE_FAIL_ADD: "1" });
    const r = await install();
    assert.equal(r.status, 502);
    assert.match(r.body.error, /cannot write config/);
    assert.match(r.body.error, /previous agenv registration was removed/);
    assert.match(r.body.error, /claude mcp add --scope user agenv/);
  });

  it("does not claim a removal when remove failed too", async () => {
    await start({ FAKE_CLAUDE_FAIL: "1" });
    const r = await install();
    assert.doesNotMatch(r.body.error, /was removed/);
  });

  it("reports a claude that cannot be started", async () => {
    await start({ AGENV_CLAUDE_BIN: path.join(os.tmpdir(), "agenv-no-such-claude.exe") });
    const r = await install();
    assert.equal(r.status, 502);
    assert.equal(r.body.ok, false);
    assert.ok(r.body.error);
  });

  it("requires auth", async () => {
    await start();
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ method: "POST", hostname: "127.0.0.1", port: server.port, path: "/api/claude/mcp-install" }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 401);
  });

  // Node refuses to spawn a .cmd without a shell (EINVAL, thrown synchronously): the route must fall back to the cli.js behind the wrapper.
  it("falls back to the npm cli.js when claude is a .cmd wrapper", { skip: process.platform !== "win32" }, async () => {
    const bin = tmp("agenv-mcp-shim-");
    const pkg = path.join(bin, "node_modules", "@anthropic-ai", "claude-code");
    fs.mkdirSync(pkg, { recursive: true });
    fs.copyFileSync(FAKE, path.join(pkg, "cli.js"));
    fs.writeFileSync(path.join(bin, "claude.cmd"), "@echo off\r\n");
    const pathKey = Object.keys(process.env).find((k) => /^path$/i.test(k)) || "PATH";
    const log = await start({
      AGENV_CLAUDE_BIN: path.join(bin, "claude.cmd"),
      [pathKey]: bin + path.delimiter + (process.env[pathKey] || ""),   // `where claude` lists the fake first (a real claude later is never reached)
    });
    const r = await install();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(calls(log).map((c) => c[1]), ["remove", "add"]);
  });
});

describe("mcpAddArgs", () => {
  const { mcpAddArgs } = require("../dist/http/routes/mcp");
  it("sets ELECTRON_RUN_AS_NODE when running under Electron", () => {
    assert.deepEqual(mcpAddArgs("/x/electron", "/x/cli.js", true),
      ["mcp", "add", "--scope", "user", "agenv", "-e", "ELECTRON_RUN_AS_NODE=1", "--", "/x/electron", "/x/cli.js", "mcp"]);
    assert.deepEqual(mcpAddArgs("/x/node", "/x/cli.js", false),
      ["mcp", "add", "--scope", "user", "agenv", "--", "/x/node", "/x/cli.js", "mcp"]);
  });
});
