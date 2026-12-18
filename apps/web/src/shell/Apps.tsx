import { useEffect, useState } from "react";
import { api, ApiError, type InstalledApp } from "../api.js";

const RUNTIME_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };
const EFFECT_NAMES: Record<string, string> = {
  read: "reads", write_local: "local writes", external_write: "external writes", spend: "spending", send: "sending",
};

export function Apps() {
  const [apps, setApps] = useState<InstalledApp[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  useEffect(() => {
    let disposed = false;
    void api.installedAgents().then(result => {
      if (!disposed) setApps(result);
    }).catch((err: Error) => {
      if (disposed) return;
      const reason = err instanceof ApiError && err.status === 403 && err.message === "registry.read required"
        ? "missing registry.read grant" : err.message;
      setError(`Can't read the registry: ${reason}`);
    });
    return () => { disposed = true; };
  }, []);

  async function toggle(app: InstalledApp) {
    setBusy(app.id);
    setError("");
    try {
      await api.setInstalledAgentEnabled(app.id, !app.enabled);
      setApps(await api.installedAgents());
    } catch (err) {
      setError(`Can't update ${app.name}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(undefined);
    }
  }

  return <>
    <div className="application-heading"><h1>Apps</h1></div>
    <section className="agents-workspace" aria-label="Installed apps">
      {error && <p role="alert">{error}</p>}
      {!apps && !error && <p role="status">Reading apps from Cockpit…</p>}
      {apps?.length === 0 && <p>No apps installed in Cockpit</p>}
      {apps?.map(app => <article key={app.id} className="card app-card" aria-label={app.name}>
        <h2>{app.name} <small>v{app.version}</small></h2>
        <p>Runs on: {app.runtimes.map(runtime => RUNTIME_NAMES[runtime] ?? runtime).join(", ") || "No supported runtime configured"}</p>
        <p>{app.toolCount} {app.toolCount === 1 ? "tool" : "tools"} · {
          app.effects.every(effect => effect === "read" || effect === "write_local")
            ? "local only" : app.effects.map(effect => EFFECT_NAMES[effect] ?? effect).join(", ")
        }</p>
        <p>{app.enabled ? "Enabled" : "Disabled"} · {app.pinned ? "Pinned" : "Not pinned"}</p>
        <button className="btn" disabled={busy !== undefined} onClick={() => void toggle(app)}>
          {busy === app.id ? "Saving…" : app.enabled ? "Disable" : "Enable"}
        </button>
      </article>)}
    </section>
  </>;
}
