import { useEffect, useState } from "react";
import blue from "../assets/apps/blue.webp";
import coral from "../assets/apps/coral.webp";
import rose from "../assets/apps/rose.webp";
import sand from "../assets/apps/sand.webp";
import teal from "../assets/apps/teal.webp";
import { api, type AvailableApp, type InstalledApp } from "../api.js";
import { AppsTabs, registryError } from "./AppsTabs.js";
import { appLine, approvalFacts, appsHeadline, appWord, otherEffects, REACH, runtimeNames } from "./app-reach.js";

/** The colour only tells neighbours apart. It says nothing about the app. */
const TILES = [coral, blue, teal, sand, rose];
/** The rings' picture is 100 wide. The innermost is Reads, and each further one goes further out. */
const ring = (i: number) => 9.6 * (i + 1);

/** An app on the shelf, and the version of it that waits, if any. */
interface Shelved { id: string; name: string; app?: InstalledApp; offer?: AvailableApp }

function shelve(apps: readonly InstalledApp[], offers: readonly AvailableApp[]): Shelved[] {
  const offerOf = (id: string) => offers.find(o => o.id === id);
  return [...apps.map(app => ({ id: app.id, name: app.name, app, offer: offerOf(app.id) })),
    ...offers.filter(o => !apps.some(a => a.id === o.id)).map(offer => ({ id: offer.id, name: offer.name, offer }))];
}

