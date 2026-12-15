// `agenv mcp`: a stdio MCP server that lets Claude Code list, read, create, drive, message, rename and close the
// sessions of the running agenv. It talks to agenv's HTTP API with the main token, found afresh on every tool call
// (AGENV_URL + AGENV_TOKEN, else the endpoint file), so an agenv restart is picked up. Messages sent from inside a
// session go out under that session's own token (AGENV_SESSION_TOKEN), so agenv knows who sends them. That identity
// (AGENV_SESSION_ID / AGENV_SESSION_TOKEN) is trusted only while AGENV_URL is the agenv this MCP talks to: a session id
// means nothing to another agenv instance. stdout carries only the protocol; anything else goes to stderr.
import * as os from "os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readEndpoint } from "../core/endpointFile";
import { PKG_VERSION } from "./commands";

const NOT_RUNNING = "agenv is not running. Start it with `agenv`.";
const CLOSE_SELF = "That is the session you are running in; close it from agenv instead.";

/** A failure the tool reports to Claude as its result (isError), not as a protocol error. */
class ToolError extends Error {}

interface Connection { url: string; token: string }

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }   // EPERM: alive, just not ours
}

function connect(): Connection {
  const { AGENV_URL, AGENV_TOKEN } = process.env;
  if (AGENV_URL && AGENV_TOKEN) return { url: AGENV_URL, token: AGENV_TOKEN };
  const ep = readEndpoint(process.env.AGENV_HOME || os.homedir());
  if (!ep || !isAlive(ep.pid)) throw new ToolError(NOT_RUNNING);
  return { url: ep.url, token: ep.token };
}

const TIMEOUT_MS = 15000;

/**
 * One request to agenv. `asSender`: the messaging routes, which, when this MCP runs inside an agenv session, are called
 * with that session's own token (as `agenv send` does) so agenv knows who sends: it then refuses a message to itself,
 * leaves the sender out of a broadcast, labels the message with its name and applies its loop guard.
 */
async function call(method: string, path: string, body?: unknown, query: Record<string, string> = {}, asSender = false): Promise<any> {
  const c = connect();
  const u = new URL(path, c.url);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const sessionToken = asSender && sameUrl(process.env.AGENV_URL || "", c.url) ? process.env.AGENV_SESSION_TOKEN : undefined;
  if (sessionToken) headers.Authorization = "Bearer " + sessionToken;
  else u.searchParams.set("token", c.token);
  let res: Response;
  try {
    res = await fetch(u, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const name = (e as Error).name;
    if (name === "TimeoutError" || name === "AbortError") throw new ToolError(`agenv did not answer within ${TIMEOUT_MS / 1000} s`);
    throw new ToolError(NOT_RUNNING);
  }
  let data: any = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new ToolError((data && data.error) || `agenv answered HTTP ${res.status}`);
  return data;
}

/** An id or a name -> the session's id, by the same rules as `agenv send`. */
async function resolve(ref: string): Promise<number> {
  return (await call("GET", "/api/sessions/resolve", undefined, { who: ref })).id;
}

/** The same server address, ignoring a trailing slash and localhost vs 127.0.0.1 (the session environment and the endpoint file spell it differently). */
function sameUrl(a: string, b: string): boolean {
  const norm = (u: string): string => {
    try {
      const x = new URL(u);
      return `${x.protocol}//${x.hostname === "localhost" ? "127.0.0.1" : x.hostname}:${x.port}`;
    } catch { return u.replace(/\/+$/, ""); }
  };
  return norm(a) === norm(b);
}

/** The session this MCP runs in, when its environment was set by the agenv it now talks to; else undefined. */
function callerId(): string | undefined {
  const { AGENV_URL, AGENV_SESSION_ID } = process.env;
  if (!AGENV_URL || !AGENV_SESSION_ID) return undefined;
  try { return sameUrl(AGENV_URL, connect().url) ? AGENV_SESSION_ID : undefined; } catch { return undefined; }
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** Runs a tool body: its value becomes JSON text, a ToolError (or any failure) an isError result. */
function tool<A>(fn: (args: A) => Promise<unknown>): (args: A) => Promise<ToolResult> {
  return async (args) => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(await fn(args), null, 2) }] };
    } catch (e) {
      if (!(e instanceof ToolError)) console.error("[agenv mcp]", e);
      return { content: [{ type: "text", text: (e as Error).message }], isError: true };
    }
  };
}

