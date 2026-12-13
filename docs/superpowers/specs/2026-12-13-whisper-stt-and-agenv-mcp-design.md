# Local Whisper speech-to-text + `agenv mcp` — design

Date: 2026-12-13. Status: approved by the user in conversation. Two independent parts, released together.

---

## Part 1 — Speech-to-text on local Whisper

### Why
Dictation "stopped working completely". The code (public/app.js, `startSTT`) is unchanged since v1.0; it uses the
browser Web Speech API (`webkitSpeechRecognition`). In Chrome that streams audio to Google with Chrome's own key.
Electron ships no such key: verified on Electron 41.2.1 from a localhost page — permission granted, `start()` →
`onerror` with `error: "network"` every time. The desktop app is agenv's default, so dictation is dead for most use.

### Goals
- Dictation works in the desktop app (Electron) and desktop browsers, offline after a one-time model download, on any OS.
- Same behaviour as today from the user's side: click the mic (status bar `#stt-btn`, right-click menu "Start
  Recording", mobile bar), speak, the text is typed into the active pane **without Enter**; click again to stop.
- Clear state on the button: downloading (with %), listening, transcribing, error.

### Non-goals / anti-goals
- No cloud speech service, no API keys.
- Not word-by-word live captions; text arrives per utterance (after a pause). Acceptable to the user.
- Must not freeze the UI or terminals while transcribing (inference runs off the main thread).
- Must not download anything until the user first presses the mic.

### Approaches considered
1. **Local Whisper via transformers.js (chosen by the user)** — offline, cross-platform, multilingual (Hebrew with the
   larger model), costs a one-time model download and a dependency.
2. Windows built-in dictation (System.Speech through PowerShell) — no download, but Windows-only, weak, English-centric.
3. Keep Web Speech and tell desktop users to open agenv in Chrome — no work, but the desktop app stays broken.

### Design (decided)
- **Library:** `@huggingface/transformers` added as an npm dependency. The server serves its browser build and the
  onnxruntime-web `.wasm`/`.mjs` files from agenv itself (a static route such as `/vendor/transformers/…`), not a CDN,
  so it works offline.
- **CSP:** `src/http/createApp.ts` CSP gains `'wasm-unsafe-eval'` in `script-src` (needed by onnxruntime-web).
  `connect-src` stays `'self' ws: wss:` — the page never talks to huggingface.co directly.
- **Model download through the server:** a route `/api/stt/models/<repo>/<file>` (auth required) serves model files
  from a cache dir `~/.agenv-models/` (under `AGENV_HOME` when set, like every other agenv file). On a miss the server
  downloads the file from `https://huggingface.co/<repo>/resolve/main/<file>` to a temp file, renames it into place,
  and serves it; concurrent requests for the same file share one download. Only a fixed allowlist of repos is
  accepted (the three models below) — no open proxy; path traversal rejected. transformers.js is pointed at this route
  (`env.remoteHost` / `env.remotePathTemplate`, `env.allowLocalModels = false`). The worker's downloads authenticate by appending the page's `?token=` (custom
  fetch / URL template); in credentials mode the same-origin cookie already covers it.
- **Models (setting "Speech model"):** Tiny (~40 MB), **Base (~80 MB, default)**, Small (~250 MB, much better for
  Hebrew). Use the ONNX Whisper repos from `onnx-community` (or `Xenova`) with quantized weights; the exact repo ids
  and dtype are the builder's choice, recorded in one constant.
- **Language (setting "Speech language"):** **English (default)**, Hebrew, Auto-detect. Passed to Whisper as
  `language` (omitted for auto) with `task: "transcribe"`.
- Settings live where other UI settings live (localStorage, Settings panel), next to the existing settings.
- **Capture:** `getUserMedia({ audio: { echoCancellation, noiseSuppression } })` → AudioContext → resample to 16 kHz
  mono Float32. Simple energy-based voice activity detection: an utterance starts when level rises above a threshold,
  ends after **~0.8 s** of silence, and is force-cut at **25 s**. Utterances shorter than ~0.3 s of speech are dropped.
