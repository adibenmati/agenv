# Claude accounts: terminals on different Claude subscriptions — design

Status: draft for approval · 2026-12-03

## Intent

The user has more than one Claude subscription (company-style accounts, two or more). They want to open a terminal in
agenv that runs Claude Code on a chosen subscription, so several agent processes run side by side, each billed to its
own subscription, and the agents can then talk to each other through agenv's existing session messages
(`agenv send`, the Messages panel). This is the groundwork for the later agenv-to-agenv messaging.

It must use the **subscription** (Pro / Max / Team plan limits), not an API key.

## Goals

- Keep a list of named Claude accounts in agenv (e.g. "default", "acme", "contoso"). Add one by signing in once.
- When creating a terminal, pick the account. Claude Code started in that terminal runs on that subscription.
- The terminal keeps its account for its whole life: after agenv restarts, when a sleeping tab wakes, on Restart, and
  on "Resume all".
- Everything agenv already does for Claude sessions keeps working for these terminals: linking the tab to its
  conversation, status / "what it's working on", resume, conversation search, messages between sessions.
- Usage / cost can be split by account.
- It is obvious in the UI which account a tab runs on.

## Non-goals

- Background Agents and Routines (headless `claude -p` runs) on another account. Possible later through the same
  account store; not now.
- Separate settings, plugins, MCP servers or memory per account (that was option 2/3; the user picked option 1).
- API keys (`ANTHROPIC_API_KEY`). Only subscription tokens.
- agenv-to-agenv messaging over ngrok (a separate project, after this one).

## Anti-goals (a failure even if it works)

- **Changing the current behaviour by default.** With no account chosen, a terminal is exactly what it is today: no
  extra environment variables, Claude uses whatever login `~/.claude` has. Existing sessions are untouched.
- **Switching accounts automatically** when one runs out of limits. The user explicitly does not want that.
- **agenv leaking a token**: agenv itself never writes it to logs, API responses, `~/.agenv-state.enc`, history, or
  the sign-in tab's scrollback. *(Decided by the user, 2026-12-03:)* the token lives in the tab's shell environment as
  is, so programs in that tab can read it and it shows on screen (and in that tab's saved scrollback) if someone prints
  it, e.g. `env`; agenv does not redact terminal output. It is the user's own token on their own PC.
- **Touching the main Claude login.** Signing in a new account must not log the default `~/.claude` login out or
  replace it.

## How it works (the decided approach)

Claude Code's `claude setup-token` runs the normal claude.ai sign-in for a subscription and prints a long-lived
(1 year) OAuth token `sk-ant-oat01-…`. Claude Code started with `CLAUDE_CODE_OAUTH_TOKEN=<token>` in its environment
authenticates with that token, which bills the subscription it was minted for. This is how open-factory
(github.com/orlevii/open-factory) runs agents on separate subscriptions (`harnesses/claude/credentials.ts`: set
`CLAUDE_CODE_OAUTH_TOKEN`, unset `ANTHROPIC_API_KEY`).

Everything else stays shared: one `~/.claude` (history, settings, plugins, memory), so all of agenv's readers of
`~/.claude` keep working with no change.

### Approaches considered

1. **Token only, shared `~/.claude`** — chosen. Smallest change; every existing feature keeps working; accounts share
   settings/plugins/memory (acceptable to the user).
2. **A `CLAUDE_CONFIG_DIR` folder per account with its own `/login`** — full separation, but every agenv reader of
   `~/.claude` (ClaudeLinker, TranscriptScanner/UsageService, SessionIndex/search, AgentService, ConversationForker)
   would have to learn several folders, and plugins/settings would be set up again per account. Rejected.
3. **Token plus a folder per account** (open-factory exactly) — same costs as 2. Rejected.

## Parts

### 1. Account store (server)

- `ClaudeAccount { id, name, created, lastUsed?, tokenHint }` — `name`: 1-48 chars, letters/digits/space/`-`/`_`,
  unique case-insensitively; `"default"` is reserved (it means "no account"). `tokenHint`: the last 4 characters of the
  token, for display only.
- The token itself is stored encrypted with agenv's existing `Crypto` (AES-256-GCM, `~/.agenv.key`) in a new file
  `~/.agenv-claude-accounts.enc` (under `AGENV_HOME` in tests). It never leaves the server: no API returns it.
- API (normal UI login; added to `WRITE_PATHS` so a read-only tunnel cannot change accounts):
  - `GET /api/claude-accounts` → list without tokens, plus `inUse` (how many sessions use each).
  - `POST /api/claude-accounts` `{ name, token }` → add (manual paste path). The token must match
    `^sk-ant-oat01-[A-Za-z0-9_-]{20,}$`.
  - `PUT /api/claude-accounts/:id` `{ name?, token? }` → rename / replace an expired token.
  - `DELETE /api/claude-accounts/:id` → refused (409) while a live session uses it; sleeping sessions that used it
    fall back to default (and say so in their account badge as "removed account").
  - The sign-in routes of part 2.

### 2. Adding an account: sign-in in a tab

"Add account" in the UI asks for a name, then opens a temporary terminal tab running `claude setup-token`. The user
signs in in the browser — with the **other** company's claude.ai login (the tab says: use a browser profile or a
private window signed in to that account; the sign-in link can be copied from the terminal) — and pastes the code back
into the terminal as Claude asks.

