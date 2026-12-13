import * as path from "path";
import { Router } from "express";
import type { AppDeps } from "../AppDeps";
import { wrap } from "../errors";

const TYPES: Record<string, string> = {
  ".wasm": "application/wasm",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
};

export function sttRouter(d: AppDeps): Router {
  const r = Router();
  const auth = d.auth.apiAuth;

  // The dictation page loads the transformers.js runtime, onnxruntime-web and the Whisper model from here (token as ?token=).
  r.get("/api/stt/files/:kind/*", auth, wrap(async (req, res) => {
    const file = await d.stt.get(req.params.kind, req.params[0]);
    const type = TYPES[path.extname(file).toLowerCase()];
    if (type) res.type(type);
    // root + a relative path: send() refuses dot-folders in an absolute path, and ~/.agenv-models is one
    res.sendFile(path.relative(d.stt.root, file), { root: d.stt.root });
  }));

  return r;
}