- **Inference:** in a module **Web Worker** (`public/modules/stt-worker.js` or similar). The pipeline
  (`automatic-speech-recognition`) is created once per model and reused; WebGPU when available, else WASM. Utterances
  are queued and transcribed in order while recording continues. Text is trimmed; known Whisper silence
  hallucinations ("Thank you.", "[BLANK_AUDIO]", "(music)", empty) are dropped. Each result is sent to the pane that
  was active **when the utterance started**, via the existing `sendInput(paneId, text)`, with a leading space between
  consecutive utterances to the same pane.
- **Button states:** idle; "Downloading speech model 42%" (progress from transformers.js progress callback);
  listening (existing `.listening` class); transcribing (a subtle variant); errors as toasts (mic denied, no mic,
  download failed — with the reason). Stopping releases the mic (all tracks stopped) immediately; queued utterances
  still finish.
- **Electron:** `electron.js` sets a permission request/check handler that grants `media` (audio) only to agenv's own
  origin and denies other origins.
- **Insecure context:** `getUserMedia` needs localhost or HTTPS. A desktop browser on plain-http LAN gets a toast
  ("Dictation needs localhost or HTTPS") and no recording.
- **Mobile (builder's note: decided by me, the designer):** on phones (the existing mobile layout detection) keep the
  native Web Speech API when present — it works there and is faster than Whisper on a phone. Desktop (Electron and
  desktop browsers) always uses Whisper. The old Web Speech code path stays only for mobile.
- **Module layout:** move STT out of app.js into `public/modules/stt.js` exposing `toggleSTT()`, `isSTTListening()`,
  `isSTTSupported()`; app.js and mobile.js keep their current call sites.

### Tests
- Server: unit/API tests for the model route — allowlist, traversal rejection, cache hit serves from disk, cache miss
  downloads once for concurrent requests (inject the fetcher; tests never hit the network), auth required.
- CSP contains `'wasm-unsafe-eval'`.
- Front-end pure logic (VAD segmentation over synthetic sample arrays, hallucination filter, resampler) unit-tested.
- No test downloads a real model. Never real HOME (`AGENV_HOME` / temp home).

---

## Part 2 — `agenv mcp`: Claude manages agenv sessions

### Why
The user wants Claude (in any Claude Code, inside or outside agenv) to manage agenv sessions directly — list, read,
start, drive and close them — as a step toward agents coordinating each other.

### Goals
- `agenv mcp` runs a stdio MCP server. Added once with `claude mcp add --scope user agenv -- agenv mcp`.
- Full control (user's choice): every tool below.

### Non-goals
- No remote/HTTP MCP transport, no PC-to-PC (that is the deferred ngrok messaging work).
- No new permission model; the MCP acts with the main token.

### Approaches considered
1. **stdio MCP subcommand that calls the running agenv's HTTP API with the main token (chosen)** — reuses every
   existing route and rule; nothing new listens on the network.
2. MCP endpoint served by the agenv server over HTTP — needs its own auth story and is reachable over ngrok; rejected.
3. Wrap the `agenv sessions` / `agenv send` CLI — messaging-only token, can't create/close/read; rejected.

### Design (decided)
- **Finding agenv (designer's call — the token is not on disk today):** the port and token are not in
  `~/.agenvrc.json` in the common case (Electron makes a random token and port each launch and passes them as flags).
  So the server, once listening, writes an endpoint file `~/.agenv-endpoint.json` (under `AGENV_HOME` when set) with
  `{ url, token, pid, version }`, file mode 0600, written atomically, and deletes it on clean shutdown (only if it
  still holds its own pid). `agenv mcp` reads it on each tool call (so an agenv restart is picked up), treats it as
  stale when the pid isn't alive, and honours `AGENV_URL` + `AGENV_TOKEN` env overrides when both are set. Security
  note: the home dir already holds `~/.agenv.key`, which decrypts every stored secret, so a 0600 token file there
  adds no new class of exposure. Several agenv instances sharing one home: the last one to start wins (same as the
  pid file today); separate `AGENV_HOME`s are separate. Requests pass the token as `?token=`. If agenv isn't
  running, every tool returns a clear error ("agenv is not running; start it with `agenv`") instead of crashing.
  The per-session `AGENV_SESSION_TOKEN` is not used — it is messaging-only by design.
- **Name resolution:** a new authed route `GET /api/sessions/resolve?who=<id or name>` reuses the messaging
  resolver (same rules as `agenv send`); ambiguous names return 409 listing the matches, which the tool reports.
  All tools resolve first, then call the id-based routes.
- **Implementation:** `src/cli/mcp.ts`, wired into `cli.js` subcommands (`mcp`). Use the official
  `@modelcontextprotocol/sdk` (stdio server transport). Nothing may write to stdout except the protocol (logs → stderr).
- **Caller identity:** when `AGENV_SESSION_ID` is set (the MCP was started by Claude inside an agenv session),
  `list_sessions` marks that session `you: true`, and `close_session` refuses to close it.
- **Tools** (session arguments accept an id or a name, resolved the same way messaging resolves `to`):
  - `list_sessions` — id, name, folder, command/tool, state (busy/idle/…), live, group, Claude account, you.
  - `read_output { session, lines? = 100 (max 2000) }` — last N lines of the session's scrollback, ANSI stripped.
  - `create_session { folder, command?, name?, claude_account? }` — via `POST /api/sessions`; returns the new id.
  - `send_message { session, text }` — via `POST /api/messages` (queued while the target is busy; returns delivered/queued).
  - `type_input { session, text, enter? = false }` — raw text into the pty.
  - `broadcast { text, group? }` — via the existing many/broadcast messaging route.
  - `rename_session { session, name }` — via `PUT /api/sessions/:id`.
  - `close_session { session }` — via `DELETE /api/sessions/:id` (archives it, as the UI does).
- **New server routes** (auth required, added to `WRITE_PATHS` where they write so ngrok read-only mode blocks them):
  - `GET /api/sessions/:id/output?lines=N` → `{ lines: string[] }` from the session's Scrollback, ANSI stripped.
  - `POST /api/sessions/:id/input { text, enter? }` → writes to the pty (wakes a hibernated session the same way
    typing in the UI does, or 409 if it has no shell — builder decides which matches existing behaviour). Ephemeral
    (sign-in) sessions are refused.
- **Setup:** Settings gets an "Add to Claude Code" button (a new authed POST route). Because the desktop app may
  not put `agenv` on PATH, the server registers an absolute command it knows works: the node binary it runs under
  plus the absolute path of `cli.js`, i.e. `claude mcp add --scope user agenv -- "<node>" "<abs cli.js>" mcp`; when
  the server runs under Electron-as-node, add `-e ELECTRON_RUN_AS_NODE=1`. If `agenv` already exists it is removed
  and re-added (so an upgrade moves the path). Shows the result. README documents `claude mcp add --scope user agenv -- agenv mcp`.

### Tests
- API tests for the two new routes (output trimming/ANSI strip/line cap, input write, 404, ephemeral refused,
  read-only tunnel blocks input).
- MCP tests: spawn `node cli.js mcp` with a temp `AGENV_HOME` against a test server, speak JSON-RPC over stdio:
  initialize, tools/list, each tool's happy path, "agenv not running" error, `close_session` refusing the caller.
- Never real HOME, never real `claude` (the "Add to Claude Code" route takes an injectable runner / fake claude).

---

## Left to the builder
Exact model repo ids/dtypes, VAD thresholds within the stated numbers, file names inside `public/modules/`, the exact
JSON shapes of tool results, and how the progress % is rendered.
