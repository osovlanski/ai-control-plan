import { useEffect, useRef } from "react";
import changePicture from "../assets/chapters/change.webp";
import checkPicture from "../assets/chapters/check.webp";
import lookPicture from "../assets/chapters/look.webp";
import failPicture from "../assets/chapters/fail.webp";
import usedPicture from "../assets/chapters/think.webp";
import timePicture from "../assets/schedule/day-ring-small.webp";
import type { FailureWhy } from "../failure-why.js";
import type { HowRow, ModelLine } from "./how-facts.js";
import { Vessel } from "./Vessel.js";

export const HOW_PANEL_ID = "how-it-got-here";

export interface HowAgent {
  id: string;
  name: string;
  model: ModelLine;
  /** Why this model. */
  why: string | null;
  /** Who chose the agent, or that it took over from another one. */
  chosen: string | null;
}

function Picture({ row }: { row: HowRow }) {
  if (row.room) return <span className="how-vessel"><Vessel room={row.room} /></span>;
  const src = row.id === "time" ? timePicture : row.id === "used" ? usedPicture : row.id === "changes" ? changePicture : row.tone === "good" ? checkPicture : row.checks || row.tone === "bad" ? failPicture : lookPicture;
  return <img src={src} alt="" draggable={false} />;
}

/** The lines of a run, each with its glass picture. */
export function HowRows({ rows }: { rows: readonly HowRow[] }) {
  return <dl className="how-rows">{rows.map(row => <div key={row.key ?? row.id} data-row={row.id} className={row.tone ? `is-${row.tone}` : undefined}>
    <dt><Picture row={row} /><span className="sr-only">{row.name}</span></dt>
    <dd><b>{row.big}</b>{row.sub && <small>{row.sub}</small>}</dd>
    {row.checks && <dd className="how-checks"><ul aria-label="Checks that did not pass">{row.checks.map(c => <li key={c.key}>
      <bdi>{c.name}</bdi> <small>{c.label}</small>{c.detail && <p dir="auto">{c.detail}</p>}</li>)}</ul></dd>}
  </div>)}</dl>;
}

/** Who worked on it, on which model and why; and what went wrong, when it did. */
export function HowAgents({ agents, failure }: { agents: readonly HowAgent[]; failure: FailureWhy | null }) {
  return <>
    {agents.map(a => <section key={a.id} className="how-agent" aria-label="Agent">
      <h3>{a.name}</h3>
      {a.model.text && <p className="how-model">{a.model.text}</p>}
      {a.model.note && <p>{a.model.note}</p>}
      {a.why && <p>{a.why}</p>}
      {a.chosen && <p className="how-chosen">{a.chosen}</p>}
    </section>)}
    {agents.length === 0 && <p>No agent has started yet.</p>}
    {failure && <div className="how-failure"><img src={failPicture} alt="" draggable={false} />
      <p dir="auto">{failure.short}{failure.detail && <span className="how-why" dir="auto">{failure.detail}</span>}</p></div>}
  </>;
}

/**
 * How a mission got to its answer, in one look: who worked on it and why, how long, how the checks went and what it
 * used. The same lines for every agent; what an agent did not report has no line. A column beside the chat on a wide
 * screen, a sheet from the bottom on a narrow one. The steps stand in the chat, and the log and the ids in Open all.
 */
export function HowItGotHere({ agents, rows, failure, detailsHref, onClose }: {
  agents: readonly HowAgent[];
  rows: readonly HowRow[];
  failure: FailureWhy | null;
  detailsHref: string;
  onClose: () => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => { close.current?.focus({ preventScroll: true }); }, []);
  return <aside id={HOW_PANEL_ID} className="how-panel" aria-label="How it got here"
    onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
    <header><h2>How it got here</h2>
      <button ref={close} type="button" className="how-close" aria-label="Close details" onClick={onClose}>
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></header>
    <div className="how-body">
      <HowAgents agents={agents} failure={failure} />
      {rows.length > 0 && <HowRows rows={rows} />}
    </div>
    <footer><a href={detailsHref}>Open all</a></footer>
  </aside>;
}
