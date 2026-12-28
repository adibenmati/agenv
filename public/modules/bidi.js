// bidi.js — right-to-left text (Hebrew, Arabic) in the terminal.
//
// xterm.js draws every character in its own fixed-width cell, left to right, and has no bidi support, so "שלום"
// came out mirrored ("םולש"). After xterm draws a row that contains right-to-left characters, the row's cells are
// put in visual order with a small version of the Unicode bidi algorithm (base direction left-to-right, like a
// terminal). Every cell keeps its width, so columns, box borders and the cursor stay where they were. Copying a
// selection still copies the text in its real (logical) order.

const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const LETTER = /\p{L}/u;
const DIGIT = /[0-9\u0660-\u0669\u06F0-\u06F9]/;
const NUM_SEP = /^[.,:\/]$/;

function strongType(unit) {
  const c = unit.charAt(0);
  if (RTL.test(c)) return "R";
  if (DIGIT.test(c)) return "D";
  if (LETTER.test(c)) return "L";
  return "N";
}

/**
 * Visual order of a row's cells. `units` is one string per cell (a character with its combining marks); the result
 * lists the indices of `units` from left to right on screen. `opts.cursor` is the index of the cursor's cell: when it
 * sits right after right-to-left text (you are typing Hebrew), it is drawn at that text's left edge, where the next
 * letter will appear, instead of on the far side of the word.
 */
export function visualOrder(units, opts = {}) {
  const n = units.length;
  const t = units.map(strongType);
  const blankCursor = Number.isInteger(opts.cursor) && opts.cursor > 0 && opts.cursor < n && t[opts.cursor] === "N";
  // Digits after right-to-left text are an Arabic-style number (they stay with that text), otherwise left-to-right.
  let prevStrong = "L";
  for (let i = 0; i < n; i++) {
    if (t[i] === "R" || t[i] === "L") prevStrong = t[i];
    else if (t[i] === "D") t[i] = prevStrong === "R" ? "AN" : "L";
  }
  // A single separator between two such digits belongs to the number (1,000 or 12:30).
  for (let i = 1; i < n - 1; i++) {
    if (t[i] === "N" && t[i - 1] === "AN" && t[i + 1] === "AN" && NUM_SEP.test(units[i])) t[i] = "AN";
  }
  // Neutrals (spaces, punctuation) take the direction of the text on both sides when it agrees, else left-to-right.
  const rtlish = (x) => x === "R" || x === "AN";
  for (let i = 0; i < n; ) {
    if (t[i] !== "N") { i++; continue; }
    let j = i;
    while (j < n && t[j] === "N") j++;
    const before = i > 0 ? rtlish(t[i - 1]) : false;
    const after = j < n ? rtlish(t[j]) : false;
    const dir = before && after ? "R" : "L";
    for (let k = i; k < j; k++) t[k] = dir;
    i = j;
  }
  const levels = t.map((x) => (x === "AN" ? 2 : x === "R" ? 1 : 0));
  if (blankCursor && levels[opts.cursor - 1] >= 1) levels[opts.cursor] = 1;
  const order = units.map((_, i) => i);
  for (let level = 2; level >= 1; level--) {
    for (let i = 0; i < n; ) {
      if (levels[order[i]] < level) { i++; continue; }
      let j = i;
      while (j < n && levels[order[j]] >= level) j++;
      const part = order.slice(i, j).reverse();
      for (let k = i; k < j; k++) order[k] = part[k - i];
      i = j;
    }
  }
  return order;
}

// ---- Forced right-to-left (the RTL button on a pane) ----

const BOX_LINE = /[\u2500-\u257F]/;            // table borders and divider lines: moving their cells would break them
const PAIRS = { "(": ")", ")": "(", "[": "]", "]": "[", "{": "}", "}": "{", "<": ">", ">": "<", "«": "»", "»": "«" };
const NUM_MARK = /^[%$€£₪°#]$/;
const NOT_A_START = /^[.,:;!?)\]}…%]$/;          // no sentence starts with these
// What a CLI puts before a line's text: indentation, then a bullet or a number, then a space.
const LINE_PREFIX = /^\s*(?:(?:[●⏺•◦▪‣∙·*✻✽✶✢✳○◯☐☒✔✓✗❯›>\-–+]|\d{1,3}[.)]) |⎿ {1,2})?/u;

/** Embedding levels of a line in logical order whose direction is right-to-left: odd reads right to left. */
function rtlLevels(units) {
  const n = units.length;
  const t = units.map(strongType);
  let prevStrong = "R";
  for (let i = 0; i < n; i++) {
    if (t[i] === "R" || t[i] === "L") prevStrong = t[i];
    else if (t[i] === "D") t[i] = prevStrong === "L" ? "L" : "AN";
  }
  const isNum = (i) => i >= 0 && i < n && DIGIT.test(units[i].charAt(0));
  for (let i = 0; i < n; i++) {
    if (t[i] !== "N") continue;
    if (isNum(i - 1) && isNum(i + 1) && NUM_SEP.test(units[i])) t[i] = t[i - 1];
    else if (NUM_MARK.test(units[i]) && (isNum(i - 1) || isNum(i + 1))) t[i] = t[isNum(i - 1) ? i - 1 : i + 1];
  }
  for (let i = 0; i < n; ) {
    if (t[i] !== "N") { i++; continue; }
    let j = i;
    while (j < n && t[j] === "N") j++;
    const dir = i > 0 && j < n && t[i - 1] === "L" && t[j] === "L" ? "L" : "R";
    for (let k = i; k < j; k++) t[k] = dir;
    i = j;
  }
  return t.map((x) => (x === "R" ? 1 : 2));
}

