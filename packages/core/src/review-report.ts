/**
 * review-report/1 (API 2.48): what a reviewing model must answer about one commit, and the verdict
 * the plane computes from it. The reviewer reports findings; it never decides. Its text is untrusted
 * input: it cannot approve, change scope or grant a permission, and its score is a trend only.
 *
 * Pure: no clock, environment or I/O. Missing evidence is never a pass.
 */
import { redactText } from "./redaction.js";
import type { TaskState } from "./state-machine.js";

export const REVIEW_REPORT_VERSION = "review-report/1";
export const REVIEW_REPORT_FENCE = "review-report";

/** Past a list limit a report is refused, not cut: a dropped finding could be the blocking one. */
export const REVIEW_REPORT_LIMITS = {
  blockChars: 256_000, findings: 100, coverage: 200, limitations: 50, criteria: 20, criterionChars: 500, textChars: 2_000, pathChars: 500,
} as const;

export type ReviewSeverity = "blocking" | "major" | "minor";
export type ReviewEvidence = "reproduced" | "reasoned";
export type ReviewCriterionStatus = "met" | "not_met" | "not_checked";

export interface ReviewCriterion { id: string; text: string }

export interface ReviewFinding {
  id: string;
  severity: ReviewSeverity;
  file: string | null;
  line: number | null;
  claim: string;
  /** What goes wrong, for whom, when. A finding without one is an opinion, so it is required. */
  failureScenario: string;
  evidence: ReviewEvidence;
}

export interface ReviewReport {
  schema: typeof REVIEW_REPORT_VERSION;
  summary: string;
  findings: ReviewFinding[];
  criteria: Array<{ id: string; status: ReviewCriterionStatus; note: string }>;
  /** What was actually looked at. Required and non-empty: silence is not coverage. */
  coverage: string[];
  /** What was not checked, and why. Required; may be empty. */
  limitations: string[];
  /** 0 to 10, or null. Shown as a trend; the verdict never reads it. */
  score: number | null;
}

export type ReviewReportResult = { ok: true; report: ReviewReport } | { ok: false; reason: string };

