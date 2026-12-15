// test/mcp-install-api.test.js — POST /api/claude/mcp-install registers `agenv mcp` with Claude Code through the claude CLI
"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const http = require("http");
const { startServer, stopProcess, makeTempHome, post } = require("./helpers");

const FAKE = path.join(__dirname, "fixtures", "fake-claude-mcp.js");
let proc = null, server = null;
afterEach(async () => { if (proc) await stopProcess(proc); proc = null; });

async function start(env) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agenv-mcp-install-")), "calls.jsonl");
  server = await startServer({ home: makeTempHome(), env: { AGENV_CLAUDE_BIN: FAKE, FAKE_CLAUDE_LOG: log, ...env } });
  proc = server.proc;
  return log;
}
const calls = (log) => fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("POST /api/claude/mcp-install", () => {
  it("registers agenv with an absolute command", async () => {
    const log = await start({});
    const r = await post("/api/claude/mcp-install", {}, { port: server.port });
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
    assert.deepEqual(r.body.command.slice(0, 2), ["mcp", "add"]);
    assert.match(r.body.output, /Added stdio MCP server agenv/);
  });

  it("reports a CLI failure", async () => {
    await start({ FAKE_CLAUDE_FAIL: "1" });
    const r = await post("/api/claude/mcp-install", {}, { port: server.port });
    assert.equal(r.status, 502);
    assert.equal(r.body.ok, false);
    assert.match(r.body.error, /cannot write config/);
  });

  it("requires auth", async () => {
    await start({});
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ method: "POST", hostname: "127.0.0.1", port: server.port, path: "/api/claude/mcp-install" }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 401);
  });
});
