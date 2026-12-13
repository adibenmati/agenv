import { Router } from "express";
import { HttpError } from "../../core/HttpError";
import { GroupRegistry } from "../../sessions/GroupRegistry";
import { parseEffort, parseModel } from "../../sessions/modelEffort";
import { tailLines } from "../../sessions/activity";
import { STRIP_ANSI } from "../../sessions/OutputAnalyzer";
import { legacyGroups, readLiveCwd, recentFolders, sessionAnalytics } from "../../sessions/queries";
import type { AppDeps } from "../AppDeps";
import { wrap } from "../errors";

/** How many lines `GET /api/sessions/:id/output` returns without `lines`, and the most it will return. */
const OUTPUT_DEFAULT_LINES = 100;
const OUTPUT_MAX_LINES = 2000;

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** A `claudeAccount` from a request body: an existing account id, or null for the user's own login. */
function accountId(d: AppDeps, v: unknown): string | null {
  if (v === null || v === "") return null;
  if (typeof v !== "string" || !d.accounts.has(v)) throw new HttpError(400, "Unknown Claude account");
  return v;
}

/** Sessions and everything that hangs off them: group folders, layout, history, archive, favorites, quick-launch. */
export function sessionsRouter(d: AppDeps): Router {
  const r = Router();
  const auth = d.auth.apiAuth;
  const sessionOr404 = (idParam: string) => {
    const s = d.sessions.get(parseInt(idParam, 10));
    if (!s) throw new HttpError(404, "Session not found");
    return s;
  };

  // ---- Session APIs ----
  r.get("/api/sessions", auth, (_req, res) => {
    res.json(d.sessions.all().map((s) => s.toListItem(d.gateway.clientCount(s.id))));
  });

  // A name or id -> the session it means, by the same rules as `agenv send`. Registered before the `/:id` routes.
  r.get("/api/sessions/resolve", auth, wrap((req, res) => {
    const s = d.messages.resolveSession(str(req.query.who) ?? "");
    res.json({ id: s.id, name: s.name });
  }));

  r.get("/api/sessions/:id/output", auth, wrap((req, res) => {
    const s = sessionOr404(req.params.id);
    // A sign-in tab prints the token it creates
    if (s.ephemeral) throw new HttpError(403, "This session cannot be read");
    const n = parseInt(String(req.query.lines ?? ""), 10);
    const count = Math.min(OUTPUT_MAX_LINES, Math.max(1, Number.isFinite(n) ? n : OUTPUT_DEFAULT_LINES));
    const lines = s.scrollback.read().toString("utf8").replace(STRIP_ANSI, "").replace(/\r/g, "").split("\n");
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    res.json({ id: s.id, lines: lines.slice(-count) });
  }));

  r.post("/api/sessions/:id/input", auth, wrap((req, res) => {
    const s = sessionOr404(req.params.id);
    const { text, enter } = req.body || {};
    if (typeof text !== "string") throw new HttpError(400, "text must be a string");
    if (!text && !enter) throw new HttpError(400, "Nothing to type");
    if (s.ephemeral) throw new HttpError(403, "This session cannot be typed into");
    d.messages.typeInput(s, text, !!enter);
    res.json({ ok: true });
  }));

  r.post("/api/sessions", auth, wrap((req, res) => {
    const b = req.body || {};
    // Left out: the account the command's conversation ran on, if any (see SessionManager's accountFor).
    const claudeAccountId = b.claudeAccount === undefined ? undefined : accountId(d, b.claudeAccount);
    const s = d.sessions.create({
      cwd: str(b.cwd), name: b.name || "", group: GroupRegistry.normalize(b.group),
      runCommand: b.command || null, restoreScrollback: false, claudeAccountId,
    });
    d.stateStore.saveNow();
    console.log(`[agenv] Session ${s.id} created from browser in ${s.cwd} (${d.sessions.size} total)`);
    res.json({ id: s.id, name: s.name, cwd: s.cwd, tool: s.detectedTool, created: s.created, status: s.status, group: s.group, claudeAccountId: s.claudeAccountId });
  }));

  r.put("/api/sessions/:id", auth, wrap(async (req, res) => {
    const s = sessionOr404(req.params.id);
    const b = req.body || {};
    // Checked before anything changes, so a bad account leaves the session untouched.
    const claudeAccountId = b.claudeAccount === undefined ? undefined : accountId(d, b.claudeAccount);
    let renamed: string | null = null;
    if (b.name != null) {
      const name = String(b.name).slice(0, 64);
      if (name !== s.name) renamed = name;
      s.name = name; s.userNamed = true;
    }
    if (b.tool) { s.detectedTool = String(b.tool); s.lastCommand = b.lastCommand || s.lastCommand; }
    if (b.note != null) s.note = String(b.note).slice(0, 2000);
    if (b.group != null) s.group = GroupRegistry.normalize(b.group);
    if (b.model !== undefined) s.model = parseModel(b.model);
    if (b.effort !== undefined) s.effort = parseEffort(b.effort);
    // The shell's environment is fixed when it starts: a new account applies from the next wake or restart.
    if (claudeAccountId !== undefined) s.claudeAccountId = claudeAccountId;
    d.stateStore.save();

    // Carry a rename over to the Claude conversation running in this session, so /resume and "Continue Agent"
    // show the same name.
    let claudeRenamed = false;
    if (renamed && renamed.trim()) {
      if (!s.claudeSessionId && s.detectedTool === "claude") await d.linker.refresh();
      if (s.claudeSessionId) {
        try { claudeRenamed = await d.linker.renameConversation(s.claudeSessionId, renamed.trim()); } catch {}
      }
    }
    res.json({ ok: true, claudeRenamed });
  }));

  // ---- Session group folders ----
  r.get("/api/session-groups", auth, (_req, res) => res.json(d.groups.list()));

  r.put("/api/session-groups", auth, wrap((req, res) => {
    const list = Array.isArray(req.body && req.body.groups) ? req.body.groups : null;
    if (!list) throw new HttpError(400, "groups array required");
    res.json(d.groups.replace(list));
  }));

  r.post("/api/session-groups/rename", auth, wrap((req, res) => {
    res.json(d.groups.rename(req.body && req.body.from, req.body && req.body.to));
  }));

  r.post("/api/session-groups/delete", auth, wrap((req, res) => {
    res.json(d.groups.remove(req.body && req.body.path));
  }));

  r.delete("/api/sessions/:id", auth, wrap((req, res) => {
    const id = parseInt(req.params.id, 10);
    d.sessions.delete(id);     // 404 when unknown; archives the session and announces "archive-updated"
    console.log(`[agenv] Session ${id} closed from browser`);
    d.stateStore.saveNow();
    res.json({ ok: true });
  }));

  // ---- Backup: the whole Sessions tree as a file, and adding one back ----
  r.get("/api/sessions/export", auth, (_req, res) => res.json(d.transfer.export()));

  r.post("/api/sessions/import", auth, wrap((req, res) => {
    const result = d.transfer.import(req.body);
    d.stateStore.saveNow();
    console.log(`[agenv] Imported ${result.sessions} sessions (${result.skipped} already there), ${result.groups} folders`);
    res.json(result);
  }));

  // Model and effort for many sessions at once: every one in a folder (and its subfolders), or a list of ids.
  // A field that is left out stays as it is; "" puts it back to Claude's default. Takes effect the next time agenv
  // starts or resumes that session's Claude.
  r.post("/api/sessions/model-effort", auth, wrap((req, res) => {
    const b = req.body || {};
    const model = b.model === undefined ? undefined : parseModel(b.model);
    const effort = b.effort === undefined ? undefined : parseEffort(b.effort);
    if (model === undefined && effort === undefined) throw new HttpError(400, "Give a model and/or an effort");
    const ids = Array.isArray(b.ids) ? new Set(b.ids.map((x: unknown) => Number(x))) : null;
    const group = typeof b.group === "string" ? GroupRegistry.normalize(b.group) : null;
    if (!ids && group === null) throw new HttpError(400, "Give a group or a list of ids");
    const changed: Array<{ id: number; name: string }> = [];
    for (const s of d.sessions.all()) {
      const inGroup = group !== null && (group === "" || s.group === group || s.group.startsWith(group + "/"));
      if (!(inGroup || (ids && ids.has(s.id)))) continue;
      if (model !== undefined) s.model = model;
      if (effort !== undefined) s.effort = effort;
      changed.push({ id: s.id, name: s.name || "session " + s.id });
    }
    d.stateStore.saveNow();
    res.json(changed);
  }));

  r.post("/api/sessions/resume-all", auth, wrap((req, res) => {
    const b = req.body || {};
    const results = d.batch.resumeAll({ group: typeof b.group === "string" ? b.group : undefined, extraArgs: b.extraArgs });
    d.stateStore.save();
    res.json(results);
  }));

  r.post("/api/sessions/:id/restart", auth, wrap((req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!d.sessions.get(id)) throw new HttpError(404, "Session not found");
    try { d.sessions.restart(id); }
    catch (e: any) { throw new HttpError(500, "Failed to restart: " + e.message); }
    res.json({ ok: true, id });
  }));

  // What a session is working on, the last few things it worked on, and the end of its output (for the info panel).
  r.get("/api/sessions/:id/activity", auth, wrap((req, res) => {
    const s = sessionOr404(String(req.params.id));
    res.json({
      id: s.id, activity: s.activity, history: s.activityLog.slice().reverse(), title: s.title,
      tail: tailLines(s.scrollback.read().toString("utf8").slice(-16384), 30),
    });
  }));

  r.get("/api/sessions/:id/cwd", auth, wrap(async (req, res) => {
    const s = sessionOr404(req.params.id);
    // Try to get the real CWD from the shell process (where the OS exposes it)
    if (s.pty && s.pty.pid) {
      const cwd = await readLiveCwd(s.pty.pid);
      if (cwd && cwd !== s.cwd) { s.cwd = cwd; d.gateway.broadcast(s.id, { type: "cwd", cwd }); }
    }
    res.json({ cwd: s.cwd, sessionId: s.id });
  }));

  // ---- Workspace layout persistence ----
  r.get("/api/workspace-layout", auth, (_req, res) => res.json({ layout: d.layout.get() }));

  r.post("/api/workspace-layout", auth, (req, res) => {
    d.layout.set(req.body && req.body.layout);
    d.stateStore.saveNow();
    res.json({ ok: true });
  });

  // ---- History & suggestions APIs ----
  r.get("/api/history", auth, (_req, res) => res.json(d.history.list()));

  r.post("/api/history", auth, wrap((req, res) => {
    const { command, sessionId, typedIn } = req.body || {};
    if (!command || typeof command !== "string") throw new HttpError(400, "Invalid");
    const trimmed = command.trim();
    if (!trimmed) { res.json({ ok: true }); return; }
    d.history.add(trimmed);
    // Update session tool detection
    if (sessionId != null) {
      const s = d.sessions.get(parseInt(sessionId, 10));
      if (s) { d.sessions.noteCommand(s, trimmed); d.sessions.noteTyped(s, trimmed); d.stateStore.save(); }
    }
    // Typed in a terminal: only shown as what that session is working on (no tool detection — it may be a prompt).
    if (typedIn != null && sessionId == null) {
      const s = d.sessions.get(parseInt(typedIn, 10));
      if (s) d.sessions.noteTyped(s, trimmed);
    }
    res.json({ ok: true });
  }));

  // ---- Archive API ----
  r.get("/api/archive", auth, (_req, res) => res.json(d.archive.list()));

  // Drop one closed session from the list (after resuming it, or by hand).
  r.post("/api/archive/remove", auth, wrap((req, res) => {
    const closed = Number(req.body && req.body.closed);
    if (!closed) throw new HttpError(400, "closed timestamp required");
    d.archive.remove(closed);
    res.json({ ok: true });
  }));

  // ---- Favorites API ----
  r.get("/api/favorites", auth, (_req, res) => res.json(d.favorites.list()));

  r.post("/api/favorites", auth, wrap((req, res) => {
    const b = req.body || {};
    if (!b.cwd && !b.command) throw new HttpError(400, "Need cwd or command");
    if (!d.favorites.add(b)) { res.json({ ok: true, msg: "Already saved" }); return; }   // Prevent duplicates
    res.json({ ok: true });
  }));

  r.delete("/api/favorites/:index", auth, wrap((req, res) => {
    if (!d.favorites.removeAt(parseInt(req.params.index, 10))) throw new HttpError(404, "Not found");
    res.json({ ok: true });
  }));

  // ---- Quick-launch API ----
  r.post("/api/quick-launch", auth, wrap((req, res) => {
    if (d.sessions.isFull) throw new HttpError(400, "Max sessions reached");
    const b = req.body || {};
    // Left out: the account the command's conversation ran on, if any (as for POST /api/sessions).
    const claudeAccountId = b.claudeAccount === undefined ? undefined : accountId(d, b.claudeAccount);
    const s = d.sessions.create({ cwd: str(b.cwd) || process.cwd(), name: b.name || "", runCommand: b.command || "", restoreScrollback: false, claudeAccountId });
    d.stateStore.save();
    res.json({ id: s.id, name: s.name, cwd: s.cwd, tool: s.detectedTool, created: s.created, claudeAccountId: s.claudeAccountId });
  }));

  // ---- Recent folders, analytics, legacy groups ----
  r.get("/api/recent-folders", auth, (_req, res) => res.json(recentFolders(d.sessions.all(), d.archive.list(), 20)));
  r.get("/api/analytics", auth, (_req, res) => res.json(sessionAnalytics(d.sessions.all())));
  r.get("/api/groups", auth, (_req, res) => res.json(legacyGroups(d.sessions.all())));

  return r;
}
