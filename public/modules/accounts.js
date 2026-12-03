// accounts.js — Claude accounts: other Claude subscriptions a terminal can run on.
// Picking one for a new terminal, the small badge that shows it on tabs and cards, and the list in Settings.
// Tokens never reach the browser; the server keeps them and gives each terminal its account's token at start.

import { api, esc, askText } from "./util.js";

const SIGN_IN_NOTE = "Sign in with the other company's claude.ai login — copy the link into a browser profile or private window signed in to that account";

let accounts = [];          // [{ id, name, created, tokenHint, inUse }]
let loaded = null;          // the first refresh, so pick() never answers before the list is known
let loadedOnce = false;     // badge() tells "not known yet" from "removed" only after the list came
let _toast = null;          // (message, type) => {}
let _openSessionTab = null; // (session) => Promise
let _closeSessionTabs = null; // (sessionId) => {}
let _onChange = null;       // () => {}  the list changed (redraw badges)
let settingsEl = null;
let busy = false;
/** Sign-ins started from this page: session id -> account name. */
const signIns = new Map();

export function init(o) {
  _toast = o.showToast || null;
  _openSessionTab = o.openSessionTab || null;
  _closeSessionTabs = o.closeSessionTabs || null;
  _onChange = o.onChange || null;
  loaded = refresh();
}

const toast = (m, type) => { if (_toast) _toast(m, type || "info"); };

async function request(path, opts) {
  let resp;
  try { resp = await fetch(api(path), opts); } catch (e) { throw new Error("Network error: " + e.message); }
  let data = null;
  try { data = await resp.json(); } catch {}
  if (!resp.ok) throw new Error((data && data.error) || "Request failed (" + resp.status + ")");
  return data;
}
const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export async function refresh() {
  try { accounts = (await request("/api/claude-accounts")) || []; } catch { return; }
  loadedOnce = true;
  if (settingsEl) renderSettings(settingsEl);
  if (_onChange) _onChange();
}

export function list() { return accounts.slice(); }

/** `id` when that account exists, otherwise null (the user's own login): for passing an inherited account on. */
export async function existing(id) {
  if (!id) return null;
  if (loaded) await loaded;
  return accounts.some((a) => a.id === id) ? id : null;
}

/**
 * After a session was made to continue something (a closed tab, a conversation): if it was on an account that has been
 * removed since, it runs on the user's own login, and a toast says so. `accountIds`: the ids it was or is on.
 */
export async function warnIfRemoved(label, ...accountIds) {
  if (loaded) await loaded;
  if (!loadedOnce) return;
  if (!accountIds.some((id) => id && !accounts.some((a) => a.id === id))) return;
  toast((label || "This session") + " ran on a Claude account that was removed; this terminal uses your default login", "info");
}

/** Name of an account: "" for the user's own login (null), "removed account" for an id that is no longer there. */
export function nameOf(id) {
  if (!id) return "";
  const a = accounts.find((x) => x.id === id);
  return a ? a.name : "removed account";
}

function colorOf(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360}, 55%, 42%)`;
}

/** HTML for the small badge of an account ("" for the user's own login). */
export function badge(accountId) {
  if (!accountId) return "";
  const a = accounts.find((x) => x.id === accountId);
  if (!a && !loadedOnce) return "";   // not known yet: drawn again once the list arrives
  const name = a ? a.name : "removed account";
  const tip = a
    ? `Runs on the ${name} Claude subscription. Don't run /login in this tab — it would change your main login.`
    : "Its Claude account was removed: it runs on your own Claude login from its next start.";
  const style = a ? ` style="--ac:${colorOf(a.id)}"` : "";
  return `<span class="acct-badge${a ? "" : " removed"}"${style} title="${esc(tip)}">${esc(name)}</span>`;
}

/** Badge for a peer that only carries the account's name (Messages). */
export function badgeNamed(name) {
  if (!name) return "";
  const a = accounts.find((x) => x.name === name);
  return a ? badge(a.id) : `<span class="acct-badge" title="Runs on the ${esc(name)} Claude subscription">${esc(name)}</span>`;
}

