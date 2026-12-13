// test/stt-files-api.test.js — the Whisper runtime and model files are fetched once from upstream and served from a disk cache
"use strict";
const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const zlib = require("zlib");
const path = require("path");
const { startServer, get } = require("./helpers");

const ALLOWED_REPO = "onnx-community/whisper-base";

/** A stand-in for jsDelivr / Hugging Face: counts hits and can be told to be slow or to die mid-body. */
function fakeUpstream() {
  const state = { hits: 0, urls: [], delayMs: 0, breakNext: false, resetNext: false, gzip: false, body: "fake-body-" + "x".repeat(2000) };
  const server = http.createServer((req, res) => {
    state.hits++;
    state.urls.push(req.url);
    const send = () => {
      if (state.resetNext) { // connection reset before any response, like the huggingface.co resets seen live
        state.resetNext = false;
        req.socket.destroy();
        return;
      }
      if (state.breakNext) {
        state.breakNext = false;
        res.writeHead(200, { "Content-Length": String(state.body.length) });
        res.write(state.body.slice(0, 100));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      if (state.gzip) {
        const zipped = zlib.gzipSync(state.body);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Encoding": "gzip", "Content-Length": String(zipped.length) });
        res.end(zipped);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(Buffer.byteLength(state.body)) });
      res.end(state.body);
    };
    if (state.delayMs) setTimeout(send, state.delayMs); else send();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({ state, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); } });
  }));
}

