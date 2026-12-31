/**
 * qcq-03: the plane's ADVISORY run estimate and scheduling recommendation in task detail, and
 * (qcq-02) what was shown at each run's start beside what the run then recorded.
 *
 * qcq-06: for a task that has subtasks, the advisory parent estimate (`GET /api/tasks/:id/estimate/breakdown`).
 *
 * Read-only. Every figure is printed as served by `GET /api/tasks/:id/estimate`,
 * `GET /api/tasks/:id/estimates/recorded` and the breakdown; nothing here recomputes a range, a
 * confidence or a window. API spend, the API-equivalent of subscription tokens and the subscription quota are
 * three labelled rows: API-equivalent dollars are never spend.
 */
import { useEffect, useState } from "react";
import type { EstimateRange, RunEstimate } from "@agent-plane/core";
import type { OverheadPart } from "@agent-plane/core";
import { HowRows } from "./shell/HowItGotHere.js";
import type { HowRow } from "./shell/how-facts.js";
import { api, type EstimateBreakdown, type RecordedEstimates, type TaskEstimate as Estimate } from "./api.js";

const minutes = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)} min`);
const count = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));
const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;
const range = (r: EstimateRange | null, f: (n: number) => string) => (r ? `${f(r.low)} / ${f(r.typical)} / ${f(r.high)}` : "unknown");
const actionLabels: Record<string, string> = {
  "run-now": "Run now",
  "run-in-window": "Run in a later window",
  "wait-for-approval": "Wait for approval",
  "wait-for-quota-reset": "Wait for the quota reset",
};

/** Pure: pending approvals, and how often comparable runs waited (with how long, only when some did). */
export function approvalText(a: RunEstimate["approvalWait"]): string {
  const parts = [`${a.pending} pending`];
  if (a.required) parts.push("one required before start");
  if (a.historicalShare !== null) {
    const pct = Math.round(a.historicalShare * 100);
    parts.push(pct === 0 ? "no comparable run waited" : `${pct}% of comparable runs waited ${range(a.historicalMs, minutes)}`);
  }
  return parts.join(" · ");
}

/** Pure: the three spend rows, labelled apart. Exported for the unit test. */
export function spendRows(spend: RunEstimate["spend"]): Array<[string, string]> {
  const q = spend.subscriptionQuota;
  return [
    ["Billing", `${spend.billing} (${spend.billingBasis})`],
    ["API spend", spend.billing === "api" ? range(spend.apiUsd, usd) : "n/a (not API-billed)"],
    ["API-equivalent (not spend)", spend.billing === "subscription" ? range(spend.apiEquivalentUsd, usd) : "n/a (not subscription-billed)"],
    ["Subscription quota", q ? `${q.bucket ?? "bucket"} at ${q.usedPercent}%${q.resetsAt ? `, resets ${new Date(q.resetsAt).toLocaleString()}` : ""}; per-run share ${q.perRunShare}` : "no fresh observation"],
  ];
}

/** Pure: the totals of a parent estimate. A total the plane served as null reads "unknown", never zero. */
export function breakdownTotalsRows(b: EstimateBreakdown): Array<[string, string]> {
  const t = b.totals;
  return [
    ["Duration, serial (upper bound)", range(t.durationMs.serial, minutes)],
    ["Duration, critical path", t.durationMs.order === "dependency-waits" ? range(t.durationMs.criticalPath, minutes) : "n/a (no dependency waits declared)"],
    ["Tokens in", range(t.tokens.input, count)],
    ["Tokens out", range(t.tokens.output, count)],
    ["API spend", range(t.spend.apiUsd, usd)],
    ["API-equivalent (not spend)", range(t.spend.apiEquivalentUsd, usd)],
    ["Confidence", t.confidence],
  ];
}

/** Pure: one overhead part as one row. */
export function overheadRow(kind: string, p: OverheadPart): [string, string] {
  if (p.status === "not-applicable") return [kind, `not applicable (${p.missing.join("; ") || p.method})`];
  if (p.status === "no-evidence") return [kind, `no evidence (${p.missing.join("; ") || "nothing recorded"})`];
  const extra = p.expectedCount ? ` · ${p.expectedCount.mean.toFixed(2)} extra run(s) per task${p.expectedCount.share === null ? "" : `, ${Math.round(p.expectedCount.share * 100)}% of tasks had one`}` : "";
  return [kind, `${p.confidence} · duration ${range(p.durationMs, minutes)} · tokens in ${range(p.tokens.input, count)} / out ${range(p.tokens.output, count)} · ${p.sampleSize} sample(s)${extra}`];
}

function Rows({ rows, label }: { rows: Array<[string, string]>; label: string }) {
  return (
    <dl className="identity-grid" aria-label={label}>
      {rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
    </dl>
  );
}

/** Pure: the estimate in three plain lines. What has no evidence says so, and is never a zero. */
export function plainEstimate({ estimate: est, recommendation: rec }: Estimate): Array<HowRow> {
  const time = est.durationMs.range, { input, output } = est.tokens, { sampleSize } = est.evidence;
  const wait = rec.action === "run-now" ? "" : actionLabels[rec.action] ?? rec.action;
  return [
    { id: "time", name: "Time", big: time ? `About ${minutes(time.typical)}` : "Time not known", sub: time ? `Between ${minutes(time.low)} and ${minutes(time.high)}` : "No earlier run to tell from" },
    { id: "used", name: "Used", big: input || output ? `About ${count((input?.typical ?? 0) + (output?.typical ?? 0))} tokens` : "Tokens not known",
      sub: sampleSize ? `From ${sampleSize} earlier ${sampleSize === 1 ? "run" : "runs"}${est.confidence === "unknown" ? "" : `, ${est.confidence} confidence`}` : "" },
    ...(wait ? [{ id: "left" as const, name: "When", big: wait, sub: rec.startAt ? `From ${new Date(rec.startAt).toLocaleString()}` : "", tone: "wait" as const }] : []),
  ];
}

function CurrentEstimate({ e }: { e: Estimate }) {
  const { estimate: est, recommendation: rec } = e;
  const s = est.subject;
  return (
    <section aria-label="Run estimate">
      <h3>Estimate for the next run <span className="fine-print">(advisory, as of <time dateTime={est.asOf}>{new Date(est.asOf).toLocaleTimeString()}</time>)</span></h3>
      <p className="fine-print">
        {est.estimatorVersion} · confidence <strong>{est.confidence}</strong> · cohort {est.evidence.cohort}, {est.evidence.sampleSize} run(s)
        {" · "}hours {e.policy.timezone}
      </p>
      <Rows label="Estimate subject" rows={[
        ["Runtime", `${s.assistantId ?? "no eligible assistant"}${s.provider ? ` (${s.provider})` : ""}`],
        ["Model", `${s.model ?? "assistant default"} · ${s.modelSource}`],
        ["Effort", `${s.effort ?? "unknown"} · ${s.effortSource}`],
      ]} />
      <div className="section-label">Ranges: low / typical / high</div>
      <Rows label="Estimate ranges" rows={[
        ["Duration", range(est.durationMs.range, minutes)],
        ["Tokens in", range(est.tokens.input, count)],
        ["Tokens out", range(est.tokens.output, count)],
        ["Wait until start", range(est.waitUntilStartMs.range, minutes)],
        ["Approval wait", approvalText(est.approvalWait)],
      ]} />
      <div className="section-label">Spend</div>
      <Rows label="Estimate spend" rows={spendRows(est.spend)} />
      <section aria-label="Scheduling recommendation">
        <h3>Recommendation: {actionLabels[rec.action] ?? rec.action}</h3>
        <p className="fine-print">
          {rec.startAt ? <>Start <time dateTime={rec.startAt}>{new Date(rec.startAt).toLocaleString()}</time> · </> : null}
          speed weight {rec.speedWeight}
          {rec.window ? ` · ${rec.window.kind} window ${rec.window.localStart} to ${rec.window.localEnd}` : ""}
        </p>
        <ul className="fine-print">{rec.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
        <p className="fine-print">Advisory: this changes none of {rec.unchanged.join(", ")}.</p>
      </section>
      {est.evidence.missing.length > 0 && (
        <details>
          <summary>Missing evidence ({est.evidence.missing.length})</summary>
          <ul className="fine-print">{est.evidence.missing.map((m) => <li key={m}>{m}</li>)}</ul>
        </details>
      )}
    </section>
  );
}

function Breakdown({ b }: { b: EstimateBreakdown }) {
  return (
    <section aria-label="Subtask estimate">
      <h3>Subtasks <span className="fine-print">(advisory parent estimate, {b.children.length} subtask(s), as of <time dateTime={b.asOf}>{new Date(b.asOf).toLocaleTimeString()}</time>)</span></h3>
      <p className="fine-print">
        {b.estimatorVersion}. Ranges are low / typical / high. Sums add the quartiles (p25, p50, p75 each); they are not quartiles of the sum.
      </p>
      <Rows label="Parent estimate totals" rows={breakdownTotalsRows(b)} />
      {b.totals.missing.length > 0 && (
        <details>
          <summary>Not totalled, because ({b.totals.missing.length})</summary>
          <ul className="fine-print">{b.totals.missing.map((m) => <li key={m}>{m}</li>)}</ul>
        </details>
      )}
      <div style={{ overflowX: "auto" }} role="group" aria-label="Subtask table">
      <table className="fine-print">
        <thead><tr><th>Subtask</th><th>State</th><th>Duration</th><th>Tokens in / out (typical)</th><th>Actual</th></tr></thead>
        <tbody>
          {b.children.map((c) => (
            <tr key={c.taskId}>
              <td><span className="mono">{c.taskId}</span>{c.estimate ? ` · ${c.estimate.confidence}` : " · no run estimate"}</td>
              <td>{c.state}</td>
              <td>{range(c.estimate?.durationMs.range ?? null, minutes)}</td>
              <td>{c.estimate?.tokens.input ? count(c.estimate.tokens.input.typical) : "unknown"} / {c.estimate?.tokens.output ? count(c.estimate.tokens.output.typical) : "unknown"}</td>
              <td>{c.actual ? `${c.actual.durationMs === null ? "duration not recorded" : minutes(c.actual.durationMs)}${c.actual.tokens ? ` · ${count(c.actual.tokens.input)} / ${count(c.actual.tokens.output)}` : ""}` : "-"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <div className="section-label">Overhead beyond the subtasks' own runs</div>
      <Rows label="Parent estimate overhead" rows={(["planning", "handoff", "retry", "verification"] as const).map((k) => overheadRow(k, b.overhead[k]))} />
      {b.warnings.length > 0 && <ul className="fine-print">{b.warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
      <p className="fine-print">Advisory: nothing here starts, defers or refuses any task.</p>
    </section>
  );
}

function Recorded({ r }: { r: RecordedEstimates }) {
  return (
    <section aria-label="Recorded estimates">
      <h3>Shown at start, and what happened</h3>
      {r.records.length === 0 ? <p className="fine-print">No estimate recorded for this task's runs.</p> : (
        <div style={{ overflowX: "auto" }}><table className="fine-print">
          <thead><tr><th>Run</th><th>Shown duration</th><th>Actual</th><th>Shown tokens in / out (typical)</th><th>Actual tokens</th></tr></thead>
          <tbody>
            {r.records.map((x) => (
              <tr key={x.runId}>
                <td><span className="mono">{x.runId}</span> · {x.assistantId} · {x.estimate.confidence}</td>
                <td>{range(x.estimate.durationMs.range, minutes)}</td>
                <td>{x.actual ? `${minutes(x.actual.durationMs)} · ${x.actual.state}` : "not ended"}</td>
                <td>{x.estimate.tokens.input ? count(x.estimate.tokens.input.typical) : "unknown"} / {x.estimate.tokens.output ? count(x.estimate.tokens.output.typical) : "unknown"}</td>
                <td>{x.actual?.tokens ? `${count(x.actual.tokens.input)} / ${count(x.actual.tokens.output)}` : x.actual ? "not recorded" : "-"}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </section>
  );
}

export function TaskEstimate({ taskId, refreshKey }: { taskId: string; refreshKey: string }) {
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [recorded, setRecorded] = useState<RecordedEstimates | null>(null);
  const [breakdown, setBreakdown] = useState<EstimateBreakdown | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void Promise.allSettled([api.estimate(taskId), api.recordedEstimates(taskId), api.estimateBreakdown(taskId)]).then(([e, r, b]) => {
      if (!live) return;
      setEstimate(e.status === "fulfilled" ? e.value : null);
      setRecorded(r.status === "fulfilled" ? r.value : null);
      setBreakdown(b.status === "fulfilled" ? b.value : null);
      setErrors([e.status === "rejected" ? "Estimate" : "", r.status === "rejected" ? "Recorded estimates" : "", b.status === "rejected" ? "Subtask estimate" : ""].filter(Boolean));
    });
    return () => { live = false; };
  }, [taskId, refreshKey]);
  return (
    <section className="task-estimate" aria-label="Task estimate">
      {errors.length > 0 && <p role="status" className="error">{errors.join(" and ")} unavailable in this read.</p>}
      {estimate && <HowRows rows={plainEstimate(estimate)} />}
      {(estimate || breakdown?.children.length || recorded) && <details className="task-fold"><summary>The full estimate</summary><div className="task-fold-body">
        {estimate && <CurrentEstimate e={estimate} />}
        {breakdown && breakdown.children.length > 0 && <Breakdown b={breakdown} />}
        {recorded && <Recorded r={recorded} />}
      </div></details>}
    </section>
  );
}
