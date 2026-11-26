// test/unit/layout.test.js — the split-pane tree: putting a pane (or a whole tab's tree) beside another one, and which
// side of a pane a drop lands on.
const { describe, it, before } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { pathToFileURL } = require("url");

let L;
before(async () => { L = await import(pathToFileURL(path.join(__dirname, "../../public/modules/layout.js")).href); });

// The tree as a short string: leaves by session id, splits as h(..) / v(..).
const show = (n) => n.type === "leaf" ? String(n.sessionId) : `${n.direction}(${show(n.children[0])},${show(n.children[1])})`;

describe("insertBeside", () => {
  it("splits a lone pane, the new one on the side it was dropped", () => {
    for (const [side, want] of [["right", "h(1,2)"], ["left", "h(2,1)"], ["bottom", "v(1,2)"], ["top", "v(2,1)"]]) {
      let root = L.makeLeaf("p1", 1);
      assert.equal(L.insertBeside(root, "p1", L.makeLeaf("p2", 2), side, (r) => { root = r; }), true);
      assert.equal(show(root), want, side);
    }
  });

  it("splits only the target pane inside a bigger layout", () => {
    let root = L.makeSplit("h", 0.5, L.makeLeaf("p1", 1), L.makeLeaf("p2", 2));
    L.insertBeside(root, "p2", L.makeLeaf("p3", 3), "bottom", (r) => { root = r; });
    assert.equal(show(root), "h(1,v(2,3))");
  });

  it("takes a whole tree (a tab's panes)", () => {
    let root = L.makeLeaf("p1", 1);
    const other = L.makeSplit("v", 0.5, L.makeLeaf("p2", 2), L.makeLeaf("p3", 3));
    L.insertBeside(root, "p1", other, "right", (r) => { root = r; });
    assert.equal(show(root), "h(1,v(2,3))");
    assert.equal(L.leafCount(root), 3);
  });

  it("moving a pane within a layout: take it out, put it back elsewhere", () => {
    let root = L.makeSplit("h", 0.5, L.makeLeaf("p1", 1), L.makeSplit("v", 0.5, L.makeLeaf("p2", 2), L.makeLeaf("p3", 3)));
    const leaf = L.findLeafByPane(root, "p3");
    L.closeNode(root, "p3", (r) => { root = r; });
    assert.equal(show(root), "h(1,2)");
    L.insertBeside(root, "p1", leaf, "top", (r) => { root = r; });
    assert.equal(show(root), "h(v(3,1),2)");
    assert.equal(L.findLeafByPane(root, "p3"), leaf, "the same pane (and its terminal) moved");
  });

  it("does nothing for a pane that is not there", () => {
    let root = L.makeLeaf("p1", 1);
    assert.equal(L.insertBeside(root, "nope", L.makeLeaf("p2", 2), "right", (r) => { root = r; }), false);
    assert.equal(show(root), "1");
  });
});

describe("nearestSide", () => {
  const rect = { left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100 };
  it("picks the edge the pointer is closest to, relative to the pane's size", () => {
    assert.equal(L.nearestSide(rect, 10, 50), "left");
    assert.equal(L.nearestSide(rect, 190, 50), "right");
    assert.equal(L.nearestSide(rect, 100, 5), "top");
    assert.equal(L.nearestSide(rect, 100, 95), "bottom");
    // 30px from the left of a 200px-wide pane (15%) beats 20px from the top of a 100px-tall one (20%)
    assert.equal(L.nearestSide(rect, 30, 20), "left");
  });
});
