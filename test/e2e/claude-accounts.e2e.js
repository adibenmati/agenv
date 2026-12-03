// Usage: node claude-accounts.e2e.js <repoDir> — pick a Claude account for a new terminal, see it on the tab and the
// pane header, split keeps it, Settings lists the accounts, and "Add" signs in in a temporary tab that closes itself.
// Runs a fake `claude` (test/fixtures/fake-claude-setup-token.js) on PATH, never the real one; a temp home.
const { chromium } = require("playwright-core");
const { spawn } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path"), net = require("net"), http = require("http");
const { repoDir, chromePath } = require("./lib");
const repo = repoDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const OUT = path.join(repo, ".superpowers", "sdd", "2026-12-03-claude-accounts");
const SETUP_FIXTURE = path.join(repo, "test", "fixtures", "fake-claude-setup-token.js");

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-accounts-e2e-"));
  // A fake `claude` on PATH: `claude setup-token` prints a token and waits.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-accounts-e2e-bin-"));
  fs.writeFileSync(path.join(bin, "claude.cmd"), `@echo off\r\nnode "${SETUP_FIXTURE}" %*\r\n`);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec node "${SETUP_FIXTURE}" "$@"\n`, { mode: 0o755 });
  const port = await freePort();
  const env = { ...process.env, AGENV_HOME: home, HOME: home, USERPROFILE: home, CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "" };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  env[pathKey] = bin + path.delimiter + (env[pathKey] || "");
  // Every start of the fake claude is recorded (argv, its auth env, its pid); a "silent" file there stops it printing a token.
  const recDir = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-accounts-e2e-rec-"));
  const recFile = path.join(recDir, "calls.jsonl");
  env.FAKE_CLAUDE_RECORD = recFile;
  const records = () => (fs.existsSync(recFile) ? fs.readFileSync(recFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  let srv;
  const startSrv = async () => {
    srv = spawn(process.execPath, [path.join(repo, "server.js"), "--port", port, "--host", "127.0.0.1", "--token", "T", "--no-qr"],
      { env, stdio: "ignore", windowsHide: true });
    for (let i = 0; i < 100; i++) { try { await call("GET", "/api/sessions"); break; } catch { await sleep(200); } }
  };
  /** Polls `fn` until it gives something truthy (returned), or fails after `ms`. */
  const waitUntil = async (fn, what, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await fn(); if (v) return v; }
    throw new Error("timed out waiting for " + what);
  };
  const call = (method, p, body) => new Promise((res, rej) => {
    const req = http.request({ host: "127.0.0.1", port, path: p + "?token=T", method, headers: { "Content-Type": "application/json" } }, (r) => {
      let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { try { res(JSON.parse(b)); } catch { res(b); } });
    });
    req.on("error", rej); if (body) req.write(JSON.stringify(body)); req.end();
  });
  await startSrv();
  const first = await call("POST", "/api/sessions", {});
  const sessions = () => call("GET", "/api/sessions");

  const browser = await chromium.launch({ executablePath: chromePath() });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
  const tabCount = () => page.locator("#tab-bar .tab").count();
  const pickerShown = () => page.isVisible(".acct-pick");

  try {
    await page.goto(`http://127.0.0.1:${port}/?token=T`);
    await page.click(`#dash-inner [data-session="${first.id}"]`);
    await page.waitForSelector("#workspace-area .xterm");

    // --- no accounts: "+" opens a tab at once, no picker ---
    let n = await tabCount();
    await page.click("#add-tab");
    await page.waitForFunction((k) => document.querySelectorAll("#tab-bar .tab").length === k, n + 1, { timeout: 8000 });
    ok(!(await pickerShown()), "with no accounts, + opens a tab directly, no picker");

    // --- no accounts: Launch Claude starts at once, on the user's own login ---
    await page.click("#home-btn");
    n = await tabCount();
    let recsBefore = records().length;
    await page.click('#dash-inner [data-action="agent-claude"]');
    await page.waitForFunction((k) => document.querySelectorAll("#tab-bar .tab").length === k, n + 1, { timeout: 8000 });
    const plainRec = await waitUntil(() => records().slice(recsBefore).find((r) => r.argv[0] !== "setup-token"), "claude to start");
    ok(!(await pickerShown()) && plainRec.oauth === "", "with no accounts, Launch Claude starts directly, no picker, no token");

    // --- an account exists: "+" asks, Default first and preselected ---
    const acme = await call("POST", "/api/claude-accounts", { name: "acme", token: "sk-ant-oat01-" + "x".repeat(24) + "AAAA" });
    await page.waitForSelector("#claude-accounts-settings .acct-row", { state: "attached", timeout: 8000 });
    n = await tabCount();
    await page.click("#add-tab");
    await page.waitForSelector(".acct-pick", { timeout: 5000 });
    const items = await page.$$eval(".acct-pick .acct-pick-item", (els) => els.map((e) => ({ text: e.textContent.trim(), id: e.dataset.id, sel: e.classList.contains("selected") })));
    ok(items.length === 2 && /^Default \(your Claude login\)/.test(items[0].text) && items[0].sel && items[1].text.includes("acme") && !items[1].sel,
      "after adding acme, + shows the picker: Default first and preselected, then acme (" + JSON.stringify(items) + ")");
    ok(await tabCount() === n, "no tab opens until an account is chosen");
    await page.screenshot({ path: path.join(OUT, "task-5-picker.png") });

    // Esc cancels: nothing opens.
    await page.keyboard.press("Escape");
    await sleep(300);
    ok(!(await pickerShown()) && await tabCount() === n, "Esc closes the picker and opens nothing");

    // --- choosing acme: badges on the tab and the pane header; the session runs on acme ---
    await page.click("#add-tab");
    await page.waitForSelector(".acct-pick");
    await page.click(`.acct-pick .acct-pick-item[data-id="${acme.id}"]`);
    await page.waitForFunction((k) => document.querySelectorAll("#tab-bar .tab").length === k, n + 1, { timeout: 8000 });
    await page.waitForSelector("#tab-bar .tab.active .acct-badge", { timeout: 5000 });
    const tabBadge = await page.textContent("#tab-bar .tab.active .acct-badge");
    const headerBadge = await page.textContent("#workspace-area .pane-leaf.active .pane-header .acct-badge").catch(() => "");
    const tip = await page.getAttribute("#tab-bar .tab.active .acct-badge", "title");
    let list = await sessions();
    const onAcme = list.filter((s) => s.claudeAccountId === acme.id);
    ok(tabBadge.trim() === "acme" && headerBadge.trim() === "acme" && onAcme.length === 1,
      `choosing acme: tab and pane header show an "acme" badge, the session list item has claudeAccountId (${tabBadge}|${headerBadge}|${onAcme.length})`);
    ok(/Runs on the acme Claude subscription\. Don't run \/login in this tab/.test(tip || ""), "the badge says which subscription and warns against /login");

    // --- split that pane: same account, no picker ---
    await page.click("#split-h-btn");
    await page.waitForFunction(() => document.querySelectorAll("#workspace-area .pane-leaf").length === 2, null, { timeout: 8000 });
    const pickedOnSplit = await pickerShown();
    list = await sessions();
    const newest = list.reduce((a, b) => (b.id > a.id ? b : a));
    ok(!pickedOnSplit && newest.claudeAccountId === acme.id && newest.id !== onAcme[0].id, "split of an acme pane: the new pane's session is on acme too, no picker");

    // --- Settings lists the account ---
    await page.click("#ab-settings");
    await page.waitForSelector("#claude-accounts-settings .acct-row", { state: "visible" });
    await page.waitForFunction(() => /in use by 2/.test(document.querySelector("#claude-accounts-settings .acct-row")?.textContent || ""), null, { timeout: 5000 }).catch(() => {});
    const row = await page.textContent(`#claude-accounts-settings .acct-row[data-id="${acme.id}"]`);
    ok(/acme/.test(row) && row.includes("…AAAA") && /in use by 2/.test(row), "Settings → Claude accounts lists acme with …AAAA and in use by 2 (" + row.replace(/\s+/g, " ").trim() + ")");
    await page.locator("#claude-accounts-settings").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(OUT, "task-5-settings.png") });

    // --- Add → name → a sign-in tab opens, the fake prints a token, the tab closes, beta is listed ---
    await page.evaluate(() => {
      window.__seenTabs = [];
      const note = () => { for (const l of document.querySelectorAll("#tab-bar .tab-label")) if (!window.__seenTabs.includes(l.textContent)) window.__seenTabs.push(l.textContent); };
      new MutationObserver(note).observe(document.getElementById("tab-bar"), { childList: true, subtree: true, characterData: true });
    });
    n = await tabCount();
    await page.click("#claude-accounts-settings [data-act='add']");
    await page.waitForSelector(".ask-overlay .ask-input");
    const hint = await page.textContent(".ask-overlay .ask-hint").catch(() => "");
    await page.fill(".ask-overlay .ask-input", "beta");
    await page.click(".ask-overlay [data-r='ok']");
    await page.waitForSelector(`#claude-accounts-settings .acct-row:has-text("beta")`, { state: "attached", timeout: 20000 });
    await page.waitForFunction((k) => document.querySelectorAll("#tab-bar .tab").length === k, n, { timeout: 8000 }).catch(() => {});
    const seen = await page.evaluate(() => window.__seenTabs);
    const toasts = await page.$$eval("#toast-container .toast", (els) => els.map((e) => e.textContent));
    const tabsNow = await page.$$eval("#tab-bar .tab-label", (els) => els.map((e) => e.textContent));
    ok(seen.includes("Sign in: beta"), "Add → beta opens a \"Sign in: beta\" tab");
    ok(/browser profile or private window/.test(hint), "the Add dialog says to sign in with the other account's login in another browser profile");
    ok(!tabsNow.includes("Sign in: beta") && tabsNow.length === n, "the sign-in tab closes by itself once the token is read");
    ok(toasts.some((t) => /Account beta added/.test(t)), "a toast says Account beta added (" + toasts.join(" | ") + ")");
    const accs = await call("GET", "/api/claude-accounts");
    ok(accs.some((a) => a.name === "beta"), "the server has the beta account");
    ok(!(await page.isVisible(`#sessions-panel .sp-session:has-text("Sign in")`)), "the sign-in session never shows in the Sessions list");
    if (await page.isVisible("#settings-overlay.visible")) await page.click("#settings-close");

    // --- Launch Claude with accounts: asks; Esc launches nothing; acme runs claude with acme's token ---
    const ACME_TOKEN = "sk-ant-oat01-" + "x".repeat(24) + "AAAA";
    const newerThan = async (afterId) => { const l = await sessions(); const s = l.reduce((a, b) => (b.id > a.id ? b : a)); return s.id > afterId ? s : null; };
    const maxId = async () => (await sessions()).reduce((m, s) => Math.max(m, s.id), -1);
    await page.click("#home-btn");
    let top = await maxId();
    await page.click('#dash-inner [data-action="agent-claude"]');
    await page.waitForSelector(".acct-pick", { timeout: 5000 });
    await page.keyboard.press("Escape");
    await sleep(600);
    ok(!(await pickerShown()) && (await maxId()) === top && await page.isVisible('#dash-inner [data-action="agent-claude"]'),
      "with accounts, Launch Claude asks for the account; Esc launches nothing and stays on the dashboard");
    recsBefore = records().length;
    await page.click('#dash-inner [data-action="agent-claude"]');
    await page.waitForSelector(".acct-pick");
    await page.click(`.acct-pick .acct-pick-item[data-id="${acme.id}"]`);
    const launched = await waitUntil(() => newerThan(top), "the Claude session");
    const acmeRec = await waitUntil(() => records().slice(recsBefore).find((r) => r.argv[0] !== "setup-token"), "claude on acme to start");
    ok(launched.claudeAccountId === acme.id && acmeRec.oauth === ACME_TOKEN && acmeRec.apiKey === "",
      "Launch Claude on acme: the session is on acme and claude got acme's token (" + launched.claudeAccountId + ")");

    // --- the Sessions panel's closed list: reopen puts a tab back on the account it ran on ---
    const reopen = async (closed) => {
      if (await page.isVisible("#sessions-panel")) await page.click("#ab-sessions");   // hide, so showing it reloads the list
      await page.click("#ab-sessions");
      await page.evaluate(() => { const h = document.querySelector("#sessions-panel .sp-closed .sp-group-header.collapsed"); if (h) h.click(); });
      const sel = `#sessions-panel .sp-c-btn[data-act="reopen-closed"][data-closed="${closed}"]`;
      await page.waitForSelector(sel, { state: "attached", timeout: 10000 });
      await page.evaluate((s) => document.querySelector(s).click(), sel);
    };
    await call("DELETE", "/api/sessions/" + launched.id);
    const acmeClosed = await waitUntil(async () => (await call("GET", "/api/archive")).find((a) => a.claudeAccountId === acme.id), "the closed acme entry");
    top = await maxId();
    await reopen(acmeClosed.closed);
    const reopened = await waitUntil(() => newerThan(top), "the reopened session");
    ok(reopened.claudeAccountId === acme.id, "reopening a closed acme tab puts it back on acme (" + reopened.claudeAccountId + ")");

    // --- a closed tab whose account was removed since: reopens on Default, and a toast says so ---
    const gamma = await call("POST", "/api/claude-accounts", { name: "gamma", token: "sk-ant-oat01-" + "g".repeat(24) + "GGGG" });
    const onGamma = await call("POST", "/api/sessions", { name: "on-gamma", claudeAccount: gamma.id });
    await call("DELETE", "/api/sessions/" + onGamma.id);
    await call("DELETE", "/api/claude-accounts/" + gamma.id);
    await page.waitForFunction(() => ![...document.querySelectorAll("#claude-accounts-settings .acct-row")].some((r) => /gamma/.test(r.textContent)), null, { timeout: 8000 });
    const gammaClosed = (await call("GET", "/api/archive")).find((a) => a.name === "on-gamma");
    top = await maxId();
    await reopen(gammaClosed.closed);
    const onDefault = await waitUntil(() => newerThan(top), "the reopened on-gamma session");
    const removedToast = await page.waitForFunction(() => [...document.querySelectorAll("#toast-container .toast")].map((e) => e.textContent)
      .find((t) => /on-gamma ran on a Claude account that was removed; this terminal uses your default login/.test(t)), null, { timeout: 8000 }).then(() => true).catch(() => false);
    ok(gammaClosed.claudeAccountId === gamma.id && onDefault.claudeAccountId === null && removedToast,
      "reopening a tab whose account was removed: it runs on Default and a toast says so");

    // --- agenv stops while a sign-in tab is open: the layout still comes back after the restart, without that tab ---
    fs.writeFileSync(path.join(recDir, "silent"), "");   // this sign-in never gets a token: its tab stays open
    const setupRecs = () => records().filter((r) => r.argv[0] === "setup-token");
    const setupsBefore = setupRecs().length;
    await page.click("#ab-settings");
    await page.click("#claude-accounts-settings [data-act='add']");
    await page.waitForSelector(".ask-overlay .ask-input");
    await page.fill(".ask-overlay .ask-input", "delta");
    await page.click(".ask-overlay [data-r='ok']");
    await page.waitForFunction(() => [...document.querySelectorAll("#tab-bar .tab-label")].some((l) => l.textContent === "Sign in: delta"), null, { timeout: 10000 });
    if (await page.isVisible("#settings-overlay.visible")) await page.click("#settings-close");
    const signInSid = (await sessions()).find((s) => s.name === "Sign in: delta").id;
    const signInRec = await waitUntil(() => setupRecs()[setupsBefore], "the sign-in to start");
    await sleep(2000);   // the layout is saved a second after the last change
    const labelsBefore = (await page.$$eval("#tab-bar .tab-label", (els) => els.map((e) => e.textContent))).filter((l) => l !== "Sign in: delta");
    const saved = (await call("GET", "/api/workspace-layout")).layout;
    const leaves = (node) => (!node ? [] : node.type === "leaf" ? [node.sessionId] : (node.children || []).flatMap(leaves));
    ok(Array.isArray(saved) && saved.length === labelsBefore.length && !saved.some((w) => leaves(w.rootNode).includes(signInSid)),
      "the saved layout leaves the sign-in tab out (" + saved.length + " tabs saved, " + labelsBefore.length + " open besides the sign-in)");
    // What should come back: the tabs that still have a session (one whose session was closed by the API goes).
    const alive = new Set((await sessions()).filter((s) => !s.ephemeral).map((s) => s.id));
    const expected = saved.filter((w) => leaves(w.rootNode).some((id) => alive.has(id))).map((w) => w.name);
    // As an older agenv saved it: the sign-in tab in it, and a pane of a session that no longer exists.
    const firstTab = saved.findIndex((w) => w.rootNode && leaves(w.rootNode).every((id) => alive.has(id)));
    const firstPanes = leaves(saved[firstTab].rootNode).length;
    const old = saved.map((w) => ({ ...w, isActive: false }));
    old[firstTab] = { ...old[firstTab], isActive: true, rootNode: { type: "split", direction: "h", ratio: 0.5, children: [saved[firstTab].rootNode, { type: "leaf", sessionId: 99999 }] } };
    old.push({ name: "Sign in: delta", rootNode: { type: "leaf", sessionId: signInSid }, activePaneId: null, isActive: false });
    await call("POST", "/api/workspace-layout", { layout: old });
    const exited = new Promise((r) => srv.once("exit", r));
    srv.kill();   // no clean shutdown: the sign-in's folder is left behind, as after a crash
    await exited;
    ok(fs.existsSync(signInRec.configDir), "the killed agenv left its sign-in folder behind");
    await startSrv();
    await page.goto(`http://127.0.0.1:${port}/?token=T`);
    await page.waitForSelector("#tab-bar .tab", { timeout: 10000 }).catch(() => {});
    const labelsAfter = await page.$$eval("#tab-bar .tab-label", (els) => els.map((e) => e.textContent));
    ok(JSON.stringify(labelsAfter) === JSON.stringify(expected) && !labelsAfter.includes("Sign in: delta") && !(await page.isVisible("#dashboard")),
      "after a restart during a sign-in the tabs come back without the sign-in tab (" + labelsAfter.join(" | ") + ")");
    await page.waitForSelector("#workspace-area .pane-leaf", { timeout: 8000 });
    const panesAfter = await page.locator("#workspace-area .pane-leaf").count();
    ok(panesAfter === firstPanes, `a pane of a session that is gone is dropped, the rest of its tab stays (${panesAfter} of ${firstPanes})`);
    const folderGone = await waitUntil(() => !fs.existsSync(signInRec.configDir), "the leftover sign-in folder to go", 10000).catch(() => false);
    ok(folderGone, "the restarted agenv removed the sign-in folder the killed one left behind");
  } catch (e) { console.log("FAIL " + e.message); process.exitCode = 1; }
  finally {
    ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
    await browser.close(); srv.kill();
    // Only the fake claudes this test started (a killed agenv may leave its terminals' processes behind).
    for (const r of records()) { try { process.kill(r.pid); } catch {} }
    for (const d of [bin, recDir]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  }
})();
