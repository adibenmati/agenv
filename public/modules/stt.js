// stt.js — dictation (status bar mic, right-click "Start Recording", mobile bar).
// Desktop: local Whisper in a Web Worker (stt-worker.js); the mic is cut into utterances (stt-audio.js) and each
// one is typed into the pane that was active when it started, without Enter.
// Phones with the Web Speech API keep using it (faster there than Whisper).

import { $, getToken } from "./util.js";
import { downsample, Segmenter, cleanTranscript } from "./stt-audio.js";

// Mirrors STT_MODELS in src/features/SttFiles.ts: the server serves only these repos.
const MODELS = {
  tiny: "onnx-community/whisper-tiny",
  base: "onnx-community/whisper-base",
  small: "onnx-community/whisper-small",
};
const LANGUAGES = { english: "english", hebrew: "hebrew", auto: null };

const IDLE_TITLE = "Speech to Text (click to start)";
const FAIL_TOAST_QUIET_MS = 10000; // one "Speech recognition failed" toast per burst of failures
const MIC_LABEL = "\u{1F3A4}";
const IDLE_RELEASE_MS = 10 * 60 * 1000; // an unused worker is ended after this, freeing the model's memory

let o = null; // initSTT options

function setting(key, allowed, fallback) {
  const v = localStorage.getItem(key);
  return Object.prototype.hasOwnProperty.call(allowed, v) ? v : fallback;
}

// ---------------------------------------------------------------------------
// Mobile: the browser's Web Speech API (unchanged from the original app.js code)
// ---------------------------------------------------------------------------
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let sttRecognition = null;
let sttListening = false;

function startWebSpeech() {
  if (sttListening || !SpeechRecognition) return;
  sttRecognition = new SpeechRecognition();
  sttRecognition.continuous = true;
  sttRecognition.interimResults = true;
  sttRecognition.lang = "en-US";

  sttRecognition.onresult = (event) => {
    for (let i = event.resultIndex; i < event.results.length; i++) {
      if (event.results[i].isFinal) {
        const text = event.results[i][0].transcript;
        if (text.trim()) {
          const paneId = o.getActivePaneId();
          if (paneId) o.sendInput(paneId, text);
        }
      }
    }
  };

  sttRecognition.onerror = (event) => {
    if (event.error !== "aborted") {
      o.toast("Speech error: " + event.error, "error");
    }
    stopWebSpeech();
  };

  sttRecognition.onend = () => {
    if (sttListening) {
      try { sttRecognition.start(); } catch {}
    }
  };

  try {
    sttRecognition.start();
    sttListening = true;
    const sttBtn = $("stt-btn");
    if (sttBtn) { sttBtn.classList.add("listening"); sttBtn.title = "Listening... (click to stop)"; }
  } catch (e) {
    o.toast("Could not start speech recognition", "error");
  }
}

function stopWebSpeech() {
  sttListening = false;
  const sttBtn = $("stt-btn");
  if (sttBtn) { sttBtn.classList.remove("listening"); sttBtn.title = IDLE_TITLE; }
  if (sttRecognition) {
    try { sttRecognition.stop(); } catch {}
    sttRecognition = null;
  }
}

// ---------------------------------------------------------------------------
// Desktop: local Whisper
// ---------------------------------------------------------------------------
const w = {
  listening: false,   // mic open (or opening)
  capture: null,      // { stream, ctx, node }
  segmenter: null,
  startPane: null,    // active pane when the utterance in progress began
  lastPane: null,     // pane that got the previous text (for the joining space)
  language: null,     // language of this session, stored on each utterance
  session: 0,         // bumped by every start and stop, so a late openMic knows it is stale
  worker: null,
  workerModel: null,
  ready: null,        // Promise resolved when the worker's model is loaded
  downloading: null,  // download percent while the model loads, else null
  queue: [],          // utterances waiting: { id, paneId, audio, language }
  busy: null,         // the utterance the worker is transcribing
  nextId: 1,
  lastFailToast: 0,   // when "Speech recognition failed" was last shown
  idleTimer: null,    // ends the worker after IDLE_RELEASE_MS of no listening and no work
};

