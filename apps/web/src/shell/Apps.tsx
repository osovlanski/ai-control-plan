import { useEffect, useState } from "react";
import blue from "../assets/apps/blue.webp";
import coral from "../assets/apps/coral.webp";
import rose from "../assets/apps/rose.webp";
import sand from "../assets/apps/sand.webp";
import teal from "../assets/apps/teal.webp";
import { api, ApiError, type InstalledApp } from "../api.js";
import { appLine, appsHeadline, appWord, otherEffects, REACH, runtimeNames } from "./app-reach.js";

/** The colour only tells neighbours apart. It says nothing about the app. */
const TILES = [coral, blue, teal, sand, rose];
/** The rings' picture is 100 wide. The innermost is Reads, and each further one goes further out. */
const ring = (i: number) => 9.6 * (i + 1);

function AppPanel({ app, saving, busy, onToggle }: { app: InstalledApp; saving: boolean; busy: boolean; onToggle: () => void }) {
  const runs = runtimeNames(app);
  return <article id="app-panel" className="app-panel" aria-label={app.name}>
    <header>
      <h2>{app.name}</h2>
      <button type="button" className="app-switch" role="switch" aria-checked={app.enabled} aria-label={app.name} disabled={busy} onClick={onToggle}><i aria-hidden="true" /></button>
    </header>
    <p className="app-line" role="status">{saving ? "Saving…" : appLine(app)}</p>
    <div className="app-reach">
      <svg viewBox="0 0 100 100" aria-hidden="true">
        {REACH.map((r, i) => <circle key={r.effect} cx="50" cy="50" r={ring(i)} data-kind={app.effects.includes(r.effect) ? r.kind : undefined} />).reverse()}
      </svg>
      <ul aria-label="What it can do">
        {REACH.map((r) => {
          const can = app.effects.includes(r.effect);
          return <li key={r.effect} data-kind={can ? r.kind : undefined}>{!can && <span className="sr-only">Not: </span>}{r.text}</li>;
        })}
        {otherEffects(app).map((e) => <li key={e} data-kind="money">Other: {e}</li>)}
      </ul>
    </div>
    <dl className="app-numbers">
      <div><dt>{app.toolCount === 1 ? "tool" : "tools"}</dt><dd>{app.toolCount}</dd></div>
      <div><dt>{runs || "can run it here"}</dt><dd>{app.runtimes.length || "None"}</dd></div>
      <div><dt>{app.pinned ? "pinned" : "not pinned"}</dt><dd>{app.version}</dd></div>
    </dl>
  </article>;
}

/** The Apps page: a glass tile for each app Cockpit installed, and one panel with its switch and how far it can reach. */
export function Apps() {
  const [apps, setApps] = useState<InstalledApp[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  const [picked, setPicked] = useState<string>();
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
    setPicked(app.id);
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

  const chosen = apps?.find(a => a.id === picked) ?? apps?.find(a => a.enabled) ?? apps?.[0];
  return <section className="apps-page" aria-label="Installed apps">
    <h1><span className="sr-only">Apps. </span>{appsHeadline(apps, !!error)}</h1>
    {/* Codex is left out on purpose: the plane cannot answer its question before a tool call, so DIY's tools and Zuzim's writes fail there. */}
    {!!apps?.length && <p className="apps-what">Specialists your missions can call on. Claude&nbsp;Code does the work.</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {!apps && !error && <p role="status" className="apps-note">Reading them from Cockpit.</p>}
    {apps?.length === 0 && <div className="apps-none"><span className="app-cube is-off" aria-hidden="true"><img src={teal} alt="" /></span>
      <p>Apps are installed in Cockpit, and show up here.</p></div>}
    {chosen && <div className="apps-body">
      <div className="app-shelf" role="group" aria-label="Apps">
        {apps!.map((app, i) => <button key={app.id} type="button" className="app-tile" aria-pressed={app === chosen} aria-controls="app-panel" onClick={() => setPicked(app.id)}>
          <span className={app.enabled ? "app-cube" : "app-cube is-off"} aria-hidden="true"><img src={TILES[i % TILES.length]} alt="" draggable={false} /><b data-theme="abyss">{[...app.name][0]?.toUpperCase()}</b></span>
          <strong dir="auto">{app.name}</strong>
          <small>{appWord(app)}</small>
        </button>)}
      </div>
      <AppPanel key={chosen.id} app={chosen} saving={busy === chosen.id} busy={busy !== undefined} onToggle={() => void toggle(chosen)} />
    </div>}
  </section>;
}
