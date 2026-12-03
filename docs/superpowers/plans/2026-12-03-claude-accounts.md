# Claude Accounts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Open an agenv terminal on a chosen Claude subscription (a named account holding a `claude setup-token` token), keep it on that account for its whole life, and leave Default terminals exactly as they are today.

**Architecture:** A `ClaudeAccounts` service owns the encrypted account list (`~/.agenv-claude-accounts.enc`) and a conversation-id → account map. A session stores `claudeAccountId`; the existing `sessionEnv` hook adds `CLAUDE_CODE_OAUTH_TOKEN` for it on every wake/restart. Adding an account runs `claude setup-token` in a temporary, never-persisted session with a throwaway `CLAUDE_CONFIG_DIR`, and reads the token from its output.

**Tech Stack:** TypeScript (src → dist via `tsc`), Express, node:test, vanilla ES modules in `public/`, Playwright e2e (`test/e2e`).

**Spec:** `docs/superpowers/specs/2026-12-03-claude-accounts-design.md`

## Global Constraints

- With no account chosen a terminal gets **no** extra environment variables (today's behaviour); existing sessions untouched.
- Account env: `CLAUDE_CODE_OAUTH_TOKEN=<token>` and `ANTHROPIC_API_KEY=` (empty).
- Token format: `^sk-ant-oat01-[A-Za-z0-9_-]{20,}$`.
- Account name: 1-48 chars, letters/digits/space/`-`/`_`, unique case-insensitively; `default` (any case) is reserved.
- agenv never puts a token in logs, API responses, `~/.agenv-state.enc`, the archive, history, or the sign-in session's scrollback. (A user's own `env` in an account tab may print it; no redaction — user decision.)
- No automatic switching between accounts.
- Tests: never the real HOME (`makeTempHome` / `AGENV_HOME`), never the real `claude` (fake on PATH), never kill all `node.exe`.
- Every new route goes in `test/routes.inventory.json`; every new write route prefix in `WRITE_PATHS` (`src/security/AuthService.ts:24`).
- `npm test` builds first (`pretest`); unit tests import from `dist/`.

## Review Focus

1. A session restored after an agenv restart (sleeping tab woken later) still starts with its account's token — pinned in Task 2 ("restart keeps the account").
2. An account removed while sleeping tabs use it: they wake on Default, nothing throws, the list shows "removed account" — Task 2 + Task 3 tests.
3. The setup-token screen wraps the token across lines at the terminal width — Task 1 `parseSetupToken` wrapped-token test.
4. The sign-in tab is closed by the user before signing in: the pending sign-in is dropped and its temp folder deleted — Task 3 test.
5. A reopened/forked conversation that ran on an account continues on it (archive reopen, `/fork`, search resume all go through `--resume <id>`) — Task 2 test via `claude --resume <id>` run command.

---

### Task 1: `ClaudeAccounts` service

**Files:**
- Create: `src/claude/ClaudeAccounts.ts`
- Test: `test/unit/claude-accounts.test.js`

