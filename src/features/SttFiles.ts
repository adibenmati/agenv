import * as fs from "fs";
import * as path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { HttpError } from "../core/HttpError";

/** The Whisper ONNX repos dictation may load (one per "Speech model" setting). Nothing else is ever fetched from Hugging Face. */
export const STT_MODELS: Record<"tiny" | "base" | "small", string> = {
  tiny: "onnx-community/whisper-tiny",
  base: "onnx-community/whisper-base",
  small: "onnx-community/whisper-small",
};

/** The transformers.js browser runtime, and the onnxruntime-web it pins (its package.json `dependencies`). */
export const TRANSFORMERS_VERSION = "4.3.2";
export const ONNXRUNTIME_WEB_VERSION = "1.31.0-dev.20260914-8d85527a0";

const DEFAULT_CDN = "https://cdn.jsdelivr.net";
const DEFAULT_HF = "https://huggingface.co";
/** Pause before the one retry of an upstream request that failed before answering. */
const RETRY_DELAY_MS = 500;

/** One path segment of anything we cache or fetch: no separators, no leading dot (so no `.`, `..` or hidden files). */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.@+=~-]*$/;

export interface SttFilesOptions {
  /** Cache folder (~/.agenv-models). The cached file mirrors the request path under it. */
  dir: string;
  fetch?: typeof fetch;
  /** jsDelivr, or a stand-in for tests. */
  cdn?: string;
  /** Hugging Face, or a stand-in for tests. */
  hf?: string;
}

/**
 * The files dictation needs in the browser — the transformers.js runtime, its onnxruntime-web wasm, and the Whisper
 * model files — fetched once from upstream and then served from disk, so the page only ever talks to this server
 * (and works offline after the first use). It is not an open proxy: the runtime is two fixed packages and models are
 * limited to STT_MODELS.
 */
export class SttFiles {
  private readonly dir: string;
  private readonly fetchFn: typeof fetch;
  private readonly cdn: string;
  private readonly hf: string;
  /** Downloads in progress, by cache path: a second request for the same file waits for the first. */
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(o: SttFilesOptions) {
    this.dir = path.resolve(o.dir);
    this.fetchFn = o.fetch ?? fetch;
    this.cdn = (o.cdn || DEFAULT_CDN).replace(/\/+$/, "");
    this.hf = (o.hf || DEFAULT_HF).replace(/\/+$/, "");
  }

  /** The cache folder; files are served from here (relative to it, see get()). */
  get root(): string { return this.dir; }

  /**
   * The absolute path of the cached file for `<kind>/<rest>`, downloading it first when it is not cached.
   * Throws HttpError: 400 for an unsafe path, 404 for an unknown kind/repo or a file upstream does not have,
   * 502 when the download fails.
   */
  async get(kind: string, rest: string): Promise<string> {
    const { rel, url } = this.resolve(kind, rest);
    const target = path.join(this.dir, ...rel);
    if (await exists(target)) return target;
    let job = this.inFlight.get(target);
    if (!job) {
      job = this.download(url, target).finally(() => this.inFlight.delete(target));
      this.inFlight.set(target, job);
    }
    return job;
  }

  /** Validates the request and maps it to its cache path (as segments) and upstream URL. */
  private resolve(kind: string, rest: string): { rel: string[]; url: string } {
    const segments = String(rest || "").split("/");
    if (!segments.every((s) => SEGMENT.test(s))) throw new HttpError(400, "Invalid path");

    if (kind === "runtime") {
      // runtime/<file> and runtime/ort/<file>: a single file name from one of the two pinned packages
      const ort = segments[0] === "ort" && segments.length === 2;
      if (!ort && segments.length !== 1) throw new HttpError(404, "Not found");
      const file = ort ? segments[1] : segments[0];
      const base = ort ? `onnxruntime-web@${ONNXRUNTIME_WEB_VERSION}` : `@huggingface/transformers@${TRANSFORMERS_VERSION}`;
      return { rel: ["runtime", ...segments], url: `${this.cdn}/npm/${base}/dist/${encodeURIComponent(file)}` };
    }

    if (kind === "model") {
      // model/<owner>/<name>/<file path>
      if (segments.length < 3) throw new HttpError(404, "Not found");
      const repo = `${segments[0]}/${segments[1]}`;
      if (!Object.values(STT_MODELS).includes(repo)) throw new HttpError(404, "Unknown model");
      const file = segments.slice(2).map(encodeURIComponent).join("/");
      return { rel: ["model", ...segments], url: `${this.hf}/${repo}/resolve/main/${file}` };
    }

    throw new HttpError(404, "Not found");
  }

  /**
   * fetch(), tried a second time after a short pause when the first attempt fails before any response (a network
   * error or a connection reset — huggingface.co resets connections now and then). A failure mid-body is not retried.
   */
  private async fetchOnceMore(url: string): Promise<Response> {
    try {
      return await this.fetchFn(url);
    } catch {
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      try { return await this.fetchFn(url); } catch (e) { throw new HttpError(502, `Download failed: ${message(e)}`); }
    }
  }

  /** Downloads to a temporary file beside the target and renames it into place, so a cached file is always whole. */
  private async download(url: string, target: string): Promise<string> {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const part = `${target}.part-${Math.random().toString(36).slice(2, 10)}`;
    try {
      const res = await this.fetchOnceMore(url);
      if (res.status === 404) throw new HttpError(404, "Not found upstream");
      if (!res.ok || !res.body) throw new HttpError(502, `Download failed: upstream answered ${res.status}`);
      // Content-Length counts the encoded bytes; fetch hands us the decoded body, so only compare an unencoded one
      const encoding = (res.headers.get("content-encoding") || "identity").toLowerCase();
      const expected = encoding === "identity" ? Number(res.headers.get("content-length")) : 0;
      try {
        await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(part));
      } catch (e) { throw new HttpError(502, `Download failed: ${message(e)}`); }
      const size = (await fs.promises.stat(part)).size;
      if (expected > 0 && size !== expected) throw new HttpError(502, `Download failed: got ${size} of ${expected} bytes`);
      await fs.promises.rename(part, target);
      return target;
    } catch (e) {
      await fs.promises.rm(part, { force: true }).catch(() => {});
      throw e;
    }
  }
}

async function exists(p: string): Promise<boolean> {
  try { return (await fs.promises.stat(p)).isFile(); } catch { return false; }
}

function message(e: unknown): string {
  const err = e as { message?: string; cause?: { message?: string } };
  return (err && (err.cause?.message || err.message)) || String(e);
}
