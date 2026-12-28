// tabs.js — workspace/tab management
//
// Each tab is a Workspace with its own split-pane tree.

import { uid, tIcon, fname, esc, api } from "./util.js";
import { groupColorOfSession } from "./sessions.js";
import * as accounts from "./accounts.js";
import { makeLeaf, allLeaves, firstLeaf, leafCount, renderTree, splitNode, closeNode, initDividerResize, findNeighborPane, findLeafByPane, insertBeside, nearestSide } from "./layout.js";
import { createTerminal, destroyTerminal, focusTerminal, fitTerminal, fitAllTerminals, detachTerminal, reattachTerminal, getTerminal, isRtl } from "./terminal.js";

// Simple error display
function showError(msg) {
  const tc = document.getElementById("toast-container");
  if (!tc) { alert(msg); return; }
  const t = document.createElement("div");
  t.className = "toast toast-error";
  t.innerHTML = `<div class="toast-body"><span class="toast-msg">${msg}</span></div>`;
  t.addEventListener("click", () => t.remove());
  tc.appendChild(t);
  setTimeout(() => { if (t.parentNode) t.remove(); }, 5000);
}

// State
const workspaces = [];
let activeWsId = null;
let activePaneId = null;

// DOM references (set via init)
let tabBarEl = null;
let workspaceAreaEl = null;
let termHolderEl = null;
let statusBarUpdater = null;

/** Panes one tab can hold. */
export const MAX_PANES = 6;

let scrollLeftBtn = null;
let scrollRightBtn = null;

export function init(els) {
  tabBarEl = els.tabBar;
  workspaceAreaEl = els.workspaceArea;
  termHolderEl = els.termHolder;
  statusBarUpdater = els.onStatusUpdate || null;
  scrollLeftBtn = els.scrollLeft || null;
  scrollRightBtn = els.scrollRight || null;

  initDividerResize(workspaceAreaEl, () => {
    const ws = getActiveWorkspace();
    return ws ? ws.rootNode : null;
  }, () => {
    requestAnimationFrame(() => fitAllTerminals());
  });
  initTabScroll();
  initTabDrag();
  initPaneDrag();
}

// ---------------------------------------------------------------------------
// Workspace layout persistence
// ---------------------------------------------------------------------------

function serializeLayout() {
  // A Claude sign-in tab is temporary: its session never outlives agenv, so it is not part of the saved layout.
  return workspaces.filter(ws => !(ws.rootNode && allLeaves(ws.rootNode).some(l => isSignInSession(l.sessionId)))).map(ws => {
    if (ws.type === "editor") {
      return { type: "editor", name: ws.name, filePath: ws.filePath, isActive: ws.id === activeWsId };
    }
    return {
      name: ws.name,
      rootNode: serializeNode(ws.rootNode),
      activePaneId: ws.activePaneId,
      isActive: ws.id === activeWsId,
    };
  });
}

function serializeNode(node) {
  if (!node) return null;
  if (node.type === "leaf") {
    return { type: "leaf", sessionId: node.sessionId };
  }
  return {
    type: "split", direction: node.direction, ratio: node.ratio,
    children: node.children.map(c => serializeNode(c)),
  };
}

let _saveTimer = null;
function scheduleSaveLayout() {
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    const layout = serializeLayout();
    fetch(api("/api/workspace-layout"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ layout }),
    }).catch(() => {});
  }, 1000);
}

/**
 * Restore workspace layout from server-provided data. With `sessionExists`, panes of sessions that are gone are left
 * out (a split with one pane left becomes that pane; a tab with none is dropped) instead of giving up on the layout.
 * Returns true if layout was restored, false if nothing to restore.
 */
export async function restoreLayout(layout, sessionExists) {
  if (!layout || !Array.isArray(layout) || layout.length === 0) return false;
  if (sessionExists) layout = layout.map(ws => (ws && ws.rootNode ? { ...ws, rootNode: pruneSavedNode(ws.rootNode, sessionExists) } : ws));

  let activeIndex = 0;
  for (let i = 0; i < layout.length; i++) {
    const saved = layout[i];

    // Restore editor workspaces
    if (saved.type === "editor" && saved.filePath) {
      const ws = {
        id: uid("ws"),
        name: saved.name || saved.filePath.split("/").pop() || "file",
        type: "editor",
        filePath: saved.filePath,
        rootNode: null,
        activePaneId: null,
      };
      editorStates.set(ws.id, { filePath: saved.filePath, content: null, editContent: null, dirty: false, view: "code", diff: null, size: 0 });
      workspaces.push(ws);
      if (saved.isActive) activeIndex = workspaces.length - 1;
      continue;
    }

    if (!saved.rootNode) continue;

    const panes = collectSessionIds(saved.rootNode);
    if (panes.length === 0) continue;

    const rootNode = rebuildNode(saved.rootNode);
    const first = firstLeaf(rootNode);
    const ws = {
      id: uid("ws"),
      name: saved.name || "Terminal",
      rootNode,
      activePaneId: first ? first.paneId : null,
    };
    workspaces.push(ws);
    if (saved.isActive) activeIndex = workspaces.length - 1;
  }

  if (workspaces.length === 0) return false;

  renderTabBar();
  switchWorkspace(workspaces[activeIndex].id);
  return true;
}

/** A saved layout node without the panes whose session is gone; null when none is left. */
function pruneSavedNode(node, sessionExists) {
  if (!node) return null;
  if (node.type === "leaf") return sessionExists(node.sessionId) ? node : null;
  const children = (node.children || []).map(c => pruneSavedNode(c, sessionExists)).filter(Boolean);
  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  return { ...node, children, ratio: children.length === (node.children || []).length ? node.ratio : undefined };
}

function collectSessionIds(node) {
  if (!node) return [];
  if (node.type === "leaf") return [node.sessionId];
  return (node.children || []).flatMap(c => collectSessionIds(c));
}

function rebuildNode(saved) {
  if (!saved) return null;
  if (saved.type === "leaf") {
    const paneId = uid("pane");
    return makeLeaf(paneId, saved.sessionId);
  }
  return {
    type: "split",
    id: uid("split"),
    direction: saved.direction || "h",
    ratio: saved.ratio || 0.5,
    children: (saved.children || []).map(c => rebuildNode(c)),
  };
}

function getActiveWorkspace() {
  return workspaces.find((w) => w.id === activeWsId) || null;
}

// Session metadata cache: sessionId -> { name, cwd, tool, status, group, note, analytics }
const sessionMeta = new Map();

// Session colors — deterministic HSL per session ID using golden ratio spread
const sessionColors = new Map();

function getSessionColor(sessionId) {
  if (sessionColors.has(sessionId)) return sessionColors.get(sessionId);
  // Use golden ratio to spread hues evenly
  const hue = ((sessionId * 137.508) % 360 + 360) % 360;
  const color = `hsl(${Math.round(hue)}, 65%, 55%)`;
  sessionColors.set(sessionId, color);
  return color;
}

export { getSessionColor };

// ---------------------------------------------------------------------------
// Editor workspace support — open files as tabs like VS Code
// ---------------------------------------------------------------------------