**Interfaces:**
- Consumes: `JsonStore<T>` (`src/core/JsonStore.ts`, as built by `file(...)` in `src/runtime.ts`), `HttpError`, `ClaudeLinker.idFromCommand(cmd): string | null` (static, `src/claude/ClaudeLinker.ts`).
- Produces:
  - `interface ClaudeAccountView { id: string; name: string; created: number; tokenHint: string }` (tokenHint = last 4 chars)
  - `interface ClaudeAccountsData { accounts: { id; name; created; token }[]; conversations: Record<string, string> }`
  - `class ClaudeAccounts { constructor(o: { store: JsonStore<ClaudeAccountsData>; now?: () => number }) }`
    - `list(): ClaudeAccountView[]`, `get(id): ClaudeAccountView | undefined`, `has(id): boolean`
    - `add(name: unknown, token: unknown): ClaudeAccountView` — 400 on bad name/token, 409 on duplicate name
    - `update(id, b: { name?: unknown; token?: unknown }): ClaudeAccountView` — 404 unknown id
    - `remove(id): void` — 404 unknown (the "in use by a live session" 409 is the route's job, Task 3)
    - `envFor(accountId: string | null | undefined): Record<string, string>` — `{}` for null/unknown id
    - `remember(conversationId: string, accountId: string | null): void` — null deletes the entry
    - `forConversation(conversationId): string | null` — the recorded id, even if that account was removed since (the session then starts on Default via `envFor`, and the UI shows "removed account" and a toast)
    - `forCommand(cmd: string | null | undefined): string | null` — `forConversation(ClaudeLinker.idFromCommand(cmd))`
  - `export function parseSetupToken(screen: string): string | null`
  - `export const TOKEN_RE = /^sk-ant-oat01-[A-Za-z0-9_-]{20,}$/`

- [ ] **Step 1: Write the failing tests** (`rig()` = an in-memory store `{ load: () => data, save: (d) => { data = d } }`)

```js
it("adds, lists without the token, renames, replaces the token, removes")
  // add("acme", T1) → list() = [{ id, name:"acme", created, tokenHint: T1.slice(-4) }]; no key "token" anywhere in list()
it("refuses bad names, the reserved name default, duplicates (any case) and malformed tokens")
  // add("", T)→400, add("Default", T)→400, add("x".repeat(49), T)→400, add("a/b", T)→400
  // add("acme",T); add("ACME",T2)→409; add("b","sk-ant-api03-xxxxxxxxxxxxxxxxxxxxxxxx")→400
it("envFor gives the token and an empty ANTHROPIC_API_KEY; nothing for default or a removed account")
  // envFor(id) deepEqual { CLAUDE_CODE_OAUTH_TOKEN: T1, ANTHROPIC_API_KEY: "" }; envFor(null) = {}; after remove(id) envFor(id) = {}
it("remembers which account a conversation ran on and finds it from a --resume command")
  // remember("abc-123", id); forCommand("claude --resume abc-123 --model opus") === id; forCommand("claude") === null
  // after remove(id): forConversation("abc-123") === id, envFor(id) deepEqual {}
it("persists through the store (a new instance over the same data sees the accounts and the map)")
it("parseSetupToken reads the token between the markers, also when wrapped across lines")
  // screen = "\x1b[2J...Your OAuth token (valid for 1 year):\r\n\r\n  sk-ant-oat01-AAAAAAAAAA\r\nBBBBBBBBBBBBBBBB\r\n\r\nStore this token securely. You won't be able to see it again."
  //   → "sk-ant-oat01-AAAAAAAAAABBBBBBBBBBBBBBBB"
  // no end marker yet → null; text between markers that fails TOKEN_RE → null
```

- [ ] **Step 2: Run** `npm run build && node --test test/unit/claude-accounts.test.js` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `src/claude/ClaudeAccounts.ts`. Ids via `src/core/ids.ts` (same helper agents use). `parseSetupToken`: strip ANSI (`STRIP_ANSI` from `src/sessions/OutputAnalyzer.ts`), take the text between `Your OAuth token (valid for 1 year):` and `Store this token securely`, remove all whitespace, return it if it matches `TOKEN_RE`.
- [ ] **Step 4: Run** the same command — Expected: PASS.
- [ ] **Step 5: Commit** `feat(accounts): ClaudeAccounts store, token env and setup-token parser`

---

### Task 2: Sessions carry an account

**Files:**
- Modify: `src/sessions/Session.ts` (field, `toPersisted`, `toListItem`), `src/core/types.ts` (`PersistedSession.claudeAccountId?`, `ArchiveEntry.claudeAccountId?`), `src/sessions/SessionManager.ts` (`CreateOptions.claudeAccountId?`, option `accountFor?`, restore, archive entry), `src/runtime.ts` (store file, service, `sessionEnv`, bus listener, `AppDeps`), `src/http/AppDeps.ts`, `src/http/routes/sessions.ts` (POST/PUT), `src/messaging/MessageService.ts` (`Peer.account`), `src/cli/messaging.ts` (print it)
- Test: `test/claude-accounts-api.test.js` (new, real server), `test/unit/messages.test.js` (peer account)

**Interfaces:**
- Consumes: Task 1 `ClaudeAccounts`.
- Produces:
  - `Session.claudeAccountId: string | null` (default null), persisted and in `toListItem` as `claudeAccountId`.
  - `SessionManagerOptions.accountFor?: (o: CreateOptions) => string | null` — used by `create()` only when `o.claudeAccountId === undefined`; runtime wires it to `accounts.forCommand(o.runCommand)`.
  - `AppDeps.accounts: ClaudeAccounts`
  - `POST /api/sessions` body `claudeAccount?: string | null` (unknown id → 400); response adds `claudeAccountId`.
  - `PUT /api/sessions/:id` body `claudeAccount: string | null` → stored; takes effect on next wake/restart.
  - Runtime: `sessionEnv(s)` = existing vars + `accounts.envFor(s.claudeAccountId)`; `bus.on("changed", s => s.claudeSessionId && accounts.remember(s.claudeSessionId, s.claudeAccountId))`.
  - `Peer.account: string` (account name, `""` for default or removed).

- [ ] **Step 1: Write the failing API tests.** A session's shell env is observed by creating it with `command: 'node -e "require(\'fs\').writeFileSync(process.argv[1], process.env.CLAUDE_CODE_OAUTH_TOKEN || \'none\')" <file>'` and waiting for the file. Accounts are added with `POST /api/claude-accounts` (Task 3) — so seed them instead by writing the store file directly before `startServer({ home })`; write it with the server's `Crypto` (`dist/core/Crypto`) and `~/.agenv.key` in that home.

```js
it("a session with no account gets no token (today's behaviour)")          // file === "none"
it("a session on an account gets that account's token")                      // file === T1
it("POST with an unknown account is refused")                                // 400
it("restart keeps the account")    // stop server, startServer({ home }) again, wake the restored session (open its WS or POST /api/sessions/:id/restart), env file === T1
it("a conversation that ran on an account continues on it")
  // create session on acme with command "claude --resume conv-1" (fake claude on PATH that just sleeps); PUT nothing;
  // then POST /api/sessions { command: "claude --resume conv-1" } with no claudeAccount → response.claudeAccountId === acme
it("an account removed while a sleeping tab uses it: the tab wakes on Default")   // env file === "none", list item still has the id
it("the token is never in GET /api/sessions, the state file or the archive")       // search raw responses / decrypted files for T1
```
```js
// test/unit/messages.test.js
it("peers carry the account name of each session")  // sessions get claudeAccountId; svc built with accountName: (id) => ...; peers()[i].account
```

- [ ] **Step 2: Run** `npm run build && node --test test/claude-accounts-api.test.js test/unit/messages.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement.** `MessageServiceOptions.accountName?: (id: string | null) => string`. `SessionManager.create` sets `claudeAccountId = o.claudeAccountId !== undefined ? o.claudeAccountId : (this.o.accountFor?.(o) ?? null)`. Duplicated/split sessions: the UI passes the source's account (Task 5).
- [ ] **Step 4: Run** the tests, then `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(accounts): sessions start on their Claude account and keep it`

---

### Task 3: Account routes and the sign-in session

**Files:**
- Create: `src/http/routes/claudeAccounts.ts`, `src/claude/AccountSignIn.ts`
- Modify: `src/http/createApp.ts`, `src/security/AuthService.ts` (`WRITE_PATHS` += `/api/claude-accounts`), `src/sessions/Session.ts` (`ephemeral` flag), `src/sessions/SessionManager.ts` (ephemeral: not in state, no archive entry, scrollback never saved), `src/runtime.ts`, `test/routes.inventory.json`
- Test: `test/claude-accounts-api.test.js` (extend), `test/fixtures/fake-claude-setup-token.js` (new)

**Interfaces:**
- Consumes: Task 1, Task 2, `SessionManager.create/delete`, `bus` `output`/`deleted`, `gateway.broadcastEvent`.
- Produces:
  - `GET /api/claude-accounts` → `Array<ClaudeAccountView & { inUse: number }>` (inUse = sessions with that id, live or sleeping)
  - `POST /api/claude-accounts` `{ name, token }` → view (paste path)
  - `PUT /api/claude-accounts/:id` `{ name?, token? }` → view
  - `DELETE /api/claude-accounts/:id` → 409 `"<name> is used by a running terminal"` when a **live** session uses it; else `{ ok: true }`
  - `POST /api/claude-accounts/sign-in` `{ name }` → `{ sessionId }` (name validated up front exactly as `add` would, 400/409 before any session starts)
  - Broadcast event `claude-accounts-updated` after any change and when a sign-in finishes (payload-free; UI reloads).
  - `class AccountSignIn { constructor(o: { sessions; bus; accounts; onChange; tmpRoot?: string }); start(name): { sessionId: number } }` — creates an ephemeral session named `Sign in: <name>` running `claude setup-token`, with env `CLAUDE_CONFIG_DIR=<fresh temp dir>`, `ANTHROPIC_API_KEY=`, `CLAUDE_CODE_OAUTH_TOKEN=`; buffers that session's output (cap 64 KB), on `parseSetupToken` success: `accounts.add(name, token)`, delete the session, remove the temp dir, `onChange()`. On the session's `deleted` without a token: remove the temp dir, drop the pending entry.
  - `Session.ephemeral: boolean` + `Session.extraEnv: Record<string,string> | null` (not persisted); runtime `sessionEnv` merges `s.extraEnv` last.

- [ ] **Step 1: Write the failing tests.** The fake `claude` (`.cmd` + sh wrapper on PATH, like `fakeCodexDir` in `test/messages-api.test.js`) prints `Your OAuth token (valid for 1 year):\n\nsk-ant-oat01-` + 40 × `A` + `\n\nStore this token securely. You won't be able to see it again.\n` and records `process.env.CLAUDE_CONFIG_DIR` to a file, then sleeps.

```js
it("add, rename, replace token, list (no tokens, inUse counts), delete")
it("delete is refused while a live terminal uses the account")      // 409
it("sign-in runs claude setup-token in a throwaway config folder and saves the account")
  // POST sign-in {name:"acme"} → sessionId; waitFor GET list has "acme"; the session is gone from GET /api/sessions;
  // recorded CLAUDE_CONFIG_DIR !== <home>/.claude and no longer exists
it("the sign-in session leaves nothing behind: not in the state file, not in the archive, no scrollback file")
it("closing the sign-in tab before a token appears drops it and deletes its folder")   // fake variant that never prints a token
it("sign-in with a bad or taken name is refused before anything starts")            // 400 / 409, no session created
it("routes are in WRITE_PATHS: a read-only tunnel cannot add an account")           // x-forwarded-for + readOnly → 403
```

- [ ] **Step 2: Run** `npm run build && node --test test/claude-accounts-api.test.js test/routes.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement**, add the five routes to `test/routes.inventory.json`.
- [ ] **Step 4: Run** the tests, then `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(accounts): manage Claude accounts and sign in with claude setup-token`

---

### Task 4: Usage by account

**Files:**
- Modify: `src/claude/UsageService.ts` (`query` option), `src/http/routes/claude.ts` (`account` query param)
- Test: `test/claude-usage.test.js` (extend) or `test/unit/transcripts.test.js` — whichever already builds a `UsageService` over fixture transcripts

**Interfaces:**
- Consumes: `ClaudeAccounts.forConversation`.
- Produces: `UsageService.query(o: { from?; to?; provider?; conversation?: (conversationId: string) => boolean })` — conversation id = transcript basename without `.jsonl`. `GET /api/claude-usage?account=<id|default>`: `<id>` keeps conversations mapped to it; `default` keeps unmapped ones; absent = all (unchanged).

- [ ] **Step 1: Failing tests**

```js
it("account=<id> counts only conversations that ran on that account")
it("account=default counts only conversations on no account; no param counts all, as before")
```
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS, then `npm test`.
- [ ] **Step 5: Commit** `feat(accounts): split usage by Claude account`

---

### Task 5: UI

**Files:**
- Create: `public/modules/accounts.js`
- Modify: `public/app.js` (init, every new-terminal flow, archive reopen, settings), `public/modules/tabs.js` (`createWorkspace`, `splitActivePane` pass an account; badge in `updatePaneHeader` and tab label), `public/modules/sessions.js` (card badge; details row with an account select + "takes effect on Restart"), `public/modules/messages.js` (peer account), `public/modules/extensions.js` (cost panel account select → `account` param), `public/index.html` (Settings group "Claude accounts", CSS)
- Test: `test/e2e/claude-accounts.e2e.js` (new; add to `test/e2e/run-all.js` `flows`)

**Interfaces:**
- Consumes: Task 2/3 APIs, broadcast `claude-accounts-updated`.
- Produces (`accounts.js`):
  - `init({ showToast, openSessionTab })`, `refresh(): Promise<void>`, `list(): Account[]`, `nameOf(id): string` (`""` default, `"removed account"` for unknown ids)
  - `pick(anchorEl?): Promise<string | null | undefined>` — resolves `null` (Default) **immediately with no UI when there are no accounts**; otherwise a small menu: "Default (your Claude login)" first and preselected, then accounts; Esc → `undefined` (cancel).
  - `badge(accountId): string` — HTML for a small coloured badge (`""` for default); colour from a hash of the id.
  - `renderSettings(el)` — list (name, `…tokenHint`, in use by N), Add (name → `POST sign-in` then open the returned session as a tab, with the note "Sign in with the other company's claude.ai login — copy the link into a browser profile or private window signed in to that account"), "Paste a token" (name + token → `POST /api/claude-accounts`), Rename, Replace token, Remove (shows the 409 message).
- Rules: the "+" new tab, new-session dialog, split "new terminal", palette "New terminal" and folder "open terminal here" call `pick()` and pass `claudeAccount` (cancel = do nothing). Split/duplicate of an account session passes that session's account without asking. Archive reopen sends no `claudeAccount` (the server's `--resume` rule decides). Badge tooltip: "Runs on the <name> Claude subscription. Don't run /login in this tab — it would change your main login."

- [ ] **Step 1: Write the failing e2e** (real server, temp home, fake `claude` from Task 3 on PATH, accounts seeded through `POST /api/claude-accounts`):

```js
ok(noMenuWithoutAccounts)          // with 0 accounts, "+" opens a tab directly, no picker
ok(pickerListsDefaultFirst)        // after adding "acme": "+" shows the menu, Default preselected
ok(tabBadgeShowsAccount)           // choosing acme → tab and pane header show an "acme" badge; session list item has claudeAccountId
ok(splitInheritsAccount)           // split that pane → the new pane's session has the same claudeAccountId, no picker
ok(settingsListsAccount)           // Settings → Claude accounts lists acme with "…AAAA" and "in use by 2"
ok(signInOpensTab)                 // Add → name "beta" → a "Sign in: beta" tab opens; fake prints a token; tab closes; list shows beta
ok(noPageErrors)
```
- [ ] **Step 2: Run** `node test/e2e/claude-accounts.e2e.js .` — Expected: FAIL lines.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it 3 times — all PASS; run the related flows `session-layout`, `sessions-batch`, `groups` — still PASS; `npm test` — PASS.
- [ ] **Step 5: Commit** `feat(accounts): pick a Claude account for a new terminal, badges, settings`

---

### Task 6: Hand-off check (user)

- [ ] After merge and install, the user adds a second account with **Add**, opens a terminal on it, runs `claude`, then `/status`: it must show the token as the auth source and the second subscription. If not, stop and report (spec, Risks 1).
