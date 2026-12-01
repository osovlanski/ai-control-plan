/**
 * tlm-02a: cross-record task provenance, read-only.
 *
 * A task's history is spread over records that each name only their neighbours: `runs`,
 * `execution_requests` (Harness only), `dispatches` (scheduler only), `routing_decisions`,
 * `checkpoints`, `handoffs` (every path) and `handoff_envelopes` (Harness only). The existing
 * reads serve each record alone. This read makes the joins between them once, on the plane, so
 * no client recomputes them, and says for every join where it came from:
 *
 * - `execution_request`, `dispatch`, `handoff_record`, `handoff_envelope`, `checkpoint`: the join
 *   is a stored foreign key.
 * - `inferred`: no stored key exists (the legacy path never stamps one), so the join follows a
 *   fixed, stated rule. A client may show it, but must label it as inferred.
 * - `unrecorded`: neither a key nor the rule finds one. An honest unknown, never back-filled.
 *
 * API 2.25 (G3/G6) adds evidence edges, each optional to a client of 2.12 and each null when no
 * record holds it: per run, the verification of that session with the revision it tested, the
 * execution attempt that owned it and the tokens its `usage.updated` events reported under the
 * manifest's accounting mode (with the cache-read share); per
 * task, the Autopilot acceptance runs and publication of its attempt, and the task's token totals.
 * Every edge is a stored key (`verification_runs.session_id`, `execution_attempts.session_id`,
 * `events.run_id`, `acceptance_runs.attempt_id`, `autopilot_publications.attempt_id`); none is inferred.
 *
 * Nothing here writes, and every earlier response keeps its shape.
 */
import type { Db } from "../db/index.js";
import { sessionVerification, type StaleReason } from "./task-outcome.js";

export type JoinSource =
  | "execution_request"
  | "dispatch"
  | "handoff_record"
  | "handoff_envelope"
  | "checkpoint"
  | "inferred"
  | "unrecorded";

/** The stated rules an `inferred` join follows. */
export const INFERENCE_RULES = {
  routingDecision:
    "latest routing decision for the task that chose the run's assistant, made at or before the run started, and not already bound to another run",
  predecessor: "the run of the task that started most recently before this one",
} as const;

export interface RoutingDecisionRef {
  id: number | null;
  source: JoinSource;
  chosenAssistantId: string | null;
  at: string | null;
}

export interface RunLaunch {
  /** `scheduler`: a dispatch started it. `handoff`: it closes a handoff record. `parallel`: one compare/race candidate. `operator`: a direct start. */
  kind: "scheduler" | "handoff" | "parallel" | "operator";
  dispatch: { id: string; origin: string; phase: string; generation: number } | null;
  handoffTrigger: string | null;
}

export interface Continuation {
  runId: string | null;
  assistantId: string | null;
  source: JoinSource;
  checkpointId: string | null;
  handoffId: string | null;
  envelopeId: string | null;
}

export interface RunProvenance {
  runId: string;
  assistantId: string;
  executionPath: "harness" | "legacy";
  executionRequestId: string | null;
  attempt: number | null;
  startedAt: string;
  endedAt: string | null;
  settlementOwner: string | null;
  compositionRevisionId: string | null;
  promptSource: "fresh" | "handoff" | "resume" | null;
  launch: RunLaunch;
  routingDecision: RoutingDecisionRef;
  /** The run this one continues, or null for a fresh start. */
  continuedFrom: Continuation | null;
  /** API 2.25: the session's verification (newest plan revision); null when it has none. */
  verification: RunVerification | null;
  /** API 2.25: the execution attempt whose session this run is; null when none names it. */
  executionAttempt: RunExecutionAttempt | null;
  /** API 2.25: the tokens the run's usage reports gave; null when it reported none. */
  usage: RunUsage | null;
}

export interface RunVerification {
  verificationRunId: string;
  state: "ready" | "claimed" | "completed" | "interrupted";
  /** The stored verdict; null until completed. */
  passed: boolean | null;
  /** The commit of the session's pre-verification checkpoint; null when none was stored. */
  testedSha: string | null;
  freshness: "current" | "stale" | "unknown";
  staleReasons: StaleReason[];
}

export interface RunExecutionAttempt {
  attemptId: string;
  kind: string;
  state: string;
  /** How the plane knows the process ended; null while it has not. */
  exitProof: string | null;
}