const editorStates = new Map(); // wsId -> { filePath, content, dirty, view, diff, size, editContent }

const _langMap = {
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  ts: "typescript", tsx: "typescript", py: "python", rb: "ruby", go: "go",
  rs: "rust", java: "java", kt: "kotlin", c: "c", h: "c", cpp: "cpp",
  cc: "cpp", cs: "csharp", html: "xml", htm: "xml", xml: "xml", svg: "xml",
  css: "css", scss: "scss", less: "less", json: "json", yaml: "yaml",
  yml: "yaml", toml: "ini", md: "markdown", sh: "bash", bash: "bash",
  zsh: "bash", ps1: "powershell", sql: "sql", dockerfile: "dockerfile",
  makefile: "makefile", php: "php", swift: "swift", lua: "lua", r: "r",
  vue: "xml", svelte: "xml",
};

function _getLang(name) {
  const base = name.toLowerCase();
  if (base === "makefile" || base === "dockerfile") return _langMap[base] || "plaintext";
  const ext = (base.split(".").pop() || "");
  return _langMap[ext] || "plaintext";
}

// Extension colors for editor tab dots
const _extColors = {
  js: "#e8d44d", jsx: "#e8d44d", ts: "#3178c6", tsx: "#3178c6",
  py: "#3572a5", rb: "#cc342d", go: "#00add8", rs: "#dea584",
  java: "#b07219", c: "#555555", cpp: "#f34b7d", cs: "#178600",
  html: "#e34c26", css: "#563d7c", scss: "#c6538c", json: "#e8d44d",
  md: "#083fa1", sh: "#89e051", yaml: "#cb171e", xml: "#0060ac",
  sql: "#e38c00", vue: "#42b883", svelte: "#ff3e00", php: "#4f5d95",
};

function _formatSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}

export function setSessionMeta(id, meta) {
  sessionMeta.set(id, { ...(sessionMeta.get(id) || {}), ...meta });
}

export function getSessionMeta(id) {
  return sessionMeta.get(id) || {};
}

// ---------------------------------------------------------------------------
// Workspace CRUD
// ---------------------------------------------------------------------------

/**
 * Open a tab for `sessionId`, or for a new session when it is null. For a new one, `meta.cwd` is its folder and
 * `meta.claudeAccount` the Claude account to run on (an id; null or absent: the user's own login).
 */
export async function createWorkspace(name, sessionId, meta) {
  if (sessionId == null) {
    let resp;
    const body = { cwd: meta?.cwd };
    if (meta && meta.claudeAccount) body.claudeAccount = meta.claudeAccount;
    try {
      resp = await fetch(api("/api/sessions"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (e) {
      showError("Network error: " + e.message);
      return null;
    }
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ error: "Server error " + resp.status }));
      showError(err.error || "Failed to create session");
      return null;
    }
    const data = await resp.json();
    sessionId = data.id;
    setSessionMeta(sessionId, { name: data.name || "", cwd: data.cwd || "", tool: data.tool || "terminal", status: data.status || "idle", group: data.group || "", claudeAccountId: data.claudeAccountId || null });
  }

  const paneId = uid("pane");
  const ws = {
    id: uid("ws"),
    name: name || "Terminal",
    rootNode: makeLeaf(paneId, sessionId),
    activePaneId: paneId,
  };
  workspaces.push(ws);
  renderTabBar();
  switchWorkspace(ws.id);
  scheduleSaveLayout();
  return ws;
}

export function switchWorkspace(wsId) {
  if (activeWsId === wsId) return;

  if (activeWsId) {
    const old = getActiveWorkspace();
    if (old && old.type !== "editor" && old.rootNode) {
      const leaves = allLeaves(old.rootNode);
      for (const leaf of leaves) {
        detachTerminal(leaf.paneId, termHolderEl);
      }
    }
  }

  activeWsId = wsId;
  const ws = getActiveWorkspace();
  if (!ws) return;

  // Editor workspace — render file content instead of terminal
  if (ws.type === "editor") {
    workspaceAreaEl.innerHTML = "";
    renderFileEditor(ws);
    activePaneId = null;
    renderTabBar();
    updateStatus();
    return;
  }

  const mounts = renderTree(ws.rootNode, workspaceAreaEl);

  for (const leaf of allLeaves(ws.rootNode)) {
    const mount = mounts.get(leaf.paneId);
    if (!mount) continue;

    const existing = getTerminal(leaf.paneId);
    if (existing) {
      reattachTerminal(leaf.paneId, mount.mountEl);
    } else {
      createTerminal(leaf.paneId, leaf.sessionId, mount.mountEl);
    }

    updatePaneHeader(leaf.paneId, mount.headerEl, leaf.sessionId);
  }

  activePaneId = ws.activePaneId || firstLeaf(ws.rootNode)?.paneId;
  updatePaneFocus();
  renderTabBar();

  requestAnimationFrame(() => fitAllTerminals());
  updateStatus();
}

export function switchToTab(index) {
  if (index >= 0 && index < workspaces.length) {
    switchWorkspace(workspaces[index].id);
  }
}

export async function closeWorkspace(wsId) {
  const idx = workspaces.findIndex((w) => w.id === wsId);
  if (idx === -1) return;
  if (workspaces.length <= 1) return;

  const ws = workspaces[idx];

  if (ws.type === "editor") {
    editorStates.delete(ws.id);
  } else {
    // Disconnect terminals but do NOT delete server-side sessions.
    for (const leaf of allLeaves(ws.rootNode)) {
      destroyTerminal(leaf.paneId);
    }
    if (_onTabClosed) _onTabClosed(allLeaves(ws.rootNode).map((l) => l.sessionId));
  }

  workspaces.splice(idx, 1);

  if (activeWsId === wsId) {
    const newIdx = Math.min(idx, workspaces.length - 1);
    activeWsId = null;
    switchWorkspace(workspaces[newIdx].id);
  }
  renderTabBar();
  scheduleSaveLayout();
}

// ---------------------------------------------------------------------------
// Split / close panes
// ---------------------------------------------------------------------------

let splitting = false;

/**
 * Split the active pane with a new terminal. A pane on a Claude account gives the new terminal the same account;
 * otherwise the user picks one (no question when there are no accounts), unless `opts.claudeAccount` says which.
 */