agenv watches that tab's output for the `sk-ant-oat01-…` token. When it sees it, it saves the account, closes the tab,
and drops the tab's scrollback (never written to `~/.agenv-scrollback`). The token on screen is never persisted.
Fallback: the Add form also has a "paste a token" field for a token made elsewhere (`claude setup-token` in any
terminal).

The temporary tab must not disturb the main login, so it always runs in a throwaway folder: `CLAUDE_CONFIG_DIR` set to
a new temp directory (deleted afterwards), `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` cleared *(builder's
call, the same way open-factory's sign-in does it)*.

### 3. A terminal on an account

- `Session` gets `claudeAccountId: string | null` (default null). Persisted with the rest of the session state.
- `POST /api/sessions` takes optional `claudeAccount` (an account id). Unknown id → 400.
- The session environment hook (`sessionEnv` in `runtime.ts`, applied on every wake/restart) adds, when the session has
  an account: `CLAUDE_CODE_OAUTH_TOKEN=<token>` and `ANTHROPIC_API_KEY=` (empty, so a key in the user's environment
  cannot win). With no account it adds nothing — today's behaviour.
- The account cannot be changed on a running shell (the environment is fixed at spawn). Changing it in the session's
  settings takes effect on the next Restart; the UI says so.
- Sessions duplicated / split from an account session inherit its account.
- **A conversation keeps its account** *(builder's call, from the review)*: agenv records conversation id → account when
  a session links to a conversation. Every flow that starts a new session to continue a conversation (reopen a closed
  tab from the archive, resume from search/history, fork a conversation) starts it on that account. Archive entries
  carry the account too. If that account was removed since, the session starts on Default and a toast says so.
  Agents-panel terminals stay on Default (Agents are a non-goal here).

### 4. UI

- New-terminal flows (the "+" button, the new-session dialog, split pane "new terminal", palette "New terminal") get an
  account choice when at least one account exists: "Default (your Claude login)" first and preselected, then the
  accounts. With no accounts nothing changes on screen.
- Tab and pane header show a small account badge (name, colour per account) for non-default accounts. Session cards in
  the sidebar show it too.
- Account management lives in Settings (or its own small panel): list, Add (sign-in tab or paste), Rename, Replace
  token, Remove; shows which sessions use each.
- Messages panel / `agenv sessions` show the account next to each peer, so agents can tell who is who.

### 5. Usage by account

The usage/cost panel can be split by account. Transcripts don't record the account, so agenv attributes a conversation
to the account of the session it was linked to (`claudeSessionId` → session → account; agenv keeps that mapping when a
session links to a conversation, and keeps it after the session closes). Unattributed conversations count as
"Default". Best-effort; documented as such in the panel.

## Constraints

- Tests never use the real HOME or state (`AGENV_HOME`), never call the real `claude` (use the fake CLI in
  `test/fixtures`), never kill all `node.exe`.
- agenv never writes a token to logs, API responses, `~/.agenv-state.enc` or history (see Anti-goals for what a
  user's own command may print).
- Works on Windows (the user's platform) and macOS/Linux.

## Risks

1. **Checked 2026-12-03:** the env token wins over the stored login. On this machine (logged in, Claude Code 2.1.335),
   `CLAUDE_CODE_OAUTH_TOKEN=<invalid token> claude -p "say ok"` fails with "401 OAuth access token is invalid" instead of
   falling back to the stored login; without the variable the same command answers. The last end-to-end check (a real
   second-subscription token bills that subscription; `/status` shows the token as the auth source) is done by the user
   once Add account works. If it fails, the work stops there and comes back to the user before going further.
2. The sign-in tab runs in a throwaway `CLAUDE_CONFIG_DIR` (part 2), so it cannot change the main login.
3. Things a setup-token session can't do (e.g. `/usage`; `/login` inside such a tab would write the main login): the
   badge tooltip warns against `/login` there.

## Left to the builder

- Where exactly the account picker sits in each new-terminal flow, and badge colours.
- Store file format details, ids (`core/ids.ts`), route module layout (`routes/claudeAccounts.ts`), service name.
- How the sign-in tab is marked temporary and kept out of the session list / state.
