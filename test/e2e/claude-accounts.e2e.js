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
  const srv = spawn(process.execPath, [path.join(repo, "server.js"), "--port", port, "--host", "127.0.0.1", "--token", "T", "--no-qr"],
    { env, stdio: "ignore", windowsHide: true });
  const call = (method, p, body) => new Promise((res, rej) => {
    const req = http.request({ host: "127.0.0.1", port, path: p + "?token=T", method, headers: { "Content-Type": "application/json" } }, (r) => {
      let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { try { res(JSON.parse(b)); } catch { res(b); } });
    });
    req.on("error", rej); if (body) req.write(JSON.stringify(body)); req.end();
  });
  for (let i = 0; i < 100; i++) { try { await call("GET", "/api/sessions"); break; } catch { await sleep(200); } }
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
  } catch (e) { console.log("FAIL " + e.message); process.exitCode = 1; }
  finally {
    ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : ""));
    await browser.close(); srv.kill();
    try { fs.rmSync(bin, { recursive: true, force: true }); } catch {}
  }
})();
