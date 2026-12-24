/**
 * Reviews of a mission (API 2.48), in task detail: `GET /api/tasks/:id/reviews` printed as served, and the
 * starts a person can make from it: a review, a fix round (API 2.49), and a loop of both (API 2.52). The verdict is the plane's and is never recomputed here; the reviewer's score is shown as
 * what it is, a trend that decides nothing. A reviewer's text is untrusted and is only ever text.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { REVIEW_LOOP_MAX_ROUNDS, REVIEW_LOOP_STOP_TEXT, type ReviewFinding, type ReviewLoop, type ReviewVerdictStatus, type TaskReview, type TaskReviews as Reviews } from "@agent-plane/core";
import { api, ApiError } from "./api.js";
import { startPolling } from "./board/poll.js";
import { FINISHED_STATES } from "./chat-send.js";
import { Button, StateBadge } from "./ui.jsx";

/** A round takes minutes and changes nothing on this mission, so it is re-read slowly, and only while one runs. */
const ROUND_POLL_MS = 10_000;

const VERDICTS: Record<ReviewVerdictStatus, { text: string; tone: "good" | "bad" | "open" }> = {
  pass: { text: "Passed", tone: "good" },
  changes_requested: { text: "Changes requested", tone: "bad" },
  incomplete: { text: "Incomplete", tone: "open" },
  invalid: { text: "Not usable", tone: "bad" },
  pending: { text: "In progress", tone: "open" },
};
const CRITERION = { met: "Met", not_met: "Not met", not_checked: "Not checked" } as const;
const CHECKS = { passed: "Passed at this commit", failed: "Failed at this commit", none: "None completed at this commit" } as const;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A shape check: an older plane, or another body, is refused instead of half-shown as a verdict. */
export function reviewsProblem(body: unknown, taskId: string): string | null {
  if (!isObject(body)) return "not an object";
  if (body.taskId !== taskId) return `taskId is ${JSON.stringify(body.taskId)}`;
  if (!Array.isArray(body.reviews)) return "reviews is not a list";
  // Absent on a plane older than API 2.52.
  if (body.loop != null && (!isObject(body.loop) || !["running", "passed", "stopped"].includes(String(body.loop.state)) || typeof body.loop.tipTaskId !== "string")) return "the review loop has no known state";
  for (const v of body.reviews as unknown[]) {
    const r = isObject(v) ? v : {};
    const name = `review ${JSON.stringify(r.id)}`;
    if (typeof r.id !== "string" || typeof r.reviewTaskId !== "string" || typeof r.reviewedSha !== "string") return `${name} has no id, task or commit`;
    if (!isObject(r.verdict) || !Object.hasOwn(VERDICTS, String(r.verdict.status)) || !Array.isArray(r.verdict.reasons)) return `${name} has no known verdict`;
    if (typeof r.independent !== "boolean" || !["current", "stale", "unknown"].includes(String(r.freshness))) return `${name} does not say whether it is independent and current`;
    if (!Object.hasOwn(CHECKS, String(r.checks)) || !Array.isArray(r.criteria) || !Array.isArray(r.implementers)) return `${name} has no checks, criteria or implementers`;
    if (!isObject(r.requested) || !isObject(r.observed) || !Array.isArray(r.observed.assistantIds)) return `${name} does not say who reviewed`;
    if (r.report !== null && (!isObject(r.report) || ["findings", "criteria", "coverage", "limitations"].some((k) => !Array.isArray((r.report as Record<string, unknown>)[k])))) return `${name} has a malformed report`;
  }
  return null;
}

/** Findings with the ones that block first; the order within a severity stays the reviewer's. */
export function bySeverity(findings: readonly ReviewFinding[]): ReviewFinding[] {
  const rank = { blocking: 0, major: 1, minor: 2 };
  return [...findings].sort((a, b) => rank[a.severity] - rank[b.severity]);
}

function Lines({ title, items }: { title: string; items: readonly string[] }) {
  return items.length === 0 ? null : <><h4>{title}</h4><ul className="fine-print">{items.map((t, i) => <li key={i} dir="auto">{t}</li>)}</ul></>;
}

interface Candidate { assistantId: string; filterFailures: string[] }

/** Pure: the agents a person may name after a refused start: nothing but independence stood in their way. */
export function nameable(body: unknown): string[] {
  const list = isObject(body) && Array.isArray(body.candidates) ? body.candidates as Candidate[] : [];
  return list.filter((c) => typeof c?.assistantId === "string" && Array.isArray(c.filterFailures) && c.filterFailures.every((f) => f.startsWith("not independent of the reviewed work")))
    .map((c) => c.assistantId);
}

