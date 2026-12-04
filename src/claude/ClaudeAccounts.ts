import * as crypto from "crypto";
import { HttpError } from "../core/HttpError";
import { JsonStore } from "../core/JsonStore";
import { STRIP_ANSI } from "../sessions/OutputAnalyzer";
import { ClaudeLinker } from "./ClaudeLinker";

/** A long-lived token from `claude setup-token` (valid for a year). */
export const TOKEN_RE = /^sk-ant-oat01-[A-Za-z0-9_-]{20,}$/;
/** Account names: like agent names, plus spaces. "default" is reserved: it means "no account". */
const ACCOUNT_NAME_RE = /^[A-Za-z0-9 _-]{1,48}$/;

/** What leaves the service: never the token, only its last 4 characters. */
export interface ClaudeAccountView { id: string; name: string; created: number; tokenHint: string }

interface StoredAccount { id: string; name: string; created: number; token: string }

export interface ClaudeAccountsData {
  accounts: StoredAccount[];
  /** Claude conversation id → the account id it ran on (kept after the account is removed). */
  conversations: Record<string, string>;
}

export interface ClaudeAccountsOptions {
  store: Pick<JsonStore<ClaudeAccountsData>, "load" | "save">;
  now?: () => number;
}

/**
 * Between these two lines `claude setup-token` prints the token (wrapped to the terminal width). Claude Code lays words
 * out with cursor moves rather than spaces and draws boxes, so the screen is compared with every space, line break and
 * box-drawing character removed.
 */
const squash = (text: string): string => text.replace(/[\s─-╿|]+/g, "");
const TOKEN_START = squash("Your OAuth token (valid for 1 year):");
const TOKEN_END = squash("Store this token securely");
/** A setup-token is about 108 characters; anything much longer read off a screen is not one token. */
const MAX_TOKEN_LEN = 200;

/** Reads the token from a `claude setup-token` screen, or null until it is printed in full. */
export function parseSetupToken(screen: string): string | null {
  const plain = squash(String(screen || "").replace(STRIP_ANSI, ""));
  // A TUI redraws: the output can hold half a frame before the whole one. Pair each end marker with the last start
  // marker before it.
  for (let end = plain.indexOf(TOKEN_END); end >= 0; end = plain.indexOf(TOKEN_END, end + 1)) {
    const start = plain.lastIndexOf(TOKEN_START, end);
    if (start < 0) continue;
    const token = plain.slice(start + TOKEN_START.length, end);
    // Two tokens drawn together (a redraw between the markers) would still match TOKEN_RE: refuse them.
    if (token.length <= MAX_TOKEN_LEN && token.indexOf("sk-ant-", 1) < 0 && TOKEN_RE.test(token)) return token;
  }
  return null;
}

/**
 * Named Claude subscriptions, each a `claude setup-token` token. A terminal on an account gets the token in its
 * environment (`envFor`); the default account (null) adds nothing. Tokens stay in the encrypted store: no method
 * returns one except `envFor`, which is for spawning only.
 */
export class ClaudeAccounts {
  private readonly now: () => number;

  constructor(private readonly o: ClaudeAccountsOptions) {
    this.now = o.now ?? Date.now;
  }

  list(): ClaudeAccountView[] {
    return this.load().accounts.map(view);
  }

  get(id: string): ClaudeAccountView | undefined {
    const a = this.load().accounts.find((x) => x.id === id);
    return a && view(a);
  }

  has(id: string): boolean {
    return this.load().accounts.some((x) => x.id === id);
  }

  add(name: unknown, token: unknown): ClaudeAccountView {
    const d = this.load();
    const n = checkName(name);
    assertNameFree(d.accounts, n);
    const a: StoredAccount = { id: newId(d.accounts), name: n, created: this.now(), token: checkToken(token) };
    d.accounts.push(a);
    this.o.store.save(d);
    return view(a);
  }

  /** Checks a new account's name exactly as add() would (400 bad, 409 taken); returns it trimmed. */
  checkNewName(name: unknown): string {
    const n = checkName(name);
    assertNameFree(this.load().accounts, n);
    return n;
  }

