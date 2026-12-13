# Local Whisper dictation + `agenv mcp` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dictation works again in the desktop app via in-app Whisper, and Claude can manage agenv sessions through a stdio MCP server (`agenv mcp`).

**Architecture:** Part 1: the browser records, segments speech by silence, and runs Whisper (transformers.js) in a Web Worker; the agenv server fetches the transformers.js runtime and model files once and serves them from a disk cache. Part 2: the server publishes its URL+token in `~/.agenv-endpoint.json`; `agenv mcp` (official MCP SDK, stdio) reads it and drives the existing HTTP API plus three new session routes.

**Tech Stack:** Node/TypeScript (CommonJS, `tsc`), Express, node-pty, vanilla ES modules in `public/`, Electron 41, `node --test`, `@modelcontextprotocol/sdk` 1.32.x, transformers.js 4.3.2 (browser build, fetched at runtime).

**Spec:** `docs/superpowers/specs/2026-12-13-whisper-stt-and-agenv-mcp-design.md`

## Global Constraints

- Tests never use the real HOME (`makeTempHome()` / `AGENV_HOME`), never call real `claude` (use `AGENV_CLAUDE_BIN` + `test/fixtures/fake-claude-cli.js`), never hit the network (point upstreams at a local fake server). Never kill all node.exe.
- Every new route is authed with the existing `auth` middleware and appears in `test/routes.inventory.json`; writing routes are prefixed by an entry in `WRITE_PATHS` (`src/security/AuthService.ts`).
- Build with `npm run build`; full suite `npm test` must stay green.
- Nothing is downloaded until the user first presses the mic.
- `agenv mcp` writes only MCP protocol to stdout; any log goes to stderr.
- Text from dictation is typed into the pane **without Enter**.
- **Ruling (deviates from spec text "npm dependency"):** do NOT add `@huggingface/transformers` to package.json — it depends on `onnxruntime-node` (≈300 MB unpacked) and `sharp`, which would bloat and endanger `npm i -g`. Instead the server fetches the pinned browser files from jsdelivr on first use into the same disk cache as the models and serves them from agenv. This still meets "served from agenv, works offline after first use".

## Review Focus

1. Two mic presses / two tabs requesting the same uncached model file at once → one upstream download, both get the full file (Task 1 test `concurrent misses share one download`).
2. Upstream download dies mid-file → no truncated file left in the cache; next request retries (Task 1 test `failed download leaves no cache file`).
3. Agenv restarted with a new port/token while Claude Code keeps the MCP running → next tool call works without restarting Claude (Task 5 test `picks up a restarted agenv`).
4. Endpoint file left behind by a crashed agenv → MCP says "agenv is not running" instead of hanging on a dead port (Task 5 test `stale endpoint file`).
5. Stopping dictation mid-utterance → mic released immediately, the partial utterance is still transcribed, nothing typed after a later pane switch goes to the wrong pane (Task 2 test `flush on stop emits the partial utterance`; Task 3 manual check).

---

### Task 1: STT file cache route + CSP

**Files:**
- Create: `src/features/SttFiles.ts`
- Create: `src/http/routes/stt.ts`
- Modify: `src/http/createApp.ts` (CSP; mount router), `src/http/AppDeps.ts` (if deps are declared there), `test/routes.inventory.json`
- Test: `test/stt-files-api.test.js`