export async function splitActivePane(direction, opts) {
  if (splitting) return;
  const ws = getActiveWorkspace();
  if (!ws || !activePaneId) return;
  if (leafCount(ws.rootNode) >= MAX_PANES) { showError(`A tab holds up to ${MAX_PANES} panes. Open the session in a new tab instead.`); return; }

  const fromPane = activePaneId;
  const currentMeta = getSessionMeta(getTerminal(fromPane)?.sessionId);
  if (currentMeta.ephemeral) { showError(SIGN_IN_ALONE); return; }
  splitting = true;
  let account;
  try {
    // An account removed since: the new pane is on the user's own login (the server would refuse the old id).
    account = currentMeta.claudeAccountId ? await accounts.existing(currentMeta.claudeAccountId)
      : (opts && opts.claudeAccount !== undefined ? opts.claudeAccount : await accounts.pick());
  } finally { splitting = false; }
  if (account === undefined) return;   // the picker was closed
  if (getActiveWorkspace() !== ws || !findLeafByPane(ws.rootNode, fromPane)) return;
  let resp;
  try {
    const body = { cwd: currentMeta?.cwd };
    if (account) body.claudeAccount = account;
    resp = await fetch(api("/api/sessions"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    showError("Network error: " + e.message);
    return;
  }
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ error: "Server error" }));
    showError(err.error || "Failed to create session");
    return;
  }
  const data = await resp.json();
  const newSessionId = data.id;
  setSessionMeta(newSessionId, { name: data.name || "", cwd: data.cwd || "", tool: data.tool || "terminal", status: data.status || "idle", claudeAccountId: data.claudeAccountId || null });

  const newPaneId = uid("pane");
  const newLeaf = splitNode(ws.rootNode, fromPane, direction, newPaneId, newSessionId, (newRoot) => {
    ws.rootNode = newRoot;
  });

  if (!newLeaf) return;

  mountWorkspace(ws);

  activePaneId = newPaneId;
  ws.activePaneId = activePaneId;
  updatePaneFocus();
  requestAnimationFrame(() => fitAllTerminals());
  updateStatus();
  scheduleSaveLayout();
}

export function closeActivePane() {
  const ws = getActiveWorkspace();
  if (!ws || !activePaneId) return;
  if (leafCount(ws.rootNode) <= 1) {
    if (workspaces.length > 1) closeWorkspace(ws.id);
    return;
  }

  const oldPaneId = activePaneId;
  // Use the leaf node's sessionId (source of truth), not the terminal entry's
  const oldLeaf = findLeafByPane(ws.rootNode, oldPaneId);
  const oldSessionId = oldLeaf ? oldLeaf.sessionId : null;

  const newFocusPaneId = closeNode(ws.rootNode, oldPaneId, (newRoot) => {
    ws.rootNode = newRoot;
  });

  destroyTerminal(oldPaneId);
  // Do NOT delete the server-side session — it persists for reconnection.
  // Users delete sessions explicitly from the dashboard.

  mountWorkspace(ws);

  activePaneId = newFocusPaneId;
  ws.activePaneId = activePaneId;
  updatePaneFocus();
  requestAnimationFrame(() => fitAllTerminals());
  updateStatus();
  scheduleSaveLayout();
}

/** Draw a workspace's panes into the workspace area, keeping the terminals that are already running. */
function mountWorkspace(ws) {
  for (const leaf of allLeaves(ws.rootNode)) {
    const t = getTerminal(leaf.paneId);
    if (t && !t.detached) detachTerminal(leaf.paneId, termHolderEl);
  }
  const mounts = renderTree(ws.rootNode, workspaceAreaEl);
  for (const leaf of allLeaves(ws.rootNode)) {
    const mount = mounts.get(leaf.paneId);
    if (!mount) continue;
    if (getTerminal(leaf.paneId)) reattachTerminal(leaf.paneId, mount.mountEl);
    else createTerminal(leaf.paneId, leaf.sessionId, mount.mountEl);
    updatePaneHeader(leaf.paneId, mount.headerEl, leaf.sessionId);
  }
}

// ---------------------------------------------------------------------------
// Moving sessions between panes and tabs (drag and drop)
// ---------------------------------------------------------------------------

/** Where a session is open: { ws, leaf }, or null. */
function locateSession(sessionId) {
  for (const ws of workspaces) {
    if (!ws.rootNode) continue;
    for (const leaf of allLeaves(ws.rootNode)) if (leaf.sessionId === sessionId) return { ws, leaf };
  }
  return null;
}

/**
 * Take a pane out of its workspace without closing its terminal. A workspace left with nothing in it is removed
 * (the caller then draws the tab bar).
 */
function takeLeaf(ws, paneId) {
  if (leafCount(ws.rootNode) <= 1) {
    const i = workspaces.indexOf(ws);
    if (i >= 0) workspaces.splice(i, 1);
    ws.rootNode = null;
    return;
  }
  closeNode(ws.rootNode, paneId, (r) => { ws.rootNode = r; });
  if (!findLeafByPane(ws.rootNode, ws.activePaneId)) ws.activePaneId = firstLeaf(ws.rootNode)?.paneId || null;
}

/**
 * Split the pane `targetPaneId` of the open tab and show `sessionId` on its `side` ("left" | "right" | "top" |
 * "bottom"). A session that is already open elsewhere moves here (its old tab closes if that leaves it empty).
 * Returns true when the layout changed.
 */
export function dropSession(sessionId, targetPaneId, side) {
  const ws = getActiveWorkspace();
  if (!ws || !ws.rootNode) return false;
  const target = findLeafByPane(ws.rootNode, targetPaneId);
  if (!target || target.sessionId === sessionId) return false;
  if (isSignInSession(sessionId) || isSignInSession(target.sessionId)) { showError(SIGN_IN_ALONE); return false; }
  const from = locateSession(sessionId);
  if ((!from || from.ws !== ws) && leafCount(ws.rootNode) >= MAX_PANES) {
    showError(`A tab holds up to ${MAX_PANES} panes. Close one first, or drop the session on the tab bar to give it its own tab.`);
    return false;
  }
  let leaf;
  if (from) { leaf = from.leaf; takeLeaf(from.ws, leaf.paneId); }
  else leaf = makeLeaf(uid("pane"), sessionId);
  insertBeside(ws.rootNode, targetPaneId, leaf, side, (r) => { ws.rootNode = r; });
  afterLayoutChange(ws, leaf.paneId);
  return true;
}

/** Put all the panes of tab `wsId` into the open tab, beside pane `targetPaneId`. That tab is closed. */
export function dropWorkspace(wsId, targetPaneId, side) {
  const ws = getActiveWorkspace();
  const src = workspaces.find((w) => w.id === wsId);
  if (!ws || !ws.rootNode || !src || !src.rootNode || src === ws) return false;
  if (!findLeafByPane(ws.rootNode, targetPaneId)) return false;
  if ([...allLeaves(ws.rootNode), ...allLeaves(src.rootNode)].some((l) => isSignInSession(l.sessionId))) { showError(SIGN_IN_ALONE); return false; }
  if (leafCount(ws.rootNode) + leafCount(src.rootNode) > MAX_PANES) {
    showError(`A tab holds up to ${MAX_PANES} panes; together these would have ${leafCount(ws.rootNode) + leafCount(src.rootNode)}.`);
    return false;
  }
  const moved = src.rootNode;
  const focus = src.activePaneId || firstLeaf(moved).paneId;
  workspaces.splice(workspaces.indexOf(src), 1);
  insertBeside(ws.rootNode, targetPaneId, moved, side, (r) => { ws.rootNode = r; });
  afterLayoutChange(ws, focus);
  return true;
}

/**
 * Give a session its own tab at position `index` in the tab bar (the end when omitted). A session shown in a split
 * pane moves out of it; a session that already has a tab of its own just moves there; one that is not open is opened.
 */