  update(id: string, b: { name?: unknown; token?: unknown }): ClaudeAccountView {
    const d = this.load();
    const a = d.accounts.find((x) => x.id === id);
    if (!a) throw new HttpError(404, "no such account");
    const name = b.name === undefined ? a.name : checkName(b.name);
    const token = b.token === undefined ? a.token : checkToken(b.token);
    assertNameFree(d.accounts, name, a.id);
    a.name = name;
    a.token = token;
    this.o.store.save(d);
    return view(a);
  }

  remove(id: string): void {
    const d = this.load();
    const i = d.accounts.findIndex((x) => x.id === id);
    if (i < 0) throw new HttpError(404, "no such account");
    d.accounts.splice(i, 1);
    this.o.store.save(d);
  }

  /** Environment for a process started on this account; {} for the default account or one that no longer exists. */
  envFor(accountId: string | null | undefined): Record<string, string> {
    if (!accountId) return {};
    const a = this.load().accounts.find((x) => x.id === accountId);
    // An empty ANTHROPIC_API_KEY so a key in the user's environment cannot win over the subscription token.
    return a ? { CLAUDE_CODE_OAUTH_TOKEN: a.token, ANTHROPIC_API_KEY: "" } : {};
  }

  /** Records which account a conversation runs on; null (the default account) forgets it. */
  remember(conversationId: string, accountId: string | null): void {
    const d = this.load();
    if ((d.conversations[conversationId] ?? null) === accountId) return;
    if (accountId === null) delete d.conversations[conversationId];
    else d.conversations[conversationId] = accountId;
    this.o.store.save(d);
  }

  /** The account id a conversation ran on, even if that account was removed since (envFor then gives {}). */
  forConversation(conversationId: string | null | undefined): string | null {
    if (!conversationId) return null;
    const conv = this.load().conversations;
    return Object.prototype.hasOwnProperty.call(conv, conversationId) ? conv[conversationId] : null;
  }

  /**
   * A predicate over conversation ids for "ran on this account" (`"default"`: ran on none). It reads the store once,
   * when built, so filtering thousands of transcripts costs one load rather than one per transcript.
   */
  onAccount(account: string): (conversationId: string) => boolean {
    const conv = { ...this.load().conversations };
    return (id) => (Object.prototype.hasOwnProperty.call(conv, id) ? conv[id] : "default") === account;
  }

  /** The account of the conversation a `claude --resume <id>` / `--session-id <id>` command line continues. */
  forCommand(cmd: string | null | undefined): string | null {
    return this.forConversation(ClaudeLinker.idFromCommand(cmd ?? ""));
  }

  private load(): ClaudeAccountsData {
    const d = this.o.store.load() as Partial<ClaudeAccountsData> | null;
    const conv = d?.conversations;
    return {
      accounts: Array.isArray(d?.accounts) ? d!.accounts : [],
      conversations: conv && typeof conv === "object" && !Array.isArray(conv) ? conv : {},
    };
  }
}

function view(a: StoredAccount): ClaudeAccountView {
  return { id: a.id, name: a.name, created: a.created, tokenHint: a.token.slice(-4) };
}

function checkName(v: unknown): string {
  const n = typeof v === "string" ? v.trim() : "";
  if (!ACCOUNT_NAME_RE.test(n)) throw new HttpError(400, "name must be 1-48 characters: letters, digits, spaces, - and _");
  if (n.toLowerCase() === "default") throw new HttpError(400, "\"default\" is reserved for your own Claude login");
  return n;
}

function checkToken(v: unknown): string {
  const t = typeof v === "string" ? v.trim() : "";
  if (!TOKEN_RE.test(t)) throw new HttpError(400, "token must be a `claude setup-token` token (sk-ant-oat01-...)");
  return t;
}

function assertNameFree(accounts: StoredAccount[], name: string, exceptId?: string): void {
  const n = name.toLowerCase();
  if (accounts.some((a) => a.id !== exceptId && a.name.toLowerCase() === n)) throw new HttpError(409, `an account named "${name}" already exists`);
}

function newId(accounts: StoredAccount[]): string {
  for (;;) {
    const id = crypto.randomBytes(4).toString("hex");
    if (!accounts.some((a) => a.id === id)) return id;
  }
}
