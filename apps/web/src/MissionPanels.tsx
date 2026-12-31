import { useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import type { api, SessionDetail, SessionSummary, TaskDetail as Detail, TaskEvent, VerificationView } from "./api.js";
import { apiUrl } from "./api-origin.js";
import { runModelWhy } from "./model-why.js";
import { duration, type TimeSlice } from "./mission-tiles.js";
import { observedModel } from "./orbital.js";
import { agentName, askedQuestions, takeover } from "./shell/chat-turn.js";
import { pathParts } from "./shell/chapters.js";
import { HowRows } from "./shell/HowItGotHere.js";
import { agentWhy, decisionOf, limitRows, modelLine, tokensRow } from "./shell/how-facts.js";
import { messageText } from "./shell/ProjectPlan.js";
import { TaskEstimate } from "./TaskEstimate.js";
import { eventKey } from "./task-reconcile.js";
import { TaskProvenance } from "./TaskProvenance.js";
import { TaskRoom } from "./TaskRoom.js";
import { TaskRouting } from "./TaskRouting.js";
import { VerificationChecks, VerificationVerdict } from "./VerificationChecks.js";
import { Button } from "./ui.jsx";

/**
 * What opens under each tile of Mission details. First what a person wants to know, in the words of the chat; then the
 * technical record, every line of it, folded.
 */

type Routing = Awaited<ReturnType<typeof api.routing>>;
type Run = Detail["runs"][number];

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const file = (taskId: string, name: string) => apiUrl(`/api/tasks/${encodeURIComponent(taskId)}/files/${name}`);

/** One line until it is opened, and nothing is read for it before that. */
export function Fold({ title, startOpen = false, children }: { title: string; startOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(startOpen);
  return (
    <details className="task-fold" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>{title}</summary>
      {open && <div className="task-fold-body">{children}</div>}
    </details>
  );
}

const Record = ({ children }: { children: ReactNode }) => <div className="tile-record">{children}</div>;
const FileLink = ({ href, children }: { href: string; children: ReactNode }) =>
  <a className="tile-link" href={href} target="_blank" rel="noopener">{children}</a>;

// ---- Time -------------------------------------------------------------------------------------

/** The colour a kind of work has in the tube above. */
const SIGN: Record<string, string> = {
  Reading: "looked", Editing: "changed", "Running commands": "ran", "Using tools": "ran", "Running tests": "checked",
  "Waiting for an answer": "asked", "Waiting for a limit": "asked",
};
const troubled = (type: string) => type === "error" || type === "tool.failed" ? "is-bad" : type.startsWith("limit.") || type === "approval.requested" ? "is-wait" : undefined;

export function TimePanel({ spent, events, finished, schedulerEvents, logRef }: {
  spent: readonly TimeSlice[]; events: readonly TaskEvent[]; finished: boolean;
  schedulerEvents: Detail["schedulerEvents"]; logRef: RefObject<HTMLDivElement | null>;
}) {
  return <>
    {spent.length > 0 && <ul className="time-slices" aria-label="Where the time went">{spent.map(s => <li key={s.kind} className={`is-${SIGN[s.kind] ?? "thought"}`}>
      <span>{s.kind}</span>
      <span className="time-bar" aria-hidden="true"><i style={{ width: `${Math.max(2, s.share * 100)}%` }} /></span>
      <b>{duration(s.ms)}</b>
    </li>)}</ul>}
    <Record>
      <Fold title={`Everything it did · ${events.length} ${events.length === 1 ? "event" : "events"}`} startOpen={!finished}>
        <div ref={logRef} className="tile-log" tabIndex={0} role="group" aria-label="Log">
          {events.length === 0 && <p>No events yet.</p>}
          {events.map(e => <div key={eventKey(e)} data-event-key={eventKey(e)} className={troubled(e.type)}>
            <time dateTime={e.ts}>{new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
            <span dir="auto">{e.type === "message" ? messageText(e) : e.summary}</span>
            <small>{e.type}{e.phase && ` · ${e.phase}`}</small>
          </div>)}
        </div>
      </Fold>
      {!!schedulerEvents?.length && <Fold title="Scheduling history">
        <ul className="tile-lines">{schedulerEvents.map(event => <li key={event.id}>
          <span>{typeof event.payload.reason === "string" ? event.payload.reason : event.type}</span>
          <small><time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time> · {event.type}</small>
        </li>)}</ul>
      </Fold>}
    </Record>
  </>;
}

// ---- Changes ----------------------------------------------------------------------------------

function Listed({ title, items }: { title: string; items: readonly ReactNode[] }) {
  return items.length === 0 ? null : <section><h3>{title}</h3><ul className="tile-lines">{items.map((item, i) => <li key={i}>{item}</li>)}</ul></section>;
}

export function ChangesPanel({ taskId, progress, compared }: { taskId: string; progress: Detail["envelope"]; compared: ReactNode }) {
  const { changedFiles } = progress.artifacts;
  const nothing = ![changedFiles, progress.completed, progress.remaining, progress.decisions, progress.constraints].some(l => l.length);
  return <>
    {nothing && <p>No changes, decisions or open work were recorded.</p>}
    <div className="tile-columns">
      <Listed title="Files" items={changedFiles.map(path => { const { name, folder } = pathParts(path); return <><b>{name}</b> {folder && <small dir="ltr">{folder}</small>}</>; })} />
      <Listed title="Done" items={progress.completed.map(t => <span dir="auto">{t}</span>)} />
      <Listed title="Still to do" items={progress.remaining.map(t => <span dir="auto">{t}</span>)} />
      <Listed title="Decisions" items={progress.decisions.map(d => <><span dir="auto">{d.text}</span> <small>by {d.madeBy === "user" ? "you" : agentName(d.madeBy.replace(/^agent:/, ""))}</small></>)} />
      <Listed title="Limits you set" items={progress.constraints.map(t => <span dir="auto">{t}</span>)} />
    </div>
    {compared}
    <Record><FileLink href={file(taskId, "progress.md")}>Open the full progress file</FileLink></Record>
  </>;
}

// ---- Checks -----------------------------------------------------------------------------------

const RUN_STATE: Record<string, string> = { AWAITING_APPROVAL: "Waits for your approval", COMPLETED: "Finished", FAILED: "Failed", CANCELLED: "Stopped", TIMED_OUT: "Ran out of time", RUNNING: "Working", YIELDED: "Handed over", VERIFYING: "Being checked", STARTING: "Starting" };
const words = (state: string) => RUN_STATE[state] ?? state.toLowerCase().replaceAll("_", " ").replace(/^./, c => c.toUpperCase());

type Respond = (requestId: string, answer: { approved: boolean }) => void;

function SessionRecord({ session, requestOf, busy, answering, onRespond }: {
  session: SessionDetail; requestOf: (requestId: string) => TaskEvent | undefined; busy: boolean; answering: string | null; onRespond: Respond;
}) {
  const { result } = session;
  return <section className="tile-session" aria-label="The chosen run">
    {session.approvals.filter(a => a.state === "pending").map(a => (
      <div key={a.id} role="group" aria-label="Pending session approval" className="tile-session-ask">
        <p>Approval requested: <code>{a.providerRequestId}</code>. Review the recorded request below.</p>
        {askedQuestions(requestOf(a.providerRequestId)) ? <p>This is a question. Answer it at the top of this page.</p> : <div className="controls">
          {[true, false].map(approved => (
            <Button key={String(approved)} disabled={busy || answering === a.providerRequestId} variant={approved ? "primary" : "danger"}
              onClick={() => onRespond(a.providerRequestId, { approved })}>{approved ? "Approve" : "Deny"}</Button>
          ))}
        </div>}
      </div>
    ))}
    <dl className="identity-grid">
      <div><dt>Session</dt><dd className="mono">{session.sessionId}</dd></div>
      <div><dt>State</dt><dd>{session.sessionState} (legacy {session.state})</dd></div>
      {session.correlation?.parentTaskId && <div><dt>Part of</dt><dd className="mono">{session.correlation.parentTaskId}{session.correlation.groupId && ` · group ${session.correlation.groupId}`}</dd></div>}
      {result && <div><dt>Outcome</dt><dd>{result.outcome}</dd></div>}
      {result?.enforcement && <div><dt>Enforcement</dt><dd>tools {result.enforcement.tools}, budget {result.enforcement.budget}, isolation {result.enforcement.isolation}</dd></div>}
      {result?.verification && <div><dt>Verification</dt><dd><VerificationVerdict verification={result.verification} /></dd></div>}
    </dl>
    {result?.verification && <VerificationChecks verification={result.verification} />}
    {session.audit.length > 0 && <ul className="tile-lines">{session.audit.map(e => <li key={e.seq}><bdi>{e.summary}</bdi> <small>{e.type}</small></li>)}</ul>}
  </section>;
}

export function ChecksPanel({ verification, reviews, sessions, session, finished, onOpen, ...rest }: {
  verification: VerificationView | null; reviews: ReactNode; sessions: readonly SessionSummary[]; session: SessionDetail | null; finished: boolean;
  onOpen: (sessionId: string) => void;
} & Omit<ComponentProps<typeof SessionRecord>, "session">) {
  return <>
    {verification ? <VerificationChecks verification={verification} /> : <p>Agentic OS ran no checks on this mission.</p>}
    {reviews}
    <Record>
      <Fold title={`Runs · ${sessions.length}`} startOpen={!verification || !finished}>
        {sessions.length === 0 && <p>No run is recorded for this mission yet.</p>}
        {sessions.length > 0 && <ul className="tile-runs" aria-label="Runs">{sessions.map(s => <li key={s.sessionId}>
          <button type="button" aria-expanded={session?.sessionId === s.sessionId} onClick={() => onOpen(s.sessionId)}>
            <b>{agentName(s.assistantId)}</b>
            <span>{words(s.sessionState)}{s.cancelRequested && <em> · you asked it to stop</em>}</span>
            <small>{s.sessionId} · {s.sessionState} ({s.state}) · attempt {s.attempt}</small>
          </button>
          {session?.sessionId === s.sessionId && <SessionRecord session={session} {...rest} />}
        </li>)}</ul>}
      </Fold>
    </Record>
  </>;
}

// ---- Usage ------------------------------------------------------------------------------------

export function UsagePanel({ taskId, runs, lastRun, events, refreshKey }: { taskId: string; runs: readonly Run[]; lastRun: Run | undefined; events: readonly TaskEvent[]; refreshKey: string }) {
  const limits = lastRun ? limitRows(events, lastRun) : [];
  const number = (r: Run, key: string) => typeof r.usage?.[key] === "number" ? (r.usage[key] as number) : null;
  return <>
    {runs.length > 0 && <HowRows rows={[tokensRow(runs), ...limits]} />}
    <Record>
      {runs.length > 1 && <Fold title={`Each run · ${runs.length}`}>
        <ul className="tile-lines">{runs.map(r => { const cost = number(r, "costUsd"); return <li key={r.id}>
          <b>{agentName(r.assistant_id)}</b> {number(r, "inputTokens")?.toLocaleString() ?? "?"} tokens in, {number(r, "outputTokens")?.toLocaleString() ?? "?"} out{cost !== null && `, about $${cost.toFixed(4)}`}
          <small>{r.assistant_id} · {r.state} · started {clock(r.started_at)}</small>
        </li>; })}</ul>
      </Fold>}
      {runs.length > 0 && <Fold title="Context and limits"><TaskRoom taskId={taskId} assistants={runs.map(r => r.assistant_id)} /></Fold>}
      <Fold title={runs.length ? "Estimate for another run" : "Estimate"} startOpen={!runs.length}><TaskEstimate taskId={taskId} refreshKey={refreshKey} /></Fold>
    </Record>
  </>;
}

// ---- Agent ------------------------------------------------------------------------------------

export interface HandedOver { id: string; trigger: string; at: string; from_assistant: string | null; to_assistant: string | null }
const HANDED: Record<string, string> = { manual: "You asked for it", quota: "Its limit ran out", failure: "It could not go on" };

export function AgentPanel({ taskId, runs, lastRun, routing, events, handoffs, unavailable, readFailed, refreshKey }: {
  taskId: string; runs: readonly Run[]; lastRun: Run | undefined; routing: Routing; events: readonly TaskEvent[]; handoffs: readonly HandedOver[];
  unavailable: boolean; readFailed: boolean; refreshKey: string;
}) {
  const latest = routing.at(-1);
  const decision = lastRun ? decisionOf(lastRun, routing) ?? latest : latest;
  const observed = observedModel(events, lastRun?.id);
  const model = lastRun ? modelLine(lastRun, observed) : null;
  const why = runModelWhy(lastRun, routing, observed);
  const id = lastRun?.assistant_id ?? latest?.chosen;
  const others = [...new Set(decision?.explanation.candidates.filter(c => c.passedFilters && c.assistantId !== id).map(c => agentName(c.assistantId)))];
  const took = lastRun && lastRun === runs.at(-1) ? takeover(runs) : null;
  return <>
    <div className="tile-lead">
      <h3>{id ? agentName(id) : "Not chosen yet"}</h3>
      {model?.text && <p className="tile-model">{model.text}</p>}
      {model?.note && <p>{model.note}</p>}
      {why && <p className="tile-why">{why.short}{why.detail && <span className="how-why">{why.detail}</span>}</p>}
      {(took || decision) && <p>{took ?? agentWhy(decision!)}{!took && others.length > 0 && ` ${others.join(" and ")} could also have run it.`}</p>}
    </div>
    {handoffs.length > 0 && <section><h3>Handed over</h3><ul className="tile-lines">{handoffs.map(h => <li key={h.id}>
      <b>{h.from_assistant ? agentName(h.from_assistant) : "Nobody"} → {h.to_assistant ? agentName(h.to_assistant) : "not taken yet"}</b> {HANDED[h.trigger] ?? h.trigger}
      <small>{h.trigger} · {new Date(h.at).toLocaleString()}</small>
    </li>)}</ul></section>}
    <Record>
      <Fold title="How it was chosen" startOpen={!lastRun}>
        <TaskRouting routing={routing} unavailable={unavailable} runs={readFailed ? null : runs as Detail["runs"]} />
        {lastRun && <p className="fine-print">The request shown here is what Agentic OS recorded when you asked. It does not confirm that the agent received it.</p>}
      </Fold>
      <Fold title="Where each run started from"><TaskProvenance taskId={taskId} refreshKey={refreshKey} /></Fold>
    </Record>
  </>;
}

// ---- Setup ------------------------------------------------------------------------------------

export interface SavedPoint { id: string; reason: string; at: string; gitRef: string | null }
const SAVED: Record<string, string> = { pre_verification: "Before the checks", completion: "When it finished", manual: "Saved by you", handoff: "When it was handed over",
  limit: "When a limit ran out", cancel: "When it was stopped", periodic: "While it worked", context: "When its context was full" };

export function SetupPanel({ taskId, repo, branch, saved, composition }: { taskId: string; repo: string | null; branch: string | null | undefined; saved: readonly SavedPoint[]; composition: ReactNode }) {
  return <>
    <div className="tile-lead">
      <h3>{repo ? pathParts(repo).name : "No repository"}</h3>
      {repo && <p className="tile-path">{repo}{branch && <><br />Branch {branch}</>}</p>}
    </div>
    <section><h3>Saved points</h3>
      {saved.length === 0 ? <p>None yet.</p> : <ul className="tile-lines">{saved.map(c => <li key={c.id}>
        {SAVED[c.reason] ?? c.reason} <small>{new Date(c.at).toLocaleString()}{c.gitRef && <> · <code>{c.gitRef.slice(0, 8)}</code></>}</small>
      </li>)}</ul>}
    </section>
    {composition}
    {saved.length > 0 && <Record><FileLink href={file(taskId, "handoff.md")}>See what another agent would receive</FileLink></Record>}
  </>;
}