/** Raw GET so the path reaches the server exactly as written (no URL normalisation of `..`). */
function raw(port, p, { token = true } = {}) {
  return new Promise((resolve, reject) => {
    const sep = p.includes("?") ? "&" : "?";
    const full = token ? `${p}${sep}token=${encodeURIComponent(require("./helpers").TOKEN)}` : p;
    const req = http.request({ host: "127.0.0.1", port, path: full, method: "GET", agent: false, headers: { Connection: "close" } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

function filesUnder(dir) {
  const out = [];
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(p);
    }
  })(dir);
  return out;
}

describe("STT file cache", () => {
  let fake, server, cacheDir;
  before(async () => {
    fake = await fakeUpstream();
    server = await startServer({ env: { AGENV_STT_CDN: fake.url, AGENV_STT_HF: fake.url } });
    cacheDir = path.join(server.home, ".agenv-models");
  }, { timeout: 30000 });
  after(async () => { await server.stop(); await fake.close(); });
  beforeEach(() => {
    fake.state.hits = 0; fake.state.urls = []; fake.state.delayMs = 0; fake.state.breakNext = false; fake.state.resetNext = false; fake.state.gzip = false;
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it("serves a runtime file and caches it", async () => {
    const a = await raw(server.port, "/api/stt/files/runtime/transformers.web.min.js");
    assert.equal(a.status, 200);
    assert.equal(a.body, fake.state.body);
    assert.match(a.headers["content-type"], /javascript/);
    assert.match(fake.state.urls[0], /^\/npm\/@huggingface\/transformers@4\.3\.2\/dist\/transformers\.web\.min\.js$/);
    const b = await raw(server.port, "/api/stt/files/runtime/transformers.web.min.js");
    assert.equal(b.status, 200);
    assert.equal(b.body, fake.state.body);
    assert.equal(fake.state.hits, 1);
    const files = filesUnder(cacheDir);
    assert.equal(files.length, 1);
    assert.ok(files[0].endsWith("transformers.web.min.js"));
  });

  it("serves onnxruntime-web files from the pinned version, wasm as application/wasm", async () => {
    const r = await raw(server.port, "/api/stt/files/runtime/ort/ort-wasm-simd-threaded.jsep.wasm");
    assert.equal(r.status, 200);
    assert.equal(r.headers["content-type"], "application/wasm");
    assert.match(fake.state.urls[0], /^\/npm\/onnxruntime-web@1\.31\.0-dev\.20260914-8d85527a0\/dist\/ort-wasm-simd-threaded\.jsep\.wasm$/);
    const m = await raw(server.port, "/api/stt/files/runtime/ort/ort-wasm-simd-threaded.jsep.mjs");
    assert.equal(m.status, 200);
    assert.match(m.headers["content-type"], /text\/javascript/);
  });

  it("serves a model file from Hugging Face and caches it", async () => {
    const p = `/api/stt/files/model/${ALLOWED_REPO}/onnx/encoder_model_quantized.onnx`;
    const a = await raw(server.port, p);
    assert.equal(a.status, 200);
    assert.equal(a.body, fake.state.body);
    assert.equal(fake.state.urls[0], `/${ALLOWED_REPO}/resolve/main/onnx/encoder_model_quantized.onnx`);
    const b = await raw(server.port, p);
    assert.equal(b.status, 200);
    assert.equal(fake.state.hits, 1);
    assert.ok(fs.existsSync(path.join(cacheDir, "model", ...ALLOWED_REPO.split("/"), "onnx", "encoder_model_quantized.onnx")));
  });

  it("retries once when the upstream connection is reset before it answers", async () => {
    fake.state.resetNext = true;
    const r = await raw(server.port, `/api/stt/files/model/${ALLOWED_REPO}/config.json`);
    assert.equal(r.status, 200);
    assert.equal(r.body, fake.state.body);
    assert.equal(fake.state.hits, 2);
  });

  it("concurrent misses share one download", async () => {
    fake.state.delayMs = 300;
    const p = "/api/stt/files/runtime/transformers.web.min.js";
    const [a, b] = await Promise.all([raw(server.port, p), raw(server.port, p)]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.body, fake.state.body);
    assert.equal(b.body, fake.state.body);
    assert.equal(fake.state.hits, 1);
  });

  it("caches a gzip-encoded upstream response (Content-Length is the compressed size)", async () => {
    fake.state.gzip = true;
    const r = await raw(server.port, "/api/stt/files/runtime/transformers.web.min.js");
    assert.equal(r.status, 200);
    assert.equal(r.body, fake.state.body);
    assert.equal(fs.readFileSync(filesUnder(cacheDir)[0], "utf8"), fake.state.body);
  });

  it("failed download leaves no cache file", async () => {
    const p = "/api/stt/files/runtime/transformers.web.min.js";
    fake.state.breakNext = true;
    const bad = await raw(server.port, p);
    assert.equal(bad.status, 502);
    assert.deepEqual(filesUnder(cacheDir), []);
    const ok = await raw(server.port, p);
    assert.equal(ok.status, 200);
    assert.equal(ok.body, fake.state.body);
    assert.equal(filesUnder(cacheDir).length, 1);
  });

  it("rejects repos not in the allowlist", async () => {
    const r = await raw(server.port, "/api/stt/files/model/evil/repo/x.onnx");
    assert.equal(r.status, 404);
    assert.equal(fake.state.hits, 0);
  });

  it("rejects traversal", async () => {
    const paths = [
      "/api/stt/files/runtime/..%2F..%2Fsecret",
      "/api/stt/files/runtime/%2e%2e/secret",
      "/api/stt/files/runtime/ort/..%2F..%2Fsecret",
      `/api/stt/files/model/${ALLOWED_REPO}/../../x`,
      `/api/stt/files/model/${ALLOWED_REPO}/%2e%2e/%2e%2e/x`,
      `/api/stt/files/model/${ALLOWED_REPO}/onnx%5C..%5C..%5Cx`,
      "/api/stt/files/model/onnx-community/whisper-base%2F..%2F..%2Fother/x",
    ];
    for (const p of paths) {
      const r = await raw(server.port, p);
      assert.ok(r.status === 400 || r.status === 404, `${p} -> ${r.status}`);
    }
    assert.equal(fake.state.hits, 0);
  });

  it("rejects an unknown kind", async () => {
    const r = await raw(server.port, "/api/stt/files/other/x.js");
    assert.equal(r.status, 404);
    assert.equal(fake.state.hits, 0);
  });

  it("answers 404 when upstream does not have the file", async () => {
    const r404 = await fakeStatus(404);
    try {
      const s = await startServer({ env: { AGENV_STT_CDN: r404.url, AGENV_STT_HF: r404.url } });
      try {
        const r = await raw(s.port, "/api/stt/files/runtime/nope.js");
        assert.equal(r.status, 404);
        assert.deepEqual(filesUnder(path.join(s.home, ".agenv-models")), []);
      } finally { await s.stop(); }
    } finally { await r404.close(); }
  });

  it("requires auth", async () => {
    const r = await raw(server.port, "/api/stt/files/runtime/transformers.web.min.js", { token: false });
    assert.equal(r.status, 401);
    assert.equal(fake.state.hits, 0);
  });

  it("CSP allows wasm", async () => {
    const r = await get("/api/stats", { port: server.port });
    const csp = String(r.headers["content-security-policy"]);
    const scriptSrc = csp.split(";").map((s) => s.trim()).find((s) => s.startsWith("script-src"));
    assert.ok(scriptSrc && scriptSrc.includes("'wasm-unsafe-eval'"), csp);
  });
});

function fakeStatus(code) {
  const server = http.createServer((_req, res) => { res.writeHead(code); res.end("nope"); });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); } });
  }));
}
