// test/unit/endpoint-file.test.js — the file that tells `agenv mcp` where the running agenv is
"use strict";
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), os = require("os"), path = require("path");
const { ENDPOINT_FILE, endpointUrl, readEndpoint, removeEndpoint, writeEndpoint } = require("../../dist/core/endpointFile");

describe("endpoint file", () => {
  let home;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "agenv-endpoint-")); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });
  const info = { url: "http://127.0.0.1:3000", token: "t", pid: 4242, version: "1.2.3" };

  it("round-trips, leaves no temp file, and replaces an older file", () => {
    assert.equal(ENDPOINT_FILE, ".agenv-endpoint.json");
    writeEndpoint(home, { ...info, pid: 1 });
    writeEndpoint(home, info);
    assert.deepEqual(readEndpoint(home), info);
    assert.deepEqual(fs.readdirSync(home), [ENDPOINT_FILE]);
  });

  it("reads null when the file is missing, not JSON, or lacks the fields", () => {
    assert.equal(readEndpoint(home), null);
    fs.writeFileSync(path.join(home, ENDPOINT_FILE), "{nope");
    assert.equal(readEndpoint(home), null);
    fs.writeFileSync(path.join(home, ENDPOINT_FILE), JSON.stringify({ url: "http://x" }));
    assert.equal(readEndpoint(home), null);
  });

  it("removes the file only when it is ours", () => {
    writeEndpoint(home, info);
    removeEndpoint(home, 1);
    assert.deepEqual(readEndpoint(home), info);
    removeEndpoint(home, 4242);
    assert.equal(readEndpoint(home), null);
    assert.doesNotThrow(() => removeEndpoint(home, 4242));
  });

  it("reaches a wildcard or loopback host through 127.0.0.1 and any other host as itself", () => {
    for (const h of ["0.0.0.0", "::", "localhost", "127.0.0.1"]) assert.equal(endpointUrl(h, 80), "http://127.0.0.1:80");
    assert.equal(endpointUrl("192.168.1.5", 8080), "http://192.168.1.5:8080");
    assert.equal(endpointUrl("fe80::1", 8080), "http://[fe80::1]:8080");
  });
});