// ---------------------------------------------------------------------------
// The picker
// ---------------------------------------------------------------------------

let openPick = null;

/**
 * Ask which account a new terminal runs on. Resolves null (the user's own login) at once, with no UI, when there are
 * no accounts; otherwise shows a small menu with Default first and preselected. Esc or a click elsewhere: undefined.
 */
export async function pick(anchorEl) {
  if (loaded) await loaded;
  if (accounts.length === 0) return null;
  if (openPick) openPick(undefined);
  return new Promise((resolve) => {
    const menu = document.createElement("div");
    menu.className = "acct-pick";
    menu.setAttribute("role", "menu");
    const items = [{ id: "", label: "Default (your Claude login)" }].concat(accounts.map((a) => ({ id: a.id, label: a.name })));
    menu.innerHTML = `<div class="acct-pick-title">Claude account for this terminal</div>` + items.map((it, i) =>
      `<div class="acct-pick-item${i === 0 ? " selected" : ""}" role="menuitem" data-id="${esc(it.id)}">` +
      (it.id ? badge(it.id) : `<span class="acct-pick-default">${esc(it.label)}</span>`) + `</div>`).join("");
    document.body.appendChild(menu);
    const r = anchorEl && anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : null;
    const w = menu.offsetWidth, h = menu.offsetHeight;
    const left = r ? Math.min(Math.max(4, r.left), window.innerWidth - w - 4) : (window.innerWidth - w) / 2;
    const top = r ? Math.min(r.bottom + 4, window.innerHeight - h - 4) : Math.max(40, window.innerHeight / 4);
    menu.style.left = left + "px";
    menu.style.top = top + "px";

    let sel = 0;
    const els = [...menu.querySelectorAll(".acct-pick-item")];
    const mark = () => els.forEach((el, i) => el.classList.toggle("selected", i === sel));
    const done = (v) => {
      openPick = null;
      menu.remove();
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
      resolve(v);
    };
    const value = (el) => el.dataset.id || null;
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); done(undefined); }
      else if (e.key === "ArrowDown") { e.preventDefault(); sel = (sel + 1) % els.length; mark(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); sel = (sel - 1 + els.length) % els.length; mark(); }
      else if (e.key === "Enter") { e.preventDefault(); done(value(els[sel])); }
    };
    const onDown = (e) => { if (!menu.contains(e.target)) done(undefined); };
    menu.addEventListener("click", (e) => { const el = e.target.closest(".acct-pick-item"); if (el) done(value(el)); });
    menu.addEventListener("mousemove", (e) => { const el = e.target.closest(".acct-pick-item"); if (el) { sel = els.indexOf(el); mark(); } });
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    openPick = done;
  });
}

// ---------------------------------------------------------------------------
// Sign-in tabs
// ---------------------------------------------------------------------------

export function isSignIn(sessionId) { return signIns.has(sessionId); }

/** A sign-in tab was closed by the user: the sign-in is abandoned. */
export function forgetSignIn(sessionId) { signIns.delete(sessionId); }

/** Close the tabs of sign-ins that ended (the server deletes the session once it has read the token). */
export async function checkSignIns() {
  if (signIns.size === 0) return;
  let live;
  try { live = new Set(((await request("/api/sessions")) || []).map((s) => s.id)); } catch { return; }
  const ended = [...signIns].filter(([sid]) => !live.has(sid));
  if (ended.length === 0) return;
  for (const [sid] of ended) {
    signIns.delete(sid);
    if (_closeSessionTabs) _closeSessionTabs(sid);
  }
  // The account list may not have caught up yet (the tab's exit can come before the "accounts updated" event).
  await refresh();
  for (const [, name] of ended) {
    if (accounts.some((a) => a.name.toLowerCase() === name.toLowerCase())) toast("Account " + name + " added", "success");
  }
}

/** A WebSocket event from the server. */
export function handleEvent(name) {
  if (name === "claude-accounts-updated") refresh().then(checkSignIns);
}