/** The one press that lets missions use a version: it opens what the press lets in, and the second press does it. */
function Approve({ what, name, facts, busy, onYes }: { what: "Install" | "Update" | "Approve"; name: string; facts: string[]; busy: boolean; onYes: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <button type="button" className="btn app-approve" disabled={busy} onClick={() => setAsking(true)}>{busy ? "Working…" : what}</button>;
  return <div className="app-ask" role="group" aria-label={`${what} ${name}?`}>
    <strong>{what} {name}?</strong>
    <ul>{facts.map(f => <li key={f}>{f}</li>)}</ul>
    <button type="button" className="btn btn-primary" onClick={() => { setAsking(false); onYes(); }}>{what}</button>
    <button type="button" className="btn" autoFocus onClick={() => setAsking(false)}>Not now</button>
  </div>;
}

function AppPanel({ item, saving, busy, onToggle, onApprove }: {
  item: Shelved; saving: boolean; busy: boolean; onToggle: () => void; onApprove: (packageDigest: string, action: "install" | "approve") => void;
}) {
  const { app, offer } = item;
  const shown = (app ?? offer)!;
  const runs = app && runtimeNames(app);
  const line = app ? appLine(app) : offer!.update ? "A new version is on the server. Missions can’t use the app until you update it." : "Reviewed and ready. Not installed yet.";
  return <article id="app-panel" className="app-panel" aria-label={item.name}>
    <header>
      <h2>{item.name}</h2>
      {app && <button type="button" className="app-switch" role="switch" aria-checked={app.enabled} aria-label={app.name} disabled={busy} onClick={onToggle}><i aria-hidden="true" /></button>}
    </header>
    <p className="app-line" role="status">{saving ? "Saving…" : line}</p>
    {offer ? <Approve key={offer.packageDigest} what={offer.update ? "Update" : "Install"} name={`${offer.name} ${offer.version}`} facts={approvalFacts(offer)} busy={busy} onYes={() => onApprove(offer.packageDigest, "install")} />
      : app && app.enabled && !app.pinned && <Approve key={app.packageDigest} what="Approve" name={`${app.name} ${app.version}`} facts={approvalFacts(app)} busy={busy} onYes={() => onApprove(app.packageDigest, "approve")} />}
    <div className="app-reach">
      <svg viewBox="0 0 100 100" aria-hidden="true">
        {REACH.map((r, i) => <circle key={r.effect} cx="50" cy="50" r={ring(i)} data-kind={shown.effects.includes(r.effect) ? r.kind : undefined} />).reverse()}
      </svg>
      <ul aria-label="What it can do">
        {REACH.map((r) => {
          const can = shown.effects.includes(r.effect);
          return <li key={r.effect} data-kind={can ? r.kind : undefined}>{!can && <span className="sr-only">Not: </span>}{r.text}</li>;
        })}
        {otherEffects(shown).map((e) => <li key={e} data-kind="money">Other: {e}</li>)}
      </ul>
    </div>
    <dl className="app-numbers">
      <div><dt>{shown.toolCount === 1 ? "tool" : "tools"}</dt><dd>{shown.toolCount}</dd></div>
      {app && <div><dt>{runs || "can run it here"}</dt><dd>{app.runtimes.length || "None"}</dd></div>}
      <div><dt>{!app ? "ready" : app.pinned ? "approved" : "not approved"}</dt><dd>{shown.version}</dd></div>
    </dl>
  </article>;
}

/** The Apps page: a glass tile for each app Cockpit holds, and one panel with its switch and how far it can reach. */
export function Apps() {
  const [apps, setApps] = useState<InstalledApp[]>();
  const [offers, setOffers] = useState<AvailableApp[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  const [picked, setPicked] = useState<string>();
  // What could be installed is extra: a plane or a Cockpit that can't say it leaves the page as it was.
  const readOffers = () => api.availableApps().catch(() => []);
  useEffect(() => {
    let disposed = false;
    void Promise.all([api.installedAgents(), readOffers()]).then(([installed, available]) => {
      if (disposed) return;
      setApps(installed);
      setOffers(available);
    }).catch((err: Error) => {
      if (!disposed) setError(registryError(err));
    });
    return () => { disposed = true; };
  }, []);

  async function change(item: Shelved, work: () => Promise<unknown>) {
    setBusy(item.id);
    setPicked(item.id);
    setError("");
    let failed = "";
    try { await work(); } catch (err) { failed = `Can't update ${item.name}: ${err instanceof Error ? err.message : String(err)}`; }
    // Read again also after a failure: an install can succeed where the approval after it did not.
    try {
      const [installed, available] = await Promise.all([api.installedAgents(), readOffers()]);
      setApps(installed);
      setOffers(available);
    } catch (err) { failed ||= registryError(err as Error); }
    setError(failed);
    setBusy(undefined);
  }

  const shelf = apps && shelve(apps, offers);
  const chosen = shelf?.find(a => a.id === picked) ?? shelf?.find(a => a.app?.enabled) ?? shelf?.[0];
  return <section className="apps-page" aria-label="Installed apps">
    <header className="apps-head">
      <div>
        <h1><span className="sr-only">Apps. </span>{appsHeadline(apps, !!error)}</h1>
        {/* Codex is left out on purpose: the plane cannot answer its question before a tool call, so DIY's tools and Zuzim's writes fail there. */}
        {!!shelf?.length && <p className="apps-what">Specialists your missions can call on. Claude&nbsp;Code does the work.</p>}
      </div>
      <AppsTabs current="apps" />
    </header>
    {error && <p role="alert" className="error">{error}</p>}
    {!apps && !error && <p role="status" className="apps-note">Reading them from Cockpit.</p>}
    {shelf?.length === 0 && <div className="apps-none"><span className="app-cube is-off" aria-hidden="true"><img src={teal} alt="" /></span>
      <p>Apps come with Cockpit, and show up here.</p></div>}
    {chosen && <div className="apps-body">
      <div className="app-shelf" role="group" aria-label="Apps">
        {shelf!.map((item, i) => <button key={item.id} type="button" className="app-tile" aria-pressed={item === chosen} aria-controls="app-panel" onClick={() => setPicked(item.id)}>
          <span className={item.app?.enabled ? "app-cube" : "app-cube is-off"} aria-hidden="true"><img src={TILES[i % TILES.length]} alt="" draggable={false} /><b data-theme="abyss">{[...item.name][0]?.toUpperCase()}</b></span>
          <strong dir="auto">{item.name}</strong>
          <small data-news={item.offer || (item.app?.enabled && !item.app.pinned) ? true : undefined}>{item.offer ? item.offer.update ? "Update ready" : "Not installed" : appWord(item.app!)}</small>
        </button>)}
      </div>
      <AppPanel key={chosen.id} item={chosen} saving={busy === chosen.id} busy={busy !== undefined}
        onToggle={() => void change(chosen, () => api.setInstalledAgentEnabled(chosen.id, !chosen.app!.enabled))}
        onApprove={(packageDigest, action) => void change(chosen, () => api.approveApp(chosen.id, packageDigest, action))} />
    </div>}
  </section>;
}