export async function sessionToTab(sessionId, index, meta) {
  const from = locateSession(sessionId);
  if (from && leafCount(from.ws.rootNode) === 1) {
    moveWorkspace(from.ws.id, index);
    switchWorkspace(from.ws.id);
    return from.ws;
  }
  if (!from) {
    const ws = await createWorkspace(meta?.name || getSessionMeta(sessionId).name || "Session " + sessionId, sessionId, meta);
    if (ws && index != null) moveWorkspace(ws.id, index);
    return ws;
  }
  // Its terminal may be on screen; park it first, because the tab it leaves no longer lists it when that tab is
  // put away by the switch below.
  const t = getTerminal(from.leaf.paneId);
  if (t && !t.detached) detachTerminal(from.leaf.paneId, termHolderEl);
  takeLeaf(from.ws, from.leaf.paneId);
  const ws = { id: uid("ws"), name: getSessionMeta(sessionId).name || "Session " + sessionId, rootNode: from.leaf, activePaneId: from.leaf.paneId };
  workspaces.push(ws);
  moveWorkspace(ws.id, index);
  switchWorkspace(ws.id);
  scheduleSaveLayout();
  return ws;
}

/** Move tab `wsId` to position `index` (the end when omitted). */
export function moveWorkspace(wsId, index) {
  const from = workspaces.findIndex((w) => w.id === wsId);
  if (from < 0) return;
  const [ws] = workspaces.splice(from, 1);
  let to = index == null ? workspaces.length : index;
  if (index != null && from < index) to--; // the index was counted with the tab still in place
  workspaces.splice(Math.max(0, Math.min(to, workspaces.length)), 0, ws);
  renderTabBar();
  scheduleSaveLayout();
}

function afterLayoutChange(ws, focusPaneId) {
  mountWorkspace(ws);
  activePaneId = focusPaneId;
  ws.activePaneId = focusPaneId;
  updatePaneFocus();
  renderTabBar();
  requestAnimationFrame(() => fitAllTerminals());
  updateStatus();
  scheduleSaveLayout();
  flashPane(focusPaneId);
}

/**
 * Show a session that is already open: switch to its tab, focus its pane and highlight both for a moment.
 * Returns false when it is not open in any tab.
 */
export function revealSession(sessionId) {
  const hit = locateSession(sessionId);
  if (!hit) return false;
  switchWorkspace(hit.ws.id);
  setActivePane(hit.leaf.paneId);
  flashTab(hit.ws.id);
  if (leafCount(hit.ws.rootNode) > 1) flashPane(hit.leaf.paneId);
  return true;
}

function restartAnimation(el, cls) {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth; // restart the animation
  el.classList.add(cls);
  el.addEventListener("animationend", () => el.classList.remove(cls), { once: true });
}

function flashTab(wsId) {
  const tab = tabBarEl.querySelector(`.tab[data-ws-id="${wsId}"]`);
  if (!tab) return;
  scrollTabIntoView(tab, true);
  restartAnimation(tab, "tab-flash");
}

function flashPane(paneId) {
  restartAnimation(workspaceAreaEl.querySelector(`.pane-leaf[data-pane-id="${paneId}"]`), "pane-flash");
}

/** A Claude account sign-in tab (a temporary session): it never shares a screen with other sessions. */
function isSignInSession(sessionId) { return !!getSessionMeta(sessionId).ephemeral; }
const SIGN_IN_ALONE = "A Claude sign-in tab stays on its own; it closes by itself once the account is added.";

// What a drag carries: a session ("text/agenv-session", JSON with at least { id }) or a whole tab ("text/agenv-tab").
const T_SESSION = "text/agenv-session";
const T_TAB = "text/agenv-tab";
let dragWsId = null; // the tab being dragged (dataTransfer can't be read during dragover)

/** True when a drag holds a session or a tab that the panes and the tab bar accept. */
export function isLayoutDrag(e) {
  const types = e.dataTransfer ? Array.from(e.dataTransfer.types || []) : [];
  return types.includes(T_SESSION) || types.includes(T_TAB);
}

let dropHintEl = null;

/** Where a drag over the workspace area would land: { paneId, side, rect }, or null (not over a pane). */
function dropSpot(e) {
  const ws = getActiveWorkspace();
  if (!ws || !ws.rootNode) return null;
  const leafEl = e.target && e.target.closest ? e.target.closest(".pane-leaf") : null;
  if (!leafEl || !workspaceAreaEl.contains(leafEl)) return null;
  const rect = leafEl.getBoundingClientRect();
  return { paneId: leafEl.dataset.paneId, side: nearestSide(rect, e.clientX, e.clientY), rect };
}

/** During a drag over the workspace area: show where it would split. Returns true when it is a layout drag. */
export function handleWorkspaceDragOver(e) {
  if (!isLayoutDrag(e)) return false;
  e.preventDefault();
  const spot = dropSpot(e);
  if (!spot) { hideDropHint(); e.dataTransfer.dropEffect = "move"; return true; }
  e.dataTransfer.dropEffect = "move";
  if (!dropHintEl) {
    dropHintEl = document.createElement("div");
    dropHintEl.className = "pane-drop-hint";
    dropHintEl.innerHTML = `<span></span>`;
  }
  if (dropHintEl.parentNode !== workspaceAreaEl) workspaceAreaEl.appendChild(dropHintEl);
  const area = workspaceAreaEl.getBoundingClientRect();
  const r = spot.rect;
  const half = { left: [0, 0, 0.5, 1], right: [0.5, 0, 0.5, 1], top: [0, 0, 1, 0.5], bottom: [0, 0.5, 1, 0.5] }[spot.side];
  Object.assign(dropHintEl.style, {
    left: (r.left - area.left + r.width * half[0]) + "px",
    top: (r.top - area.top + r.height * half[1]) + "px",
    width: (r.width * half[2]) + "px",
    height: (r.height * half[3]) + "px",
  });
  dropHintEl.firstChild.textContent = { left: "Split left", right: "Split right", top: "Split up", bottom: "Split down" }[spot.side];
  return true;
}

export function hideDropHint() {
  if (dropHintEl && dropHintEl.parentNode) dropHintEl.remove();
}

/**
 * A drop on the workspace area. Returns true when it was a session or tab dropped on a pane (and was handled);
 * false lets the caller open it the usual way.
 */
export function handleWorkspaceDrop(e) {
  hideDropHint();
  if (!isLayoutDrag(e)) return false;
  const spot = dropSpot(e);
  if (!spot) return false;
  const wsId = e.dataTransfer.getData(T_TAB) || dragWsId;
  const src = wsId ? workspaces.find((w) => w.id === wsId) : null;
  if (src && src.rootNode && leafCount(src.rootNode) > 1) return dropWorkspace(src.id, spot.paneId, spot.side) || true;
  let sess = null;
  try { sess = JSON.parse(e.dataTransfer.getData(T_SESSION) || "null"); } catch {}
  if (!sess && src && src.rootNode) sess = { id: firstLeaf(src.rootNode).sessionId };
  if (!sess || sess.id == null) return false;
  if (sess.name != null || sess.cwd != null) setSessionMeta(sess.id, sess);
  dropSession(sess.id, spot.paneId, spot.side);
  return true;
}

function sessionDragData(sessionId) {
  const m = getSessionMeta(sessionId);
  return JSON.stringify({ id: sessionId, name: m.name, cwd: m.cwd, tool: m.tool, status: m.status });
}

