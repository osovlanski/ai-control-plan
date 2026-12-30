/**
 * `aos task estimate`: the CLI side of qcq-01's `GET /api/tasks/:id/estimate`, qcq-02's
 * `GET /api/tasks/:id/estimates/recorded` (API 2.16) and qcq-06's `GET /api/tasks/:id/estimate/breakdown`
 * (API 2.30). Read-only and ADVISORY.
 *
 * The plane computes the estimate, the recommendation and their evidence; this file only prints
 * what it is served and never recomputes a range, a confidence or a window. API spend, the
 * API-equivalent of subscription tokens and the subscription quota are printed on separate,
 * labelled lines so none of them reads as another: API-equivalent dollars are never spend.
 */
import type { EstimateRange, ModelReadout, OverheadPart, ParentEstimate, RunEstimate, ScheduleRecommendation } from "@agent-plane/core";
import type { RecordedEstimate, TaskEstimate, TaskRecordedEstimates } from "../../api/src/modules/run-estimate.js";
import { PlaneError } from "./client.js";
import { modelLines } from "./model-readout.js";

const ACTIONS = new Set(["run-now", "run-in-window", "wait-for-approval", "wait-for-quota-reset"]);

/** A shape check, not a contract validator: a plane older than API 2.15, or another body, is refused. */
export function checkEstimate(body: unknown, taskId: string): TaskEstimate {
  const fail = (why: string): never => { throw new PlaneError(`The plane's estimate for ${taskId} is not the run-estimate v1 shape, so nothing is shown: ${why}`); };
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("not an object");
  const e = body as Partial<TaskEstimate>;
  if (e.taskId !== taskId) fail(`taskId is ${JSON.stringify(e.taskId)}`);
  if (e.advisory !== true) fail("advisory is not true");
  if (typeof e.estimate !== "object" || e.estimate === null || typeof e.estimate.estimatorVersion !== "string") fail("estimate is missing");
  if (typeof e.recommendation !== "object" || e.recommendation === null || !ACTIONS.has(e.recommendation.action)) fail("recommendation is missing");
  if (typeof e.estimate!.spend !== "object" || e.estimate!.spend === null) fail("spend is missing");
  return body as TaskEstimate;
}

export function checkRecorded(body: unknown, taskId: string): TaskRecordedEstimates {
  const fail = (why: string): never => { throw new PlaneError(`The plane's recorded estimates for ${taskId} are not the API 2.16 shape, so nothing is shown: ${why}`); };
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("not an object");
  const r = body as Partial<TaskRecordedEstimates>;
  if (r.taskId !== taskId) fail(`taskId is ${JSON.stringify(r.taskId)}`);
  if (!Array.isArray(r.records)) fail("records is not a list");
  return body as TaskRecordedEstimates;
}