/** One start behind one confirmation. A start spends an agent's quota, so it is never a single press. */
export function StartRound({ label, note, confirm = "Confirm start", secondary = false, run, onStarted }: { label: string; note: string; confirm?: string; secondary?: boolean; run: (assistantId?: string) => Promise<unknown>; onStarted: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ text: string; others: string[] } | null>(null);
  const start = (assistantId?: string) => {
    setBusy(true);
    setRefused(null);
    void run(assistantId).then(() => { setAsking(false); onStarted(); }, (e: unknown) => {
      setRefused({ text: e instanceof Error ? e.message : String(e), others: e instanceof ApiError ? nameable(e.body) : [] });
      onStarted(); // what is on screen may be why it was refused
    }).finally(() => setBusy(false));
  };
  return <div className="task-plan-actions" role="group" aria-label={label}>
    {!asking ? <Button variant={secondary ? "secondary" : undefined} onClick={() => setAsking(true)}>{label}</Button> : <>
      <span className="fine-print">{note}</span>
      <Button disabled={busy} onClick={() => start()}>{busy ? "Starting…" : confirm}</Button>
      <Button variant="secondary" disabled={busy} onClick={() => { setAsking(false); setRefused(null); }}>Not now</Button>
    </>}
    {refused && <p role="alert" className="error">Not started: {refused.text}</p>}
    {asking && refused?.others.map((id) => <Button key={id} variant="secondary" disabled={busy} onClick={() => start(id)}>Use {id} anyway</Button>)}
  </div>;
}

const Mission = ({ id }: { id: string }) => <a className="mono" href={`#/missions/${encodeURIComponent(id)}`}>{id}</a>;

function ReviewItem({ r, onStarted }: { r: TaskReview; onStarted?: () => void }) {
  const v = VERDICTS[r.verdict.status];
  const answers = new Map(r.report?.criteria.map((c) => [c.id, c]));
  return (
    <li className="prov-run" aria-label={`Review round ${r.round}`}>
      <div>
        <strong className={`review-verdict review-verdict--${v.tone}`} data-verdict={r.verdict.status}>{v.text}</strong>{" "}
        · round {r.round} · commit <span className="mono">{r.reviewedSha.slice(0, 12)}</span>
        {r.freshness === "stale" ? <strong className="prov-open"> · STALE: the mission has a later commit</strong> : null}
        {r.freshness === "unknown" ? " · freshness unknown" : null}
      </div>
      {r.verdict.reasons.length > 0 && <ul className="fine-print" aria-label="Verdict reasons">{r.verdict.reasons.map((t, i) => <li key={i} dir="auto">{t}</li>)}</ul>}
      <dl className="identity-grid">
        <div><dt>Work by</dt><dd>{r.implementers.join(", ") || "not recorded"}</dd></div>
        <div><dt>Reviewed by</dt><dd>{r.observed.assistantIds.join(", ") || `${r.requested.assistantId} (asked; has not run)`}{r.observed.model ? ` · ${r.observed.model}` : " · model not reported"}</dd></div>
        <div><dt>Independent</dt><dd>{r.independent ? "Yes, another vendor's model" : "Not shown to be"}</dd></div>
        <div><dt>Plane checks</dt><dd>{CHECKS[r.checks]}</dd></div>
        <div><dt>Review mission</dt><dd><Mission id={r.reviewTaskId} /></dd></div>
        {r.fix ? <div><dt>Fix mission</dt><dd><Mission id={r.fix.taskId} /> <StateBadge state={r.fix.state} /></dd></div> : null}
        {r.report && r.report.score !== null ? <div><dt>Score</dt><dd>{r.report.score} of 10 (trend only, not part of the verdict)</dd></div> : null}
      </dl>
      {r.report && (
        <>
          <p dir="auto">{r.report.summary}</p>
          <h4>Findings ({r.report.findings.length})</h4>
          {r.report.findings.length === 0 ? <p className="fine-print">None reported.</p> : (
            <ul className="prov-list">{bySeverity(r.report.findings).map((f) => (
              <li key={f.id} className="prov-link" data-severity={f.severity}>
                <div><strong>{f.severity}</strong> {f.id}{f.file ? <> · <span className="mono">{f.file}{f.line ? `:${f.line}` : ""}</span></> : null} · {f.evidence}</div>
                <div dir="auto">{f.claim}</div>
                <div className="fine-print">{f.failureScenario}</div>
              </li>
            ))}</ul>
          )}
        </>
      )}
      <h4>Criteria</h4>
      <ul className="fine-print">{r.criteria.map((c) => {
        const a = answers.get(c.id);
        return <li key={c.id}>{c.id} · {r.report ? CRITERION[a?.status ?? "not_checked"] : "No answer"}: {c.text}{a?.note ? ` (${a.note})` : ""}</li>;
      })}</ul>
      {r.report && <Lines title="What was read" items={r.report.coverage} />}
      {r.report && <Lines title="What was not checked" items={r.report.limitations} />}
      {r.diffTruncated && <p className="fine-print">The diff was too long to send whole; the reviewer could open the files.</p>}
      {r.canFix && onStarted && <StartRound label="Fix the findings" onStarted={onStarted}
        note={`Starts a new mission from commit ${r.reviewedSha.slice(0, 12)} with this review's blocking and major findings. ${r.implementers.at(-1) ?? "An agent"} fixes its own work. It changes files and uses that agent's quota.`}
        run={(assistantId) => api.startReviewFix(r.targetTaskId, r.id, assistantId)} />}
    </li>
  );
}