/** Pane headers can be dragged: onto another pane to move the session there, onto the tab bar to give it a tab. */
function initPaneDrag() {
  workspaceAreaEl.addEventListener("dragstart", (e) => {
    const header = e.target.closest && e.target.closest(".pane-header");
    if (!header) return;
    const ws = getActiveWorkspace();
    const leaf = ws && ws.rootNode ? findLeafByPane(ws.rootNode, header.dataset.paneId) : null;
    if (!leaf || isSignInSession(leaf.sessionId)) { e.preventDefault(); return; }
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(T_SESSION, sessionDragData(leaf.sessionId));
    e.dataTransfer.setData("text/plain", String(leaf.sessionId));
    header.closest(".pane-leaf")?.classList.add("dragging");
  });
  workspaceAreaEl.addEventListener("dragend", () => {
    hideDropHint();
    workspaceAreaEl.querySelectorAll(".pane-leaf.dragging").forEach((el) => el.classList.remove("dragging"));
  });
}

/** Tabs can be dragged to reorder them, or onto a pane to put them in one screen; sessions dropped on the bar get a tab. */
function initTabDrag() {
  const clearMarks = () => tabBarEl.querySelectorAll(".tab.drop-before,.tab.drop-after,.tab.dragging")
    .forEach((el) => el.classList.remove("drop-before", "drop-after", "dragging"));
  const dropIndex = (e) => {
    const tabsEls = Array.from(tabBarEl.querySelectorAll(".tab"));
    for (let i = 0; i < tabsEls.length; i++) {
      const r = tabsEls[i].getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) return { index: i, el: tabsEls[i], before: true };
    }
    return { index: tabsEls.length, el: tabsEls[tabsEls.length - 1] || null, before: false };
  };

  tabBarEl.addEventListener("dragstart", (e) => {
    const tab = e.target.closest && e.target.closest(".tab");
    if (!tab) return;
    const ws = workspaces.find((w) => w.id === tab.dataset.wsId);
    if (!ws) return;
    dragWsId = ws.id;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData(T_TAB, ws.id);
    if (ws.rootNode && leafCount(ws.rootNode) === 1 && !isSignInSession(ws.rootNode.sessionId)) e.dataTransfer.setData(T_SESSION, sessionDragData(ws.rootNode.sessionId));
    e.dataTransfer.setData("text/plain", ws.name || "");
    tab.classList.add("dragging");
  });
  tabBarEl.addEventListener("dragend", () => { dragWsId = null; clearMarks(); });
  tabBarEl.addEventListener("dragover", (e) => {
    if (!isLayoutDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const at = dropIndex(e);
    tabBarEl.querySelectorAll(".tab.drop-before,.tab.drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));
    if (at.el) at.el.classList.add(at.before ? "drop-before" : "drop-after");
  });
  tabBarEl.addEventListener("dragleave", (e) => {
    if (!tabBarEl.contains(e.relatedTarget)) tabBarEl.querySelectorAll(".tab.drop-before,.tab.drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));
  });
  tabBarEl.addEventListener("drop", async (e) => {
    if (!isLayoutDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const { index } = dropIndex(e);
    clearMarks();
    const wsId = e.dataTransfer.getData(T_TAB) || dragWsId;
    dragWsId = null;
    if (wsId) { moveWorkspace(wsId, index); return; }
    let sess = null;
    try { sess = JSON.parse(e.dataTransfer.getData(T_SESSION) || "null"); } catch {}
    if (!sess || sess.id == null) return;
    if (sess.name != null || sess.cwd != null) setSessionMeta(sess.id, sess);
    if (_onBeforeOpen) _onBeforeOpen();
    await sessionToTab(sess.id, index, sess);
  });
}

let _onBeforeOpen = null;
let _onTabClosed = null;
/** Called with the session ids of a terminal tab the user closed (the app ends an abandoned Claude sign-in). */
export function onTabClosed(fn) { _onTabClosed = fn; }
/** Called before a drop opens a session (the app uses it to leave the dashboard). */
export function onBeforeOpen(fn) { _onBeforeOpen = fn; }

// ---------------------------------------------------------------------------
// Tab bar scrolling: ‹ › buttons when the tabs don't all fit
// ---------------------------------------------------------------------------

function initTabScroll() {
  const step = () => Math.max(120, tabBarEl.clientWidth * 0.7);
  if (scrollLeftBtn) scrollLeftBtn.addEventListener("click", () => tabBarEl.scrollBy({ left: -step(), behavior: "smooth" }));
  if (scrollRightBtn) scrollRightBtn.addEventListener("click", () => tabBarEl.scrollBy({ left: step(), behavior: "smooth" }));
  // While dragging a tab or a session, resting on an arrow keeps scrolling that way.
  for (const [btn, dir] of [[scrollLeftBtn, -1], [scrollRightBtn, 1]]) {
    if (!btn) continue;
    btn.addEventListener("dragover", (e) => { if (!isLayoutDrag(e)) return; e.preventDefault(); tabBarEl.scrollLeft += dir * 12; });
  }
  // A mouse wheel scrolls the tabs sideways.
  tabBarEl.addEventListener("wheel", (e) => {
    if (tabBarEl.scrollWidth <= tabBarEl.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.preventDefault();
    tabBarEl.scrollLeft += e.deltaY;
  }, { passive: false });
  tabBarEl.addEventListener("scroll", updateTabScroll, { passive: true });
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => updateTabScroll()).observe(tabBarEl);
  window.addEventListener("resize", updateTabScroll);
}

/** Show the arrows only when tabs are hidden, with how many are hidden on each side. */
function updateTabScroll() {
  if (!tabBarEl || !scrollLeftBtn || !scrollRightBtn) return;
  const overflow = tabBarEl.scrollWidth > tabBarEl.clientWidth + 1;
  scrollLeftBtn.classList.toggle("hidden", !overflow);
  scrollRightBtn.classList.toggle("hidden", !overflow);
  if (!overflow) return;
  const left = tabBarEl.scrollLeft, right = left + tabBarEl.clientWidth;
  let hiddenL = 0, hiddenR = 0;
  for (const t of tabBarEl.querySelectorAll(".tab")) {
    if (t.offsetLeft < left - 1) hiddenL++;
    else if (t.offsetLeft + t.offsetWidth > right + 1) hiddenR++;
  }
  setArrow(scrollLeftBtn, hiddenL, "left");
  setArrow(scrollRightBtn, hiddenR, "right");
}

function setArrow(btn, n, side) {
  btn.disabled = n === 0;
  const badge = btn.querySelector(".tsc-n");
  if (badge) badge.textContent = n > 0 ? String(n) : "";
  btn.title = n > 0 ? `${n} more tab${n === 1 ? "" : "s"} to the ${side}` : "";
}

/** Scroll the tab bar so `tab` is fully visible. */
function scrollTabIntoView(tab, smooth) {
  if (!tab) return;
  const pad = 24;
  const left = tab.offsetLeft, right = left + tab.offsetWidth;
  let to = null;
  if (left < tabBarEl.scrollLeft) to = left - pad;
  else if (right > tabBarEl.scrollLeft + tabBarEl.clientWidth) to = right - tabBarEl.clientWidth + pad;
  if (to == null) return;
  if (smooth) tabBarEl.scrollTo({ left: Math.max(0, to), behavior: "smooth" });
  else tabBarEl.scrollLeft = Math.max(0, to);
}

// ---------------------------------------------------------------------------
// Pane focus & navigation
// ---------------------------------------------------------------------------

export function setActivePane(paneId) {
  activePaneId = paneId;
  const ws = getActiveWorkspace();
  if (ws) ws.activePaneId = paneId;
  updatePaneFocus();
  updateStatus();
}

/** Put the keyboard back in the active pane's terminal. */
export function focusActivePane() {
  const id = getActivePaneId();
  if (id) focusTerminal(id);
}

export function getActivePaneId() {
  return activePaneId;
}

export function navigatePane(direction) {
  if (!activePaneId) return;
  const neighbor = findNeighborPane(workspaceAreaEl, activePaneId, direction);
  if (neighbor) {
    setActivePane(neighbor);
    focusTerminal(neighbor);
  }
}

function updatePaneFocus() {
  const leaves = workspaceAreaEl.querySelectorAll(".pane-leaf");
  for (const el of leaves) {
    el.classList.toggle("active", el.dataset.paneId === activePaneId);
  }
  if (activePaneId) focusTerminal(activePaneId);
}

export function initPaneClick() {
  workspaceAreaEl.addEventListener("mousedown", (e) => {
    const leaf = e.target.closest(".pane-leaf");
    if (leaf && leaf.dataset.paneId && leaf.dataset.paneId !== activePaneId) {
      setActivePane(leaf.dataset.paneId);
    }
  });
}

// ---------------------------------------------------------------------------
// Tab bar rendering
// ---------------------------------------------------------------------------

function renderTabBar() {
  // Emptying the bar resets its scroll; keep where it was, then make sure the open tab is in view.
  const scrolled = tabBarEl.scrollLeft;
  tabBarEl.innerHTML = "";
  for (let i = 0; i < workspaces.length; i++) {
    const ws = workspaces[i];
    const tab = document.createElement("div");
    tab.className = "tab" + (ws.id === activeWsId ? " active" : "");
    tab.dataset.wsId = ws.id;
    tab.draggable = true;

    if (ws.type === "editor") {
      // Editor tab: colored dot + filename
      const ext = (ws.name.split(".").pop() || "").toLowerCase();
      const dotColor = _extColors[ext] || "#8b949e";
      const dot = document.createElement("span");
      dot.className = "tab-file-dot";
      dot.style.background = dotColor;
      tab.appendChild(dot);

      const edState = editorStates.get(ws.id);
      const lbl = document.createElement("span");
      lbl.className = "tab-label" + (edState?.dirty ? " tab-dirty" : "");
      lbl.textContent = ws.name || "file";
      tab.appendChild(lbl);
    } else {
      // Terminal tab: colored number badge + name
      const firstSessionId = firstLeaf(ws.rootNode)?.sessionId;
      const meta = firstSessionId != null ? getSessionMeta(firstSessionId) : {};
      const folderColor = firstSessionId != null ? groupColorOfSession(firstSessionId) : "";
      const color = folderColor || (firstSessionId != null ? getSessionColor(firstSessionId) : "hsl(0,0%,50%)");

      const numBadge = document.createElement("span");
      numBadge.className = "tab-num";
      numBadge.textContent = i + 1;
      numBadge.style.background = color;
      numBadge.title = `Alt+${i + 1}`;
      const status = meta.status || "idle";
      if (status === "running") numBadge.style.boxShadow = `0 0 0 2px var(--green)`;
      else if (status === "waiting") numBadge.style.boxShadow = `0 0 0 2px var(--orange)`;
      else if (status === "error") numBadge.style.boxShadow = `0 0 0 2px var(--red)`;
      tab.appendChild(numBadge);

      const lbl = document.createElement("span");
      lbl.className = "tab-label";
      lbl.textContent = ws.name || "Terminal";
      tab.appendChild(lbl);
      const acct = meta.claudeAccountId ? accounts.badge(meta.claudeAccountId) : "";
      if (acct) tab.insertAdjacentHTML("beforeend", acct);

      // Double-click to rename
      lbl.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        tab.draggable = false; // so the text can be selected while renaming
        lbl.contentEditable = "true";
        lbl.focus();
        const range = document.createRange();
        range.selectNodeContents(lbl);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
      });

      lbl.addEventListener("blur", () => {
        lbl.contentEditable = "false";
        tab.draggable = true;
        const newName = lbl.textContent.trim().slice(0, 64);
        if (newName && newName !== ws.name) {
          ws.name = newName;
          const sid = firstLeaf(ws.rootNode)?.sessionId;
          if (sid != null) {
            fetch(api("/api/sessions/" + sid), {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ name: newName }),
            }).catch(() => {});
          }
        }
      });

      lbl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); lbl.blur(); }
        if (e.key === "Escape") { lbl.textContent = ws.name || "Terminal"; lbl.blur(); }
      });

      const count = leafCount(ws.rootNode);
      if (count > 1) {
        const badge = document.createElement("span");
        badge.className = "tab-count";
        badge.textContent = count;
        tab.appendChild(badge);
      }
    }

    if (workspaces.length > 1) {
      const close = document.createElement("span");
      close.className = "tab-close";
      close.textContent = "\u00d7";
      close.dataset.wsId = ws.id;
      tab.appendChild(close);
    }

    tab.addEventListener("click", (e) => {
      if (e.target.classList.contains("tab-close")) {
        closeWorkspace(e.target.dataset.wsId);
        return;
      }
      if (e.target.isContentEditable) return;
      switchWorkspace(ws.id);
    });

    tabBarEl.appendChild(tab);
  }
  tabBarEl.scrollLeft = scrolled;
  // Bring the open tab into view when it changed (not on every redraw, so scrolling to look around sticks).
  if (activeWsId !== shownActiveWsId) {
    shownActiveWsId = activeWsId;
    scrollTabIntoView(tabBarEl.querySelector(".tab.active"), false);
  }
  updateTabScroll();
}
let shownActiveWsId = null;

