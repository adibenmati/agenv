const { describe, it, before } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { pathToFileURL } = require("url");

let downsample, Segmenter, cleanTranscript;
before(async () => {
  ({ downsample, Segmenter, cleanTranscript } = await import(
    pathToFileURL(path.join(__dirname, "../../public/modules/stt-audio.js")).href
  ));
});

const RATE = 16000;
const speech = (sec) => {
  const out = new Float32Array(Math.round(sec * RATE));
  for (let i = 0; i < out.length; i++) out[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / RATE);
  return out;
};
const silence = (sec) => new Float32Array(Math.round(sec * RATE));
const concat = (...parts) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const CHUNK = 4096;
const feed = (seg, signal) => {
  const out = [];
  for (let i = 0; i < signal.length; i += CHUNK) out.push(...seg.push(signal.subarray(i, i + CHUNK)));
  return out;
};

describe("stt-audio: downsample", () => {
  it("48k to 16k keeps duration", () => {
    const out = downsample(new Float32Array(48000), 48000, 16000);
    assert.ok(Math.abs(out.length - 16000) <= 1, `got ${out.length}`);
  });

  it("handles a non-integer ratio (44.1k to 16k) and averages rather than decimates", () => {
    const input = new Float32Array(44100).fill(0.5);
    const out = downsample(input, 44100, 16000);
    assert.ok(Math.abs(out.length - 16000) <= 1, `got ${out.length}`);
    for (const v of out) assert.ok(Math.abs(v - 0.5) < 1e-6);
    // alternating +1/-1 at the Nyquist of the input averages out, naive decimation would not
    const alt = new Float32Array(48000).map((_, i) => (i % 2 ? -1 : 1));
    const avg = downsample(alt, 48000, 16000);
    assert.ok(Math.max(...avg.map(Math.abs)) < 0.5);
  });

  it("returns the input unchanged when rates match", () => {
    const input = new Float32Array([1, 2, 3]);
    assert.equal(downsample(input, 16000, 16000), input);
  });
});

describe("stt-audio: Segmenter", () => {
  it("emits one utterance after 800 ms of silence", () => {
    const utterances = feed(new Segmenter(), concat(speech(1), silence(1)));
    assert.equal(utterances.length, 1);
    assert.ok(utterances[0].length >= 1.0 * RATE && utterances[0].length <= 1.5 * RATE, `got ${utterances[0].length}`);
  });

  it("emits nothing before the silence ends", () => {
    assert.deepEqual(feed(new Segmenter(), concat(speech(1), silence(0.5))), []);
  });

  it("drops blips shorter than 300 ms", () => {
    assert.deepEqual(feed(new Segmenter(), concat(speech(0.1), silence(1))), []);
  });

  it("keeps about 200 ms of pre-roll before speech starts", () => {
    const utterances = feed(new Segmenter(), concat(silence(1), speech(1), silence(1)));
    assert.equal(utterances.length, 1);
    assert.ok(utterances[0].length >= 1.15 * RATE, `got ${utterances[0].length}`);
  });

  it("force-cuts at 25 s and continues with the rest", () => {
    const seg = new Segmenter();
    const utterances = feed(seg, speech(30));
    assert.equal(utterances.length, 1);
    assert.ok(Math.abs(utterances[0].length - 25 * RATE) <= CHUNK, `got ${utterances[0].length}`);
    const rest = seg.flush();
    assert.ok(rest && Math.abs(rest.length - 5 * RATE) <= 2 * CHUNK, `rest ${rest && rest.length}`);
  });

  it("flush on stop emits the partial utterance once", () => {
    const seg = new Segmenter();
    assert.deepEqual(feed(seg, speech(1)), []);
    const out = seg.flush();
    assert.ok(out instanceof Float32Array && out.length >= RATE * 0.9);
    assert.equal(seg.flush(), null);
  });

  it("flush returns null when only silence or a blip was heard", () => {
    const seg = new Segmenter();
    feed(seg, concat(silence(0.5), speech(0.1)));
    assert.equal(seg.flush(), null);
  });

  it("segments a second utterance after the first", () => {
    const utterances = feed(new Segmenter(), concat(speech(1), silence(1), speech(1), silence(1)));
    assert.equal(utterances.length, 2);
  });
});

describe("stt-audio: cleanTranscript", () => {
  it("drops Whisper silence hallucinations", () => {
    for (const t of ["", "  ", "[BLANK_AUDIO]", "(music)", "[music]", "(Music)", "[MUSIC]", "Thank you.", "Thanks for watching!", "you", "...", "[]", "( )", "- . -"]) {
      assert.equal(cleanTranscript(t), "", JSON.stringify(t));
    }
  });

  it("trims real text and keeps it", () => {
    assert.equal(cleanTranscript("  hello world "), "hello world");
    assert.equal(cleanTranscript("Thank you for the fix."), "Thank you for the fix.");
  });
});
