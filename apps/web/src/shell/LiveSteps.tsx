import { useEffect, useRef, useState } from "react";
import type { TaskEvent } from "../api.js";
import { HOW_PANEL_ID } from "./HowItGotHere.js";
import { RichText } from "./RichText.js";
import { elapsed, liveNow, liveSteps, type CodeBlock, type LiveStep, type StepKind } from "./live-steps.js";

const OPEN_KEY = "aos.chat.steps-open";
/** Steps drawn here; "All details" and Mission details hold the full record. */
const SHOWN = 100;

const remembered = () => { try { return localStorage.getItem(OPEN_KEY) === "1"; } catch { return false; } };
const remember = (open: boolean) => { try { localStorage.setItem(OPEN_KEY, open ? "1" : "0"); } catch { /* the choice lasts for this page only */ } };

const ICONS: Record<StepKind, string> = {
  thought: "M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z",
  note: "M5 5h14v10H10l-5 4z",
  read: "M14 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7zM14 3v4h4M9 12h6M9 16h4",
  search: "M11 5a6 6 0 1 0 0 12a6 6 0 0 0 0-12zM16 16l4 4",
  edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
  run: "M5 7l5 5-5 5M12 17h7",
  tool: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5",
  asked: "M12 4a8 8 0 1 0 0 16a8 8 0 0 0 0-16zM8.5 12l2.5 2.5 4.5-5",
  error: "M12 4l9 16H3zM12 10v4M12 17v.5",
};
const Icon = ({ d, className }: { d: string; className: string }) => <svg className={className} viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>;
export const Chevron = () => <Icon d="M6 9l6 6 6-6" className="live-chevron" />;

export function Code({ block }: { block: CodeBlock }) {
  return <div className="live-code" dir="ltr">
    <div className="live-code-head">{block.head}</div>
    {block.lines.length > 0 && <pre tabIndex={0} aria-label={block.head}><code>{block.lines.map((l, i) =>
      <span key={i} className={l.sign === "+" ? "is-added" : l.sign === "-" ? "is-removed" : undefined}><i>{l.sign}</i>{l.text}{"\n"}</span>)}</code></pre>}
    {block.more > 0 && <p>{block.more} more {block.more === 1 ? "line" : "lines"}</p>}
  </div>;
}

export function Row({ step, open, onFlip }: { step: LiveStep; open: boolean; onFlip: () => void }) {
  const body = !!(step.text || step.block);
  const line = <>
    <span className="live-title" dir="auto">{step.state === "working" ? step.live : step.title}</span>
    {!!step.added && <span className="live-added" aria-label={`${step.added} added`}>+{step.added}</span>}
    {!!step.removed && <span className="live-removed" aria-label={`${step.removed} removed`}>−{step.removed}</span>}
    {step.state === "failed" && step.kind !== "error" && <span className="live-failed">failed</span>}
  </>;
  return <li className={`live-step is-${step.kind} is-${step.state}`}>
    <Icon d={ICONS[step.kind]} className="live-icon" />
    <div>
      {body ? <button type="button" className="live-row" aria-expanded={open} onClick={onFlip}>{line}<Chevron /></button> : <div className="live-row">{line}</div>}
      {body && open && <div className="live-body">
        {step.text && (step.kind === "thought" || step.kind === "note" ? <RichText text={step.text} /> : <p className="live-error" dir="auto">{step.text}</p>)}
        {step.block && <Code block={step.block} />}
      </div>}
    </div>
  </li>;
}

/** Counts up by itself, so the snapshot around it is not drawn again each second. */
function Clock({ from }: { from: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const time = elapsed(from, now);
  return time ? <span className="live-clock">{time}</span> : null;
}

/**
 * The one line over an answer: what the agent does now, or what it did once it finished. Pressing it shows the
 * steps in place, with the code. Folded until asked for; the choice is kept for later runs, and a finished
 * mission folds again so its answer comes first.
 */
export function LiveSteps({ events, finished, running, waiting, shownAbove, since, facts, agent, why, reason, detailsOpen, onDetails }: {
  events: readonly TaskEvent[]; finished: boolean; running: boolean;
  /** What an unfinished mission is doing when no step says it, such as "Waiting for your approval". */
  waiting: string;
  /** The open chapter already says what the agent does now, so this line does not say it again. */
  shownAbove?: boolean; since?: string;
  /** What a finished run came to: its state, time, files and checks. */
  facts: readonly string[];
  /** Who works on it: the agent, its model and its effort. */
  agent: readonly string[];
  /** Why it runs on that model, in one line. Shown with the steps, but not while the mission waits for a person: the buttons come first on a phone. */
  why?: string;
  reason?: string; detailsOpen: boolean; onDetails: () => void;
}) {
  const [open, setOpen] = useState(() => !finished && remembered());
  const [flips, setFlips] = useState<Readonly<Record<string, boolean>>>({});
  const was = useRef(finished);
  useEffect(() => {
    if (finished && !was.current) { setOpen(false); setFlips({}); }
    was.current = finished;
  }, [finished]);
  const steps = liveSteps(events, finished);
  const newest = finished ? undefined : steps.filter(s => s.block).at(-1)?.id;
  // New steps are followed only by someone already at the end of the page.
  const atEnd = useRef(true);
  useEffect(() => {
    const look = () => { atEnd.current = innerHeight + scrollY >= document.documentElement.scrollHeight - 80; };
    addEventListener("scroll", look, { passive: true });
    return () => removeEventListener("scroll", look);
  }, []);
  useEffect(() => { if (open && running && atEnd.current) scrollTo({ top: document.documentElement.scrollHeight }); }, [open, running, events.length]);
  const toggle = () => { if (!finished) remember(!open); setOpen(!open); };
  return <div className="live">
    <button type="button" className="live-toggle" aria-expanded={open} onClick={toggle}>
      <span className="live-line">
        {finished ? <span className="live-facts" title={reason}>{facts.join(" · ")}</span>
          : <span className={running ? "live-now is-running" : "live-now"} title={reason}>{(running && !shownAbove ? liveNow(steps) : null) ?? waiting}…</span>}
        {running && since && <Clock from={since} />}
        <span className="live-agent">{agent.join(" · ")}</span>
      </span>
      <span className="live-label">{open ? "Hide steps" : "Show steps"}</span><Chevron />
    </button>
    {open && <div className="live-steps">
      {why && <p className="live-note">{why}</p>}
      {steps.length > SHOWN && <p className="live-note">{steps.length - SHOWN} earlier steps are in All details.</p>}
      {steps.length > 0 ? <ol aria-label="Agent steps">{steps.slice(-SHOWN).map(s => {
        const shown = flips[s.id] ?? s.id === newest;
        return <Row key={s.id} step={s} open={shown} onFlip={() => setFlips(f => ({ ...f, [s.id]: !shown }))} />;
      })}</ol> : <p className="live-note">{finished ? "It answered directly. No tools were used and no files changed." : "No steps yet."}</p>}
      <button type="button" className="live-details" aria-expanded={detailsOpen} aria-controls={detailsOpen ? HOW_PANEL_ID : undefined} onClick={onDetails}>
        {detailsOpen ? "Hide details" : "All details"}</button>
    </div>}
  </div>;
}
