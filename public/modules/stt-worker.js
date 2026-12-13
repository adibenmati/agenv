// stt-worker.js — local Whisper speech recognition, off the main thread (module worker).
// Messages in:  {type:"load", model, runtimeBase, ortBase, modelBase, token}
//               {type:"transcribe", id, audio: Float32Array (16 kHz mono), language: string|null}
// Messages out: {type:"progress", pct} {type:"ready"} {type:"error", message, id?} {type:"text", id, text}
// Every file (runtime, wasm, model) comes from the agenv server, never a CDN or huggingface.co directly.

// Quantized weights per device: q8 runs well on WASM; on WebGPU int8 matmuls fall back to the CPU, so the encoder
// stays fp32 and the decoder is 4-bit (the combination transformers.js recommends for Whisper on WebGPU).
const DTYPES = {
  webgpu: { encoder_model: "fp32", decoder_model_merged: "q4" },
  wasm: "q8",
};

// The onnxruntime-web build transformers.js picks (it also carries the WebGPU backend).
const ORT_FILE = "ort-wasm-simd-threaded.asyncify";

let loading = null; // Promise of the pipeline
let token = "";

function withToken(url) {
  const u = new URL(url, self.location.href);
  if (u.origin === self.location.origin && !u.searchParams.has("token")) u.searchParams.set("token", token);
  return u.href;
}

async function hasWebGPU() {
  try { return !!(self.navigator.gpu && await self.navigator.gpu.requestAdapter()); } catch { return false; }
}

async function load(msg) {
  token = msg.token || "";
  const { pipeline, env } = await import(withToken(msg.runtimeBase + "transformers.min.js"));
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.remoteHost = msg.modelBase;
  env.remotePathTemplate = "{model}/";
  // The server keeps the files on disk; a second copy in the browser cache would only double the space used.
  env.useBrowserCache = false;
  env.useWasmCache = false;
  env.backends.onnx.wasm.wasmPaths = {
    mjs: withToken(msg.ortBase + ORT_FILE + ".mjs"),
    wasm: withToken(msg.ortBase + ORT_FILE + ".wasm"),
  };
  env.fetch = (input, init) => fetch(withToken(typeof input === "string" ? input : input.url || String(input)), init);

  let pct = -1;
  const progress_callback = (p) => {
    if (p.status !== "progress_total") return;
    const next = Math.max(pct, Math.min(100, Math.floor(p.progress || 0))); // files join the total as they start
    if (next !== pct) { pct = next; self.postMessage({ type: "progress", pct }); }
  };
  const make = (device) => pipeline("automatic-speech-recognition", msg.model, { device, dtype: DTYPES[device], progress_callback });

  if (await hasWebGPU()) {
    try { return await make("webgpu"); } catch (e) { console.warn("[stt] WebGPU failed, using WASM:", e); }
  }
  return make("wasm");
}

self.onmessage = async ({ data }) => {
  if (data.type === "load") {
    if (!loading) loading = load(data);
    try {
      await loading;
      self.postMessage({ type: "ready" });
    } catch (e) {
      loading = null;
      self.postMessage({ type: "error", message: (e && e.message) || String(e) });
    }
  } else if (data.type === "transcribe") {
    try {
      const asr = await loading;
      const opts = { task: "transcribe" };
      if (data.language) opts.language = data.language;
      const out = await asr(data.audio, opts);
      self.postMessage({ type: "text", id: data.id, text: (out && out.text) || "" });
    } catch (e) {
      self.postMessage({ type: "error", id: data.id, message: (e && e.message) || String(e) });
    }
  }
};
