/**
 * The two task-detail facts the MCP `get_task` tool needs and the narrow `tasks.read` credential
 * could not reach before API 2.17: how many approvals wait on the owner, and how the latest
 * verification of the latest Harness session stands. Read-only; derived from the plane's own rows
 * at read time, nothing stored. Approvals stay Web-only: this is a count, never the approval.
 */
import type { ApprovalAnswerRecord } from "@agent-plane/core";
import type { Db } from "../db/index.js";
import { speaksFirst } from "./chosen-run.js";
import { LEGACY_AWAITING_APPROVAL_SQL } from "./task-stage.js";

export type VerificationCheckCounts = { passed: number; failed: number; skipped: number; blocked: number };

export interface TaskVerificationSummary {
  /** The Harness session whose verification this is (the task's latest Harness session). */
  sessionId: string;
  verificationRunId: string;
  runState: "ready" | "claimed" | "completed" | "interrupted";
  /** The plane's stored verdict; null until the run completes. Never recomputed from the counts. */
  passed: boolean | null;
  /** Per-check labels as the Web reads them (`status`, else `passed`); all zero until completed. */
  checks: VerificationCheckCounts;
  /** API 2.22: which revision this verification tested, and whether the task has moved on since. */
  evidence: VerificationEvidence;
}

export type StaleReason = "head_moved" | "superseded_by_acceptance";

/**
 * API 2.22 (ver-01): the revision a Harness verification tested and whether it still holds.
 *
 * The tested revision is the commit of the session's `pre_verification` checkpoint, which the
 * verification coordinator writes (checkpoint.ts, commitCheckpoint) before it plans and runs the
 * checks. Freshness is read from plane rows only (`basis: "plane-records"`); the worktree is not
 * probed, so an edit that no checkpoint recorded is not seen. Without a tested revision the
 * evidence is `unknown`, never `current`.
 */
export interface VerificationEvidence {
  testedSha: string | null;
  /** `checkpoint`: the session's pre-verification checkpoint commit. `unrecorded`: none was stored. */
  source: "checkpoint" | "unrecorded";
  freshness: "current" | "stale" | "unknown";
  /** Why the evidence is stale; empty unless `freshness` is `stale`. */
  staleReasons: StaleReason[];
  /** `worktree-scripts`: project checks were read from the candidate worktree's own package.json. */
  verifier: "worktree-scripts" | "none";
  basis: "plane-records";
}

/**
 * Pending approvals across the task's runs: Harness `approvals` rows still `pending` (settling a
 * session expires them), plus one for each live legacy run whose newest event is
 * `approval.requested` (a legacy run keeps no approval row; same rule as the task stage).
 */