// ---------------------------------------------------------------------------
// Pane header updates
// ---------------------------------------------------------------------------

function formatTokensShort(n) {
  if (!n) return "0";
  if (n < 1000) return String(n);
  if (n < 1000000) return (n / 1000).toFixed(1) + "K";
  return (n / 1000000).toFixed(1) + "M";
}

function updatePaneHeader(paneId, headerEl, sessionId) {
  if (!headerEl) return;
  const meta = getSessionMeta(sessionId) || {};
  const name = meta.name || meta.tool || "terminal";
  const cwd = meta.cwd ? fname(meta.cwd) : "";
  const status = meta.status || "idle";
  const a = meta.analytics || {};

  // Colored left border: the folder colour when the session has one, else its own
  const color = groupColorOfSession(sessionId) || getSessionColor(sessionId);
  headerEl.style.borderLeft = `2px solid ${color}`;

  let html = `<span class="ph-icon">${esc(tIcon(meta.tool || "terminal"))}</span><span class="ph-name">${esc(name)}</span>`;
  if (meta.claudeAccountId) html += accounts.badge(meta.claudeAccountId);
  if (cwd) html += `<span class="ph-cwd">${esc(cwd)}</span>`;

  // Analytics in header
  if (a.inputTokens > 0 || a.outputTokens > 0) {
    html += `<span class="ph-analytics">${formatTokensShort(a.inputTokens + a.outputTokens)} tok</span>`;
  }
  if (a.estimatedCost > 0) {
    html += `<span class="ph-analytics">$${a.estimatedCost.toFixed(3)}</span>`;
  }

  const rtl = isRtl(sessionId);
  html += `<button class="ph-rtl${rtl ? " on" : ""}" data-pane-id="${esc(paneId)}" aria-pressed="${rtl}" title="${rtl ? "Right-to-left is on: Hebrew and Arabic lines read from the right. Click to turn it off." : "Force right-to-left: show Hebrew and Arabic lines from the right, in any CLI"}">RTL</button>`;
  html += `<button class="ph-compose" data-pane-id="${esc(paneId)}" title="Write a message: Hebrew and English with real right-to-left (Ctrl+Shift+K)">&#9998;</button>`;
  html += `<span class="ph-status ${status}"></span>`;
  headerEl.innerHTML = html;
}