**Interfaces:**
- Produces: `GET /api/stt/files/<kind>/<rest...>` where `kind` is `runtime` or `model`.
  - `runtime/<file>` → upstream `${AGENV_STT_CDN || "https://cdn.jsdelivr.net"}/npm/@huggingface/transformers@4.3.2/dist/<file>`; plus `ort/<file>` → `.../npm/onnxruntime-web@<version transformers 4.3.2 pins>/dist/<file>` (the implementer reads the pinned version from the transformers 4.3.2 package.json once and writes it as a constant).
  - `model/<repo-owner>/<repo-name>/<file path>` → upstream `${AGENV_STT_HF || "https://huggingface.co"}/<owner>/<name>/resolve/main/<file path>`; only repos in `STT_MODELS` allowed.
  - Cache dir: `path.join(home, ".agenv-models")` (home = the server's homedir, which honours `AGENV_HOME`), mirroring the URL path.
- Produces: `export const STT_MODELS: Record<"tiny"|"base"|"small", string>` — Whisper ONNX repo ids (implementer picks from `onnx-community/whisper-{tiny,base,small}` or `Xenova/…`, whichever transformers 4.3.2 loads with quantized weights) and `export class SttFiles { constructor(o: { dir: string; fetch?: typeof fetch; cdn?: string; hf?: string }); get(kind: string, rest: string): Promise<string /* absolute cached path */> }`.
- Test page later passes the token as `?token=` on these URLs (auth middleware already accepts it).

- [ ] **Step 1: Write failing API tests** in `test/stt-files-api.test.js` using `startServer({ env: { AGENV_STT_CDN: fakeUrl, AGENV_STT_HF: fakeUrl } })` with a local `http.createServer` fake upstream that counts hits:
  - `serves a runtime file and caches it` — first GET 200 with fake body; second GET 200, fake hit count still 1; file exists under `<home>/.agenv-models/`.
  - `concurrent misses share one download` — fake responds slowly (300 ms); two parallel GETs both 200 with full body; hit count 1.
  - `failed download leaves no cache file` — fake destroys the socket mid-body → 502; no file in cache; a second GET (fake now healthy) → 200.
  - `rejects repos not in the allowlist` — `model/evil/repo/x.onnx` → 404, fake never hit.
  - `rejects traversal` — `runtime/..%2F..%2Fsecret`, `model/<allowed>/../../x` → 400 or 404, fake never hit.
  - `requires auth` — no token → 401.
  - `CSP allows wasm` — any page response's `Content-Security-Policy` contains `'wasm-unsafe-eval'` in `script-src`.
- [ ] **Step 2: Run** `node --test test/stt-files-api.test.js` → FAIL (404s).
- [ ] **Step 3: Implement** `SttFiles` (download to `<target>.part-<random>`, `rename` on success, delete part on error; in-flight `Map<string, Promise<string>>` dedupe; serve with `res.sendFile`, correct content type for `.wasm` = `application/wasm`, `.mjs`/`.js` = `text/javascript`), the router, CSP `'wasm-unsafe-eval'`, inventory entries.
- [ ] **Step 4: Run** the test file → PASS; `npm run build && npm test` → green.
- [ ] **Step 5: Commit** `feat(stt): serve the Whisper runtime and models from a local cache`.

### Task 2: Audio segmentation logic (pure, unit-tested)

**Files:**
- Create: `public/modules/stt-audio.js` (ES module, no DOM)
- Test: `test/unit/stt-audio.test.js` (CJS test using `await import(pathToFileURL(...))`)

**Interfaces:**
- Produces:
  - `export function downsample(input: Float32Array, inRate: number, outRate = 16000): Float32Array`
  - `export class Segmenter { constructor(o?: { rate?: 16000, threshold?: 0.012, silenceMs?: 800, maxMs?: 25000, minSpeechMs?: 300 }); push(samples: Float32Array): Float32Array[] /* finished utterances */; flush(): Float32Array | null }` — energy (RMS per 30 ms frame) VAD; keeps ~200 ms of pre-roll before speech start.
  - `export function cleanTranscript(text: string): string` — trims; returns `""` for Whisper silence hallucinations: `""`, `"[BLANK_AUDIO]"`, `"(music)"`/`"[music]"` any case, `"Thank you."`, `"Thanks for watching!"`, `"you"`, strings of only punctuation/brackets.

- [ ] **Step 1: Write failing tests** (synthetic signals: silence = zeros, speech = 0.2-amplitude 440 Hz sine):
  - `downsample 48k→16k keeps duration` — 48000 samples in → 16000 ± 1 out.
  - `one utterance after 800 ms silence` — 1 s speech + 1 s silence pushed in 4096-sample chunks → exactly one utterance, length between 1.0 s and 1.5 s of samples.
  - `no utterance before the silence ends` — 1 s speech + 0.5 s silence → `[]`.
  - `drops blips shorter than 300 ms` — 0.1 s speech + 1 s silence → `[]`.
  - `force-cuts at 25 s` — 30 s continuous speech → one utterance of 25 s ± one chunk, then the rest continues.
  - `flush on stop emits the partial utterance` — 1 s speech, no silence, `flush()` → one utterance; second `flush()` → `null`.
  - `cleanTranscript drops hallucinations` — each listed hallucination → `""`; `"  hello world "` → `"hello world"`.
- [ ] **Step 2: Run** `node --test test/unit/stt-audio.test.js` → FAIL.
- [ ] **Step 3: Implement** `public/modules/stt-audio.js`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(stt): speech segmentation for dictation`.

### Task 3: Whisper dictation in the app

**Files:**
- Create: `public/modules/stt.js`, `public/modules/stt-worker.js`
- Modify: `public/app.js` (remove STT block at ~1497-1575, import from stt.js; context-menu item ~1722 uses `isSTTSupported()`), `public/modules/mobile.js` only if its call sites need it, `public/index.html` (Settings: two selects; button transcribing style), `electron.js` (permission handlers)
- Test: manual verification steps below (browser audio + Whisper cannot run under node --test)

**Interfaces:**
- Consumes: Task 1 URLs `api("/api/stt/files/runtime/<file>")`, `.../ort/<file>`, `.../model/<repo>/...`; `STT_MODELS` ids (copy the three ids into `stt.js`, same values); Task 2 `downsample`, `Segmenter`, `cleanTranscript`.
- Produces: `export function initSTT(o: { getActivePaneId(): string|null, sendInput(paneId, text): void, toast(msg, kind): void, isMobile(): boolean }): void`, `export function toggleSTT(): void`, `export function isSTTListening(): boolean`, `export function isSTTSupported(): boolean`.
- Settings keys (localStorage): `tl-sttModel` ∈ `tiny|base|small` default `base`; `tl-sttLanguage` ∈ `english|hebrew|auto` default `english`. Labels: "Speech model: Tiny (~40 MB) / Base (~80 MB) / Small (~250 MB, best for Hebrew)", "Speech language: English / Hebrew / Auto-detect".

- [ ] **Step 1: Worker** `stt-worker.js` (module worker): on `{type:"load", model, runtimeBase, ortBase, modelBase, token}` dynamic-imports the transformers web build from `runtimeBase`, sets `env.allowLocalModels=false`, `env.remoteHost`/`remotePathTemplate` to `modelBase`, `env.backends.onnx.wasm.wasmPaths = ortBase`, appends `?token=` to every fetch (custom `env.fetch` or URL template), creates the `automatic-speech-recognition` pipeline once (`device: "webgpu"` if `navigator.gpu`, else wasm; quantized dtype), posting `{type:"progress", pct}` and `{type:"ready"}`/`{type:"error", message}`. On `{type:"transcribe", id, audio, language}` posts `{type:"text", id, text}`.
- [ ] **Step 2: `stt.js`**: on first start, `getUserMedia({audio:{echoCancellation:true, noiseSuppression:true}})` (insecure context → toast "Dictation needs localhost or HTTPS"; denied → "Microphone access was denied"; none → "No microphone found"); AudioWorklet or ScriptProcessor → `downsample` → `Segmenter`; each utterance records the active pane id at its start; queue to the worker in order; `cleanTranscript`; `sendInput(paneId, (needsSpace ? " " : "") + text)`. Button states on `#stt-btn`: title/label "Downloading speech model N%", class `listening`, class `transcribing` while the worker is busy. Stop: stop all tracks, close AudioContext, `flush()` the segmenter and transcribe it. Model or language change while idle → next start reloads the worker. Mobile (`isMobile()` true and Web Speech present): keep the old Web Speech logic (move it into stt.js unchanged).
- [ ] **Step 3: Wire** app.js/mobile.js/context menu/Settings; `electron.js`: `session.defaultSession.setPermissionRequestHandler` and `setPermissionCheckHandler` grant `media` only when the requesting origin is the agenv server origin (`http://127.0.0.1:${PORT}`), deny other origins/permissions as they are today (keep any currently-granted non-media behaviour unchanged — default Electron grants, so only restrict `media` by origin).
- [ ] **Step 4: Verify manually** (real network allowed here only): `npm run build`; start a dev server with a temp `AGENV_HOME`; in Electron (`npx electron .` pointed at it, or the probe approach: load the page in a hidden BrowserWindow) confirm: model + runtime download to `<AGENV_HOME>/.agenv-models`, the worker transcribes a 16 kHz WAV of spoken English (generate with Windows SAPI: `System.Speech.Synthesis.SpeechSynthesizer.SetOutputToWaveFile`) fed through the same worker message, returning text containing the spoken words. Record what you ran and the transcript in the report.
- [ ] **Step 5: Run** `npm test` → green. **Commit** `feat(stt): dictation runs on local Whisper in the desktop app`.

### Task 4: Endpoint file + session resolve/output/input routes

**Files:**
- Create: `src/core/endpointFile.ts`
- Modify: `src/index.ts` (write after listen, next to the pid write ~177; remove in shutdown next to ~116), `src/http/routes/sessions.ts`, `src/messaging/MessageService.ts` (make `resolve` public as `resolveSession(ref)` or extract to a shared function — keep messages behaviour identical), `src/security/AuthService.ts` (`WRITE_PATHS` already covers `/api/sessions` prefix — confirm), `test/routes.inventory.json`
- Test: `test/session-control-api.test.js`

**Interfaces:**
- Produces: `ENDPOINT_FILE = ".agenv-endpoint.json"`; `writeEndpoint(home: string, info: { url: string; token: string; pid: number; version: string }): void` (atomic temp+rename, mode 0o600); `removeEndpoint(home: string, pid: number): void` (only if file's pid matches); `readEndpoint(home: string): { url, token, pid, version } | null` (null on missing/invalid JSON).
- `url` = `http://127.0.0.1:<port>` when host is `0.0.0.0`/`::`/`localhost`/`127.0.0.1`, else `http://<host>:<port>`.
- Routes:
  - `GET /api/sessions/resolve?who=<ref>` → `{ id, name }`; 400 empty, 404 unknown, 409 ambiguous (message lists ids) — exactly the messaging resolver's rules.
  - `GET /api/sessions/:id/output?lines=N` → `{ id, lines: string[] }`; N default 100, clamp 1..2000; from `s.scrollback.read()`, ANSI stripped with `STRIP_ANSI`, `\r` removed, trailing empty lines dropped; 404 unknown.
  - `POST /api/sessions/:id/input { text: string, enter?: boolean }` → `{ ok: true }`; 400 when text is not a string or empty while `enter` is false; 404 unknown; 403 for `ephemeral` sessions; 409 `"<name>" is closed (it has no running terminal)` when no pty (same as messaging); writes `text`, then `"\r"` after the same submit delay MessageService uses when `enter`.
  - Register `/resolve` before `/:id` routes.

- [ ] **Step 1: Write failing tests**:
  - `writes the endpoint file once listening` — after `startServer`, `<home>/.agenv-endpoint.json` has `url` with the test port, `token === TOKEN`, `pid` number; on POSIX mode `0o600`.
  - `removes the endpoint file on graceful stop` — stop the server (existing helper / SIGTERM) → file gone.
  - `resolve by id, by name, ambiguous, unknown` — 200 `{id}`, 200, 409, 404.
  - `output returns the last lines without ANSI` — create a session running `node -e "for(let i=1;i<=300;i++)console.log('\\x1b[31mline '+i+'\\x1b[0m')"`, wait for output; `?lines=5` → `["line 296",…,"line 300"]`; `?lines=99999` → at most 2000 lines.
  - `input types text and optional enter` — session running a node echo REPL (or shell); POST `{text:"echo hi", enter:true}` → 200 and output later contains `hi`.
  - `input refuses closed, unknown, ephemeral, bad body` — 409 / 404 / 403 / 400.
  - `read-only tunnel blocks input` — request with header `ngrok-skip-browser-warning: 1` while read-only policy is on (as existing read-only tests do) → 403.
- [ ] **Step 2: Run** `node --test test/session-control-api.test.js` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm run build && npm test` → green (messages tests unchanged).
- [ ] **Step 5: Commit** `feat(sessions): endpoint file and routes to resolve, read and type into a session`.

### Task 5: `agenv mcp` stdio server

**Files:**
- Create: `src/cli/mcp.ts`
- Modify: `package.json` (dependency `@modelcontextprotocol/sdk` ^1.32.2), `cli.js` (add `"mcp"` to `subcommands`), `src/index.ts` (dispatch `mcp` like `runMessagingCommand`; must not start the server), help text in `src/cli/commands.ts` if commands are listed there
- Test: `test/mcp.test.js`

**Interfaces:**
- Consumes: Task 4 `readEndpoint`, routes `/api/sessions/resolve`, `/api/sessions/:id/output`, `/api/sessions/:id/input`; existing `GET /api/sessions`, `POST /api/sessions` (`{cwd, runCommand?, name?, claudeAccount?}` — confirm field names in routes/sessions.ts), `PUT /api/sessions/:id` (`{name}`), `DELETE /api/sessions/:id`, `POST /api/messages` (`{to, text}`), `POST /api/messages/many` (`{text, group?}`), `GET /api/claude-accounts` (to map `claude_account` name → id).
- Produces: `export async function runMcp(): Promise<void>`; server name `"agenv"`, version = package version.
- Connection per tool call: `AGENV_URL`+`AGENV_TOKEN` env if both set, else `readEndpoint(home)` where home = `AGENV_HOME || os.homedir()`; endpoint whose pid is not alive (`process.kill(pid, 0)` throws ESRCH) or fetch connection refused → tool result `isError: true`, text `agenv is not running. Start it with \`agenv\`.`
- Tools (zod input schemas; results as JSON text content):
  - `list_sessions {}` → `[{ id, name, folder, tool, state, live, group, account, you }]`, `you` = `String(id) === process.env.AGENV_SESSION_ID`.
  - `read_output { session: string, lines?: number }`
  - `create_session { folder: string, command?: string, name?: string, claude_account?: string }` → `{ id, name }`; unknown account name → error listing account names.
  - `send_message { session, text }` → delivered/queued.
  - `type_input { session, text, enter?: boolean }`
  - `broadcast { text, group?: string }` → per-session results.
  - `rename_session { session, name }`
  - `close_session { session }` → refuses (`isError`) when the resolved id equals `AGENV_SESSION_ID`: "That is the session you are running in; close it from agenv instead."
  - HTTP errors surface as `isError: true` with the server's `error` message.

- [ ] **Step 1: Write failing tests** (spawn `process.execPath cli.js mcp` with `env: { AGENV_HOME: home }` against `startServer({ home })`; speak newline-delimited JSON-RPC; helper `rpc(method, params)`):
  - `initializes and lists the eight tools` — names exactly the eight above.
  - `list_sessions marks the caller` — spawn with `AGENV_SESSION_ID` = an existing id → that entry `you: true`, others false.
  - `create, rename, type, read, close round trip` — create in a temp folder running a node REPL-ish echo, type with enter, read_output contains it, rename, close → list no longer has it.
  - `send_message and broadcast reach sessions` — results report delivered/sent.
  - `close_session refuses the caller` — isError, session still listed.
  - `ambiguous name is an error` — two sessions named same → isError mentions both ids.
  - `stale endpoint file` — write `.agenv-endpoint.json` with a dead pid (spawn and wait for a short-lived process to exit, use its pid) and a closed port; `list_sessions` → isError "agenv is not running", returns within 3 s.
  - `picks up a restarted agenv` — one MCP process; call `list_sessions`; stop server; start a new server on the same home (new port); call again → success.
  - `stdout carries only protocol` — every stdout line parses as JSON.
- [ ] **Step 2: Run** `node --test test/mcp.test.js` → FAIL.
- [ ] **Step 3: Implement** (`npm i @modelcontextprotocol/sdk@^1.32.2`; CommonJS-compatible import paths `@modelcontextprotocol/sdk/server/mcp.js`, `.../server/stdio.js`; `zod` comes with the SDK — add it explicitly only if the SDK requires a peer).
- [ ] **Step 4: Run** → PASS; `npm run build && npm test` → green.
- [ ] **Step 5: Commit** `feat(mcp): agenv mcp lets Claude manage agenv sessions`.

### Task 6: "Add to Claude Code" + docs

**Files:**
- Create: `src/http/routes/mcp.ts` (or add to `routes/claude.ts` if that is where Claude-CLI routes live)
- Modify: `src/http/createApp.ts` (mount), `public/index.html` + the Settings JS (a small "Claude Code MCP" row with the button and result text), `README.md` (section "Let Claude manage agenv sessions" with `claude mcp add --scope user agenv -- agenv mcp` and the tool list), `test/routes.inventory.json`. README.md has unrelated uncommitted edits in the main checkout — this task runs in the worktree, so only add the new section.
- Test: `test/mcp-install-api.test.js`

**Interfaces:**
- Produces: `POST /api/claude/mcp-install` → `{ ok: true, command: string[] , output: string }` or `{ ok: false, error }` (500/502 with the CLI's stderr).
- Command: claude bin = `process.env.AGENV_CLAUDE_BIN || "claude"` (a `.js` bin runs under `process.execPath`, as ClaudeRunner does). First run `mcp remove --scope user agenv` (ignore its failure), then `mcp add --scope user agenv -- <process.execPath> <absolute path of cli.js> mcp`. 30 s timeout. No shell string interpolation (spawn with an args array).
- Add `/api/claude/mcp-install` to `WRITE_PATHS`.

- [ ] **Step 1: Write failing tests** with `AGENV_CLAUDE_BIN` = a tiny fixture script `test/fixtures/fake-claude-mcp.js` that appends its argv as a JSON line to `FAKE_CLAUDE_LOG` and exits 0 (or exits 1 with stderr when `FAKE_CLAUDE_FAIL=1`):
  - `registers agenv with an absolute command` — log has a `remove` call then `["mcp","add","--scope","user","agenv","--",<abs node>,<abs …/cli.js>,"mcp"]`; both paths absolute and exist.
  - `reports a CLI failure` — FAIL=1 → non-200 with stderr text in `error`.
  - `requires auth` — 401 without token.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** route + Settings button (in-flight guard, shows "Added — restart Claude Code sessions to use it" or the error) + README. **Step 4: Run** → PASS; `npm run build && npm test` → green.
- [ ] **Step 5: Commit** `feat(mcp): one-click "Add to Claude Code" in Settings`.
