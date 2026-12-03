// test/claude-accounts-api.test.js — sessions on a Claude account: the token reaches the shell, the account survives restarts
"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { startServer, stopProcess, makeTempHome, get, post, put, del, waitFor } = require("./helpers");
const { Crypto } = require("../dist/core/Crypto");

const T1 = "sk-ant-oat01-" + "Acme_Token-".repeat(4) + "0001";
const T2 = "sk-ant-oat01-" + "Beta_Token-".repeat(4) + "0002";
const ACME = "acme0001";
const BETA = "beta0002";
const CONV = "11111111-2222-3333-4444-555555555555";

const ACCOUNTS_FILE = ".agenv-claude-accounts.enc";
const crypto = (home) => new Crypto(path.join(home, ".agenv.key"));   // makes the key the way the server would
const readEnc = (home, name) => crypto(home).decryptJSON(fs.readFileSync(path.join(home, name), "utf8"));
/** Accounts are added through their own routes in a later task; these tests write the store while the server is stopped. */
function writeAccounts(home, accounts, conversations) {
  let prev = { conversations: {} };
  try { prev = readEnc(home, ACCOUNTS_FILE); } catch {}
  fs.writeFileSync(path.join(home, ACCOUNTS_FILE),
    crypto(home).encryptJSON({ accounts, conversations: conversations || prev.conversations || {} }));
}
const acme = { id: ACME, name: "Acme", created: 1, token: T1 };
const beta = { id: BETA, name: "Beta", created: 2, token: T2 };

/** A fake `claude` that just stays alive, so nothing real runs. */
function fakeClaudeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-fake-claude-"));
  fs.writeFileSync(path.join(dir, "claude.js"), "setInterval(() => {}, 1000);\n");
  fs.writeFileSync(path.join(dir, "claude.cmd"), `@echo off\r\nnode "%~dp0claude.js"\r\n`);
  fs.writeFileSync(path.join(dir, "claude"), `#!/bin/sh\nexec node "$(dirname "$0")/claude.js"\n`, { mode: 0o755 });
  return dir;
}

