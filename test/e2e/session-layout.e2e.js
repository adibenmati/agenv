// Usage: node session-layout.e2e.js <repoDir> — put open sessions on one screen by drag and drop, see the tab of a session
// that is already open highlighted when you open it again, and scroll the tab bar with ‹ › when the tabs don't fit.
const { chromium } = require("playwright-core");
const { spawn } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path"), net = require("net"), http = require("http");
const { repoDir, chromePath, shot } = require("./lib");
const repo = repoDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const N = 9; // sessions, each in its own tab: more than fit in the bar

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-layout-e2e-"));
  const port = await freePort();
  const srv = spawn(process.execPath, [path.join(repo, "server.js"), "--port", port, "--host", "127.0.0.1", "--token", "T", "--no-qr"],
    { env: { ...process.env, AGENV_HOME: home, HOME: home, USERPROFILE: home }, stdio: "ignore", windowsHide: true });
  const call = (method, p, body) => new Promise((res, rej) => {
    const req = http.request({ host: "127.0.0.1", port, path: p + "?token=T", method, headers: { "Content-Type": "application/json" } }, (r) => {
      let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { try { res(JSON.parse(b)); } catch { res(b); } });
    });
    req.on("error", rej); if (body) req.write(JSON.stringify(body)); req.end();
  });
  for (let i = 0; i < 100; i++) { try { await call("GET", "/api/sessions"); break; } catch { await sleep(200); } }
  for (let i = (await call("GET", "/api/sessions")).length; i < N; i++) await call("POST", "/api/sessions", {});
  const all = (await call("GET", "/api/sessions")).sort((a, b) => a.id - b.id);
  const nameOf = (s) => s.name || "Session " + s.id;

  const browser = await chromium.launch({ executablePath: chromePath() });
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
  const card = (s) => page.locator(`#sessions-panel .sp-session[data-sid="${s.id}"]`).first();
  const tabCount = () => page.locator("#tab-bar .tab").count();
  const panes = () => page.$$eval("#workspace-area .pane-leaf", (els) => els.map((e) => {
    const r = e.getBoundingClientRect();
    return { sid: Number(e.dataset.sessionId), x: r.left, y: r.top, active: e.classList.contains("active"), flash: e.classList.contains("pane-flash") };
  }));
  const activeTab = () => page.$eval("#tab-bar .tab.active", (t) => {
    const bar = t.parentElement.getBoundingClientRect(), r = t.getBoundingClientRect();
    return { label: t.querySelector(".tab-label").textContent, visible: r.left >= bar.left - 1 && r.right <= bar.right + 1, flash: t.classList.contains("tab-flash") };
  });
  const paneOf = (s) => page.locator(`#workspace-area .pane-leaf[data-session-id="${s.id}"]`);
  const paneText = (s) => paneOf(s).locator(".xterm-rows").textContent().catch(() => "");
  const typeIn = async (s, text) => { await paneOf(s).locator(".xterm").click(); await page.keyboard.type(text); await page.keyboard.press("Enter"); };
  const shown = (s, re) => page.waitForFunction(([id, src]) => new RegExp(src).test(document.querySelector(`#workspace-area .pane-leaf[data-session-id="${id}"] .xterm-rows`)?.textContent || ""), [s.id, re], { timeout: 8000 });
  // The open tab right after a highlight: wait until it is in view and flashing.
  const flashedTab = () => page.waitForFunction(() => {
    const t = document.querySelector("#tab-bar .tab.active"); if (!t) return false;
    const bar = t.parentElement.getBoundingClientRect(), r = t.getBoundingClientRect();
    return t.classList.contains("tab-flash") && r.left >= bar.left - 1 && r.right <= bar.right + 1;
  }, null, { timeout: 1200 }).then(() => true, () => false);
  const dropOnPane = async (source, side, sourcePosition) => {
    const pane = page.locator("#workspace-area .pane-leaf").first();
    const b = await pane.boundingBox();
    const pos = { right: { x: b.width - 15, y: b.height / 2 }, bottom: { x: b.width / 2, y: b.height - 15 } }[side];
    await source.dragTo(pane, { targetPosition: pos, ...(sourcePosition ? { sourcePosition } : {}) });
  };

  try {
    await page.goto(`http://127.0.0.1:${port}/?token=T`);
    await page.click(`text=${nameOf(all[0])}`);
    await page.waitForSelector("#workspace-area .xterm");
    await page.click("#activity-bar .ab-btn[data-panel='sessions-panel']");
    await page.waitForSelector("#sessions-panel .sp-session[data-sid]");
    for (const s of all.slice(1)) await card(s).click();
    await page.waitForFunction((n) => document.querySelectorAll("#tab-bar .tab").length === n, N);
    ok(true, `${N} sessions open, one tab each`);

    // --- ‹ › when the tabs don't fit ---
    ok(await page.isVisible("#tab-scroll-left") && await page.isVisible("#tab-scroll-right"), "the tab bar shows ‹ › when the tabs don't fit");
    ok((await activeTab()).visible, "the open tab is scrolled into view");
    const leftCount = await page.textContent("#tab-scroll-left .tsc-n");
    ok(Number(leftCount) > 0, `‹ says how many tabs are hidden on the left (${leftCount})`);
    for (let i = 0; i < 12 && !(await page.isDisabled("#tab-scroll-left")); i++) { await page.click("#tab-scroll-left"); await sleep(400); }
    ok(await page.$eval("#tab-bar", (b) => b.scrollLeft) === 0, "‹ scrolls back to the first tab, then is disabled");
    const before = await page.$eval("#tab-bar", (b) => b.scrollLeft);
    await page.click("#tab-scroll-right"); await sleep(500);
    ok(await page.$eval("#tab-bar", (b) => b.scrollLeft) > before, "› scrolls right");
    await page.click("#tab-scroll-left"); await sleep(500);

    // --- opening a session that is already open: its tab is shown and highlighted ---
    const last = all[N - 1];
    await card(last).click();
    const flashed = await flashedTab();
    let t = await activeTab();
    ok(t.label === nameOf(last) && flashed, `opening an open session goes to its tab, scrolled into view and highlighted (${t.label})`);
    ok(await tabCount() === N, "and does not open a second tab");

    // --- drag a session from the sidebar onto a pane: split screen ---
    await typeIn(last, "echo marker-last");
    await shown(last, "marker-last");
    const s1 = all[0];
    await dropOnPane(card(s1), "right");
    await page.waitForFunction(() => document.querySelectorAll("#workspace-area .pane-leaf").length === 2, null, { timeout: 5000 });
    let p = await panes();
    const right = p.find((x) => x.sid === s1.id), left = p.find((x) => x.sid === last.id);
    ok(right && left && right.x > left.x, "dropping a session on the right edge of a pane splits it, the session on the right");
    ok(await tabCount() === N - 1, "the session moved: its own tab is gone");
    ok(/marker-last/.test(await paneText(last)), "the pane that was split keeps its screen");
    await typeIn(s1, "echo moved-ok");
    await shown(s1, "moved-ok");
    ok(true, "the moved session still runs");
    await page.screenshot({ path: shot("layout-split.png") });

    // --- drag a pane's header to the tab bar: it gets its own tab again ---
    const header = paneOf(s1).locator(".pane-header");
    const firstTab = page.locator("#tab-bar .tab").first();
    await header.dragTo(firstTab, { targetPosition: { x: 4, y: 10 }, sourcePosition: { x: 40, y: 8 } });
    await page.waitForFunction((n) => document.querySelectorAll("#tab-bar .tab").length === n, N, { timeout: 5000 });
    ok((await page.textContent("#tab-bar .tab:first-child .tab-label")) === nameOf(s1), "a pane dragged to the start of the tab bar becomes the first tab");
    ok((await activeTab()).label === nameOf(s1) && (await panes()).length === 1, "and is shown on its own");
    ok(/moved-ok/.test(await paneText(s1)), "with its screen intact");

    // --- drag a whole tab onto a pane, below it ---
    await page.click(`#tab-bar .tab:has(.tab-label:text-is("${nameOf(last)}"))`);
    const s2 = all[1];
    const tab2 = page.locator(`#tab-bar .tab:has(.tab-label:text-is("${nameOf(s2)}"))`);
    await tab2.scrollIntoViewIfNeeded();
    await dropOnPane(tab2, "bottom");
    await page.waitForFunction(() => document.querySelectorAll("#workspace-area .pane-leaf").length === 2, null, { timeout: 5000 });
    p = await panes();
    const top = p.find((x) => x.sid === last.id), below = p.find((x) => x.sid === s2.id);
    ok(top && below && below.y > top.y, "a tab dropped on the bottom edge of a pane joins this screen, underneath");
    ok(await tabCount() === N - 1, "and its tab is gone");

    // --- opening a session that is in a split: its tab and its pane are highlighted ---
    await page.click(`#tab-bar .tab:has(.tab-label:text-is("${nameOf(s1)}"))`);
    await card(s2).click();
    await sleep(150);
    t = await activeTab();
    p = await panes();
    const act = p.find((x) => x.active);
    ok(t.label === nameOf(last) && t.flash, "opening a session in a split goes to that tab");
    ok(act && act.sid === s2.id && act.flash, "and focuses and highlights its pane");
    await page.screenshot({ path: shot("layout-reveal.png") });

    // --- reorder tabs by dragging ---
    await page.evaluate(() => { document.getElementById("tab-bar").scrollLeft = 0; });
    await sleep(200);
    const third = await page.textContent("#tab-bar .tab:nth-child(3) .tab-label");
    await page.locator("#tab-bar .tab").nth(2).dragTo(page.locator("#tab-bar .tab").first(), { targetPosition: { x: 4, y: 10 } });
    await sleep(200);
    const firstNow = await page.textContent("#tab-bar .tab:first-child .tab-label");
    ok(firstNow === third, `dragging a tab onto the start of the bar moves it first (${firstNow})`);
  } catch (e) { console.log("FAIL " + e.message); process.exitCode = 1; }
  finally { ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : "")); await browser.close(); srv.kill(); }
})();