async function startSignIn() {
  const name = await askText("Name for the new Claude account", "", { okLabel: "Sign in", placeholder: "e.g. acme", hint: SIGN_IN_NOTE });
  if (!name || !name.trim() || busy) return;
  busy = true;
  try {
    const r = await request("/api/claude-accounts/sign-in", json("POST", { name: name.trim() }));
    signIns.set(r.sessionId, name.trim());
    if (_openSessionTab) await _openSessionTab({ id: r.sessionId, name: "Sign in: " + name.trim(), ephemeral: true, claudeAccountId: null });
    // The token may have been read already, before the tab was there to close.
    await refresh();
    await checkSignIns();
  } catch (e) {
    toast(e.message, "error");
  } finally { busy = false; }
}

async function pasteToken() {
  const name = await askText("Name for the Claude account", "", { okLabel: "Next", placeholder: "e.g. acme" });
  if (!name || !name.trim()) return;
  const token = await askText("Token for " + name.trim(), "", {
    okLabel: "Save", placeholder: "sk-ant-oat01-…",
    hint: "Made with `claude setup-token` in any terminal, signed in to that subscription.",
  });
  if (!token || !token.trim() || busy) return;
  busy = true;
  try {
    await request("/api/claude-accounts", json("POST", { name: name.trim(), token: token.trim() }));
    toast("Account " + name.trim() + " added", "success");
    await refresh();
  } catch (e) { toast(e.message, "error"); } finally { busy = false; }
}

async function rowAction(act, a) {
  if (busy) return;
  let body = null;
  if (act === "rename") {
    const name = await askText("Rename the Claude account", a.name, { okLabel: "Rename" });
    if (!name || !name.trim() || name.trim() === a.name) return;
    body = { name: name.trim() };
  } else if (act === "token") {
    const token = await askText("New token for " + a.name, "", {
      okLabel: "Save", placeholder: "sk-ant-oat01-…",
      hint: "Run `claude setup-token` signed in to that subscription. Running terminals keep the old token until they restart.",
    });
    if (!token || !token.trim()) return;
    body = { token: token.trim() };
  } else if (act === "remove") {
    if (!confirm(`Remove the Claude account "${a.name}"? Closed and sleeping tabs that used it start on your own Claude login.`)) return;
  } else return;
  busy = true;
  try {
    if (act === "remove") await request("/api/claude-accounts/" + encodeURIComponent(a.id), { method: "DELETE" });
    else await request("/api/claude-accounts/" + encodeURIComponent(a.id), json("PUT", body));
    await refresh();
  } catch (e) { toast(e.message, "error"); } finally { busy = false; }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export function renderSettings(el) {
  if (!el) return;
  if (settingsEl !== el) {
    settingsEl = el;
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]");
      if (!b) return;
      if (b.dataset.act === "add") startSignIn();
      else if (b.dataset.act === "paste") pasteToken();
      else {
        const a = accounts.find((x) => x.id === b.closest(".acct-row")?.dataset.id);
        if (a) rowAction(b.dataset.act, a);
      }
    });
  }
  const rows = accounts.map((a) => `
    <div class="acct-row" data-id="${esc(a.id)}">
      <div class="acct-row-main">${badge(a.id)}<span class="acct-hint" title="The end of its token">…${esc(a.tokenHint || "")}</span>
        <span class="acct-use">${a.inUse ? "in use by " + a.inUse : "not in use"}</span></div>
      <div class="acct-row-actions">
        <button class="acct-btn" data-act="rename">Rename</button>
        <button class="acct-btn" data-act="token">Replace token</button>
        <button class="acct-btn danger" data-act="remove">Remove</button>
      </div>
    </div>`).join("");
  el.innerHTML = `
    <div class="acct-intro">Terminals can run Claude Code on another Claude subscription. Pick the account when you open a terminal.</div>
    ${rows || '<div class="acct-empty">No accounts: every terminal uses your own Claude login.</div>'}
    <div class="acct-add">
      <button class="acct-btn primary" data-act="add" title="${esc(SIGN_IN_NOTE)}">Add (sign in)</button>
      <button class="acct-btn" data-act="paste">Paste a token</button>
    </div>`;
}