/**
 * Tokens as the adapter reported them, never estimated. `inputTokens` excludes cache reads on
 * every adapter (Claude: uncached plus cache creation; Codex: input minus cached), so the prompt
 * was `inputTokens + cacheReadTokens`. A field the adapter did not report is null, never 0.
 */
export interface RunUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  /** cacheReadTokens / (inputTokens + cacheReadTokens); null when either is unreported or both are 0. */
  cacheReadShare: number | null;
}

export interface UsageTotals extends RunUsage {
  /** Runs with a usage report; the totals sum only these. */
  runsReporting: number;
  runsTotal: number;
}

export interface AutopilotEvidence {
  attemptId: string;
  /** Every acceptance run of the attempt, oldest first (rows are never reset). */
  acceptance: Array<{ acceptanceRunId: string; runNo: number; sha: string | null; state: string; reason: string | null; endedAt: string | null }>;
  /** The attempt's publication; null until one is recorded. */
  publication: { publicationId: string; state: string; verifiedSha: string; head: string; prNumber: number | null; prUrl: string | null } | null;
}

export interface HandoffProvenance {
  /** `handoffs.id`, or the envelope id for a Harness envelope no handoff record names. */
  id: string;
  record: "handoff" | "envelope_only";
  trigger: string | null;
  at: string;
  checkpointId: string | null;
  from: { runId: string | null; assistantId: string | null; source: JoinSource };
  to: { runId: string | null; assistantId: string | null };
  /** False while the successor has not started (a parked or refused continuation). */
  closed: boolean;
  envelope: { id: string; state: string; claimedByRequestId: string | null } | null;
  successorRoutingDecisionId: number | null;
}

export interface TaskProvenance {
  taskId: string;
  owner:
    | { kind: "operator"; runAs: string | null }
    | { kind: "autopilot"; runAs: string | null; attemptId: string; itemId: string; attemptNo: number; state: string };
  mode: string;
  runs: RunProvenance[];
  handoffs: HandoffProvenance[];
  inferenceRules: typeof INFERENCE_RULES;
  /** API 2.25: the Autopilot records of the task's attempt; null for an operator task. */
  autopilot: AutopilotEvidence | null;
  /** API 2.25: the task's tokens summed over the runs that reported usage. */
  usage: UsageTotals;
}

interface RunRow {
  id: string; assistant_id: string; started_at: string; ended_at: string | null;
  execution_request_id: string | null; attempt: number | null; settlement_owner: string | null;
  composition_revision_id: string | null; dispatch_id: string | null; worktree_path: string | null;
  req_routing: string | null; req_prompt_source: string | null; req_prompt_source_ref: string | null;
  req_origin_envelope: string | null; req_attempt: number | null;
  d_origin: string | null; d_phase: string | null; d_generation: number | null;
  d_routing: number | null; d_checkpoint: string | null;
}
interface HandoffRow { id: string; from_run_id: string | null; to_run_id: string | null; checkpoint_id: string | null; trigger: string; at: string }
interface EnvelopeRow { id: string; checkpoint_id: string; state: string; claimed_by_request_id: string | null; source_session_id: string | null; created_at: string; from_assistant_id: string }
interface DecisionRow { id: number; chosen_assistant_id: string | null; at: string }
interface CheckpointRow { id: string; run_id: string | null; session_id: string | null }

