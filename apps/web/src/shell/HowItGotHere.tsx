import { useEffect, useRef, useState, type ReactNode } from "react";
import type { TaskEvent, TaskVerificationSummary, VerificationView } from "../api.js";
import type { FailureWhy } from "../failure-why.js";
import { VerificationChecks } from "../VerificationChecks.js";
import { chatTurn, checksLabel, stepLabel } from "./chat-turn.js";
import { isReasoning, messageText, replyText } from "./ProjectPlan.js";
import { RichText } from "./RichText.js";

export const HOW_PANEL_ID = "how-it-got-here";
const TABS = ["Steps", "Checks", "Agent", "Usage"] as const;
type Tab = (typeof TABS)[number];
/** Steps drawn here; Mission details holds the full record. */
const SHOWN = 100;

const clock = (ts: string) => {
  const at = new Date(ts);
  return Number.isNaN(at.getTime()) ? "" : at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
};

function Step({ event }: { event: TaskEvent }) {
  const time = <time dateTime={event.ts}>{clock(event.ts)}</time>;
  if (event.type !== "message") return <li className="how-step">{time}<div><strong>{stepLabel(event)}</strong><span className="how-step-detail" dir="auto">{event.summary}</span></div></li>;
  // Facts first: what the agent thought stays folded, because it is a summary and not a record of what it did.
  if (isReasoning(event)) return <li className="how-step how-step-reasoning">{time}<details><summary>Thinking</summary><RichText text={messageText(event)} /></details></li>;
  return <li className="how-step how-step-note">{time}<div><RichText text={replyText(messageText(event)) || event.summary} /></div></li>;
}

/**
 * Everything behind an answer, one press away: a column beside the chat on a wide screen, a sheet from the
 * bottom on a narrow one. It reads the snapshot the chat already holds and sends nothing.
 */
export function HowItGotHere({ events, finished, noSteps, failure, verification, summary, agent, usage, detailsHref, onClose }: {
  events: readonly TaskEvent[]; finished: boolean;
  /** Said in place of the steps when there are none. */
  noSteps: string; failure: FailureWhy | null;
  verification: VerificationView | null; summary: TaskVerificationSummary | null | undefined;
  agent: ReactNode; usage: ReactNode; detailsHref: string; onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>("Steps");
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => { close.current?.focus({ preventScroll: true }); }, []);
  const { steps, plumbing } = chatTurn(events, finished);
  const checks = checksLabel(verification, summary);
  return <aside id={HOW_PANEL_ID} className="how-panel" aria-label="How it got here"
    onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
    <header><h2>How it got here</h2>
      <button ref={close} type="button" className="how-close" aria-label="Close details" onClick={onClose}>
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button></header>
    <div className="how-tabs" role="group" aria-label="Details to show">
      {TABS.map(t => <button key={t} type="button" aria-pressed={t === tab} onClick={() => setTab(t)}>{t}</button>)}
    </div>
    <div className="how-body">
      {tab === "Steps" && <>
        {failure && <p className="how-failure">{failure.short}{failure.detail && <span className="how-why" dir="auto">{failure.detail}</span>}</p>}
        {steps.length > 0 ? <ol className="how-steps" aria-label="Steps">{steps.slice(-SHOWN).map(e => <Step key={`${e.run_id}:${e.seq}`} event={e} />)}</ol>
          : <p>{noSteps}</p>}
        {steps.length > SHOWN && <p className="fine-print">Showing the latest {SHOWN} of {steps.length} steps. All details has the rest.</p>}
        {plumbing.length > 0 && <details className="how-plumbing">
          <summary>Run log · {plumbing.length} {plumbing.length === 1 ? "event" : "events"}</summary>
          <ol className="how-steps">{plumbing.slice(-SHOWN).map(e => <Step key={`${e.run_id}:${e.seq}`} event={e} />)}</ol>
        </details>}
      </>}
      {tab === "Checks" && <>
        <p className="how-verdict">{checks ? `${checks[0]!.toUpperCase()}${checks.slice(1)}` : "Agentic OS ran none"}</p>
        {verification ? <VerificationChecks verification={verification} />
          : summary && <p className="fine-print">{(["passed", "failed", "skipped", "blocked"] as const)
            .filter(k => summary.checks[k]).map(k => `${summary.checks[k]} ${k}`).join(" · ") || "No checks recorded"}</p>}
      </>}
      {tab === "Agent" && agent}
      {tab === "Usage" && usage}
    </div>
    <footer><a href={detailsHref}>Open all</a></footer>
  </aside>;
}
