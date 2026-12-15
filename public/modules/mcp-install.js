// mcp-install.js — Settings row: register `agenv mcp` with Claude Code, so Claude sessions can manage agenv terminals.

import { api, esc } from "./util.js";

let busy = false;

export function renderMcpInstall(el) {
  if (!el) return;
  el.innerHTML = `
    <div class="acct-intro">Let Claude Code list, read, create and type into your agenv terminals (the <code>agenv mcp</code> server).</div>
    <div class="acct-add" style="padding-top:0"><button class="acct-btn primary" data-act="mcp-install">Add to Claude Code</button></div>
    <div class="mcp-result" id="mcp-install-result"></div>`;
  const btn = el.querySelector("[data-act=mcp-install]");
  const out = el.querySelector("#mcp-install-result");
  const show = (text, err) => { out.className = "mcp-result" + (err ? " err" : ""); out.innerHTML = esc(text); };
  btn.addEventListener("click", async () => {
    if (busy) return;
    busy = true; btn.disabled = true; show("Adding…");
    try {
      const resp = await fetch(api("/api/claude/mcp-install"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      let data = null;
      try { data = await resp.json(); } catch {}
      if (!resp.ok || !data || !data.ok) show((data && data.error) || "Request failed (" + resp.status + ")", true);
      else show("Added — restart Claude Code sessions to use it");
    } catch (e) {
      show("Network error: " + e.message, true);
    } finally { busy = false; btn.disabled = false; }
  });
}