export function updatePaneHeaderByPaneId(paneId) {
  const entry = getTerminal(paneId);
  if (!entry) return;
  const headerEl = workspaceAreaEl.querySelector(`.pane-header[data-pane-id="${paneId}"]`);
  if (headerEl) updatePaneHeader(paneId, headerEl, entry.sessionId);
}

// Update all status indicators (called when status changes arrive)
export function updateStatusIndicators() {
  // Update tab number badges with status rings
  const tabs = tabBarEl.querySelectorAll(".tab");
  for (let i = 0; i < workspaces.length && i < tabs.length; i++) {
    const ws = workspaces[i];
    const badge = tabs[i].querySelector(".tab-num");
    if (badge) {
      const sid = firstLeaf(ws.rootNode)?.sessionId;
      const meta = sid != null ? getSessionMeta(sid) : {};
      const status = meta.status || "idle";
      if (status === "running") badge.style.boxShadow = `0 0 0 2px var(--green)`;
      else if (status === "waiting") badge.style.boxShadow = `0 0 0 2px var(--orange)`;
      else if (status === "error") badge.style.boxShadow = `0 0 0 2px var(--red)`;
      else badge.style.boxShadow = "";
    }
  }
  // Update pane headers
  for (const leaf of document.querySelectorAll(".pane-header")) {
    const paneId = leaf.dataset.paneId;
    if (paneId) updatePaneHeaderByPaneId(paneId);
  }
}

// ---------------------------------------------------------------------------
// Font size updates
// ---------------------------------------------------------------------------

export function refreshTabColors() { renderTabBar(); }

export function updateFontSize(size) {
  // This would need to update all terminal instances
  // For now we'll apply on next terminal creation
  // Could also iterate and update: term.options.fontSize = size
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

function updateStatus() {
  if (!statusBarUpdater) return;
  const ws = getActiveWorkspace();
  const entry = activePaneId ? getTerminal(activePaneId) : null;
  const meta = entry ? getSessionMeta(entry.sessionId) : {};
  statusBarUpdater({
    name: meta.name || "Terminal",
    cwd: meta.cwd || "",
    tool: meta.tool || "terminal",
    sessionId: entry ? entry.sessionId : 0,
    paneCount: ws ? leafCount(ws.rootNode) : 0,
    connected: entry ? (entry.ws && entry.ws.readyState === 1) : false,
  });
}

// ---------------------------------------------------------------------------
// Public getters
// ---------------------------------------------------------------------------

export function getWorkspaces() { return workspaces; }
export function getActiveWorkspaceId() { return activeWsId; }
export function getActiveWorkspace_() { return getActiveWorkspace(); }

/**
 * Find an existing workspace that has a leaf connected to this session ID.
 * Returns the workspace ID, or null.
 */
export function findWorkspaceBySession(sessionId) {
  for (const ws of workspaces) {
    if (!ws.rootNode) continue; // skip editor workspaces
    for (const leaf of allLeaves(ws.rootNode)) {
      if (leaf.sessionId === sessionId) return ws.id;
    }
  }
  return null;
}

/**
 * Switch to a workspace by ID (public wrapper for switchWorkspace).
 */
export function switchToWorkspace(wsId) {
  switchWorkspace(wsId);
}

/**
 * Close all workspaces that reference a given session ID.
 * Used when deleting a session from the dashboard — ensures no tabs are left with dead terminals.
 */
export function closeWorkspacesWithSession(sessionId) {
  const toClose = workspaces
    .filter(ws => ws.rootNode && allLeaves(ws.rootNode).some(leaf => leaf.sessionId === sessionId))
    .map(ws => ws.id);
  for (const id of toClose) {
    const idx = workspaces.findIndex(w => w.id === id);
    if (idx === -1) continue;
    const ws = workspaces[idx];
    if (ws.rootNode) {
      for (const leaf of allLeaves(ws.rootNode)) {
        destroyTerminal(leaf.paneId);
      }
    }
    workspaces.splice(idx, 1);
  }
  // If we closed the active workspace, switch to another
  if (!workspaces.find(w => w.id === activeWsId) && workspaces.length > 0) {
    activeWsId = null;
    switchWorkspace(workspaces[0].id);
  }
  renderTabBar();
  scheduleSaveLayout();
}

export function closeOtherWorkspaces(keepWsId) {
  const toClose = workspaces.filter((w) => w.id !== keepWsId).map((w) => w.id);
  for (const id of toClose) closeWorkspace(id);
}

export function closeWorkspacesToRight(wsId) {
  const idx = workspaces.findIndex((w) => w.id === wsId);
  if (idx === -1) return;
  const toClose = workspaces.slice(idx + 1).map((w) => w.id);
  for (const id of toClose) closeWorkspace(id);
}

export async function duplicateWorkspace(wsId) {
  const ws = workspaces.find((w) => w.id === wsId);
  if (!ws) return;
  const sid = firstLeaf(ws.rootNode)?.sessionId;
  const meta = sid != null ? getSessionMeta(sid) : {};
  await createWorkspace(ws.name + " (copy)", null, { cwd: meta.cwd, claudeAccount: await accounts.existing(meta.claudeAccountId) });
}

// ---------------------------------------------------------------------------
// Editor workspaces — files as tabs
// ---------------------------------------------------------------------------

export async function createEditorWorkspace(filePath, opts = {}) {
  const normalized = filePath.replace(/\\/g, "/");
  // Reuse if already open
  const existing = findEditorByPath(normalized);
  if (existing) {
    switchWorkspace(existing);
    const ws = workspaces.find(w => w.id === existing);
    if (opts.view) {
      const st = editorStates.get(existing);
      if (st) { st.view = opts.view; renderFileEditor(ws); }
    }
    return ws;
  }

  const name = normalized.split("/").pop() || "file";
  const ws = {
    id: uid("ws"),
    name,
    type: "editor",
    filePath: normalized,
    rootNode: null,
    activePaneId: null,
  };

  editorStates.set(ws.id, {
    filePath: normalized,
    content: null,
    editContent: null,
    dirty: false,
    view: opts.view || "code",
    diff: null,
    size: 0,
  });

  workspaces.push(ws);
  renderTabBar();
  switchWorkspace(ws.id);
  scheduleSaveLayout();
  return ws;
}

export function findEditorByPath(filePath) {
  const normalized = filePath.replace(/\\/g, "/");
  for (const ws of workspaces) {
    if (ws.type === "editor" && ws.filePath?.replace(/\\/g, "/") === normalized) return ws.id;
  }
  return null;
}

export async function saveActiveEditor() {
  const ws = getActiveWorkspace();
  if (!ws || ws.type !== "editor") return;
  const state = editorStates.get(ws.id);
  if (!state || !state.dirty) return;

  const content = state.editContent != null ? state.editContent : state.content;
  try {
    const resp = await fetch(api("/api/file"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: state.filePath, content }),
    });
    if (!resp.ok) throw new Error("Save failed");
    const data = await resp.json();
    state.content = content;
    state.dirty = false;
    state.size = data.size || content.length;
    renderFileEditor(ws);
    renderTabBar();
  } catch (e) {
    showError("Save failed: " + e.message);
  }
}