/** The loop in one line: what it is doing or why it ended, and where the work is now. */
function LoopLine({ loop, taskId, onStarted }: { loop: ReviewLoop; taskId: string; onStarted?: () => void }) {
  const [failed, setFailed] = useState<string | null>(null);
  const n = `${loop.rounds} of ${loop.maxRounds} reviews started`;
  const text = loop.state === "running" ? `Reviewing until it passes · ${n}${loop.detail ? ` · waiting: ${loop.detail}` : ""}`
    : loop.state === "passed" ? `Passed after ${loop.rounds === 1 ? "1 review" : `${loop.rounds} reviews`}`
    : `Stopped: ${loop.reason ? REVIEW_LOOP_STOP_TEXT[loop.reason] ?? loop.reason : "no reason recorded"} · ${n}${loop.detail ? ` · ${loop.detail}` : ""}`;
  return (
    <div className="task-plan-actions" role="group" aria-label="Review loop" data-loop={loop.state}>
      <span role="status">{text}{loop.tipTaskId !== taskId && <> · the work is now in <Mission id={loop.tipTaskId} /></>}</span>
      {loop.state === "running" && onStarted && <Button variant="secondary" onClick={() => {
        setFailed(null);
        void api.stopReviewLoop(taskId).catch((e: unknown) => setFailed(e instanceof Error ? e.message : String(e))).finally(onStarted);
      }}>Stop after this step</Button>}
      {failed && <p role="alert" className="error">Not stopped: {failed}</p>}
    </div>
  );
}

/** `onStarted` runs after a start was tried. Without it the view only shows. */
export function ReviewsView({ body, stopped = false, onStarted }: { body: Reviews; stopped?: boolean; onStarted?: () => void }) {
  const running = body.reviews.some((r) => r.state === "running");
  const looping = body.loop?.state === "running";
  // A running loop makes the next start itself, so nothing else offers one.
  const act = looping ? undefined : onStarted;
  const canStart = act && stopped && !running && !body.reviewOf;
  return (
    <>
      {body.loop && <LoopLine loop={body.loop} taskId={body.taskId} onStarted={onStarted} />}
      {body.fixOf && <p>This mission fixes what round {body.fixOf.round} found in <Mission id={body.fixOf.taskId} />. A review here reads the whole change.</p>}
      {body.reviewOf && <p>This mission is a review of <Mission id={body.reviewOf} />. Its verdict is shown there.</p>}
      <h3>Reviews ({body.reviews.length})</h3>
      {body.reviews.length === 0 ? <p className="fine-print">No review of this mission.</p>
        : <ol className="prov-list" reversed>{body.reviews.map((r) => <ReviewItem key={r.id} r={r} onStarted={act} />)}</ol>}
      {canStart && body.loop !== undefined && body.reviews[0]?.verdict.status !== "pass" && <StartRound label="Review until it passes" onStarted={act}
        note={`Another vendor's agent reviews, the agent that did the work fixes, and it repeats: up to ${REVIEW_LOOP_MAX_ROUNDS} reviews. It stops early if a fix does not help. It uses both agents' quota and merges nothing.`}
        run={() => api.startReviewLoop(body.taskId)} />}
      {canStart && <StartRound label={body.reviews.length ? "Review once more" : "Review once"} secondary onStarted={act}
        note="Starts a read-only run by an agent of another vendor on this mission's latest commit. It uses that agent's quota."
        run={(assistantId) => api.startReview(body.taskId, assistantId)} />}
    </>
  );
}

export function TaskReviews({ taskId, state, refreshKey }: { taskId: string; state: string; refreshKey: string }) {
  const [body, setBody] = useState<Reviews | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = useRef(taskId);
  shown.current = taskId;
  const read = useCallback(async () => {
    try {
      const b = await api.taskReviews(taskId);
      if (shown.current !== taskId) return;
      const why = reviewsProblem(b, taskId);
      setBody(why ? null : b);
      setProblem(why ? `The plane's reviews are not the API 2.48 shape, so none are shown: ${why}` : null);
    } catch (e) {
      if (shown.current !== taskId) return;
      setBody(null);
      setProblem(`Reviews unavailable in this read (${e instanceof ApiError ? `HTTP ${e.status}` : "no answer"}). A plane older than API 2.48 does not serve them.`);
    }
  }, [taskId]);
  useEffect(() => { void read(); }, [read, refreshKey]);
  const moving = body?.loop?.state === "running" || !!body?.reviews.some((r) => r.state === "running" || (r.fix && !FINISHED_STATES.has(r.fix.state)));
  useEffect(() => {
    if (!moving) return;
    const poller = startPolling(read, ROUND_POLL_MS, { firstIn: ROUND_POLL_MS });
    return () => poller.stop();
  }, [moving, read]);
  return (
    <section className="task-provenance" aria-label="Mission reviews">
      {problem ? <p role="status" className="error">{problem}</p>
        : body ? <ReviewsView body={body} stopped={FINISHED_STATES.has(state)} onStarted={() => void read()} /> : <p className="fine-print">Loading…</p>}
    </section>
  );
}