const SEVERITIES = new Set<unknown>(["blocking", "major", "minor"]);
const EVIDENCE = new Set<unknown>(["reproduced", "reasoned"]);
const STATUSES = new Set<unknown>(["met", "not_met", "not_checked"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FENCE = new RegExp("(?:^|\\n)[ \\t]*```" + REVIEW_REPORT_FENCE + "[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n[ \\t]*```[ \\t]*(?=\\r?\\n|$)", "g");

class Refused extends Error {}
const refuse = (why: string): never => { throw new Refused(why); };
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function text(v: unknown, field: string, max: number = REVIEW_REPORT_LIMITS.textChars): string {
  if (typeof v !== "string" || !v.trim()) return refuse(`${field} must be non-empty text`);
  const clean = redactText(v.trim());
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function list(v: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(v)) return refuse(`${field} must be a list`);
  if (v.length > max) return refuse(`${field} has ${v.length} entries (limit ${max})`);
  return v;
}

function finding(v: unknown, i: number, seen: Set<string>): ReviewFinding {
  const at = `findings[${i}]`;
  if (!isObject(v)) return refuse(`${at} must be an object`);
  if (typeof v.id !== "string" || !ID.test(v.id)) return refuse(`${at}.id must be a short identifier`);
  if (seen.has(v.id)) return refuse(`${at}.id ${v.id} is used twice`);
  seen.add(v.id);
  if (!SEVERITIES.has(v.severity)) return refuse(`${at}.severity must be blocking, major or minor`);
  if (!EVIDENCE.has(v.evidence)) return refuse(`${at}.evidence must be reproduced or reasoned`);
  const line = v.line ?? null;
  if (line !== null && (!Number.isSafeInteger(line) || (line as number) < 1)) return refuse(`${at}.line must be a positive integer or null`);
  return {
    id: v.id,
    severity: v.severity as ReviewSeverity,
    file: v.file === undefined || v.file === null ? null : text(v.file, `${at}.file`, REVIEW_REPORT_LIMITS.pathChars),
    line: line as number | null,
    claim: text(v.claim, `${at}.claim`),
    failureScenario: text(v.failureScenario, `${at}.failureScenario`),
    evidence: v.evidence as ReviewEvidence,
  };
}

/**
 * The report in the reviewer's final message. Exactly one block: with two, which one counts would be
 * a guess. `criteria` are the ones the reviewer was asked; an answer to any other is refused, and an
 * unanswered one is left for the verdict to report.
 */
export function parseReviewReport(message: string | null, criteria: readonly ReviewCriterion[]): ReviewReportResult {
  if (!message) return { ok: false, reason: "the reviewer sent no final message" };
  const blocks = [...message.matchAll(FENCE)].map((m) => m[1]!);
  if (blocks.length !== 1) return { ok: false, reason: blocks.length === 0 ? "no review-report block in the final message" : `${blocks.length} review-report blocks in the final message; exactly one is allowed` };
  if (blocks[0]!.length > REVIEW_REPORT_LIMITS.blockChars) return { ok: false, reason: "the review-report block is too large" };
  let raw: unknown;
  try { raw = JSON.parse(blocks[0]!); } catch { return { ok: false, reason: "the review-report block is not valid JSON" }; }
  try {
    if (!isObject(raw)) return refuse("the report must be an object");
    if (raw.schema !== REVIEW_REPORT_VERSION) return refuse(`schema must be ${REVIEW_REPORT_VERSION}`);
    const ids = new Set<string>();
    const findings = list(raw.findings, "findings", REVIEW_REPORT_LIMITS.findings).map((f, i) => finding(f, i, ids));
    const asked = new Set(criteria.map((c) => c.id));
    const answers = list(raw.criteria, "criteria", REVIEW_REPORT_LIMITS.criteria).map((v, i) => {
      if (!isObject(v) || typeof v.id !== "string" || !asked.has(v.id)) return refuse(`criteria[${i}] answers a criterion that was not asked`);
      if (!asked.delete(v.id)) return refuse(`criteria[${i}] is answered twice`);
      if (!STATUSES.has(v.status)) return refuse(`criteria[${i}].status must be met, not_met or not_checked`);
      return { id: v.id, status: v.status as ReviewCriterionStatus, note: v.note === undefined || v.note === null || v.note === "" ? "" : text(v.note, `criteria[${i}].note`) };
    });
    const coverage = list(raw.coverage, "coverage", REVIEW_REPORT_LIMITS.coverage).map((v, i) => text(v, `coverage[${i}]`));
    if (coverage.length === 0) return refuse("coverage is empty: the report must say what was looked at");
    const limitations = list(raw.limitations, "limitations", REVIEW_REPORT_LIMITS.limitations).map((v, i) => text(v, `limitations[${i}]`));
    const score = raw.score ?? null;
    if (score !== null && (typeof score !== "number" || !(score >= 0 && score <= 10))) return refuse("score must be a number from 0 to 10, or null");
    return { ok: true, report: { schema: REVIEW_REPORT_VERSION, summary: text(raw.summary, "summary"), findings, criteria: answers, coverage, limitations, score: score as number | null } };
  } catch (err) {
    if (err instanceof Refused) return { ok: false, reason: err.message };
    throw err;
  }
}

export type ReviewState = "running" | "completed" | "invalid" | "failed" | "cancelled";
/** `none`: the plane has no completed verification of the reviewed commit. */
export type ReviewChecks = "passed" | "failed" | "none";
export type ReviewVerdictStatus = "pending" | "pass" | "changes_requested" | "incomplete" | "invalid";
export interface ReviewVerdict {
  status: ReviewVerdictStatus;
  /** Every reason, in plain words. Empty only for `pass`. */
  reasons: string[];
}

/**
 * The plane's verdict on one review. `pass` needs all three: no blocking finding, every criterion
 * met, and the plane's own checks passed at the reviewed commit. The score is not an input.
 */
export function reviewVerdict(input: {
  state: ReviewState; reason: string | null; report: ReviewReport | null; criteria: readonly ReviewCriterion[]; checks: ReviewChecks;
}): ReviewVerdict {
  const { state, report } = input;
  if (state === "running") return { status: "pending", reasons: ["the review has not finished"] };
  if (state !== "completed" || !report) return { status: "invalid", reasons: [input.reason ?? `the review ended ${state} without a usable report`] };
  const answered = new Map(report.criteria.map((c) => [c.id, c.status]));
  const failing: string[] = [];
  const blocking = report.findings.filter((f) => f.severity === "blocking");
  if (blocking.length) failing.push(`blocking findings: ${blocking.map((f) => f.id).join(", ")}`);
  const notMet = input.criteria.filter((c) => answered.get(c.id) === "not_met").map((c) => c.id);
  if (notMet.length) failing.push(`criteria not met: ${notMet.join(", ")}`);
  if (input.checks === "failed") failing.push("the plane's checks failed at the reviewed commit");
  const missing: string[] = [];
  const open = input.criteria.filter((c) => (answered.get(c.id) ?? "not_checked") === "not_checked").map((c) => c.id);
  if (open.length) missing.push(`criteria not checked: ${open.join(", ")}`);
  if (input.checks === "none") missing.push("the plane has no completed checks at the reviewed commit");
  if (failing.length) return { status: "changes_requested", reasons: [...failing, ...missing] };
  return missing.length ? { status: "incomplete", reasons: missing } : { status: "pass", reasons: [] };
}

/** API 2.52: reviews one approval may start. Our own reviews that did not pass by the third rarely passed later. */
export const REVIEW_LOOP_MAX_ROUNDS = 3;
/**
 * `max_rounds`: every review it may start ran and none passed. `no_progress`: a fix left as many blocking
 * findings as before. `budget`: its token limit. `incomplete` and `review_unusable`: a review that says neither
 * pass nor what to fix. `work_failed`: the task or a fix did not complete. `refused`: the plane would not start
 * the next step. `person`: someone stopped it.
 */
export type ReviewLoopStop = "max_rounds" | "no_progress" | "budget" | "incomplete" | "review_unusable" | "work_failed" | "refused" | "person";

/** API 2.52: review, fix and review again, on one approval, until the plane's verdict is a pass or a limit is met. */
export interface ReviewLoop {
  id: string;
  /** Where the chain of reviews and fixes began. */
  taskId: string;
  /** Where the work stands now: the last fix, or `taskId`. */
  tipTaskId: string;
  state: "running" | "passed" | "stopped";
  reason: ReviewLoopStop | null;
  /** More about why it stopped, or what a running loop is waiting for. */
  detail: string | null;
  /** Reviews this loop started. */
  rounds: number;
  maxRounds: number;
  /** What its reviews and fixes used, without cache reads, checked before each start. Null when a run did not report it. */
  tokens: { used: number | null; limit: number | null };
  createdAt: string;
  completedAt: string | null;
}

/** One wording of `ReviewLoopStop` for every client. */
export const REVIEW_LOOP_STOP_TEXT: Readonly<Record<ReviewLoopStop, string>> = {
  max_rounds: "every review it was allowed has run and none passed",
  no_progress: "a fix left as many blocking findings as before",
  budget: "its token limit is used up",
  incomplete: "a review could not confirm everything",
  review_unusable: "a review gave no usable report",
  work_failed: "the work did not complete",
  refused: "the next step could not start",
  person: "a person stopped it",
};

/** `GET /api/tasks/:id/reviews`. */
export interface TaskReview {
  id: string;
  targetTaskId: string;
  /** An ordinary task: its run, events and usage are read like any other task's. */
  reviewTaskId: string;
  baseSha: string;
  reviewedSha: string;
  round: number;
  state: ReviewState;
  reason: string | null;
  createdAt: string;
  completedAt: string | null;
  /** The assistants whose work was reviewed: everyone who ran on the target before the review began. */
  implementers: string[];
  /** What the plane asked for. The model and effort of the last run; null when it named none, or has not run. */
  requested: { assistantId: string; model: string | null; effort: string | null };
  /** What really ran. The model is provider evidence only; null when the provider did not report one. */
  observed: { assistantIds: string[]; model: string | null };
  /** True only when every model that reviewed is known to come from another vendor than every implementer. */
  independent: boolean;
  /** `stale`: the target has a later commit than the one reviewed. */
  freshness: "current" | "stale" | "unknown";
  /** The diff given to the reviewer was cut; the files themselves were readable. */
  diffTruncated: boolean;
  criteria: ReviewCriterion[];
  checks: ReviewChecks;
  report: ReviewReport | null;
  verdict: ReviewVerdict;
  /** API 2.49: the newest task asked to fix what this review found. Its work is reviewed on that task. */
  fix: { taskId: string; state: TaskState } | null;
  /** API 2.49: a fix can be asked for now. False when there is nothing to fix, one exists, or the review is stale. */
  canFix: boolean;
}
export interface TaskReviews {
  taskId: string;
  /** Set when this task is itself a review of another. */
  reviewOf: string | null;
  /** Newest first. */
  /** API 2.49: set when this task is itself a fix: the reviewed task and the round it answers. */
  fixOf: { taskId: string; round: number } | null;
  /** API 2.52: the newest review loop over this work. */
  loop: ReviewLoop | null;
  reviews: TaskReview[];
}

/** The reviewer's model as a person reads it: what the provider reported, else what the plane asked for, said as such. */
export function reviewModel(r: Pick<TaskReview, "requested" | "observed">): string {
  const effort = r.requested.effort ? `, ${r.requested.effort} effort` : "";
  if (r.observed.model) return `${r.observed.model}${effort}`;
  return r.requested.model ? `asked for ${r.requested.model}${effort}` : "model not reported";
}
