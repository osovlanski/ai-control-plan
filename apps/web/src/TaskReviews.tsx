/**
 * Reviews of a mission (API 2.48), in task detail. Read-only: `GET /api/tasks/:id/reviews` printed as
 * served. The verdict is the plane's and is never recomputed here; the reviewer's score is shown as
 * what it is, a trend that decides nothing. A reviewer's text is untrusted and is only ever text.
 */
import { useEffect, useState } from "react";
import type { ReviewFinding, ReviewVerdictStatus, TaskReview, TaskReviews as Reviews } from "@agent-plane/core";
import { api, ApiError } from "./api.js";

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
  return items.length === 0 ? null : <><h4>{title}</h4><ul className="fine-print">{items.map((t, i) => <li key={i}>{t}</li>)}</ul></>;
}

function ReviewItem({ r }: { r: TaskReview }) {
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
      {r.verdict.reasons.length > 0 && <ul className="fine-print" aria-label="Verdict reasons">{r.verdict.reasons.map((t, i) => <li key={i}>{t}</li>)}</ul>}
      <dl className="identity-grid">
        <div><dt>Work by</dt><dd>{r.implementers.join(", ") || "not recorded"}</dd></div>
        <div><dt>Reviewed by</dt><dd>{r.observed.assistantIds.join(", ") || `${r.requested.assistantId} (asked; has not run)`}{r.observed.model ? ` · ${r.observed.model}` : " · model not reported"}</dd></div>
        <div><dt>Independent</dt><dd>{r.independent ? "Yes, another vendor's model" : "Not shown to be"}</dd></div>
        <div><dt>Plane checks</dt><dd>{CHECKS[r.checks]}</dd></div>
        <div><dt>Review mission</dt><dd><span className="mono">{r.reviewTaskId}</span></dd></div>
        {r.report && r.report.score !== null ? <div><dt>Score</dt><dd>{r.report.score} of 10 (trend only, not part of the verdict)</dd></div> : null}
      </dl>
      {r.report && (
        <>
          <p>{r.report.summary}</p>
          <h4>Findings ({r.report.findings.length})</h4>
          {r.report.findings.length === 0 ? <p className="fine-print">None reported.</p> : (
            <ul className="prov-list">{bySeverity(r.report.findings).map((f) => (
              <li key={f.id} className="prov-link" data-severity={f.severity}>
                <div><strong>{f.severity}</strong> {f.id}{f.file ? <> · <span className="mono">{f.file}{f.line ? `:${f.line}` : ""}</span></> : null} · {f.evidence}</div>
                <div>{f.claim}</div>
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
    </li>
  );
}

export function ReviewsView({ body }: { body: Reviews }) {
  return (
    <>
      {body.reviewOf && <p>This mission is a review of <span className="mono">{body.reviewOf}</span>. Its verdict is shown there.</p>}
      <h3>Reviews ({body.reviews.length})</h3>
      {body.reviews.length === 0 ? <p className="fine-print">No review of this mission.</p>
        : <ol className="prov-list" reversed>{body.reviews.map((r) => <ReviewItem key={r.id} r={r} />)}</ol>}
    </>
  );
}

export function TaskReviews({ taskId, refreshKey }: { taskId: string; refreshKey: string }) {
  const [body, setBody] = useState<Reviews | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.taskReviews(taskId).then((b) => {
      if (!live) return;
      const why = reviewsProblem(b, taskId);
      setBody(why ? null : b);
      setProblem(why ? `The plane's reviews are not the API 2.48 shape, so none are shown: ${why}` : null);
    }, (e: unknown) => {
      if (!live) return;
      setBody(null);
      setProblem(`Reviews unavailable in this read (${e instanceof ApiError ? `HTTP ${e.status}` : "no answer"}). A plane older than API 2.48 does not serve them.`);
    });
    return () => { live = false; };
  }, [taskId, refreshKey]);
  return (
    <section className="task-provenance" aria-label="Mission reviews">
      {problem ? <p role="status" className="error">{problem}</p> : body ? <ReviewsView body={body} /> : <p className="fine-print">Loading…</p>}
    </section>
  );
}