const or = (v: string | number | null | undefined, none = "-") => (v === null || v === undefined || v === "" ? none : String(v));
const minutes = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)} min`);
const count = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));
const usd = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;
/** A served range as "low / typical / high", or the plane's own "unknown" when it served none. */
const range = (r: EstimateRange | null, f: (n: number) => string) => (r ? `${f(r.low)} / ${f(r.typical)} / ${f(r.high)}` : "unknown");

/** The spend block: three separately labelled lines, each "n/a" when the billing kind has none. */
export function spendLines(spend: RunEstimate["spend"]): string[] {
  const q = spend.subscriptionQuota;
  return [
    `  billing:            ${spend.billing} (${spend.billingBasis})`,
    `  API spend:          ${spend.billing === "api" ? range(spend.apiUsd, usd) : "n/a (not API-billed)"}`,
    `  API-equivalent:     ${spend.billing === "subscription" ? `${range(spend.apiEquivalentUsd, usd)} (what the tokens would cost on the API; not spend)` : "n/a (not subscription-billed)"}`,
    `  subscription quota: ${q ? `${or(q.bucket, "bucket")} at ${q.usedPercent}% (observed ${q.observedAt}${q.resetsAt ? `, resets ${q.resetsAt}` : ""}); per-run share ${q.perRunShare}` : "no fresh observation"}`,
  ];
}

function recommendationLines(r: ScheduleRecommendation): string[] {
  const lines = [
    `Recommendation (advisory): ${r.action}${r.startAt ? ` at ${r.startAt}` : ""} · speed weight ${r.speedWeight}`,
  ];
  if (r.window) lines.push(`  window: ${r.window.kind} ${r.window.localStart} to ${r.window.localEnd}`);
  if (r.expectedCompletion) lines.push(`  expected completion: ${r.expectedCompletion.low} / ${r.expectedCompletion.typical} / ${r.expectedCompletion.high}`);
  if (r.deadline) lines.push(`  deadline ${r.deadline}: ${r.meetsDeadline === null ? "fit unknown" : r.meetsDeadline ? "met" : "MISSED"}`);
  for (const reason of r.reasons) lines.push(`  - ${reason}`);
  lines.push(`  unchanged: ${r.unchanged.join(", ")}`);
  return lines;
}

function approvalText(a: RunEstimate["approvalWait"]): string {
  const share = a.historicalShare === null ? "" : Math.round(a.historicalShare * 100) === 0
    ? "; no comparable run waited"
    : `; ${Math.round(a.historicalShare * 100)}% of comparable runs waited, ${range(a.historicalMs, minutes)}`;
  return `${a.pending} pending${a.required ? ", one required before start" : ""}${share}`;
}

function legacyEstimateModel(s: RunEstimate["subject"]): ModelReadout {
  const shadow = /^assistant default \(K13 shadow suggests (.+); not applied\)$/.exec(s.modelSource);
  const source = s.modelSource === "task override (requested selector)" ? "task-override"
    : s.modelSource === "routing (K13 applied)" ? "k13-applied"
    : s.modelSource === "routing (clear task)" ? "task-clear"
    : s.modelSource === "routing (small, low-risk task)" ? "task-size"
    : s.modelSource === "routing (cost estimate)" ? "cost-routing"
    : s.modelSource === "routing (account catalog)" ? "account-catalog"
    : s.modelSource === "assistant default" || shadow ? "default" : "unrecorded";
  return { selector: s.model, source, shadowSuggestion: shadow?.[1] };
}

function estimateLines(e: RunEstimate, selection?: ModelReadout): string[] {
  const s = e.subject;
  return [
    `Runtime: ${or(s.assistantId, "no eligible assistant")} · provider ${or(s.provider)}`,
    ...modelLines(selection ?? (s.assistantId ? legacyEstimateModel(s) : undefined)),
    `Effort: ${or(s.effort, "unknown")} (${s.effortSource}) · task kind ${or(s.taskKind)}`,
    `Confidence: ${e.confidence} · cohort ${e.evidence.cohort}, ${e.evidence.sampleSize} run(s) · ${e.estimatorVersion} as of ${e.asOf}`,
    "Ranges are low / typical / high (p25 / p50 / p75):",
    `  duration:           ${range(e.durationMs.range, minutes)} (${e.durationMs.confidence})`,
    `  tokens in:          ${range(e.tokens.input, count)}`,
    `  tokens out:         ${range(e.tokens.output, count)} (${e.tokens.confidence}; ${e.tokens.runsWithUsage} with usage, ${e.tokens.runsMissingUsage} without)`,
    `  wait until start:   ${range(e.waitUntilStartMs.range, minutes)}${e.waitUntilStartMs.reasons.length ? ` (${e.waitUntilStartMs.reasons.join("; ")})` : ""}`,
    `  approval wait:      ${approvalText(e.approvalWait)}`,
    "Spend:",
    ...spendLines(e.spend),
    ...(e.evidence.missing.length ? ["Missing:", ...e.evidence.missing.map((m) => `  - ${m}`)] : []),
  ];
}

/** Text for `aos task estimate <id>`. Pure: the body is printed, never re-derived. */
export function estimateText(t: TaskEstimate): string {
  return [
    `Task ${t.taskId} · ADVISORY estimate${t.routing.whatIf ? " (what-if: assistant pinned by --assistant)" : ""} · routing ${or(t.routing.chosen, "none")} (${t.routing.ruleFired})`,
    `Hours: ${t.policy.timezone} · evenings ${t.policy.eveningsAllowed ? "allowed" : "not allowed"} · weekends ${t.policy.weekendsAllowed ? "allowed" : "not allowed"}`,
    "",
    ...estimateLines(t.estimate, t.routing.modelSelection),
    "",
    ...recommendationLines(t.recommendation),
  ].join("\n");
}

function recordedLines(r: RecordedEstimate, n: number): string[] {
  const e = r.estimate;
  const a = r.actual;
  return [
    `  ${n}. run ${r.runId} · ${r.assistantId} · recorded ${r.recordedAt} (${r.estimatorVersion}) · confidence ${e.confidence}, ${e.evidence.sampleSize} run(s)`,
    `     shown: duration ${range(e.durationMs.range, minutes)} · tokens in ${range(e.tokens.input, count)} · out ${range(e.tokens.output, count)} · ${r.recommendation.action}`,
    a
      ? `     actual: ${a.state} · duration ${minutes(a.durationMs)} · tokens ${a.tokens ? `in ${count(a.tokens.input)} · out ${count(a.tokens.output)}` : "not recorded"}${a.costUsd !== null ? ` · cost ${usd(a.costUsd)} (${a.costMethod})` : ""}`
      : "     actual: not ended yet",
  ];
}

/**
 * The short estimate the conversational shell shows beside a preview: duration, tokens, the spend
 * lines and the scheduling window, when available. Pure, like `estimateText`.
 */
export function estimateSummaryLines(t: TaskEstimate): string[] {
  const e = t.estimate;
  const r = t.recommendation;
  return [
    `Estimate (ADVISORY, low / typical / high): ${e.subject.assistantId ?? "no eligible assistant"} · confidence ${e.confidence} · ${e.evidence.sampleSize} comparable run(s)`,
    `  duration:           ${range(e.durationMs.range, minutes)}`,
    `  tokens in / out:    ${range(e.tokens.input, count)} · ${range(e.tokens.output, count)}`,
    ...spendLines(e.spend),
    r.action === "run-in-window"
      ? `  optional scheduled window${r.startAt ? ` opens at ${r.startAt}` : " available"}. Confirm to request an immediate start.`
      : `  recommendation:     ${r.action}${r.startAt ? ` at ${r.startAt}` : ""}`,
  ];
}

/** Text for `aos task estimate <id> --recorded`: what was shown at each start, beside what happened. */
export function recordedText(t: TaskRecordedEstimates): string {
  if (t.records.length === 0) return `Task ${t.taskId}: no estimate recorded (no run has started since the plane began recording, API 2.16).`;
  return [`Task ${t.taskId} · estimates recorded at start (${t.records.length}), ADVISORY:`, ...t.records.flatMap((r, i) => recordedLines(r, i + 1))].join("\n");
}

/** A shape check, not a contract validator: a plane older than API 2.30, or another body, is refused. */
export function checkBreakdown(body: unknown, taskId: string): ParentEstimate {
  const fail = (why: string): never => { throw new PlaneError(`The plane's estimate breakdown for ${taskId} is not the parent-estimate/1 shape, so nothing is shown: ${why}`); };
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("not an object");
  const b = body as Partial<ParentEstimate>;
  if (b.parentTaskId !== taskId) fail(`parentTaskId is ${JSON.stringify(b.parentTaskId)}`);
  if (b.advisory !== true) fail("advisory is not true");
  if (b.estimatorVersion !== "parent-estimate/1") fail(`estimatorVersion is ${JSON.stringify(b.estimatorVersion)}`);
  if (!Array.isArray(b.children)) fail("children is not a list");
  if (typeof b.overhead !== "object" || b.overhead === null || typeof b.totals !== "object" || b.totals === null) fail("overhead or totals is missing");
  if (!Array.isArray(b.warnings)) fail("warnings is not a list");
  return body as ParentEstimate;
}