export function pendingApprovalCount(db: Db, taskId: string): number {
  const row = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM approvals a JOIN runs r ON r.id = a.session_id
           WHERE r.task_id = ? AND a.state = 'pending')
       + (SELECT COUNT(*) FROM runs WHERE runs.task_id = ? AND ${LEGACY_AWAITING_APPROVAL_SQL}) AS n`,
    )
    .get(taskId, taskId) as { n: number };
  return row.n;
}

/** The latest verification run of the Harness session that stands for the task (the kept one, or the latest), or null. */
export function latestVerification(db: Db, taskId: string): TaskVerificationSummary | null {
  const latest = db
    .prepare(
      `SELECT r.id FROM runs r
        WHERE r.task_id = ? AND r.execution_request_id IS NOT NULL
        ORDER BY ${speaksFirst("r")} LIMIT 1`,
    )
    .get(taskId) as { id: string } | undefined;
  return latest ? sessionVerification(db, taskId, latest.id) : null;
}

/**
 * The verification of one Harness session: its run for the newest plan revision, or null when the
 * session has none (a legacy run never has one). API 2.25 provenance reads it for every run.
 */
export function sessionVerification(db: Db, taskId: string, sessionId: string): TaskVerificationSummary | null {
  const row = db
    .prepare(
      `SELECT vr.id, vr.session_id, vr.state, vr.evaluation, vr.claimed_at, p.plan
         FROM verification_runs vr
         JOIN verification_plan_revisions p ON p.id = vr.plan_revision_id
        WHERE vr.session_id = ?
        ORDER BY p.revision DESC, vr.created_at DESC, vr.id DESC
        LIMIT 1`,
    )
    .get(sessionId) as {
      id: string; session_id: string; state: TaskVerificationSummary["runState"]; evaluation: string | null;
      claimed_at: string | null; plan: string;
    } | undefined;
  if (!row) return null;
  const checks: VerificationCheckCounts = { passed: 0, failed: 0, skipped: 0, blocked: 0 };
  let passed: boolean | null = null;
  if (row.state === "completed" && row.evaluation !== null) {
    const evaluation = safeEvaluation(row.evaluation);
    if (evaluation) {
      passed = evaluation.passed;
      for (const c of evaluation.checks) checks[c.status ?? (c.passed ? "passed" : "failed")] += 1;
    }
  }
  const evidence = verificationEvidence(db, taskId, row.session_id, row.claimed_at, row.plan);
  return { sessionId: row.session_id, verificationRunId: row.id, runState: row.state, passed, checks, evidence };
}

/** The tested revision of one verification run and its freshness against later plane records. */
export function verificationEvidence(
  db: Db, taskId: string, sessionId: string, claimedAt: string | null, planJson: string,
): VerificationEvidence {
  const verifier = planUsesWorktreeScripts(planJson) ? "worktree-scripts" : "none";
  // The newest pre-verification checkpoint of the session written no later than the run's claim.
  const tested = db
    .prepare(
      `SELECT rowid AS seq, git_ref, at FROM checkpoints
        WHERE session_id = ? AND reason = 'pre_verification' AND (? IS NULL OR at <= ?)
        ORDER BY at DESC, rowid DESC LIMIT 1`,
    )
    .get(sessionId, claimedAt, claimedAt) as { seq: number; git_ref: string | null; at: string } | undefined;
  const testedSha = tested?.git_ref ?? null;
  if (!tested || testedSha === null) {
    return { testedSha: null, source: "unrecorded", freshness: "unknown", staleReasons: [], verifier, basis: "plane-records" };
  }
  const staleReasons: StaleReason[] = [];
  // A later checkpoint anywhere on the task that committed a different revision.
  const moved = db
    .prepare(
      `SELECT 1 FROM checkpoints
        WHERE task_id = ? AND git_ref IS NOT NULL AND git_ref <> ?
          AND (at > ? OR (at = ? AND rowid > ?)) LIMIT 1`,
    )
    .get(taskId, testedSha, tested.at, tested.at, tested.seq);
  if (moved) staleReasons.push("head_moved");
  // Autopilot acceptance or publication of the task's attempts at another revision.
  const superseded = db
    .prepare(
      `SELECT 1 FROM acceptance_runs ar JOIN autopilot_attempts a ON a.id = ar.attempt_id
        WHERE a.task_id = ? AND ar.sha IS NOT NULL AND ar.sha <> ? AND ar.state IN ('passed','failed')
       UNION ALL
       SELECT 1 FROM autopilot_publications pub JOIN autopilot_attempts a ON a.id = pub.attempt_id
        WHERE a.task_id = ? AND pub.verified_sha <> ?
       LIMIT 1`,
    )
    .get(taskId, testedSha, taskId, testedSha);
  if (superseded) staleReasons.push("superseded_by_acceptance");
  return {
    testedSha, source: "checkpoint", freshness: staleReasons.length > 0 ? "stale" : "current",
    staleReasons, verifier, basis: "plane-records",
  };
}

/** True when the run's plan holds a project check (`project:<script>` from the worktree package.json). */
function planUsesWorktreeScripts(planJson: string): boolean {
  try {
    const plan = JSON.parse(planJson) as { checks?: unknown };
    return Array.isArray(plan.checks) &&
      plan.checks.some((c) => typeof (c as { checkId?: unknown })?.checkId === "string" && (c as { checkId: string }).checkId.startsWith("project:"));
  } catch {
    return false;
  }
}

type StoredCheck = { status?: keyof VerificationCheckCounts; passed?: boolean };

/** A stored evaluation this read can count, or null; a malformed row never fails the task read. */
function safeEvaluation(raw: string): { passed: boolean; checks: StoredCheck[] } | null {
  try {
    const v = JSON.parse(raw) as { passed?: unknown; checks?: unknown };
    if (typeof v.passed !== "boolean" || !Array.isArray(v.checks)) return null;
    const statuses = new Set(["passed", "failed", "skipped", "blocked"]);
    const checks = (v.checks as Array<Record<string, unknown>>).filter(
      (c) => c && typeof c === "object" && (statuses.has(c.status as string) || (c.status === undefined && typeof c.passed === "boolean")),
    ) as StoredCheck[];
    if (checks.length !== v.checks.length) return null;
    return { passed: v.passed, checks };
  } catch {
    return null;
  }
}

/**
 * API 2.81: how each thing the task's agents asked for was answered, oldest first. `not-answered` is a request that the
 * end of its run closed. A decision whose delivery is unknown is still the decision a person made.
 */
export function approvalAnswers(db: Db, taskId: string): ApprovalAnswerRecord[] {
  const rows = db.prepare(`SELECT a.provider_request_id AS requestId, a.state, a.decision, a.answered_by AS by, a.answered_at AS at, r.answers, r.remembered_at AS always
      FROM approvals a JOIN runs s ON s.id = a.session_id LEFT JOIN approval_replies r ON r.approval_id = a.id
      WHERE s.task_id = ? ORDER BY a.created_at, a.rowid`)
    .all(taskId) as Array<{ requestId: string; state: string; decision: "approved" | "denied" | null; by: string | null; at: string | null; answers: string | null; always: string | null }>;
  return rows.map((r) => ({
    requestId: r.requestId, answer: r.decision ?? (r.state === "expired" ? "not-answered" : "waiting"),
    ...(r.by === null ? {} : { by: r.by }), ...(r.at === null ? {} : { at: r.at }),
    ...(r.answers === null ? {} : { replies: JSON.parse(r.answers) as string[] }), ...(r.always === null ? {} : { always: true }),
  }));
}
