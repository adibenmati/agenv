// Usage: node rtl.e2e.js <repoDir> — Hebrew typed into a terminal reads right to left (xterm draws it mirrored on its own).
const { chromium } = require("playwright-core");
const { spawn } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path"), net = require("net"), http = require("http");
const { repoDir, chromePath } = require("./lib");
const repo = repoDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-rtl-e2e-"));
  const port = await freePort();
  const srv = spawn(process.execPath, [path.join(repo, "server.js"), "--port", port, "--host", "127.0.0.1", "--token", "T", "--no-qr"],
    { env: { ...process.env, AGENV_HOME: home, HOME: home, USERPROFILE: home }, stdio: "ignore", windowsHide: true });
  const up = () => new Promise((res, rej) => http.get({ host: "127.0.0.1", port, path: "/api/sessions?token=T" }, (r) => { r.resume(); r.on("end", res); }).on("error", rej));
  for (let i = 0; i < 100; i++) { try { await up(); break; } catch { await sleep(200); } }
  const browser = await chromium.launch({ executablePath: chromePath() });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
  const rows = () => page.evaluate(() => [...document.querySelectorAll("#workspace-area .xterm-rows > div")].map((r) => r.textContent.replace(/\u00a0/g, " ")));
  // The rows as they look: characters sorted by where they are drawn. (textContent misses what the browser reorders.)
  const drawnRows = () => page.evaluate(() => [...document.querySelectorAll("#workspace-area .xterm-rows > div")].map((row) => {
    const got = [];
    const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode()); ) for (let i = 0; i < n.length; i++) {
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 1);
      got.push([r.getBoundingClientRect().left, n.data[i]]);
    }
    return got.sort((a, b) => a[0] - b[0]).map((x) => x[1]).join("").replace(/\u00a0/g, " ");
  }));
  try {
    await page.goto(`http://127.0.0.1:${port}/?token=T`);
    // A terminal font whose Hebrew letters are exactly one cell wide, as in Cascadia Code: xterm then draws a whole
    // Hebrew run as one element, which the browser must not reorder.
    await page.addStyleTag({ content: "@font-face{font-family:'Cascadia Code';src:local('Courier New'),local('Liberation Mono')}" });
    await page.evaluate(() => document.fonts.load("14px 'Cascadia Code'", "שלום abc"));
    await page.click("text=Session 0");
    await page.waitForSelector("#workspace-area .xterm");
    await sleep(1500);
    await page.keyboard.type("echo שלום עולם hello 123");
    await sleep(500);
    ok((await rows()).some((r) => r.includes("echo םלוע םולש hello 123")), "Hebrew being typed reads right to left");
    await page.keyboard.press("Enter");
    await sleep(1200);
    ok((await rows()).some((r) => r.startsWith("םלוע םולש hello 123")), "and so does Hebrew the terminal prints");
    ok((await drawnRows()).some((r) => r.startsWith("םלוע םולש hello 123")), "and it is drawn that way on screen");
    await page.keyboard.type("echo שלום");
    await sleep(600);
    const around = await page.evaluate(() => {
      const c = document.querySelector("#workspace-area .xterm-rows .xterm-cursor");
      if (!c) return null;
      const cells = [...c.parentElement.children];
      const i = cells.indexOf(c);
      return { before: cells.slice(0, i).map((e) => e.textContent).join("").replace(/ /g, " "), after: cells.slice(i + 1).map((e) => e.textContent).join("") };
    });
    ok(around && around.before.endsWith("echo ") && around.after.startsWith("םולש"), "while typing Hebrew the cursor sits at its left edge, where the next letter goes" + (around ? " (" + JSON.stringify(around.before.slice(-8)) + " | " + JSON.stringify(around.after.slice(0, 6)) + ")" : ""));
    const cursorRows = await page.evaluate(() => document.querySelectorAll("#workspace-area .xterm-rows .xterm-cursor").length);
    ok(cursorRows === 1, "the cursor is still drawn");
    // Claude Code writes Hebrew already reversed for terminals without bidi; once the session runs it, rows are left as they are.
    await page.keyboard.press("Control+c");
    await page.keyboard.type("echo Welcome to Claude Code");
    await page.keyboard.press("Enter");
    await sleep(2500);
    await page.keyboard.type("echo ידבע");
    await page.keyboard.press("Enter");
    await sleep(1200);
    ok((await rows()).some((r) => r.startsWith("ידבע")), "in a Claude Code session the text is shown as Claude wrote it");
    const merged = await page.evaluate(() => [...document.querySelectorAll("#workspace-area .xterm-rows span")].some((e) => e.textContent.includes("ידבע")));
    ok(merged, "the font makes xterm draw the Hebrew as one element");
    ok((await drawnRows()).some((r) => r.startsWith("ידבע")), "and the browser does not flip it");
    // The RTL button: the same row from the right edge, remembered over a reload, and back to normal when switched off.
    const forced = () => page.evaluate(() => {
      const row = [...document.querySelectorAll("#workspace-area .xterm-rows > div")].find((r) => r.textContent.startsWith("ידבע") || r.classList.contains("row-rtl") && r.textContent.trim() === "ידבע");
      const b = document.querySelector("#workspace-area .ph-rtl");
      if (!row || !b) return null;
      const box = row.getBoundingClientRect(), last = row.lastElementChild.getBoundingClientRect();
      return { right: Math.abs(box.right - last.right) < 2, on: b.classList.contains("on") && b.getAttribute("aria-pressed") === "true" };
    });
    const same = (a, right, on) => !!a && a.right === right && a.on === on;
    let st = await forced();
    ok(same(st, false, false), "RTL is off to begin with " + JSON.stringify(st));
    await page.click("#workspace-area .ph-rtl");
    await sleep(400);
    st = await forced();
    ok(same(st, true, true), "the RTL button moves Hebrew lines to the right edge " + JSON.stringify(st));
    ok((await drawnRows()).some((r) => r.trim() === "ידבע"), "with the letters in the same order");
    ok((await page.evaluate(() => [...document.querySelectorAll("#workspace-area .xterm-rows > div")].filter((r) => /Welcome to Claude Code/.test(r.textContent)).every((r) => !r.classList.contains("row-rtl")))), "English lines stay on the left");
    await page.reload();
    await page.waitForSelector("#workspace-area .xterm");
    await sleep(2000);
    st = await forced();
    ok(same(st, true, true), "it is still on after a reload " + JSON.stringify(st));
    await page.click("#workspace-area .ph-rtl");
    await sleep(400);
    st = await forced();
    ok(same(st, false, false), "and pressing it again switches it off " + JSON.stringify(st));
    const dir = await page.evaluate(() => { const t = document.createElement("textarea"); document.body.appendChild(t); const v = getComputedStyle(t).unicodeBidi; t.remove(); return v; });
    ok(dir === "plaintext", "text boxes take their direction from what is typed");
  } catch (e) { console.log("FAIL " + e.message); process.exitCode = 1; }
  finally { ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join(" | ") : "")); await browser.close(); srv.kill(); }
})();
