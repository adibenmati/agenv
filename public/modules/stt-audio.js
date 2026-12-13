// Audio helpers for local-Whisper dictation: resampling, silence-based
// segmentation into utterances, and cleanup of Whisper's silence hallucinations.
// Pure functions and classes, no DOM, so they can be unit-tested in Node.

const WHISPER_RATE = 16000;
const FRAME_MS = 30;
const PREROLL_MS = 200;

// Resample mono samples to outRate. Downsampling averages every input sample
// covered by an output sample (box filter, fractional edges weighted), which
// works for non-integer ratios such as 44100 to 16000 and avoids aliasing.
export function downsample(input, inRate, outRate = WHISPER_RATE) {
  if (inRate === outRate) return input;
  const ratio = inRate / outRate;
  const outLen = Math.floor(input.length / ratio);
  const out = new Float32Array(outLen);
  if (ratio < 1) {
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(i0 + 1, input.length - 1);
      const f = pos - i0;
      out[i] = input[i0] * (1 - f) + input[i1] * f;
    }
    return out;
  }
  for (let i = 0; i < outLen; i++) {
    const start = i * ratio;
    const end = Math.min(start + ratio, input.length);
    const first = Math.floor(start);
    let sum = 0;
    for (let j = first; j < end; j++) {
      const w = Math.min(j + 1, end) - Math.max(j, start);
      sum += input[j] * w;
    }
    out[i] = sum / (end - start);
  }
  return out;
}

function rms(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  return Math.sqrt(sum / frame.length);
}

function concat(frames) {
  let n = 0;
  for (const f of frames) n += f.length;
  const out = new Float32Array(n);
  let o = 0;
  for (const f of frames) { out.set(f, o); o += f.length; }
  return out;
}

// Cuts a stream of 16 kHz mono samples into utterances using per-frame RMS
// energy. An utterance ends after silenceMs of quiet, is force-cut at maxMs,
// and is dropped if it holds less than minSpeechMs of actual speech.
export class Segmenter {
  constructor({ rate = WHISPER_RATE, threshold = 0.012, silenceMs = 800, maxMs = 25000, minSpeechMs = 300 } = {}) {
    this.threshold = threshold;
    this.frameSize = Math.round((rate * FRAME_MS) / 1000);
    this.silenceFrames = Math.ceil(silenceMs / FRAME_MS);
    this.maxSamples = Math.round((rate * maxMs) / 1000);
    this.minSpeechFrames = Math.ceil(minSpeechMs / FRAME_MS);
    this.keepFrames = Math.ceil(PREROLL_MS / FRAME_MS); // pre-roll and trailing tail
    this.pending = new Float32Array(0); // samples short of a whole frame
    this._reset();
  }

  _reset() {
    this.preroll = [];     // recent silent frames before speech starts
    this.frames = [];      // frames of the utterance in progress
    this.samples = 0;
    this.voiced = 0;       // frames above the threshold in this utterance
    this.silentRun = 0;    // trailing quiet frames
    this.active = false;
  }

  push(samples) {
    let buf = samples;
    if (this.pending.length) {
      buf = new Float32Array(this.pending.length + samples.length);
      buf.set(this.pending);
      buf.set(samples, this.pending.length);
    }
    const done = [];
    let pos = 0;
    for (; pos + this.frameSize <= buf.length; pos += this.frameSize) {
      const u = this._frame(buf.subarray(pos, pos + this.frameSize));
      if (u) done.push(u);
    }
    this.pending = buf.slice(pos);
    return done;
  }

  _frame(frame) {
    const loud = rms(frame) >= this.threshold;
    if (!this.active) {
      if (!loud) {
        this.preroll.push(frame);
        if (this.preroll.length > this.keepFrames) this.preroll.shift();
        return null;
      }
      this.active = true;
      for (const f of this.preroll) this._add(f);
      this.preroll = [];
    }
    this._add(frame);
    if (loud) { this.voiced++; this.silentRun = 0; } else this.silentRun++;

    if (this.silentRun >= this.silenceFrames) return this._finish();
    if (this.samples >= this.maxSamples) return this._finish(true);
    return null;
  }

  _add(frame) {
    this.frames.push(frame);
    this.samples += frame.length;
  }

  // Close the utterance in progress; null if it held too little speech.
  _finish(keepGoing = false) {
    let frames = this.frames;
    const enough = this.voiced >= this.minSpeechFrames;
    if (this.silentRun > this.keepFrames) frames = frames.slice(0, frames.length - (this.silentRun - this.keepFrames));
    const out = enough ? concat(frames) : null;
    this._reset();
    this.active = keepGoing; // a force-cut keeps listening mid-speech
    return out;
  }

  // Emit whatever speech is buffered (call when dictation stops).
  flush() {
    const out = this.active ? this._finish() : null;
    this.pending = new Float32Array(0);
    this._reset();
    return out;
  }
}

const HALLUCINATIONS = new Set(["thank you", "thanks for watching", "you"]);

// Whisper invents text on silence ("Thank you.", "[BLANK_AUDIO]", ...).
// Returns the trimmed transcript, or "" if it is one of those artifacts.
export function cleanTranscript(text) {
  const t = String(text ?? "").trim();
  if (!t) return "";
  if (!/[\p{L}\p{N}]/u.test(t)) return ""; // only punctuation/brackets
  const lower = t.toLowerCase();
  if (/^[[(]\s*(blank_audio|music|silence)\s*[\])]$/.test(lower)) return "";
  if (HALLUCINATIONS.has(lower.replace(/[\s.!?,]+$/u, ""))) return "";
  return t;
}