function overheadLine(kind: string, p: OverheadPart): string {
  const label = `  ${`${kind}:`.padEnd(14)}`;
  if (p.status === "not-applicable") return `${label}not applicable (${p.missing.join("; ") || p.method})`;
  if (p.status === "no-evidence") return `${label}no evidence (${p.missing.join("; ") || "nothing recorded"})`;
  const extra = p.expectedCount ? ` · ${p.expectedCount.mean.toFixed(2)} extra run(s) per task${p.expectedCount.share === null ? "" : `, ${Math.round(p.expectedCount.share * 100)}% of tasks had one`}` : "";
  return `${label}${p.confidence} · duration ${range(p.durationMs, minutes)} · tokens in ${range(p.tokens.input, count)} · out ${range(p.tokens.output, count)} · ${p.sampleSize} sample(s)${extra}`;
}

/**
 * Text for `aos task estimate <id> --breakdown` (qcq-06, API 2.30). Pure: the body is printed, never
 * re-derived. A total the plane served as null prints as "unknown" with its reasons beneath.
 */
export function breakdownText(b: ParentEstimate): string {
  const t = b.totals;
  const lines = [
    `Task ${b.parentTaskId} · ADVISORY parent estimate · ${b.estimatorVersion} as of ${b.asOf} · ${b.children.length} subtask(s)`,
    "Ranges are low / typical / high. Sums add the quartiles (p25, p50, p75 each); they are not quartiles of the sum.",
    "Totals:",
    `  duration, serial:        ${range(t.durationMs.serial, minutes)} (upper bound: children one after another)`,
    `  duration, critical path: ${t.durationMs.order === "dependency-waits" ? range(t.durationMs.criticalPath, minutes) : "n/a (no dependency waits declared)"}`,
    `  tokens in:               ${range(t.tokens.input, count)}`,
    `  tokens out:              ${range(t.tokens.output, count)}`,
    `  API spend:               ${range(t.spend.apiUsd, usd)}`,
    `  API-equivalent:          ${range(t.spend.apiEquivalentUsd, usd)} (what the tokens would cost on the API; not spend)`,
    `  confidence:              ${t.confidence}`,
  ];
  if (b.children.length) {
    lines.push("Subtasks:");
    b.children.forEach((c, i) => {
      const e = c.estimate;
      lines.push(`  ${i + 1}. ${c.taskId} · ${c.state} · ${e ? `confidence ${e.confidence} · duration ${range(e.durationMs.range, minutes)} · tokens in ${range(e.tokens.input, count)} · out ${range(e.tokens.output, count)}` : "no run estimate"}`);
      if (c.actual) {
        const a = c.actual;
        lines.push(`     actual: duration ${a.durationMs === null ? "not recorded" : minutes(a.durationMs)} · tokens ${a.tokens ? `in ${count(a.tokens.input)} · out ${count(a.tokens.output)}` : "not recorded"}${a.costUsd !== null ? ` · cost ${usd(a.costUsd)} (${a.costMethod})` : ""}`);
      }
    });
  }
  lines.push("Overhead beyond the subtasks' own runs (measured from ended comparable tasks):");
  for (const kind of ["planning", "handoff", "retry", "verification"] as const) lines.push(overheadLine(kind, b.overhead[kind]));
  if (t.missing.length) lines.push("Not totalled, because:", ...t.missing.map((m) => `  - ${m}`));
  if (b.warnings.length) lines.push("Warnings:", ...b.warnings.map((w) => `  - ${w}`));
  lines.push("Advisory: nothing here starts, defers or refuses any task.");
  return lines.join("\n");
}
