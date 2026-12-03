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

  it("quick-launch (Launch Claude) takes an account; an unknown one is refused; left out it follows the conversation", async () => {
    const out = path.join(home, "quick.txt");
    const r = await post("/api/quick-launch", { name: "Claude", command: envCommand(out), claudeAccount: BETA });
    assert.equal(r.status, 200);
    assert.equal(r.body.claudeAccountId, BETA);
    assert.equal(await readOut(out, "the quick-launch env file"), T2);
    assert.ok(!JSON.stringify(r.body).includes(T2), "no token in the response");
    for (const bad of ["nope", 42, {}]) assert.equal((await post("/api/quick-launch", { command: "echo", claudeAccount: bad })).status, 400, "bad account " + JSON.stringify(bad));
    const plain = await post("/api/quick-launch", { name: "Python", command: "echo hi" });
    assert.equal(plain.body.claudeAccountId, null, "no account: the user's own login");
    const explicit = await post("/api/quick-launch", { command: "echo hi", claudeAccount: null });
    assert.equal(explicit.body.claudeAccountId, null);
    for (const s of [r.body, plain.body, explicit.body]) await del(`/api/sessions/${s.id}`);
  }, { timeout: 30000 });

  it("importing a sessions file keeps the account of sessions and closed entries when it exists here", async () => {
    const file = {
      format: "agenv-sessions", version: 1, exportedAt: new Date().toISOString(), groups: [],
      sessions: [
        { name: "imp-acme", cwd: home, group: "", claudeAccountId: ACME, launchCommand: "a" },
        { name: "imp-gone", cwd: home, group: "", claudeAccountId: "gone0000", launchCommand: "b" },
        { name: "imp-none", cwd: home, group: "", launchCommand: "c" },
      ],
      archive: [
        { name: "arch-beta", cwd: home, closed: 1111, claudeSessionId: null, claudeAccountId: BETA },
        { name: "arch-gone", cwd: home, closed: 2222, claudeSessionId: null, claudeAccountId: "gone0000" },
      ],
    };
    const r = await post("/api/sessions/import", file);
    assert.equal(r.status, 200);
    assert.equal(r.body.sessions, 3);
    const list = (await get("/api/sessions")).body;
    const acct = (n) => list.find((s) => s.name === n).claudeAccountId;
    assert.equal(acct("imp-acme"), ACME, "an account that exists here is kept");
    assert.equal(acct("imp-gone"), null, "an account unknown here: the user's own login");
    assert.equal(acct("imp-none"), null);
    const arch = (await get("/api/archive")).body;
    assert.equal(arch.find((a) => a.name === "arch-beta").claudeAccountId, BETA);
    assert.equal(arch.find((a) => a.name === "arch-gone").claudeAccountId || null, null);
    for (const s of list.filter((x) => x.name.startsWith("imp-"))) await del(`/api/sessions/${s.id}`);
    for (const closed of [1111, 2222]) await post("/api/archive/remove", { closed });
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
    const out = path.join(home, "removed.txt");
    const s = (await post("/api/sessions", { name: "orphan", command: envCommand(out), claudeAccount: ACME })).body;
    assert.equal(await readOut(out, "the env file on Acme"), T1);
    await stop();
    writeAccounts(home, [beta]);       // Acme removed
    fs.rmSync(out, { force: true });
    await start();
    assert.equal((await listItem(s.id)).claudeAccountId, ACME, "the list item still has the id");
    assert.equal((await post(`/api/sessions/${s.id}/restart`)).status, 200);
    assert.equal(await readOut(out, "the env file on Default"), "none");
  }, { timeout: 60000 });
});

const SETUP_FIXTURE = path.join(__dirname, "fixtures", "fake-claude-setup-token.js");
/** The token the fake `claude setup-token` prints (in two halves). */
const SIGNED_IN = "sk-ant-oat01-" + "A".repeat(40);

