import type { Analytics, PersistedSession, SessionStatus } from "../core/types";
import type { IPty } from "./pty";
import { Scrollback } from "./Scrollback";
import type { Activity } from "./activity";

export interface SessionInit {
  id: number;
  name?: string;
  cwd: string;
  group?: string;
  note?: string;
  claudeSessionId?: string | null;
  tool?: string;
  lastCommand?: string;
  launchCommand?: string;
  userNamed?: boolean;
  model?: string;
  effort?: string;
  claudeAccountId?: string | null;
  /** A throwaway tab (a Claude sign-in): never saved, archived or written to disk. */
  ephemeral?: boolean;
  /** Environment added last when its shell starts (wins over everything else). */
  extraEnv?: Record<string, string> | null;
  created?: number;
  lastActivity?: number;
  /** Command typed into the shell shortly after it starts; also remembered as the launch command. */
  runCommand?: string | null;
  cols: number;
  rows: number;
  scrollback?: Scrollback;
}

/**
 * One terminal tab: its record, its scrollback and (when awake) its pty. A session can exist without a shell —
 * a restored tab is just a record until it is first attached to. Lifecycle (spawn, restart, delete) is the
 * SessionManager's job; a Session only holds state.
 */
export class Session {
  readonly id: number;
  name: string;
  cwd: string;
  group: string;
  note: string;
  claudeSessionId: string | null;
  /** True while a claude process runs inside this session's shell (set by ClaudeLinker). */
  claudeRunning = false;
  detectedTool: string;
  lastCommand: string;
  launchCommand: string;
  userNamed: boolean;
  /** Model alias and effort level for this session's Claude ("" = default); used when agenv resumes it. */
  model: string;
  effort: string;
  /** The Claude account its shell gets the token of (null = the user's own login). Applied when the shell starts. */
  claudeAccountId: string | null;
  /** A throwaway tab (a Claude sign-in): not in the state file, not archived, its scrollback never saved. */
  readonly ephemeral: boolean;
  /** Environment added last when its shell starts. Not persisted. */
  readonly extraEnv: Record<string, string> | null;
  status: SessionStatus = "idle";
  /** What it is working on now (see activity.ts), and the last few things it worked on. */
  activity: Activity | null = null;
  activityLog: Activity[] = [];
  /** The last terminal title the program set. */
  title = "";
  created: number;
  lastActivity: number;
  analytics: Analytics;
  scrollback: Scrollback;
  pendingCommand: string | null;
  cols: number;
  rows: number;
  /** False for a restored tab whose shell has not been started yet. */
  live = false;
  pty: IPty | null = null;

  constructor(o: SessionInit) {
    const now = Date.now();
    this.id = o.id;
    this.name = o.name || "";
    this.cwd = o.cwd;
    this.group = o.group || "";
    this.note = o.note || "";
    this.claudeSessionId = o.claudeSessionId || null;
    this.detectedTool = o.tool || "terminal";
    this.lastCommand = o.lastCommand || "";
    this.launchCommand = o.runCommand || o.launchCommand || "";
    this.userNamed = !!o.userNamed;
    this.model = o.model || "";
    this.effort = o.effort || "";
    this.claudeAccountId = o.claudeAccountId || null;
    this.ephemeral = !!o.ephemeral;
    this.extraEnv = o.extraEnv || null;
    this.created = o.created || now;
    this.lastActivity = o.lastActivity || now;
    this.analytics = { inputTokens: 0, outputTokens: 0, estimatedCost: 0, commandCount: 0, turnCount: 0, startTime: now };
    this.scrollback = o.scrollback || new Scrollback();
    this.pendingCommand = o.runCommand || null;
    this.cols = o.cols;
    this.rows = o.rows;
  }

  /** The fields saved to ~/.agenv-state.enc. */
  toPersisted(): PersistedSession {
    return {
      id: this.id, name: this.name || "", cwd: this.cwd,
      tool: this.detectedTool || "terminal",
      lastCommand: this.lastCommand || "",
      launchCommand: this.launchCommand || "",
      userNamed: this.userNamed || false,
      model: this.model || "", effort: this.effort || "",
      group: this.group || "", note: this.note || "",
      claudeSessionId: this.claudeSessionId || null,
      claudeAccountId: this.claudeAccountId || null,
      created: this.created || Date.now(),
      lastActivity: this.lastActivity || Date.now(),
    };
  }

  /** One entry of the GET /api/sessions list. */
  toListItem(clients: number): Record<string, unknown> {
    return {
      id: this.id, name: this.name || "", cwd: this.cwd, tool: this.detectedTool || "terminal",
      lastCommand: this.lastCommand || "", launchCommand: this.launchCommand || "",
      created: this.created, lastActivity: this.lastActivity, clients,
      status: this.status || "idle", group: this.group || "",
      note: this.note || "", analytics: this.analytics || {},
      claudeSessionId: this.claudeSessionId || null, claudeRunning: !!this.claudeRunning,
      model: this.model || "", effort: this.effort || "",
      claudeAccountId: this.claudeAccountId || null,
      ephemeral: this.ephemeral,
      activity: this.activity ? { ...this.activity } : null,
      // false = restored tab whose shell hasn't been started yet
      live: !!this.live,
    };
  }
}
