import { Router } from "express";
import { HttpError } from "../../core/HttpError";
import type { AppDeps } from "../AppDeps";
import { wrap } from "../errors";

/** Claude accounts (subscriptions a terminal can run on): list, add by pasting a token, edit, remove, sign in. Tokens never leave. */
export function claudeAccountsRouter(d: AppDeps): Router {
  const r = Router();
  const auth = d.auth.apiAuth;
  const body = (req: { body?: unknown }): Record<string, unknown> => {
    if (Array.isArray(req.body)) throw new HttpError(400, "body must be a JSON object");
    return req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
  };
  const changed = (): void => d.gateway.broadcastEvent("claude-accounts-updated");
  /** Tabs on an account; a sign-in tab never counts. `live` only: the ones whose shell is running. */
  const usedBy = (id: string, live: boolean): number =>
    d.sessions.all().filter((s) => !s.ephemeral && s.claudeAccountId === id && (!live || s.live)).length;

  r.get("/api/claude-accounts", auth, (_req, res) => {
    res.json(d.accounts.list().map((a) => ({ ...a, inUse: usedBy(a.id, false) })));
  });

  r.post("/api/claude-accounts", auth, wrap((req, res) => {
    const b = body(req);
    const a = d.accounts.add(b.name, b.token);
    changed();
    res.json(a);
  }));

  r.post("/api/claude-accounts/sign-in", auth, wrap((req, res) => {
    res.json(d.accountSignIn.start(body(req).name));
  }));

  r.put("/api/claude-accounts/:id", auth, wrap((req, res) => {
    const b = body(req);
    const a = d.accounts.update(req.params.id, { name: b.name, token: b.token });
    changed();
    res.json(a);
  }));

  r.delete("/api/claude-accounts/:id", auth, wrap((req, res) => {
    const a = d.accounts.get(req.params.id);
    if (!a) throw new HttpError(404, "no such account");
    // A sleeping tab may keep it: it wakes on the user's own login (envFor gives nothing for a removed account).
    if (usedBy(a.id, true) > 0) throw new HttpError(409, `${a.name} is used by a running terminal`);
    d.accounts.remove(a.id);
    changed();
    res.json({ ok: true });
  }));

  return r;
}