// The worker holds the whole model in memory. Not listening and nothing queued or running for ten minutes: end it;
// the next start loads the model again from the browser's cache (no new download).
function syncIdleRelease() {
  const idle = !!w.worker && !w.listening && !w.busy && !w.queue.length && w.downloading === null;
  if (!idle) {
    if (w.idleTimer) { clearTimeout(w.idleTimer); w.idleTimer = null; }
    return;
  }
  if (w.idleTimer) return;
  w.idleTimer = setTimeout(() => {
    w.idleTimer = null;
    if (!w.worker || w.listening || w.busy || w.queue.length || w.downloading !== null) return;
    w.worker.terminate();
    w.worker = null; w.workerModel = null; w.ready = null;
  }, IDLE_RELEASE_MS);
}

function render() {
  syncIdleRelease();
  const btn = $("stt-btn");
  if (!btn || engine === "webspeech") return;
  const transcribing = !!w.busy || (w.queue.length > 0 && w.downloading === null);
  btn.classList.toggle("listening", w.listening);
  btn.classList.toggle("transcribing", transcribing);
  let title = IDLE_TITLE;
  btn.textContent = MIC_LABEL;
  if (w.downloading !== null) {
    title = "Downloading speech model " + w.downloading + "%";
    btn.textContent = MIC_LABEL + " " + w.downloading + "%";
  } else if (w.listening) title = "Listening... (click to stop)";
  else if (transcribing) title = "Transcribing...";
  btn.title = title;
  btn.setAttribute("aria-label", title);
}

function failLoad(message) {
  if (w.worker) w.worker.terminate();
  w.worker = null; w.workerModel = null; w.ready = null; w.downloading = null;
  w.queue = []; w.busy = null;
  o.toast("Could not load the speech model: " + message, "error");
  stopWhisper();
}

// Starts (or reuses) the worker for the chosen model. Resolves when it can transcribe.
function ensureWorker(modelKey) {
  const repo = MODELS[modelKey];
  if (w.worker && w.workerModel !== repo && !w.busy && !w.queue.length) {
    w.worker.terminate();
    w.worker = null;
  }
  if (w.worker) return w.ready;

  const worker = new Worker(new URL("./stt-worker.js", import.meta.url), { type: "module" });
  w.worker = worker;
  w.workerModel = repo;
  w.downloading = 0;
  render();
  w.ready = new Promise((resolve) => {
    worker.onmessage = ({ data }) => {
      if (worker !== w.worker) return;
      if (data.type === "progress") { w.downloading = data.pct; render(); }
      else if (data.type === "ready") { w.downloading = null; render(); resolve(); }
      else if (data.type === "error" && data.id == null) failLoad(data.message);
      else if (data.type === "error" && w.busy && data.id === w.busy.id) {
        if (Date.now() - w.lastFailToast > FAIL_TOAST_QUIET_MS) {
          w.lastFailToast = Date.now();
          o.toast("Speech recognition failed: " + data.message, "error");
        }
        finishJob("");
      }
      else if (data.type === "text" && w.busy && data.id === w.busy.id) finishJob(data.text);
    };
    worker.onerror = (e) => { if (worker === w.worker) failLoad(e.message || "the speech worker crashed"); };
  });
  const origin = location.origin;
  worker.postMessage({
    type: "load",
    model: repo,
    runtimeBase: origin + "/api/stt/files/runtime/",
    ortBase: origin + "/api/stt/files/runtime/ort/",
    modelBase: origin + "/api/stt/files/model/",
    token: getToken(),
  });
  return w.ready;
}

function finishJob(raw) {
  const job = w.busy;
  w.busy = null;
  const text = cleanTranscript(raw);
  if (job && text && job.paneId) {
    o.sendInput(job.paneId, (w.lastPane === job.paneId ? " " : "") + text);
    w.lastPane = job.paneId;
  }
  pump();
}

// Sends the next queued utterance to the worker, one at a time, in order.
function pump() {
  render();
  if (w.busy || !w.queue.length || !w.worker) return;
  const worker = w.worker;
  w.ready.then(() => {
    if (worker !== w.worker || w.busy || !w.queue.length) return;
    w.busy = w.queue.shift();
    render();
    worker.postMessage({ type: "transcribe", id: w.busy.id, audio: w.busy.audio, language: w.busy.language }, [w.busy.audio.buffer]);
  });
}

function enqueue(audio, paneId) {
  w.queue.push({ id: w.nextId++, paneId, audio, language: w.language });
  pump();
}