async function renderFileEditor(ws) {
  const state = editorStates.get(ws.id);
  if (!state) return;

  // Fetch content if not loaded yet
  if (state.content === null) {
    workspaceAreaEl.innerHTML = '<div class="editor-ws"><div class="editor-loading">Loading...</div></div>';
    try {
      const resp = await fetch(api("/api/file?path=" + encodeURIComponent(state.filePath)));
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({ error: "Failed to load" }));
        const isNotFound = resp.status === 404 || err.code === "ENOENT";
        const msg = isNotFound
          ? "File not found \u2014 it may have been deleted, moved, or renamed."
          : (err.error || "Failed to load file");
        workspaceAreaEl.innerHTML = `<div class="editor-ws"><div class="editor-error"><div class="editor-error-icon">\u26A0</div><div class="editor-error-msg">${esc(msg)}</div><div class="editor-error-path">${esc(state.filePath)}</div></div></div>`;
        return;
      }
      const data = await resp.json();
      state.content = data.content;
      state.size = data.size || 0;
    } catch (e) {
      workspaceAreaEl.innerHTML = `<div class="editor-ws"><div class="editor-error"><div class="editor-error-icon">\u26A0</div><div class="editor-error-msg">${esc(e.message)}</div></div></div>`;
      return;
    }
  }

  const lang = _getLang(ws.name);
  const langLabel = lang === "plaintext" ? (ws.name.split(".").pop() || "TXT").toUpperCase() : lang.toUpperCase();

  let html = '<div class="editor-ws">';

  // Toolbar
  html += '<div class="editor-toolbar">';
  html += `<span class="editor-filepath" title="${esc(state.filePath)}">${esc(state.filePath)}</span>`;
  html += `<span class="editor-lang-badge">${esc(langLabel)}</span>`;
  html += `<span class="editor-size">${_formatSize(state.size)}</span>`;
  html += '<div class="editor-view-tabs">';
  html += `<button class="editor-view-tab${state.view === "code" ? " active" : ""}" data-view="code">Code</button>`;
  html += `<button class="editor-view-tab${state.view === "edit" ? " active" : ""}" data-view="edit">Edit</button>`;
  html += '</div>';
  html += `<button class="editor-save-btn${state.dirty ? " dirty" : ""}">${state.dirty ? "Save \u2022" : "Save"}</button>`;
  html += '</div>';

  // Content
  html += '<div class="editor-content">';
  if (state.view === "code") {
    html += renderEditorCode(state);
  } else if (state.view === "edit") {
    html += renderEditorEdit(state);
  }
  html += '</div>';

  html += '</div>';
  workspaceAreaEl.innerHTML = html;

  // Wire events
  const container = workspaceAreaEl.querySelector(".editor-ws");
  if (!container) return;

  // Tab switching
  for (const tab of container.querySelectorAll(".editor-view-tab")) {
    tab.addEventListener("click", () => {
      // Capture edit content before switching views
      if (state.view === "edit") {
        const ta = container.querySelector(".editor-textarea");
        if (ta) state.editContent = ta.value;
      }
      state.view = tab.dataset.view;
      renderFileEditor(ws);
    });
  }

  // Save button
  const saveBtn = container.querySelector(".editor-save-btn");
  if (saveBtn) {
    saveBtn.addEventListener("click", () => {
      // Capture current edit content
      const ta = container.querySelector(".editor-textarea");
      if (ta) state.editContent = ta.value;
      saveActiveEditor();
    });
  }

  // Edit mode — track dirty state and handle Ctrl+S
  if (state.view === "edit") {
    const ta = container.querySelector(".editor-textarea");
    if (ta) {
      // Restore edit content or use original
      ta.value = state.editContent != null ? state.editContent : state.content;
      ta.addEventListener("input", () => {
        state.editContent = ta.value;
        const changed = ta.value !== state.content;
        if (changed !== state.dirty) {
          state.dirty = changed;
          renderTabBar();
          const btn = container.querySelector(".editor-save-btn");
          if (btn) {
            btn.className = "editor-save-btn" + (state.dirty ? " dirty" : "");
            btn.textContent = state.dirty ? "Save \u2022" : "Save";
          }
        }
      });
      ta.addEventListener("keydown", (e) => {
        // Tab key inserts tab character
        if (e.key === "Tab") {
          e.preventDefault();
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          ta.value = ta.value.substring(0, start) + "  " + ta.value.substring(end);
          ta.selectionStart = ta.selectionEnd = start + 2;
          ta.dispatchEvent(new Event("input"));
        }
      });
      // Focus the textarea
      requestAnimationFrame(() => ta.focus());
    }
  }
}

function renderEditorCode(state) {
  const content = state.content || "";
  const lines = content.split("\n");
  const lang = _getLang(state.filePath.split("/").pop() || "");

  let highlighted;
  if (typeof hljs !== "undefined") {
    try {
      if (lang !== "plaintext" && hljs.getLanguage(lang)) {
        highlighted = hljs.highlight(content, { language: lang }).value;
      } else {
        highlighted = hljs.highlightAuto(content).value;
      }
    } catch { highlighted = esc(content); }
  } else {
    highlighted = esc(content);
  }

  let gutter = "";
  for (let i = 1; i <= lines.length; i++) gutter += i + "\n";

  return '<div class="editor-lines">' +
    `<div class="editor-gutter"><pre>${gutter}</pre></div>` +
    `<div class="editor-code"><pre><code class="hljs">${highlighted}</code></pre></div>` +
    '</div>';
}

function renderEditorEdit(state) {
  return `<textarea class="editor-textarea" spellcheck="false">${esc(state.editContent != null ? state.editContent : (state.content || ""))}</textarea>`;
}

// ---------------------------------------------------------------------------
// Window resize
// ---------------------------------------------------------------------------

let resizeTimer = null;
export function handleResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => fitAllTerminals(), 50);
}
