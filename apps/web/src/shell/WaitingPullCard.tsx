import { useRef } from "react";
import type { WaitingPull } from "../api.js";
import { LaterButton } from "./Popup.js";
import { apiUrl } from "../api-origin.js";

const SHOWN = 3;
/** Plain words for the short names the rule uses; any other name is shown as it is. */
const LABELS: Record<string, string> = {
  migration: "Database change", deps: "Dependencies", host: "Server setup", guard: "Deploy tools", ci: "Checks setup", "contract-major": "Contract change",
  "agent-instructions": "Agent instructions", "test-import": "Test code in the app", unlisted: "Not on the ordinary list", unknown: "Not judged",
};
const reasonLabel = (name: string) => (Object.hasOwn(LABELS, name) ? LABELS[name]! : name.charAt(0).toUpperCase() + name.slice(1));

/**
 * A pull request that waits for a click on GitHub: its picture, why the merge rule left it, and the way there. It is
 * merged there, never here. Everything GitHub says is shown as text.
 */
export function WaitingPullCard({ pull, onLater }: { pull: WaitingPull; /** Absent for a session that may not change the list. */ onLater?: (until: string) => void }) {
  const whole = useRef<HTMLDialogElement>(null);
  const name = pull.repo.split("/")[1] ?? pull.repo;
  const picture = pull.hasPicture ? apiUrl(`/api/pull-requests/${encodeURIComponent(name)}/${pull.number}/${pull.head}/picture.png`) : null;
  const words = pull.card ? `${pull.card.changed} ${pull.card.feel} ${pull.card.risk}` : "";
  const more = pull.reasons.length - SHOWN;
  return <section className={`shell-home-card pull-card${picture ? " has-picture" : ""}`} aria-label="Waiting pull request">
    {picture && <button type="button" className="pull-picture" aria-label="Show the whole card" onClick={() => whole.current?.showModal()}>
      <img src={picture} alt={words} crossOrigin="use-credentials" /></button>}
    <div className="pull-text">
      <p className="shell-home-state"><span className="status-dot status-waiting" aria-hidden="true" />Pull request {pull.number} · {name}</p>
      <h2 dir="auto" title={pull.title}>{pull.title}</h2>
      {!picture && (words || pull.summary) && <p className="pull-summary" dir="auto">{words || pull.summary}</p>}
      {pull.reasons.length > 0 && <>
        <h3 id="pull-why">It waits for you because of</h3>
        <ul className="pull-why" aria-labelledby="pull-why">{pull.reasons.slice(0, SHOWN).map(r => <li key={r.name}><b>{reasonLabel(r.name)}</b> <span>{r.detail}</span></li>)}
          {more > 0 && <li>and {more} more</li>}</ul></>}
      <p className="pull-checks"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>All checks passed</p>
      <div className="ask-actions pull-actions">
        <a className="btn btn-primary" href={pull.url} target="_blank" rel="noopener noreferrer">Open on GitHub</a>
        {onLater && <LaterButton words what={pull.title} onLater={onLater} />}
      </div>
    </div>
    {picture && <dialog ref={whole} className="pull-whole" aria-label={`Card of pull request ${pull.number}`} onClick={() => whole.current?.close()}>
      <button type="button" className="btn">Close</button>
      <img src={picture} alt={words} crossOrigin="use-credentials" /></dialog>}
  </section>;
}