const tableExists = (db: Db, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const share = (input: number | null, cacheRead: number | null): number | null =>
  input === null || cacheRead === null || input + cacheRead === 0 ? null : cacheRead / (input + cacheRead);

export type UsageAccounting = "delta" | "cumulative" | "none";

/**
 * A run's tokens from its `usage.updated` events (both execution paths keep them), under the
 * assistant manifest's accounting mode: `cumulative` takes the largest value per field, `delta`
 * sums, `none` counts nothing. Claude names cache reads `cacheReadInputTokens`, Codex
 * `cachedInputTokens`. A report without a field leaves it out; a run with no report is null.
 */
export function runUsage(payloads: ReadonlyArray<string | null>, mode: UsageAccounting): RunUsage | null {
  if (mode === "none") return null;
  const fields = { inputTokens: [] as number[], outputTokens: [] as number[], cacheReadTokens: [] as number[] };
  for (const raw of payloads) {
    let u: Record<string, unknown>;
    try {
      const v = raw ? (JSON.parse(raw) as unknown) : null;
      if (typeof v !== "object" || v === null || Array.isArray(v)) continue;
      u = v as Record<string, unknown>;
    } catch {
      continue;
    }
    const input = count(u.inputTokens), output = count(u.outputTokens), cacheRead = count(u.cacheReadInputTokens) ?? count(u.cachedInputTokens);
    if (input !== null) fields.inputTokens.push(input);
    if (output !== null) fields.outputTokens.push(output);
    if (cacheRead !== null) fields.cacheReadTokens.push(cacheRead);
  }
  const fold = (xs: number[]) => (xs.length === 0 ? null : mode === "cumulative" ? Math.max(...xs) : xs.reduce((n, x) => n + x, 0));
  const inputTokens = fold(fields.inputTokens), outputTokens = fold(fields.outputTokens), cacheReadTokens = fold(fields.cacheReadTokens);
  // No report carried any of the three (a Codex resumed thread without a baseline reports a thread total only).
  if (inputTokens === null && outputTokens === null && cacheReadTokens === null) return null;
  return { inputTokens, outputTokens, cacheReadTokens, cacheReadShare: share(inputTokens, cacheReadTokens) };
}

function usageTotals(runs: Array<RunUsage | null>): UsageTotals {
  const reporting = runs.filter((u): u is RunUsage => u !== null);
  const sum = (key: "inputTokens" | "outputTokens" | "cacheReadTokens") =>
    reporting.length === 0 || reporting.some((u) => u[key] === null) ? null : reporting.reduce((n, u) => n + u[key]!, 0);
  const inputTokens = sum("inputTokens");
  const cacheReadTokens = sum("cacheReadTokens");
  return {
    inputTokens, outputTokens: sum("outputTokens"), cacheReadTokens,
    cacheReadShare: share(inputTokens, cacheReadTokens), runsReporting: reporting.length, runsTotal: runs.length,
  };
}

export interface ProvenanceOptions {
  /** The assistant manifest's usage accounting mode; an unknown assistant counts as `none`. Default: every assistant `cumulative`. */
  accountingOf?: (assistantId: string) => UsageAccounting | undefined;
}

/** Undefined when the task does not exist. */
export function taskProvenance(db: Db, taskId: string, options: ProvenanceOptions = {}): TaskProvenance | undefined {
  const task = db.prepare("SELECT id, mode, run_as FROM tasks WHERE id = ?").get(taskId) as
    | { id: string; mode: string | null; run_as: string | null }
    | undefined;
  if (!task) return undefined;

  const runs = db.prepare(
    `SELECT r.id, r.assistant_id, r.started_at, r.ended_at, r.execution_request_id, r.attempt,
            r.settlement_owner, r.composition_revision_id, r.dispatch_id, r.worktree_path,
            er.routing_decision_ref AS req_routing, er.prompt_source AS req_prompt_source,
            er.prompt_source_ref AS req_prompt_source_ref, er.origin_envelope_id AS req_origin_envelope,
            er.attempt AS req_attempt,
            d.origin AS d_origin, d.phase AS d_phase, d.condition_generation AS d_generation,
            d.routing_decision_id AS d_routing, d.checkpoint_id AS d_checkpoint
       FROM runs r
       LEFT JOIN execution_requests er ON er.id = r.execution_request_id
       LEFT JOIN dispatches d ON d.dispatch_id = r.dispatch_id
      WHERE r.task_id = ?
      ORDER BY r.started_at, r.rowid`,
  ).all(taskId) as RunRow[];
  const handoffs = db.prepare(
    "SELECT id, from_run_id, to_run_id, checkpoint_id, trigger, at FROM handoffs WHERE task_id = ? ORDER BY at, rowid",
  ).all(taskId) as HandoffRow[];
  const envelopes = db.prepare(
    `SELECT id, checkpoint_id, state, claimed_by_request_id, source_session_id, created_at, from_assistant_id
       FROM handoff_envelopes WHERE task_id = ? ORDER BY created_at, rowid`,
  ).all(taskId) as EnvelopeRow[];
  const decisions = db.prepare(
    "SELECT id, chosen_assistant_id, at FROM routing_decisions WHERE task_id = ? ORDER BY id",
  ).all(taskId) as DecisionRow[];
  const checkpoints = new Map(
    (db.prepare("SELECT id, run_id, session_id FROM checkpoints WHERE task_id = ?").all(taskId) as CheckpointRow[])
      .map((c) => [c.id, c]),
  );

  const runById = new Map(runs.map((r) => [r.id, r]));
  const runByRequest = new Map(runs.filter((r) => r.execution_request_id).map((r) => [r.execution_request_id!, r]));
  const decisionById = new Map(decisions.map((d) => [d.id, d]));
  const assistantOf = (runId: string | null) => (runId ? runById.get(runId)?.assistant_id ?? null : null);
  const checkpointRun = (checkpointId: string | null) => {
    const c = checkpointId ? checkpoints.get(checkpointId) : undefined;
    return c?.run_id ?? c?.session_id ?? null;
  };
  const previousRun = (index: number) => (index > 0 ? runs[index - 1]!.id : null);

  // ---- Routing: exact keys first, so the inference never takes a decision a key already binds.
  const exactDecision = (r: RunRow): { id: number; source: JoinSource } | undefined => {
    const fromRequest = r.req_routing != null && /^\d+$/.test(r.req_routing) ? Number(r.req_routing) : undefined;
    if (fromRequest !== undefined && decisionById.has(fromRequest)) return { id: fromRequest, source: "execution_request" };
    if (r.d_routing != null && decisionById.has(r.d_routing)) return { id: r.d_routing, source: "dispatch" };
    return undefined;
  };
  const bound = new Set<number>();
  for (const r of runs) { const exact = exactDecision(r); if (exact) bound.add(exact.id); }
  const routingOf = new Map<string, RoutingDecisionRef>();
  for (const r of runs) {
    let pick = exactDecision(r);
    if (!pick) {
      const candidate = [...decisions].reverse().find((d) =>
        !bound.has(d.id) && d.chosen_assistant_id === r.assistant_id && d.at <= r.started_at);
      if (candidate) { bound.add(candidate.id); pick = { id: candidate.id, source: "inferred" }; }
    }
    const d = pick ? decisionById.get(pick.id) : undefined;
    routingOf.set(r.id, d && pick
      ? { id: d.id, source: pick.source, chosenAssistantId: d.chosen_assistant_id, at: d.at }
      : { id: null, source: "unrecorded", chosenAssistantId: null, at: null });
  }

  // ---- Handoffs: every `handoffs` row, joined to the envelope of its checkpoint when one exists,
  // then any Harness envelope no record names (a context continuation records none).
  const envelopeByCheckpoint = new Map<string, EnvelopeRow>();
  for (const e of envelopes) {
    // The claimed envelope is the one that matters for a successor; otherwise the latest.
    const prior = envelopeByCheckpoint.get(e.checkpoint_id);
    if (!prior || e.claimed_by_request_id || !prior.claimed_by_request_id) envelopeByCheckpoint.set(e.checkpoint_id, e);
  }
  const handoffByToRun = new Map<string, HandoffRow>();
  for (const h of handoffs) if (h.to_run_id) handoffByToRun.set(h.to_run_id, h);

  const fromOf = (stored: string | null, checkpointId: string | null, envelope: EnvelopeRow | undefined, toRunId: string | null, at: string) => {
    if (stored) return { runId: stored, source: "handoff_record" as JoinSource };
    if (envelope?.source_session_id) return { runId: envelope.source_session_id, source: "handoff_envelope" as JoinSource };
    const viaCheckpoint = checkpointRun(checkpointId);
    if (viaCheckpoint) return { runId: viaCheckpoint, source: "checkpoint" as JoinSource };
    // A manual handoff checkpoints without a run id. The predecessor is then the last run that
    // started before the successor (or, with no successor yet, before the record).
    const before = toRunId ? runById.get(toRunId)?.started_at ?? at : at;
    const prior = [...runs].reverse().find((r) => r.id !== toRunId && r.started_at <= before);
    return prior ? { runId: prior.id, source: "inferred" as JoinSource } : { runId: null, source: "unrecorded" as JoinSource };
  };

  const handoffProvenance: HandoffProvenance[] = handoffs.map((h) => {
    const envelope = h.checkpoint_id ? envelopeByCheckpoint.get(h.checkpoint_id) : undefined;
    const from = fromOf(h.from_run_id, h.checkpoint_id, envelope, h.to_run_id, h.at);
    const successor = h.to_run_id ? routingOf.get(h.to_run_id) : undefined;
    return {
      id: h.id,
      record: "handoff",
      trigger: h.trigger,
      at: h.at,
      checkpointId: h.checkpoint_id,
      from: { ...from, assistantId: assistantOf(from.runId) ?? (from.source === "handoff_envelope" ? envelope?.from_assistant_id ?? null : null) },
      to: { runId: h.to_run_id, assistantId: assistantOf(h.to_run_id) },
      closed: h.to_run_id != null,
      envelope: envelope ? { id: envelope.id, state: envelope.state, claimedByRequestId: envelope.claimed_by_request_id } : null,
      successorRoutingDecisionId: successor?.id ?? null,
    };
  });
  const recordedCheckpoints = new Set(handoffs.map((h) => h.checkpoint_id).filter(Boolean));
  for (const e of envelopes) {
    if (recordedCheckpoints.has(e.checkpoint_id)) continue;
    const toRun = e.claimed_by_request_id ? runByRequest.get(e.claimed_by_request_id) ?? null : null;
    const from = fromOf(null, e.checkpoint_id, e, toRun?.id ?? null, e.created_at);
    handoffProvenance.push({
      id: e.id,
      record: "envelope_only",
      trigger: null,
      at: e.created_at,
      checkpointId: e.checkpoint_id,
      from: { ...from, assistantId: assistantOf(from.runId) ?? e.from_assistant_id },
      to: { runId: toRun?.id ?? null, assistantId: toRun?.assistant_id ?? null },
      closed: toRun != null,
      envelope: { id: e.id, state: e.state, claimedByRequestId: e.claimed_by_request_id },
      successorRoutingDecisionId: toRun ? routingOf.get(toRun.id)?.id ?? null : null,
    });
  }
  handoffProvenance.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const handoffById = new Map(handoffProvenance.map((h) => [h.id, h]));

  // ---- Evidence edges (API 2.25): stored keys only.
  const attemptBySession = new Map<string, RunExecutionAttempt>();
  if (tableExists(db, "execution_attempts")) {
    for (const a of db.prepare(
      "SELECT attempt_id, kind, state, exit_proof, session_id FROM execution_attempts WHERE task_id = ? AND session_id IS NOT NULL",
    ).all(taskId) as Array<{ attempt_id: string; kind: string; state: string; exit_proof: string | null; session_id: string }>) {
      attemptBySession.set(a.session_id, { attemptId: a.attempt_id, kind: a.kind, state: a.state, exitProof: a.exit_proof });
    }
  }
  const usageReports = db.prepare("SELECT payload FROM events WHERE run_id = ? AND type = 'usage.updated' ORDER BY seq");
  const usageOf = (r: RunRow): RunUsage | null => {
    const mode = options.accountingOf ? options.accountingOf(r.assistant_id) ?? "none" : "cumulative";
    return runUsage((usageReports.all(r.id) as Array<{ payload: string | null }>).map((e) => e.payload), mode);
  };
  const verificationOf = (r: RunRow): RunVerification | null => {
    if (!r.execution_request_id) return null;
    const v = sessionVerification(db, taskId, r.id);
    return v
      ? { verificationRunId: v.verificationRunId, state: v.runState, passed: v.passed, testedSha: v.evidence.testedSha, freshness: v.evidence.freshness, staleReasons: v.evidence.staleReasons }
      : null;
  };

  // ---- Runs.
  const parallel = task.mode === "compare" || task.mode === "race";
  const runProvenance: RunProvenance[] = runs.map((r, index) => {
    const record = handoffByToRun.get(r.id);
    const envelope = r.req_origin_envelope ? envelopes.find((e) => e.id === r.req_origin_envelope) : undefined;
    let continuedFrom: Continuation | null = null;
    if (record) {
      const h = handoffById.get(record.id)!;
      continuedFrom = { runId: h.from.runId, assistantId: h.from.assistantId, source: h.from.source, checkpointId: record.checkpoint_id, handoffId: record.id, envelopeId: h.envelope?.id ?? null };
    } else if (envelope) {
      const from = fromOf(null, envelope.checkpoint_id, envelope, r.id, r.started_at);
      continuedFrom = { runId: from.runId, assistantId: assistantOf(from.runId) ?? envelope.from_assistant_id, source: from.source, checkpointId: envelope.checkpoint_id, handoffId: null, envelopeId: envelope.id };
    } else if (r.d_checkpoint || r.req_prompt_source === "resume") {
      // A scheduler wake that resumes from a checkpoint without a handoff record.
      const checkpointId = r.d_checkpoint ?? r.req_prompt_source_ref ?? null;
      const viaCheckpoint = checkpointRun(checkpointId);
      const runId = viaCheckpoint ?? previousRun(index);
      continuedFrom = { runId, assistantId: assistantOf(runId), source: viaCheckpoint ? "checkpoint" : runId ? "inferred" : "unrecorded", checkpointId, handoffId: null, envelopeId: null };
    }
    const launch: RunLaunch = {
      kind: r.dispatch_id && r.d_origin ? "scheduler" : record ? "handoff" : parallel && r.worktree_path ? "parallel" : "operator",
      dispatch: r.dispatch_id && r.d_origin
        ? { id: r.dispatch_id, origin: r.d_origin, phase: r.d_phase!, generation: r.d_generation! }
        : null,
      handoffTrigger: record?.trigger ?? null,
    };
    const promptSource = r.req_prompt_source === "fresh" || r.req_prompt_source === "handoff" || r.req_prompt_source === "resume"
      ? r.req_prompt_source : null;
    return {
      runId: r.id,
      assistantId: r.assistant_id,
      executionPath: r.execution_request_id ? "harness" : "legacy",
      executionRequestId: r.execution_request_id,
      attempt: r.req_attempt ?? (r.execution_request_id ? r.attempt : null),
      startedAt: r.started_at,
      endedAt: r.ended_at,
      settlementOwner: r.settlement_owner,
      compositionRevisionId: r.composition_revision_id,
      promptSource,
      launch,
      routingDecision: routingOf.get(r.id)!,
      continuedFrom,
      verification: verificationOf(r),
      executionAttempt: attemptBySession.get(r.id) ?? null,
      usage: usageOf(r),
    };
  });

  const attempt = tableExists(db, "autopilot_attempts")
    ? db.prepare("SELECT id, item_id, attempt_no, state FROM autopilot_attempts WHERE task_id = ?").get(taskId) as
      | { id: string; item_id: string; attempt_no: number; state: string }
      | undefined
    : undefined;

  return {
    taskId,
    owner: attempt
      ? { kind: "autopilot", runAs: task.run_as, attemptId: attempt.id, itemId: attempt.item_id, attemptNo: attempt.attempt_no, state: attempt.state }
      : { kind: "operator", runAs: task.run_as },
    mode: task.mode ?? "single",
    runs: runProvenance,
    handoffs: handoffProvenance,
    inferenceRules: INFERENCE_RULES,
    autopilot: attempt ? autopilotEvidence(db, attempt.id) : null,
    usage: usageTotals(runProvenance.map((r) => r.usage)),
  };
}

function autopilotEvidence(db: Db, attemptId: string): AutopilotEvidence {
  const acceptance = tableExists(db, "acceptance_runs")
    ? (db.prepare(
      "SELECT id, run_no, sha, state, reason, ended_at FROM acceptance_runs WHERE attempt_id = ? ORDER BY run_no, rowid",
    ).all(attemptId) as Array<{ id: string; run_no: number; sha: string | null; state: string; reason: string | null; ended_at: string | null }>)
      .map((a) => ({ acceptanceRunId: a.id, runNo: a.run_no, sha: a.sha, state: a.state, reason: a.reason, endedAt: a.ended_at }))
    : [];
  const p = tableExists(db, "autopilot_publications")
    ? db.prepare(
      "SELECT id, state, verified_sha, head, pr_number, pr_url FROM autopilot_publications WHERE attempt_id = ?",
    ).get(attemptId) as { id: string; state: string; verified_sha: string; head: string; pr_number: number | null; pr_url: string | null } | undefined
    : undefined;
  return {
    attemptId,
    acceptance,
    publication: p ? { publicationId: p.id, state: p.state, verifiedSha: p.verified_sha, head: p.head, prNumber: p.pr_number, prUrl: p.pr_url } : null,
  };
}