function buildServer(): McpServer {
  const server = new McpServer({ name: "agenv", version: PKG_VERSION });
  const session = z.string().describe("The session's id or its name");

  server.registerTool("list_sessions", {
    description: "List the agenv sessions: id, name, folder, tool, state (busy/idle), live, group, Claude account, and you (the session this Claude runs in).",
    inputSchema: {},
  }, tool(async () => {
    const [sessions, peers] = await Promise.all([call("GET", "/api/sessions"), call("GET", "/api/messages/peers")]);
    const peerOf = new Map<number, any>((peers as any[]).map((p) => [p.id, p]));
    const me = callerId();
    return (sessions as any[]).map((s) => {
      const p = peerOf.get(s.id);
      return {
        id: s.id, name: s.name, folder: s.cwd, tool: s.tool, state: p ? p.state : s.status, live: s.live,
        group: s.group, account: p ? p.account : "", you: String(s.id) === me,
      };
    });
  }));

  server.registerTool("read_output", {
    description: "Read the last lines of a session's terminal output, ANSI stripped.",
    inputSchema: { session, lines: z.number().int().min(1).max(2000).optional().describe("How many lines (default 100, max 2000)") },
  }, tool(async ({ session: ref, lines }: { session: string; lines?: number }) => {
    const id = await resolve(ref);
    return call("GET", `/api/sessions/${id}/output`, undefined, lines === undefined ? {} : { lines: String(lines) });
  }));

  server.registerTool("create_session", {
    description: "Open a new agenv session in a folder, optionally running a command, with a name and a Claude account.",
    inputSchema: {
      folder: z.string().describe("The folder the session starts in"),
      command: z.string().optional().describe("A command to run in it, e.g. claude"),
      name: z.string().optional().describe("The session's name"),
      claude_account: z.string().optional().describe("The name of an agenv Claude account to run Claude on"),
    },
  }, tool(async ({ folder, command, name, claude_account }: { folder: string; command?: string; name?: string; claude_account?: string }) => {
    let claudeAccount: string | undefined;
    if (claude_account !== undefined) {
      const accounts = (await call("GET", "/api/claude-accounts")) as Array<{ id: string; name: string }>;
      const found = accounts.find((a) => a.name.toLowerCase() === claude_account.toLowerCase());
      if (!found) {
        const names = accounts.map((a) => a.name);
        throw new ToolError(`No Claude account named "${claude_account}". ` +
          (names.length ? `Accounts: ${names.join(", ")}.` : "There are no Claude accounts in agenv."));
      }
      claudeAccount = found.id;
    }
    const s = await call("POST", "/api/sessions", { cwd: folder, command, name, claudeAccount });
    return { id: s.id, name: s.name };
  }));

  server.registerTool("send_message", {
    description: "Send a message to the agent CLI running in a session. Typed in once it is idle; the result says delivered or queued.",
    inputSchema: { session, text: z.string() },
  }, tool(async ({ session: ref, text }: { session: string; text: string }) => {
    const m = await call("POST", "/api/messages", { to: ref, text }, {}, true);
    return { to: m.to, id: m.toId, status: m.status };
  }));

  server.registerTool("type_input", {
    description: "Type raw text into a session's terminal, optionally pressing Enter after it.",
    inputSchema: { session, text: z.string(), enter: z.boolean().optional().describe("Press Enter after the text (default false)") },
  }, tool(async ({ session: ref, text, enter }: { session: string; text: string; enter?: boolean }) => {
    const id = await resolve(ref);
    return call("POST", `/api/sessions/${id}/input`, { text, enter: !!enter });
  }));

  server.registerTool("broadcast", {
    description: "Send one message to every agent session, or to one group of them. One result per session.",
    inputSchema: { text: z.string(), group: z.string().optional().describe("Only this session group (and its subgroups)") },
  }, tool(async ({ text, group }: { text: string; group?: string }) => call("POST", "/api/messages/many", { text, group }, {}, true)));

  server.registerTool("rename_session", {
    description: "Rename a session.",
    inputSchema: { session, name: z.string() },
  }, tool(async ({ session: ref, name }: { session: string; name: string }) => {
    const id = await resolve(ref);
    await call("PUT", `/api/sessions/${id}`, { name });
    return { id, name };
  }));

  server.registerTool("close_session", {
    description: "Close a session (it goes to agenv's archive, as when closed in the app). Cannot close the session this Claude runs in.",
    inputSchema: { session },
  }, tool(async ({ session: ref }: { session: string }) => {
    const id = await resolve(ref);
    if (String(id) === callerId()) throw new ToolError(CLOSE_SELF);
    await call("DELETE", `/api/sessions/${id}`);
    return { id, closed: true };
  }));

  return server;
}

export async function runMcp(): Promise<void> {
  // Nothing but the protocol may reach stdout: a stray log line would corrupt it.
  console.log = console.info = console.debug = (...a: unknown[]) => console.error(...a);
  const server = buildServer();
  // The client ends us by closing our stdin.
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));
  await server.connect(new StdioServerTransport());
}
