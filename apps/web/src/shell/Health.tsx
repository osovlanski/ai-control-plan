import { useEffect, useState } from "react";
import failed from "../assets/orbit/bead-failed.webp";
import look from "../assets/orbit/bead-needs.webp";
import quiet from "../assets/orbit/bead-quiet.webp";
import running from "../assets/orbit/bead-running.webp";
import globe from "../assets/orbit/still.webp";
import { api, ApiError, type ToolRegistry } from "../api.js";
import { agoText } from "./agent-room.js";
import { registryError } from "./AppsTabs.js";
import { firstPart, healthHeadline, healthParts, ringSpot, STATE_WORD, type Asked, type Part, type PartState } from "./health-view.js";

const BEAD: Record<PartState, string> = { ok: running, look, stopped: failed, off: quiet, unknown: quiet };
const bead = (state: PartState) => <img src={BEAD[state]} alt="" draggable={false} className={`is-${state}`} />;

function PartPanel({ part }: { part: Part }) {
  return <article id="health-panel" className="tool-panel health-panel" aria-label={part.name}>
    <p className="tool-what">{bead(part.state)}{STATE_WORD[part.state]}</p>
    <h2>{part.name}</h2>
    <p className="tool-text">{part.text}</p>
    {part.rows.length > 0 && <ul>{part.rows.map(row => <li key={row.name}>{bead(row.state)}<b>{row.name}</b><span>{row.words}</span></li>)}</ul>}
    {part.link && <p className="health-go"><a href={part.link.href}>{part.link.label}</a></p>}
    <p className="tool-note">Repairs are made in Cockpit.</p>
  </article>;
}

/** The Health page: Cockpit in the middle, and the parts that hang on it around it. It only looks; nothing here starts or repairs a part. */
export function Health() {
  const [view, setView] = useState<ToolRegistry>();
  const [health, setHealth] = useState<Asked>();
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<Part["id"]>();
  useEffect(() => {
    let disposed = false;
    const keep = (set: () => void) => { if (!disposed) { setNow(Date.now()); set(); } };
    // The plane's own copy of the tool list comes at once. Cockpit's answer about itself can take a while.
    api.toolRegistry().then(registry => {
      keep(() => setView(registry));
      if (!registry.enabled || disposed) return;
      return api.cockpitHealth().then(answer => keep(() => setHealth(answer)))
        .catch((err: Error) => keep(() => { setHealth(null); if (!(err instanceof ApiError && err.status === 502)) setError(registryError(err)); }));
    }).catch((err: Error) => keep(() => setError(registryError(err))));
    return () => { disposed = true; };
  }, []);

  const parts = view ? healthParts(view, health, now) : [];
  const part = parts.find(p => p.id === picked) ?? (parts.length ? firstPart(parts) : undefined);
  return <section className="apps-page health-page" aria-label="Health">
    <header className="apps-head">
      <div>
        <h1><span className="sr-only">Health. </span>{healthHeadline(view, health, parts, !!error)}</h1>
        {health && <p className="apps-what">Cockpit answered {agoText(health.checkedAt, now)}.</p>}
        {view?.enabled && health === undefined && <p className="apps-what">The first answer can take half a minute.</p>}
      </div>
      <a className="health-back" href="#/settings">Settings</a>
    </header>
    {error && <p role="alert" className="error">{error}</p>}
    {part && <div className="health-body">
      <div className="health-ring" role="group" aria-label="Parts around Cockpit">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {parts.map((p, i) => {
            // The line stops before the part, so it never runs through a name.
            const from = ringSpot(i, parts.length, 18), to = ringSpot(i, parts.length, 28);
            return <line key={p.id} x1={from.x} y1={from.y} x2={to.x} y2={to.y} className={`is-${p.state}`} data-on={p === part || undefined} />;
          })}
        </svg>
        <span className="health-core" aria-hidden="true"><img src={globe} alt="" draggable={false} /><b data-theme="abyss">Cockpit</b></span>
        {parts.map((p, i) => {
          const { x, y } = ringSpot(i, parts.length, 38);
          return <button key={p.id} type="button" aria-pressed={p === part} aria-controls="health-panel" style={{ left: `${x}%`, top: `${y}%` }} onClick={() => setPicked(p.id)}>
            {bead(p.state)}<strong>{p.name}</strong><span className="sr-only">, {STATE_WORD[p.state].toLowerCase()}</span>
          </button>;
        })}
      </div>
      <PartPanel key={part.id} part={part} />
    </div>}
  </section>;
}
