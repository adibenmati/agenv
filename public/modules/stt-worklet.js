// stt-worklet.js — AudioWorklet that hands the microphone's mono samples to the page in ~0.1 s batches.

const BATCH = 2048;

class SttCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(BATCH);
    this.n = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      let i = 0;
      while (i < ch.length) {
        const take = Math.min(ch.length - i, BATCH - this.n);
        this.buf.set(ch.subarray(i, i + take), this.n);
        this.n += take;
        i += take;
        if (this.n === BATCH) {
          this.port.postMessage(this.buf, [this.buf.buffer]); // hand over the buffer, start a fresh one
          this.buf = new Float32Array(BATCH);
          this.n = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("stt-capture", SttCapture);
