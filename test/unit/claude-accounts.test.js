// test/unit/claude-accounts.test.js — ClaudeAccounts: named Claude subscriptions (setup-token), their spawn env, conversation → account map
"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { ClaudeAccounts, parseSetupToken, TOKEN_RE } = require("../../dist/claude/ClaudeAccounts");

const T1 = "sk-ant-oat01-" + "a".repeat(30) + "WXYZ";
const T2 = "sk-ant-oat01-" + "b".repeat(30) + "_-QR";

function rig(initial) {
  let data = initial;
  const store = { load: () => (data === undefined ? { accounts: [], conversations: {} } : data), save: (d) => { data = d; } };
  const svc = new ClaudeAccounts({ store, now: () => 1234 });
  return { svc, store, data: () => data };
}
const reject = (fn, status) => assert.throws(fn, (e) => e.status === status, `expected HttpError ${status}`);

describe("ClaudeAccounts", () => {
  it("adds, lists without the token, renames, replaces the token, removes", () => {
    const { svc } = rig();
    const a = svc.add("acme", T1);
    assert.match(a.id, /^[0-9a-f]+$/);
    assert.deepEqual(svc.list(), [{ id: a.id, name: "acme", created: 1234, tokenHint: T1.slice(-4) }]);
    assert.ok(!JSON.stringify(svc.list()).includes("token\""), "list() must not carry the token");
    assert.ok(!JSON.stringify(svc.list()).includes(T1));
    assert.deepEqual(svc.get(a.id), svc.list()[0]);
    assert.equal(svc.has(a.id), true);
    assert.equal(svc.has("nope"), false);
    assert.equal(svc.get("nope"), undefined);

    const renamed = svc.update(a.id, { name: "Acme Corp" });
    assert.equal(renamed.name, "Acme Corp");
    assert.equal(renamed.tokenHint, T1.slice(-4));
    const replaced = svc.update(a.id, { token: T2 });
    assert.equal(replaced.name, "Acme Corp");
    assert.equal(replaced.tokenHint, T2.slice(-4));
    assert.deepEqual(svc.envFor(a.id), { CLAUDE_CODE_OAUTH_TOKEN: T2, ANTHROPIC_API_KEY: "" });
    reject(() => svc.update("nope", { name: "x" }), 404);
    reject(() => svc.update(a.id, { token: "bad" }), 400);
    reject(() => svc.update(a.id, { name: "default" }), 400);

    svc.remove(a.id);
    assert.deepEqual(svc.list(), []);
    reject(() => svc.remove(a.id), 404);
  });

  it("refuses bad names, the reserved name default, duplicates (any case) and malformed tokens", () => {
    const { svc } = rig();
    reject(() => svc.add("", T1), 400);
    reject(() => svc.add("Default", T1), 400);
    reject(() => svc.add("x".repeat(49), T1), 400);
    reject(() => svc.add("a/b", T1), 400);
    reject(() => svc.add(42, T1), 400);
    svc.add("acme", T1);
    reject(() => svc.add("ACME", T2), 409);
    reject(() => svc.add("b", "sk-ant-api03-xxxxxxxxxxxxxxxxxxxxxxxx"), 400);
    reject(() => svc.add("b", null), 400);
    const b = svc.add("b", T2);
    reject(() => svc.update(b.id, { name: "Acme" }), 409);
    assert.equal(svc.update(b.id, { name: "B" }).name, "B", "renaming to a different case of its own name is fine");
    assert.equal(svc.list().length, 2);
  });

  it("envFor gives the token and an empty ANTHROPIC_API_KEY; nothing for default or a removed account", () => {
    const { svc } = rig();
    const a = svc.add("acme", T1);
    assert.deepEqual(svc.envFor(a.id), { CLAUDE_CODE_OAUTH_TOKEN: T1, ANTHROPIC_API_KEY: "" });
    assert.deepEqual(svc.envFor(null), {});
    assert.deepEqual(svc.envFor(undefined), {});
    assert.deepEqual(svc.envFor("unknown"), {});
    svc.remove(a.id);
    assert.deepEqual(svc.envFor(a.id), {});
  });

  it("remembers which account a conversation ran on and finds it from a --resume command", () => {
    const { svc } = rig();
    const a = svc.add("acme", T1);
    const conv = "0f3c9a2e-1b4d-4e5f-8a6b-7c8d9e0f1a2b";
    svc.remember(conv, a.id);
    assert.equal(svc.forConversation(conv), a.id);
    assert.equal(svc.forCommand(`claude --resume ${conv} --model opus`), a.id);
    assert.equal(svc.forCommand("claude"), null);
    assert.equal(svc.forCommand(null), null);
    assert.equal(svc.forCommand(undefined), null);
    assert.equal(svc.forConversation("never-seen"), null);

    svc.remove(a.id);
    assert.equal(svc.forConversation(conv), a.id, "the recorded id survives the account's removal");
    assert.deepEqual(svc.envFor(svc.forConversation(conv)), {});

    svc.remember(conv, null);
    assert.equal(svc.forConversation(conv), null);
  });

  it("persists through the store (a new instance over the same data sees the accounts and the map)", () => {
    const r = rig();
    const a = r.svc.add("acme", T1);
    r.svc.remember("conv-1", a.id);
    const again = new ClaudeAccounts({ store: r.store });
    assert.deepEqual(again.list(), r.svc.list());
    assert.deepEqual(again.envFor(a.id), { CLAUDE_CODE_OAUTH_TOKEN: T1, ANTHROPIC_API_KEY: "" });
    assert.equal(again.forConversation("conv-1"), a.id);
    assert.equal(r.data().accounts[0].token, T1, "the token is kept in the (encrypted) store");
  });

  it("starts empty over a store with missing or malformed data", () => {
    for (const d of [{}, { accounts: null, conversations: null }, null]) {
      const { svc } = rig(d);
      assert.deepEqual(svc.list(), []);
      assert.equal(svc.forConversation("x"), null);
      svc.add("acme", T1);
      assert.equal(svc.list().length, 1);
    }
  });

  it("parseSetupToken reads a token split by cursor codes and survives a redrawn screen", () => {
    const half = "A".repeat(20);
    const tok = "sk-ant-oat01-" + half + half;
    const full = "Your OAuth token (valid for 1 year):\r\n\r\n\x1b[1msk-ant-oat01-" + half + "\r\n\x1b[1G\x1b[2K" + half + "\x1b[22m\r\n\r\nStore this token securely.";
    assert.equal(parseSetupToken(full), tok);
    // A first frame that stopped half-way, then the whole screen drawn again: the last start before the end wins.
    const partial = "Your OAuth token (valid for 1 year):\r\n\r\nsk-ant-oat01-AAAA";
    assert.equal(parseSetupToken(partial + "\x1b[3A\x1b[1G\x1b[J" + full), tok);
  });

  it("parseSetupToken reads the token between the markers, also when wrapped across lines", () => {
    const screen = "\x1b[2J\x1b[1;1H\x1b[32mYour OAuth token (valid for 1 year):\x1b[0m\r\n\r\n  sk-ant-oat01-AAAAAAAAAA\r\nBBBBBBBBBBBBBBBB\r\n\r\nStore this token securely. You won't be able to see it again.";
    assert.equal(parseSetupToken(screen), "sk-ant-oat01-AAAAAAAAAABBBBBBBBBBBBBBBB");
    assert.equal(parseSetupToken("Your OAuth token (valid for 1 year):\r\n  sk-ant-oat01-AAAAAAAAAABBBBBBBBBBBBBBBB\r\n"), null, "no end marker yet");
    assert.equal(parseSetupToken("Your OAuth token (valid for 1 year):\r\n  not a token at all\r\nStore this token securely."), null);
    assert.equal(parseSetupToken("Paste code here if prompted >"), null);
    assert.ok(TOKEN_RE.test(T1));
    assert.ok(!TOKEN_RE.test("sk-ant-oat01-short"));
  });
});

describe("ClaudeAccounts.onAccount", () => {
  it("answers for many conversations from one store load, and ignores later changes", () => {
    const { svc, store } = rig({ accounts: [], conversations: { c1: "acme0001", c2: "gone0000" } });
    let loads = 0; const load = store.load; store.load = () => { loads++; return load(); };
    const acme = svc.onAccount("acme0001"), gone = svc.onAccount("gone0000"), none = svc.onAccount("default");
    assert.equal(loads, 3, "one load per predicate built");
    loads = 0;
    const ids = ["c1", "c2", "c3", ...Array.from({ length: 1000 }, (_, i) => "x" + i)];
    assert.deepEqual(ids.filter(acme), ["c1"]); assert.deepEqual(ids.filter(gone), ["c2"]);
    assert.equal(ids.filter(none).length, 1001, "unmapped conversations are the default account's");
    assert.equal(none("toString"), true, "an id that is an Object.prototype name is not a mapping");
    assert.equal(loads, 0, "filtering never touches the store");
  });
});
