import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { HttpError } from "../core/HttpError";
import type { SessionBus } from "../sessions/events";
import type { Session } from "../sessions/Session";
import type { SessionManager } from "../sessions/SessionManager";
import type { ClaudeAccounts } from "./ClaudeAccounts";
import { parseSetupToken } from "./ClaudeAccounts";

/** How much of a sign-in's output is kept to look for the token in (the newest part). */
const MAX_BUFFER = 64 * 1024;
/** Throwaway config folders are named `<prefix><pid of the agenv that made it>-<random>`. */
const DIR_PREFIX = "agenv-claude-signin-";

interface Pending { name: string; dir: string; buf: string; done: boolean }

export interface AccountSignInOptions {
  sessions: Pick<SessionManager, "create" | "delete" | "get">;
  bus: SessionBus;
  accounts: Pick<ClaudeAccounts, "add" | "checkNewName">;
  /** Called when a sign-in saved its account. */
  onChange: () => void;
  /** Where the throwaway config folders go (default: the system temp folder). */
  tmpRoot?: string;
}

/**
 * Adds a Claude account by running `claude setup-token` in a throwaway tab: the user signs in in the browser, claude
 * prints a year-long token, and this reads it off the screen and saves the account. The tab runs with its own empty
 * CLAUDE_CONFIG_DIR, so the sign-in never touches the user's own Claude login, and with no inherited token or API key.
 */
export class AccountSignIn {
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly o: AccountSignInOptions) {
    o.bus.on("output", this.onOutput);
    o.bus.on("deleted", this.onDeleted);
    // Folders left by an agenv that crashed or was killed in the middle of a sign-in.
    removeLeftovers(this.tmpRoot);
  }

  private get tmpRoot(): string { return this.o.tmpRoot ?? os.tmpdir(); }

  /** Start a sign-in for a new account called `name` (checked first: 400 bad name, 409 taken or already signing in). */
  start(name: unknown): { sessionId: number } {
    const n = this.o.accounts.checkNewName(name);
    const lower = n.toLowerCase();
    for (const p of this.pending.values()) {
      if (!p.done && p.name.toLowerCase() === lower) throw new HttpError(409, `a sign-in for "${n}" is already running`);
    }
    const dir = fs.mkdtempSync(path.join(this.tmpRoot, `${DIR_PREFIX}${process.pid}-`));
    let s: Session;
    try {
      s = this.o.sessions.create({
        name: `Sign in: ${n}`, runCommand: "claude setup-token", restoreScrollback: false, claudeAccountId: null, ephemeral: true,
        extraEnv: { CLAUDE_CONFIG_DIR: dir, ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
      });
    } catch (e) {
      removeDir(dir);
      throw e;
    }
    this.pending.set(s.id, { name: n, dir, buf: "", done: false });
    return { sessionId: s.id };
  }

  /** Remove the folders of sign-ins still running (server shutdown). */
  dispose(): void {
    this.o.bus.off("output", this.onOutput);
    this.o.bus.off("deleted", this.onDeleted);
    for (const p of this.pending.values()) removeDirSync(p.dir);
    this.pending.clear();
  }

  private readonly onOutput = (s: Session, data: string): void => {
    const p = this.pending.get(s.id);
    if (!p || p.done) return;
    p.buf = (p.buf + data).slice(-MAX_BUFFER);
    const token = parseSetupToken(p.buf);
    if (!token) return;
    p.done = true;
    p.buf = "";
    try {
      this.o.accounts.add(p.name, token);
    } catch (e) {
      // e.g. the name was taken meanwhile: leave the tab open so the token on screen can still be pasted by hand.
      console.error(`[agenv] Could not save the Claude account "${p.name}": ${(e as Error).message}`);
      return;
    }
    console.log(`[agenv] Claude account "${p.name}" added by sign-in`);
    this.o.onChange();
    // Not from inside this output event: the pty that is emitting it is about to be killed.
    setImmediate(() => { if (this.o.sessions.get(s.id) === s) { try { this.o.sessions.delete(s.id); } catch {} } });
  };

  private readonly onDeleted = (s: Session): void => {
    const p = this.pending.get(s.id);
    if (!p) return;
    this.pending.delete(s.id);
    removeDir(p.dir);
  };
}

/** The claude that used the folder may still be exiting (Windows keeps its files locked): retry for a while. */
function removeDir(dir: string): void {
  fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    .catch((e) => console.error(`[agenv] Could not remove ${dir}: ${e.message}`));
}

/**
 * Removes the sign-in folders (our prefix only) in `root` whose agenv is gone. One of an agenv that is still running
 * (its pid is in the name) stays: another agenv on this machine may be in the middle of a sign-in.
 */
export function removeLeftovers(root: string): void {
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(DIR_PREFIX)) continue;
    const m = /^(\d+)-/.exec(name.slice(DIR_PREFIX.length));
    if (m && isRunning(Number(m[1]))) continue;
    removeDir(path.join(root, name));
  }
}

function isRunning(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

function removeDirSync(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}