function onSamples(samples, rate) {
  const seg = w.segmenter;
  if (!seg) return;
  const done = seg.push(downsample(new Float32Array(samples), rate)); // a fresh copy: the segmenter keeps views of it
  const now = o.getActivePaneId();
  for (const u of done) { enqueue(u, w.startPane ?? now); w.startPane = null; }
  w.startPane = seg.active ? (w.startPane ?? now) : null;
}

async function openMic() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  let ctx;
  try {
    try {
      // Whisper's own rate, so the browser does the resampling; Firefox refuses to mix rates, so fall back to the default.
      ctx = new AudioContext({ sampleRate: 16000 });
      ctx.createMediaStreamSource(stream).disconnect();
    } catch {
      if (ctx) ctx.close().catch(() => {});
      ctx = null;
      ctx = new AudioContext();
    }
    await ctx.audioWorklet.addModule(new URL("./stt-worklet.js", import.meta.url));
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "stt-capture", { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
    node.port.onmessage = ({ data }) => onSamples(data, ctx.sampleRate);
    source.connect(node);
    if (ctx.state === "suspended") await ctx.resume().catch(() => {});
    return { stream, ctx, node };
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    if (ctx) ctx.close().catch(() => {});
    throw e;
  }
}

function micError(e) {
  const name = e && e.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Microphone access was denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found";
  return "Could not start the microphone: " + ((e && e.message) || name || e);
}

async function startWhisper() {
  if (w.listening) return;
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    o.toast("Dictation needs localhost or HTTPS", "error");
    return;
  }
  w.listening = true;
  const session = ++w.session;
  w.language = LANGUAGES[setting("tl-sttLanguage", LANGUAGES, "english")];
  if (!w.busy && !w.queue.length) w.lastPane = null; // text still on its way keeps joining the previous text
  w.startPane = null;
  render();
  let capture;
  try {
    capture = await openMic();
  } catch (e) {
    if (session !== w.session) return; // stopped (and maybe restarted) meanwhile
    w.listening = false;
    render();
    o.toast(micError(e), "error");
    return;
  }
  // Stopped while the permission prompt was up, or stopped and started again: this capture is not the current one.
  if (session !== w.session || !w.listening) { releaseMic(capture); return; }
  w.capture = capture;
  w.segmenter = new Segmenter();
  ensureWorker(setting("tl-sttModel", MODELS, "base"));
  render();
}

function releaseMic(c) {
  if (!c) return;
  c.stream.getTracks().forEach((t) => t.stop());
  try { c.node.port.onmessage = null; c.node.disconnect(); } catch {}
  c.ctx.close().catch(() => {});
}

function stopWhisper() {
  w.listening = false;
  w.session++;
  releaseMic(w.capture);
  w.capture = null;
  if (w.segmenter) {
    const last = w.segmenter.flush();
    if (last && w.worker) enqueue(last, w.startPane ?? o.getActivePaneId());
    w.segmenter = null;
  }
  w.startPane = null;
  render();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
// Web Speech only on phones, and never in the desktop app: Electron's Web Speech always fails with "network"
// (a touch-screen laptop would otherwise count as a phone).
function useWebSpeech() {
  return !!SpeechRecognition && !!o && o.isMobile() && !/\bElectron\//.test(navigator.userAgent);
}

let engine = null; // "webspeech" | "whisper": chosen once per session, at start

export function isSTTSupported() {
  if (useWebSpeech()) return true;
  if (!window.isSecureContext) return true; // a click explains that dictation needs localhost or HTTPS
  return typeof Worker !== "undefined" && typeof AudioWorkletNode !== "undefined";
}

export function isSTTListening() {
  return engine === "webspeech" ? sttListening : w.listening;
}

export function toggleSTT() {
  if (isSTTListening()) {
    if (engine === "webspeech") stopWebSpeech(); else stopWhisper();
    return;
  }
  if (!isSTTSupported()) return;
  engine = useWebSpeech() ? "webspeech" : "whisper";
  if (engine === "webspeech") startWebSpeech(); else startWhisper();
}

export function initSTT(opts) {
  o = opts;
  const sttBtn = $("stt-btn");
  if (!sttBtn) return;
  sttBtn.title = IDLE_TITLE;
  if (!isSTTSupported()) {
    sttBtn.title = "Speech recognition not supported in this browser";
    sttBtn.style.opacity = "0.3";
    sttBtn.style.cursor = "not-allowed";
    return;
  }
  sttBtn.addEventListener("click", toggleSTT);
}