describe("sessions on a Claude account", () => {
  let server, home, dir, envJs;
  const env = () => ({ PATH: dir + path.delimiter + process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "" });
  const start = async () => { server = await startServer({ home, env: env() }); };
  const stop = async () => { await stopProcess(server.proc); };
  /** A command that writes the shell's CLAUDE_CODE_OAUTH_TOKEN (or "none") to `out`. */
  const envCommand = (out) => `node "${envJs}" "${out}"`;
  const readOut = (out, message) => waitFor(() => fs.existsSync(out) && fs.readFileSync(out, "utf8"), { timeout: 20000, message });
  const listItem = async (id) => (await get("/api/sessions")).body.find((s) => s.id === id);

  before(async () => {
    home = makeTempHome();
    dir = fakeClaudeDir();
    envJs = path.join(home, "write-env.js");
    fs.writeFileSync(envJs, `require("fs").writeFileSync(process.argv[2], process.env.CLAUDE_CODE_OAUTH_TOKEN || "none");\n`);
    writeAccounts(home, [acme, beta], {});
    await start();
  }, { timeout: 30000 });
  after(async () => {
    await stop();
    for (const d of [home, dir]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  });

  it("a session with no account gets no token (today's behaviour)", async () => {
    const out = path.join(home, "none.txt");
    const r = await post("/api/sessions", { name: "plain", command: envCommand(out) });
    assert.equal(r.status, 200);
    assert.equal(r.body.claudeAccountId, null);
    assert.equal(await readOut(out, "the env file"), "none");
    assert.equal((await listItem(r.body.id)).claudeAccountId, null);
  }, { timeout: 30000 });

  it("a session on an account gets that account's token", async () => {
    const out = path.join(home, "acme.txt");
    const r = await post("/api/sessions", { name: "on-acme", command: envCommand(out), claudeAccount: ACME });
    assert.equal(r.status, 200);
    assert.equal(r.body.claudeAccountId, ACME);
    assert.equal(await readOut(out, "the env file"), T1);
    assert.equal((await listItem(r.body.id)).claudeAccountId, ACME);
  }, { timeout: 30000 });

  it("POST with an unknown account is refused", async () => {
    const before = (await get("/api/sessions")).body.length;
    const r = await post("/api/sessions", { name: "nope", claudeAccount: "no-such-account" });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /account/i);
    assert.equal((await post("/api/sessions", { name: "nope", claudeAccount: 42 })).status, 400);
    assert.equal((await get("/api/sessions")).body.length, before, "nothing was created");
  });

  it("PUT changes a session's account; it takes effect on the next restart", async () => {
    const out = path.join(home, "put.txt");
    const s = (await post("/api/sessions", { name: "switch", command: envCommand(out) })).body;
    assert.equal(await readOut(out, "the first env file"), "none");

    assert.equal((await put(`/api/sessions/${s.id}`, { claudeAccount: "no-such-account" })).status, 400);
    assert.equal((await put(`/api/sessions/${s.id}`, { claudeAccount: BETA })).status, 200);
    assert.equal((await listItem(s.id)).claudeAccountId, BETA);
    fs.rmSync(out);
    assert.equal((await post(`/api/sessions/${s.id}/restart`)).status, 200);
    assert.equal(await readOut(out, "the env file after restart"), T2);

    assert.equal((await put(`/api/sessions/${s.id}`, { claudeAccount: null })).status, 200);
    assert.equal((await listItem(s.id)).claudeAccountId, null);
    assert.equal((await put(`/api/sessions/${s.id}`, { name: "switch" })).status, 200);
    assert.equal((await listItem(s.id)).claudeAccountId, null, "a PUT without claudeAccount leaves it alone");
  }, { timeout: 40000 });

  it("a conversation that ran on an account continues on it", async () => {
    const first = (await post("/api/sessions", { name: "conv", command: `claude --resume ${CONV}`, claudeAccount: ACME })).body;
    await waitFor(async () => (await listItem(first.id)).claudeSessionId === CONV, { message: "the conversation link" });

    const again = await post("/api/sessions", { command: `claude --resume ${CONV}` });
    assert.equal(again.status, 200);
    assert.equal(again.body.claudeAccountId, ACME);
    const onDefault = await post("/api/sessions", { command: `claude --resume ${CONV}`, claudeAccount: null });
    assert.equal(onDefault.body.claudeAccountId, null, "an explicit Default wins over the conversation's account");
    const other = await post("/api/sessions", { command: "claude --resume aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
    assert.equal(other.body.claudeAccountId, null, "an unknown conversation starts on Default");
    for (const s of [again.body, onDefault.body, other.body]) await del(`/api/sessions/${s.id}`);
  }, { timeout: 30000 });

  it("the token is never in GET /api/sessions, the state file or the archive", async () => {
    const list = await get("/api/sessions");
    assert.ok(JSON.stringify(list.body).includes(ACME));
    for (const t of [T1, T2]) assert.ok(!JSON.stringify(list.body).includes(t), "not in the session list");

    const out = path.join(home, "closing.txt");
    const s = (await post("/api/sessions", { name: "closing", command: envCommand(out), claudeAccount: ACME })).body;
    await readOut(out, "the env file");
    assert.equal((await del(`/api/sessions/${s.id}`)).status, 200);
    const archive = (await get("/api/archive")).body;
    const entry = archive.find((a) => a.name === "closing");
    assert.ok(entry, "archived");
    assert.equal(entry.claudeAccountId, ACME);
    assert.ok(!JSON.stringify(archive).includes(T1), "not in GET /api/archive");

    await waitFor(() => fs.existsSync(path.join(home, ".agenv-archive.enc")), { message: "the archive file" });
    const archiveFile = JSON.stringify(readEnc(home, ".agenv-archive.enc"));
    assert.ok(archiveFile.includes(ACME) && !archiveFile.includes(T1), "archive file has the id, not the token");
    const state = JSON.stringify(readEnc(home, ".agenv-state.enc"));
    assert.ok(state.includes(ACME), "state file has the account id");
    for (const t of [T1, T2]) {
      assert.ok(!state.includes(t), "not in the state file");
      assert.ok(!server.getStdout().includes(t) && !server.getStderr().includes(t), "not in the server's log");
    }
  }, { timeout: 30000 });

  it("restart keeps the account", async () => {
    const out = path.join(home, "restart.txt");
    const s = (await post("/api/sessions", { name: "keeper", command: envCommand(out), claudeAccount: ACME })).body;
    assert.equal(await readOut(out, "the env file"), T1);
    await stop();
    fs.rmSync(out);
    await start();
    const restored = await listItem(s.id);
    assert.equal(restored.claudeAccountId, ACME);
    assert.equal(restored.live, false, "a restored tab sleeps until it is opened");
    assert.equal((await post(`/api/sessions/${s.id}/restart`)).status, 200);
    assert.equal(await readOut(out, "the env file after the server restarted"), T1);
  }, { timeout: 60000 });

  it("an account removed while a sleeping tab uses it: the tab wakes on Default", async () => {
    const s = (await get("/api/sessions")).body.find((x) => x.name === "keeper");
    const out = path.join(home, "restart.txt");
    await stop();
    writeAccounts(home, [beta]);       // Acme removed
    fs.rmSync(out, { force: true });
    await start();
    assert.equal((await listItem(s.id)).claudeAccountId, ACME, "the list item still has the id");
    assert.equal((await post(`/api/sessions/${s.id}/restart`)).status, 200);
    assert.equal(await readOut(out, "the env file on Default"), "none");
  }, { timeout: 60000 });
});
