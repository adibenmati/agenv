import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { Router } from "express";
import { resolveNpmClaude } from "../../agents/ClaudeRunner";
import { HttpError } from "../../core/HttpError";
import type { AppDeps } from "../AppDeps";
import { wrap } from "../errors";

const TIMEOUT_MS = 30_000;
/** cli.js sits at the package root, three folders above dist/http/routes. */
const CLI_JS = path.resolve(__dirname, "..", "..", "..", "cli.js");

interface Outcome { code: number | null; stdout: string; stderr: string; spawnCode?: string; message?: string }

function runOnce(bin: string, args: string[]): Promise<Outcome> {
  const isJs = /\.js$/i.test(bin);
  return new Promise((resolve) => {
    const spawnFailed = (e: NodeJS.ErrnoException): void => resolve({ code: null, stdout: "", stderr: "", spawnCode: e.code, message: e.message });
    try {
      execFile(isJs ? process.execPath : bin, isJs ? [bin, ...args] : args,
        { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
          if (!err) return resolve({ code: 0, stdout, stderr });
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          if (typeof e.code === "string") return resolve({ code: null, stdout, stderr, spawnCode: e.code, message: e.message });
          resolve({ code: typeof e.code === "number" ? e.code : null, stdout, stderr, message: e.killed ? `timed out after ${TIMEOUT_MS / 1000} s` : e.message });
        });
    } catch (e) { spawnFailed(e as NodeJS.ErrnoException); }   // a .cmd/.bat without a shell throws EINVAL synchronously
  });
}

/** The `claude mcp add` arguments. Under Electron-as-node the registered command only works as node with ELECTRON_RUN_AS_NODE set. */
export function mcpAddArgs(execPath: string, cliJs: string, electron: boolean): string[] {
  return ["mcp", "add", "--scope", "user", "agenv", ...(electron ? ["-e", "ELECTRON_RUN_AS_NODE=1"] : []), "--", execPath, cliJs, "mcp"];
}

/** Runs the claude CLI (no shell). On Windows an npm `claude.cmd` wrapper cannot be spawned directly, so it is retried through its cli.js. */
async function runClaude(args: string[]): Promise<Outcome> {
  const bin = process.env.AGENV_CLAUDE_BIN || "claude";
  const out = await runOnce(bin, args);
  const wrapper = process.platform === "win32" && (out.spawnCode === "ENOENT" || out.spawnCode === "EINVAL") && !/\.js$/i.test(bin);
  const cli = wrapper ? resolveNpmClaude() : null;
  return cli ? runOnce(cli, args) : out;
}

/** Registers `agenv mcp` with Claude Code (user scope), so every Claude session can manage agenv terminals. */
export function mcpRouter(d: AppDeps): Router {
  const r = Router();
  r.post("/api/claude/mcp-install", d.auth.apiAuth, wrap(async (_req, res) => {
    if (!fs.existsSync(CLI_JS)) throw new HttpError(500, "agenv's cli.js was not found", { ok: false, error: "agenv's cli.js was not found" });
    // Replace an earlier registration (it may point at an old install); not being registered yet is fine.
    const removed = await runClaude(["mcp", "remove", "--scope", "user", "agenv"]);
    const command = mcpAddArgs(process.execPath, CLI_JS, !!process.versions.electron);
    const out = await runClaude(command);
    if (out.code !== 0) {
      let error = out.stderr.trim() || out.stdout.trim() || out.message || "claude mcp add failed";
      // The old registration is already gone: say so, and what to do about it.
      if (removed.code === 0) {
        error = `${error}\nThe previous agenv registration was removed. Click again to retry, or run this yourself: claude ${command.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`;
      }
      throw new HttpError(502, error, { ok: false, error });
    }
    res.json({ ok: true, command, output: (out.stdout || out.stderr).trim() });
  }));
  return r;
}
