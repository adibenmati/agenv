const { describe, it, before } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { pathToFileURL } = require("url");

let visualOrder, rtlRow;
before(async () => {
  ({ visualOrder, rtlRow } = await import(pathToFileURL(path.join(__dirname, "../../public/modules/bidi.js")).href));
});

const cells = (s) => s.match(/\P{M}\p{M}*/gu) || [];
const shown = (s) => { const u = cells(s); return visualOrder(u).map((i) => u[i]).join(""); };

describe("terminal bidi: right-to-left text in visual order", () => {
  it("leaves left-to-right text alone", () => {
    assert.equal(shown("echo hello 123 | grep -v x"), "echo hello 123 | grep -v x");
  });

  it("shows a Hebrew word right to left", () => {
    assert.equal(shown("שלום"), "םולש");
  });

  it("keeps the words of a Hebrew phrase in reading order, with English around it untouched", () => {
    assert.equal(shown("echo שלום עולם hello"), "echo םלוע םולש hello");
  });

  it("keeps numbers left to right inside Hebrew text", () => {
    assert.equal(shown("שלום 123"), "123 םולש");
    assert.equal(shown("יש 1,000 שורות"), "תורוש 1,000 שי");
  });

  it("keeps box borders and trailing spaces where they are", () => {
    assert.equal(shown("│ > שלום עולם     │"), "│ > םלוע םולש     │");
  });

  it("moves a letter together with its vowel marks", () => {
    assert.equal(shown("שָלוֹם"), "םוֹלשָ");
  });

  it("draws the cursor at the left edge of Hebrew being typed, where the next letter goes", () => {
    const u = cells("echo שלום  ");
    const v = visualOrder(u, { cursor: 9 }).map((i) => (i === 9 ? "|" : u[i])).join("");
    assert.equal(v, "echo |םולש ");
  });

  it("leaves the cursor alone after English, or when it sits on a letter", () => {
    const a = cells("echo hello  ");
    assert.deepEqual(visualOrder(a, { cursor: 10 }), a.map((_, i) => i));
    const b = cells("שלום");
    assert.deepEqual(visualOrder(b, { cursor: 2 }), [3, 2, 1, 0]);
  });

  it("returns every cell exactly once", () => {
    const u = cells("a שלום 12 b עולם, c");
    assert.deepEqual([...visualOrder(u)].sort((a, b) => a - b), u.map((_, i) => i));
  });
});

// The rows are what Claude Code 2.1 draws for these texts (captured from its terminal output): Hebrew already in visual
// order, each line with the direction of its first letter, bullets and numbers on the left, brackets not mirrored.
describe("forced right-to-left rows", () => {
  const rev = (s) => cells(s).reverse().join("");
  const forced = (s, o = {}) => { const r = rtlRow(cells(s), o); return r && r.map((c) => c.text).join(""); };
  const claude = (s, o = {}) => forced(s, { selfOrdered: true, ...o });

  it("puts Claude's bullet on the right and keeps its Hebrew, with brackets the right way round", () => {
    const drawn = "● ." + rev("שורות") + " 12.5 " + rev("של") + " )" + rev("קצרה") + "( " + rev("בדיקה");
    assert.equal(claude(drawn), "." + rev("שורות") + " 12.5 " + rev("של") + " (" + rev("קצרה") + ") " + rev("בדיקה") + " ●");
  });

  it("puts list markers and indentation on the right, numbers still readable", () => {
    assert.equal(claude("  - ." + rev("פריט")), "." + rev("פריט") + " -  ");
    assert.equal(claude("  1. .Start " + rev("לחץ על")), ".Start " + rev("לחץ על") + " .1  ");
    assert.equal(claude("  12. " + rev("שלב")), rev("שלב") + " .12  ");
    assert.equal(claude("  " + rev("המשך שורה")), rev("המשך שורה") + "  ");
  });

  it("turns a Hebrew line that starts with an English word right to left", () => {
    assert.equal(claude("  - Chrome " + rev("פותח את הדף") + "."), "." + rev("פותח את הדף") + " Chrome -  ");
  });

  it("moves the coloured blanks after the text to the left", () => {
    assert.equal(claude("❯ ?" + rev("מה") + "   "), "   ?" + rev("מה") + " ❯");
  });

  it("keeps the cursor cell where the next letter goes", () => {
    const u = cells("❯  " + rev("מה"));
    const at = (o) => rtlRow(u, { selfOrdered: true, ...o }).findIndex((c) => c.i === 2);
    assert.equal(at({ cursor: 2 }), 0);
    const indented = cells("   " + rev("מה"));
    assert.equal(rtlRow(indented, { selfOrdered: true, cursor: 2 }).findIndex((c) => c.i === 2), 0);
  });

  it("lays out text of a program that does not order Hebrew itself", () => {
    assert.equal(forced("• שלום (עולם) Chrome 50%."), ".Chrome 50% (" + rev("עולם") + ") " + rev("שלום") + " •");
    assert.equal(forced("הנחה 50% היום"), rev("היום") + " 50% " + rev("הנחה"));
    assert.equal(forced("Chrome פותח דף"), rev("פותח דף") + " Chrome");
  });

  it("leaves English rows, tables and lines alone", () => {
    assert.equal(claude("● Plain English (text)."), null);
    assert.equal(claude("│ " + rev("צבע") + " │ x │"), null);
    assert.equal(claude("──── " + rev("שם") + " ─"), null);
  });

  it("returns every cell exactly once", () => {
    for (const selfOrdered of [true, false]) for (const t of ["  1. Chrome " + rev("פותח") + " 10:30 (x)  ", "❯ ?" + rev("מה עם") + " Chrome " + rev("היום")]) {
      const u = cells(t);
      assert.deepEqual(rtlRow(u, { selfOrdered }).map((c) => c.i).sort((a, b) => a - b), u.map((_, i) => i));
    }
  });
});