/** A fake `claude` on PATH that runs the setup-token fixture. */
function fakeSetupTokenDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-fake-claude-setup-"));
  fs.writeFileSync(path.join(dir, "claude.cmd"), `@echo off\r\nnode "${SETUP_FIXTURE}" %*\r\n`);
  fs.writeFileSync(path.join(dir, "claude"), `#!/bin/sh\nexec node "${SETUP_FIXTURE}" "$@"\n`, { mode: 0o755 });
  return dir;
}

describe("Claude account routes and sign-in", () => {
  let server, home, dir, recDir, recFile;
  const env = () => ({
    PATH: dir + path.delimiter + process.env.PATH, FAKE_CLAUDE_RECORD: recFile,
    // What the user's own environment might hold: the sign-in must not see either.
    ANTHROPIC_API_KEY: "sk-ant-api03-from-the-users-env", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-from-the-users-env-xxxxxxxx",
  });
  const start = async () => { server = await startServer({ home, env: env() }); };
  const records = () => (fs.existsSync(recFile) ? fs.readFileSync(recFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const setSilent = (on) => { const f = path.join(recDir, "silent"); if (on) fs.writeFileSync(f, ""); else fs.rmSync(f, { force: true }); };
  const accountsList = async () => (await get("/api/claude-accounts")).body;
  const sessionIds = async () => (await get("/api/sessions")).body.map((s) => s.id);
  /** Start a sign-in and wait until the fake claude in it has started; returns its session id and config folder. */
  const signIn = async (name) => {
    const n = records().length;
    const r = await post("/api/claude-accounts/sign-in", { name });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(typeof r.body.sessionId, "number");
    const rec = await waitFor(() => records()[n], { timeout: 20000, message: "the fake claude setup-token to start" });
    return { sessionId: r.body.sessionId, rec };
  };
  const noSecrets = (text, what) => { for (const t of [T1, T2, SIGNED_IN]) assert.ok(!text.includes(t), `no token in ${what}`); };

  before(async () => {
    home = makeTempHome();
    dir = fakeSetupTokenDir();
    recDir = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-setup-rec-"));
    recFile = path.join(recDir, "calls.jsonl");
    await start();
  }, { timeout: 30000 });
  after(async () => {
    await stopProcess(server.proc);
    for (const d of [home, dir, recDir]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  });

  it("add, rename, replace token, list (no tokens, inUse counts), delete", async () => {
    const a = await post("/api/claude-accounts", { name: "Acme", token: T1 });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.name, "Acme");
    assert.equal(a.body.tokenHint, T1.slice(-4));
    noSecrets(JSON.stringify(a.body), "the add response");
    assert.equal((await post("/api/claude-accounts", { name: "acme", token: T2 })).status, 409);
    assert.equal((await post("/api/claude-accounts", { name: "Other", token: "not-a-token" })).status, 400);
    assert.equal((await post("/api/claude-accounts", { name: "default", token: T2 })).status, 400);

    const renamed = await put(`/api/claude-accounts/${a.body.id}`, { name: "Acme Corp" });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.name, "Acme Corp");
    const replaced = await put(`/api/claude-accounts/${a.body.id}`, { token: T2 });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.tokenHint, T2.slice(-4));
    assert.equal(replaced.body.name, "Acme Corp");
    assert.equal((await put("/api/claude-accounts/nope", { name: "x" })).status, 404);

    let list = await accountsList();
    assert.deepEqual(list.map((x) => [x.name, x.inUse]), [["Acme Corp", 0]]);
    const s = (await post("/api/sessions", { name: "on-acme", claudeAccount: a.body.id })).body;
    list = await accountsList();
    assert.equal(list[0].inUse, 1);
    noSecrets(JSON.stringify(list), "GET /api/claude-accounts");

    await del(`/api/sessions/${s.id}`);
    assert.equal((await accountsList())[0].inUse, 0);
    const gone = await del(`/api/claude-accounts/${a.body.id}`);
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.body, { ok: true });
    assert.deepEqual(await accountsList(), []);
    assert.equal((await del(`/api/claude-accounts/${a.body.id}`)).status, 404);
  }, { timeout: 30000 });

  it("delete is refused while a live terminal uses the account", async () => {
    const a = (await post("/api/claude-accounts", { name: "Busy", token: T1 })).body;
    const s = (await post("/api/sessions", { name: "busy-tab", claudeAccount: a.id })).body;
    const r = await del(`/api/claude-accounts/${a.id}`);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "Busy is used by a running terminal");
    assert.ok((await accountsList()).some((x) => x.id === a.id), "still there");
    await del(`/api/sessions/${s.id}`);
    assert.equal((await del(`/api/claude-accounts/${a.id}`)).status, 200);
  }, { timeout: 30000 });

  it("sign-in runs claude setup-token in a throwaway config folder and saves the account", async () => {
    setSilent(false);
    const { sessionId, rec } = await signIn("acme");
    assert.deepEqual(rec.argv, ["setup-token"]);
    assert.ok(rec.configDir, "CLAUDE_CONFIG_DIR is set");
    assert.notEqual(path.resolve(rec.configDir), path.resolve(home, ".claude"));
    assert.ok(rec.configDirExisted, "the folder exists while it runs");
    assert.equal(rec.apiKey, "", "the user's ANTHROPIC_API_KEY does not reach the sign-in");
    assert.equal(rec.oauth, "", "nor an inherited CLAUDE_CODE_OAUTH_TOKEN");

    const acc = await waitFor(async () => (await accountsList()).find((x) => x.name === "acme"), { timeout: 20000, message: "the account to be saved" });
    assert.equal(acc.tokenHint, "AAAA");
    await waitFor(async () => !(await sessionIds()).includes(sessionId), { timeout: 10000, message: "the sign-in session to close" });
    await waitFor(() => !fs.existsSync(rec.configDir), { timeout: 10000, message: "the config folder to be removed" });
    assert.ok(!(await get("/api/archive")).body.some((x) => x.name === "Sign in: acme"), "not archived");
    noSecrets(server.getStdout() + server.getStderr(), "the server log");

    // The saved token is the one claude printed: a terminal on the account gets it.
    const out = path.join(home, "signed-in.txt");
    const js = path.join(home, "write-env.js");
    fs.writeFileSync(js, `require("fs").writeFileSync(process.argv[2], process.env.CLAUDE_CODE_OAUTH_TOKEN || "none");\n`);
    const s = (await post("/api/sessions", { name: "uses-acme", command: `node "${js}" "${out}"`, claudeAccount: acc.id })).body;
    assert.equal(await waitFor(() => fs.existsSync(out) && fs.readFileSync(out, "utf8"), { timeout: 20000, message: "the env file" }), SIGNED_IN);
    await del(`/api/sessions/${s.id}`);
  }, { timeout: 60000 });

  it("the sign-in session leaves nothing behind: not in the state file, not in the archive, no scrollback file", async () => {
    setSilent(true);
    const keep = (await post("/api/sessions", { name: "control", command: "echo control-output" })).body;
    const { sessionId, rec } = await signIn("pending");
    const item = (await get("/api/sessions")).body.find((x) => x.id === sessionId);
    assert.ok(item, "openable while signing in");
    assert.equal(item.name, "Sign in: pending");
    assert.equal(item.ephemeral, true);
    await waitFor(async () => (await get("/api/sessions")).body.find((x) => x.id === keep.id).lastCommand, { message: "the control command" });

    // A graceful shutdown saves every scrollback and the state: the sign-in's must not be among them.
    assert.equal((await post("/api/shutdown", {})).status, 200);
    await waitFor(() => server.proc.exitCode != null, { timeout: 15000, message: "the server to exit" });
    const sbDir = path.join(home, ".agenv-scrollback");
    assert.ok(fs.existsSync(path.join(sbDir, `session-${keep.id}.enc`)), "the control session's scrollback was saved (the check can fail)");
    assert.ok(!fs.existsSync(path.join(sbDir, `session-${sessionId}.enc`)), "no scrollback file for the sign-in");
    const state = readEnc(home, ".agenv-state.enc");
    assert.ok(state.sessions.some((x) => x.id === keep.id));
    assert.ok(!state.sessions.some((x) => x.id === sessionId || /^Sign in:/.test(x.name)), "not in the state file");
    const archive = fs.existsSync(path.join(home, ".agenv-archive.enc")) ? readEnc(home, ".agenv-archive.enc") : [];
    assert.ok(!archive.some((x) => /^Sign in:/.test(x.name)), "not in the archive");
    assert.ok(!fs.existsSync(rec.configDir), "its config folder is removed on shutdown");

    await start();
    assert.ok(!(await sessionIds()).includes(sessionId), "not restored");
    assert.ok(!(await accountsList()).some((x) => x.name === "pending"));
  }, { timeout: 60000 });

  it("closing the sign-in tab before a token appears drops it and deletes its folder", async () => {
    setSilent(true);
    const { sessionId, rec } = await signIn("beta");
    assert.ok(fs.existsSync(rec.configDir));
    assert.equal((await del(`/api/sessions/${sessionId}`)).status, 200);
    await waitFor(() => !fs.existsSync(rec.configDir), { timeout: 10000, message: "the config folder to be removed" });
    assert.ok(!(await accountsList()).some((x) => x.name === "beta"));
    assert.ok(!(await get("/api/archive")).body.some((x) => x.name === "Sign in: beta"), "not archived");
    // The name is free again.
    const again = await signIn("beta");
    await del(`/api/sessions/${again.sessionId}`);
    await waitFor(() => !fs.existsSync(again.rec.configDir), { timeout: 10000, message: "the second folder to be removed" });
  }, { timeout: 60000 });

  it("sign-in with a bad or taken name is refused before anything starts", async () => {
    setSilent(true);
    await post("/api/claude-accounts", { name: "Taken", token: T1 });
    const before = await sessionIds();
    const calls = records().length;
    for (const [name, status] of [["", 400], ["default", 400], ["bad/name", 400], [42, 400], ["taken", 409]]) {
      const r = await post("/api/claude-accounts/sign-in", { name });
      assert.equal(r.status, status, `${JSON.stringify(name)} -> ${r.status}`);
    }
    // A sign-in already running for a name holds it.
    const { sessionId } = await signIn("inflight");
    assert.equal((await post("/api/claude-accounts/sign-in", { name: "InFlight" })).status, 409);
    await del(`/api/sessions/${sessionId}`);
    assert.deepEqual(await sessionIds(), before, "no session was left");
    assert.equal(records().length, calls + 1, "only the one valid sign-in ran claude");
  }, { timeout: 60000 });

  it("routes are in WRITE_PATHS: a read-only tunnel cannot add an account", async () => {
    const a = (await accountsList())[0];
    assert.equal((await post("/api/ngrok/settings", { readOnly: true })).status, 200);
    const tunnel = { headers: { "x-forwarded-for": "1.2.3.4" } };
    try {
      for (const [fn, p, b] of [
        [post, "/api/claude-accounts", { name: "Sneaky", token: T2 }],
        [put, `/api/claude-accounts/${a.id}`, { token: T2 }],
        [del, `/api/claude-accounts/${a.id}`],
        [post, "/api/claude-accounts/sign-in", { name: "Sneaky" }],
        [post, "/API/Claude-Accounts", { name: "Sneaky", token: T2 }],
      ]) {
        const r = await (b === undefined ? fn(p, tunnel) : fn(p, b, tunnel));
        assert.equal(r.status, 403, p + " -> " + r.status);
      }
      assert.equal((await get("/api/claude-accounts", tunnel)).status, 200);
      assert.ok(!(await accountsList()).some((x) => x.name === "Sneaky"));
    } finally {
      await post("/api/ngrok/settings", { readOnly: false });
    }
  }, { timeout: 30000 });
});