/** Indices of a right-to-left line's cells from left to right on screen. */
function rtlOrder(levels) {
  const n = levels.length;
  const order = levels.map((_, i) => i).reverse();
  for (let i = 0; i < n; ) {
    if (levels[order[i]] < 2) { i++; continue; }
    let j = i;
    while (j < n && levels[order[j]] === 2) j++;
    order.splice(i, j - i, ...order.slice(i, j).reverse());
    i = j;
  }
  return order;
}

const firstStrong = (units) => units.map(strongType).find((t) => t === "R" || t === "L");
const pick = (units, order) => order.map((i) => units[i]);

/**
 * The logical order of a line its program already put in visual order, each line with the direction of its first letter
 * (what Claude Code does). Undoing the reordering is the same reordering again; which direction the line had is told by
 * what makes sense as its beginning. When both do, the line is taken as right-to-left.
 */
function undoSelfOrder(units) {
  const asRtl = rtlOrder(rtlLevels(units));
  const r = pick(units, asRtl);
  const start = r.find((u) => u.trim());
  if (firstStrong(r) === "R" && !(start && NOT_A_START.test(start))) return asRtl;
  const asLtr = visualOrder(units);
  return firstStrong(pick(units, asLtr)) === "L" ? asLtr : asRtl;
}

/**
 * A row laid out right to left: its cells from left to right as `{ i, text }` (`i` is the index in `units`, `text` has
 * brackets mirrored where the text runs right to left), or null when the row is to be left alone (no right-to-left
 * text, or a table or divider line). `o.selfOrdered`: the program already orders right-to-left text itself, so its
 * bullets and indentation stand on the left of a line in visual order. `o.cursor`: the index of the cursor's cell.
 */
export function rtlRow(units, o = {}) {
  const line = units.join("");
  if (!RTL.test(line) || BOX_LINE.test(line)) return null;
  const lay = (idx) => {
    const text = pick(units, idx);
    const levels = rtlLevels(text);
    return rtlOrder(levels).map((k) => ({ i: idx[k], text: (levels[k] === 1 && PAIRS[text[k]]) || text[k] }));
  };
  let end = units.length;
  while (end > 0 && !units[end - 1].trim() && end - 1 !== o.cursor) end--;
  const range = (a, b) => Array.from({ length: b - a }, (_, k) => a + k);
  const blanks = range(end, units.length).map((i) => ({ i, text: units[i] }));
  if (!o.selfOrdered) return [...blanks, ...lay(range(0, end))];
  // One string per cell and no marks in a prefix, so its length counts cells.
  let from = [...LINE_PREFIX.exec(line)[0]].length;
  if (Number.isInteger(o.cursor) && o.cursor < from) from = o.cursor;
  const body = range(from, end);
  return [...blanks, ...lay(undoSelfOrder(pick(units, body)).map((k) => body[k])), ...lay(range(0, from))];
}

/** Is this cell where the cursor is? Claude Code hides the terminal's cursor and draws its own, a cell in inverse. */
const isCursor = (el) => !!el.classList && (el.classList.contains("xterm-cursor") || el.classList.contains("xterm-bg-257"));

/**
 * Put one rendered xterm row (a div of spans) in visual order. Rows without right-to-left text are left alone.
 * `rtl` ({ selfOrdered }) lays the row out right to left, from the right edge, instead.
 */
export function fixRow(row, rtl = null) {
  if (!row) return;
  row.classList.remove("row-rtl");
  if (!RTL.test(row.textContent || "")) return;
  const cells = [];
  for (const node of [...row.childNodes]) {
    const text = node.textContent || "";
    const parts = text.match(/\P{M}\p{M}*/gu) || [];
    if (node.nodeType !== 1 || node.children.length || parts.length <= 1) {
      if (node.nodeType === 3) {
        for (const p of parts) { const s = document.createElement("span"); s.textContent = p; cells.push({ el: s, text: p }); }
      } else {
        cells.push({ el: node, text: text || " " });
      }
      continue;
    }
    for (const p of parts) {
      const s = node.cloneNode(false);
      s.textContent = p;
      cells.push({ el: s, text: p });
    }
  }
  if (rtl) {
    const at = cells.findIndex((c) => isCursor(c.el));
    const laid = rtlRow(cells.map((c) => c.text.replace(/\u00a0/g, " ")), { selfOrdered: rtl.selfOrdered, cursor: at >= 0 ? at : undefined });
    if (laid) {
      for (const c of laid) if (PAIRS[c.text]) cells[c.i].el.textContent = c.text;
      row.replaceChildren(...laid.map((c) => cells[c.i].el));
      row.classList.add("row-rtl");
      return;
    }
    if (rtl.selfOrdered) return;
  }
  const cursor = cells.findIndex((c) => c.el.classList && c.el.classList.contains("xterm-cursor"));
  const order = visualOrder(cells.map((c) => c.text), { cursor: cursor >= 0 ? cursor : undefined });
  row.replaceChildren(...order.map((i) => cells[i].el));
}

/**
 * Keep a terminal's rows in visual order after every render. Both are asked on each render: `enabled()` is false while
 * the session runs a program that orders right-to-left text itself, `forced()` is true while its rows are to be laid
 * out right to left. Returns the disposable.
 */
export function attachBidi(term, enabled = () => true, forced = () => false) {
  return term.onRender(({ start, end }) => {
    const reorder = enabled();
    const rtl = forced() ? { selfOrdered: !reorder } : null;
    const rows = term.element && term.element.querySelector(".xterm-rows");
    if (!rows) return;
    for (let i = start; i <= end; i++) {
      try {
        if (reorder || rtl) fixRow(rows.children[i], rtl);
        else rows.children[i].classList.remove("row-rtl");
      } catch {}
    }
  });
}
