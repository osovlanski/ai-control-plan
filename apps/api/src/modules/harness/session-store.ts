import { HandoffService } from './handoff.js';
import { runSessionRefStored } from '../usage.js';
import { AttemptStore, announceReleased, ensureIncarnationRow, enterProvider, providerStreamClosed, registerSpawn, watchExit, type AttemptRow, type EntryContext, type EntryResult, type Released } from '../attempts.js';
/**
 * SessionStore — durable substrate for the Execution Harness (Phase 1).
 *
 * Owns the `execution_requests` and session (`runs`) rows: fingerprint dedupe,
 * one-session-per-request (H-I8), CAS-under-a-fencing-lease writes (H-I12),
 * the start-intent/start-ack markers (§9), and atomic terminalize + result (§2,
 * H-I3). It does NOT drive execution — the SessionRunner (Phase 3) does — and it
 * keeps the legacy `runs.state` column in sync via the §5 map so the existing
 * orchestrator and API keep working through the dual-field migration window.
 */
import type {
  ApprovalSettledPayload,
  ApprovalSettledReason,
  ExecutionRequest,
  ExecutionResult,
  ExecutionSession,
  ExecutionSessionState,
  ProviderSessionRef,
  TerminalSessionState,
} from "@agent-plane/core";
import {
  HARNESS_MAJOR,
  SESSION_STATE_TO_RUN_STATE,
  SESSION_TERMINAL_STATES,
  assertSessionTransition,
  canonicalRequestProjection,
  isSessionTerminal,
  newExecutionSessionId,
  normalizeReportedEffort,
  outcomeOf,
  requestFingerprint,
} from "@agent-plane/core";
import type { Db } from "../../db/index.js";

export class RequestFingerprintConflictError extends Error {
  constructor(
    readonly executionRequestId: string,
    readonly storedFingerprint: string,
    readonly incomingFingerprint: string,
  ) {
    super(
      `executionRequestId ${executionRequestId} was resubmitted with a different fingerprint ` +
        `(${storedFingerprint} != ${incomingFingerprint}) — this is a conflict, not an idempotent retry`,
    );
    this.name = "RequestFingerprintConflictError";
  }
}

export class SessionCasConflictError extends Error {
  constructor(
    readonly sessionId: string,
    readonly detail: string,
  ) {
    super(`CAS conflict on session ${sessionId}: ${detail}`);
    this.name = "SessionCasConflictError";
  }
}

interface RunRow {
  id: string;
  task_id: string;
  execution_request_id: string | null;
  session_state: string;
  version: number;
  lease_token: string | null;
  lease_expires_at: string | null;
  lease_incarnation?: string | null;
  heartbeat_seq: number;
  provider_session_ref: string | null;
  provider_start_acked: number;
  cancel_requested: number;
  settlement_owner: string | null;
  attempt: number;
  started_at: string | null;
  ended_at: string | null;
}

const LEASE_TTL_MS = 60_000;

export interface RecordRequestResult {
  executionRequestId: string;
  fingerprint: string;
  /** true when an identical request was already stored (idempotent resubmission). */
  deduped: boolean;
}

export interface TransitionInput {
  expectedVersion: number;
  from: ExecutionSessionState;
  to: ExecutionSessionState;
  /** Fencing token of the owning SessionRunner — every session write is CAS'd on it (H-I12). */
  leaseToken: string;
  /**
   * Claim terminal-settlement ownership in the same CAS: the write also requires
   * `settlement_owner IS NULL` and sets it, so two racing settlers collapse to
   * one winner (§9).
   */
  claimSettlement?: string;
  /** Extra columns to set in the same CAS. */
  patch?: Partial<{
    providerSessionRef: ProviderSessionRef;
    providerStartAcked: boolean;
  }>;
}

export class SessionStore {
  /**
   * Told the session id after a state transition COMMITS (never inside an open transaction,
   * so a rolled-back CAS is never announced). The composition root uses it to publish an SSE
   * state frame when the task stage moved (task-stage v1). Best effort: a throwing listener
   * never fails the write that already committed.
   */
  onCommittedTransition?: (sessionId: string) => void;

  constructor(
    private db: Db,
    private now: () => Date = () => new Date(),
  ) {}

  private committed(sessionId: string): void {
    if (!this.onCommittedTransition || this.db.inTransaction) return;
    try {
      this.onCommittedTransition(sessionId);
    } catch {
      // The transition is durable; a broken announcement must not undo the caller's progress.
    }
  }

  /** False once the underlying connection is closed — a detached heartbeat's cue to no-op. */
  get open(): boolean {
    return this.db.open;
  }

  // --- execution_requests ---------------------------------------------------

  /**
   * Idempotently record a request. Same id + same fingerprint → `deduped: true`.
   * Same id + different fingerprint → {@link RequestFingerprintConflictError}.
   */
  recordRequest(
    request: ExecutionRequest,
    provenance: { templateVersion?: string } = {},
  ): RecordRequestResult {
    const { fingerprint, algorithm, promptDigest } = requestFingerprint(request);

    const compareExisting = (): RecordRequestResult => {
      const row = this.db
        .prepare("SELECT request_fingerprint FROM execution_requests WHERE id = ?")
        .get(request.executionRequestId) as { request_fingerprint: string } | undefined;
      if (!row) throw new Error(`execution_request ${request.executionRequestId} vanished mid-dedupe`);
      if (row.request_fingerprint !== fingerprint) {
        throw new RequestFingerprintConflictError(
          request.executionRequestId,
          row.request_fingerprint,
          fingerprint,
        );
      }
      return { executionRequestId: request.executionRequestId, fingerprint, deduped: true };
    };

    if (
      this.db
        .prepare("SELECT 1 FROM execution_requests WHERE id = ?")
        .get(request.executionRequestId)
    ) {
      return compareExisting();
    }

    const promptSource = request.origin.kind;
    const promptSourceRef =
      request.origin.kind === "resume"
        ? request.origin.checkpointId
        : request.origin.kind === "handoff"
          ? request.origin.envelopeId
          : null;
    const originEnvelopeId = request.origin.kind === "handoff" ? request.origin.envelopeId : null;
    const { projection } = canonicalRequestProjection(request);

    try {
      this.db
        .prepare(
          `INSERT INTO execution_requests
             (id, task_id, attempt, assistant_id, model, composition_revision_id, routing_decision_ref,
              request_fingerprint, fingerprint_algorithm, prompt_source, prompt_source_ref, template_version,
              rendered_prompt_digest, policy, verification, verification_plan, origin, origin_envelope_id, superseded,
              canonical_projection, parent_task_id, group_id, target_kind, workspace_id,
              repository_id, worktree_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          request.executionRequestId,
          request.taskId,
          request.attempt,
          request.assistantId,
          request.model ? JSON.stringify(request.model) : null,
          request.compositionRevisionId ?? null,
          request.routingDecisionRef,
          fingerprint,
          algorithm,
          promptSource,
          promptSourceRef,
          provenance.templateVersion ?? null,
          promptDigest,
          JSON.stringify(request.policy),
          JSON.stringify(request.verification),
          request.verificationPlan ? JSON.stringify(request.verificationPlan) : null,
          JSON.stringify(request.origin),
          originEnvelopeId,
          JSON.stringify(projection),
          // Opaque observability join keys (§2) — not in the fingerprint.
          request.correlation?.parentTaskId ?? null,
          request.correlation?.groupId ?? null,
          request.context.target?.kind ?? null,
          request.context.target?.workspaceId ?? null,
          request.context.target?.repositoryId ?? null,
          request.context.target?.kind === "worktree" ? request.context.target.worktreeId : null,
          this.iso(),
        );
    } catch (err) {
      // Lost an insert race on the primary key — fall back to the dedupe compare.
      if (err instanceof Error && /UNIQUE|PRIMARY KEY/i.test(err.message)) return compareExisting();
      throw err;
    }

    return { executionRequestId: request.executionRequestId, fingerprint, deduped: false };
  }

  /** Claim recovery uses durable session evidence; an ambiguous start is never TTL-released. */
  reconcileHandoffClaims(): void {
    this.db.transaction(() => {
      const handoff = new HandoffService(this.db, this.now);
      const claims = this.db.prepare(`SELECT h.id, h.state, h.claimed_by_request_id request_id,
        r.id session_id, r.provider_start_acked, r.provider_session_ref, r.ended_at,
        d.phase dispatch_phase FROM handoff_envelopes h
        LEFT JOIN runs r ON r.execution_request_id = h.claimed_by_request_id
        LEFT JOIN dispatches d ON d.dispatch_id = h.claimed_by_request_id
        WHERE h.state IN ('claimed','start_ambiguous')`).all() as Array<{
          id: string; state: string; request_id: string; session_id: string | null;
          provider_start_acked: number | null; provider_session_ref: string | null; ended_at: string | null; dispatch_phase: string | null;
        }>;
      for (const claim of claims) {
        if (claim.state === 'start_ambiguous') {
          // Any recorded provider identity/ack or settled session establishes possible
          // execution; consume conservatively, never replay the original envelope.
          if (claim.session_id && (claim.provider_start_acked || claim.provider_session_ref || claim.ended_at)) handoff.settleAmbiguous(claim.id, { executionEstablished: true }, claim.request_id);
        } else if (claim.ended_at || claim.dispatch_phase === 'cancelled') {
          handoff.release(claim.id, claim.request_id);
        } else if (!claim.session_id && !claim.dispatch_phase) {
          handoff.expireClaim(claim.id, 60_000);
        }
      }
    })();
  }

  markRequestSuperseded(executionRequestId: string): void {
    this.db
      .prepare("UPDATE execution_requests SET superseded = 1 WHERE id = ?")
      .run(executionRequestId);
  }

  // --- sessions (runs) ----------------------------------------------------

  /**
   * Create the session row for an accepted request, in `PREPARED`. Idempotent:
   * a second call for the same `executionRequestId` returns the existing session
   * (this is how "duplicate executionRequestId → same session, one start" holds).
   */
  createSession(executionRequestId: string): ExecutionSession {
    return this.db.transaction(() => this.insertSession(executionRequestId))();
  }

  private insertSession(executionRequestId: string): ExecutionSession {
    const existing = this.forRequest(executionRequestId);
    if (existing) return existing;

    const req = this.db
      .prepare("SELECT id, task_id, attempt, assistant_id, model, superseded, routing_decision_ref FROM execution_requests WHERE id = ?")
      .get(executionRequestId) as
      | { id: string; task_id: string; attempt: number; assistant_id: string; model: string | null; superseded: number; routing_decision_ref: string }
      | undefined;
    if (!req) throw new Error(`No execution_request ${executionRequestId} to create a session for`);
    if (req.superseded) throw new Error('Superseded request no longer owns execution');

    const dispatch = this.db.prepare('SELECT task_id, phase FROM dispatches WHERE dispatch_id = ?').get(executionRequestId) as { task_id: string; phase: string } | undefined;
    if (dispatch) {
      const task = this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(req.task_id) as { state: string };
      if (dispatch.task_id !== req.task_id || dispatch.phase !== 'start_attempted' || task.state !== 'ROUTING') throw new Error('Dispatch no longer owns task at session insertion');
    }
    const sessionId = newExecutionSessionId();
    try {
      this.db
        .prepare(
          `INSERT INTO runs
             (id, task_id, assistant_id, state, session_state, version, provider_start_acked,
              cancel_requested, attempt, execution_request_id, started_at, dispatch_id, model_requested,
              harness_major)
           VALUES (?, ?, ?, ?, 'PREPARED', 0, 0, 0, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          req.task_id,
          req.assistant_id,
          SESSION_STATE_TO_RUN_STATE.PREPARED,
          req.attempt,
          executionRequestId,
          this.iso(),
          dispatch ? executionRequestId : null,
          // Copied from the immutable request — the request stays the authority.
          req.model ? ((JSON.parse(req.model) as { id?: string }).id ?? null) : null,
          // K13 cohort key — stamped, never inferred later (see migration 022).
          HARNESS_MAJOR,
        );
    } catch (err) {
      // Lost a race on uq_runs_execution_request — return the winner.
      const raced = this.forRequest(executionRequestId);
      if (raced) return raced;
      throw err;
    }
    this.bindAttempt(sessionId as string, req.task_id, req.assistant_id, dispatch ? executionRequestId : undefined, req.routing_decision_ref);
    return this.get(sessionId as string)!;
  }

  /**
   * qcq-04a (packet 2.12): every Harness session is carried by an attempt from the moment its row exists, so the
   * provider-entry commit has an attempt to move. A dispatch's attempt was created at its wake (a dispatch with
   * none is a missed boot backfill and is refused). A candidate or a direct start that R granted binds to its
   * held attempt; one that carries no account gets its held attempt from `AttemptStore.reserveStart`.
   */
  private bindAttempt(sessionId: string, taskId: string, assistantId: string, dispatchId: string | undefined, routeRef: string): void {
    const attempts = new AttemptStore(this.db, this.now);
    const task = this.db.prepare("SELECT mode, run_as FROM tasks WHERE id = ?").get(taskId) as { mode: string; run_as: string | null };
    const runAs = task.run_as === "agent" ? "agent" as const : "plane" as const;
    if (dispatchId) {
      const attempt = attempts.forDispatch(dispatchId);
      if (!attempt) throw new Error(`Dispatch ${dispatchId} has no attempt; a dispatch is reserved with its attempt`);
      attempts.bindSession(attempt.attempt_id, sessionId, false);
      return;
    }
    const single = task.mode === "single";
    // qcq-04c: a candidate that group open granted (`held`, with its claims) is carried by that attempt.
    if (!single) {
      const granted = this.db.prepare("SELECT attempt_id FROM execution_attempts WHERE task_id = ? AND kind = 'candidate' AND state = 'held' AND session_id IS NULL AND assistant_id = ? ORDER BY candidate_slot LIMIT 1")
        .get(taskId, assistantId) as { attempt_id: string } | undefined;
      if (granted) { attempts.bindSession(granted.attempt_id, sessionId, false); return; }
    }
    // qcq-04b part 2b: a direct start R already granted (an account claim) is carried by that attempt.
    const reserved = single ? this.db.prepare("SELECT attempt_id FROM execution_attempts WHERE task_id = ? AND kind = 'direct' AND state = 'held' AND session_id IS NULL AND dispatch_id IS NULL ORDER BY created_at DESC LIMIT 1")
      .get(taskId) as { attempt_id: string } | undefined : undefined;
    if (reserved) {
      attempts.bindDirectRoute(reserved.attempt_id, taskId, assistantId, routeRef);
      attempts.bindSession(reserved.attempt_id, sessionId, false);
      return;
    }
    const { attempt, released } = attempts.reserveStart({ taskId, kind: single ? "direct" : "candidate", path: "harness", runAs, assistantId, sessionId, settleReason: "session: no execution owner" });
    if (single) attempts.bindDirectRoute(attempt.attempt_id, taskId, assistantId, routeRef);
    announceReleased(this.db, released);
  }

  /**
   * The provider-entry commit for this session (packet 2.4.1, ownership-only in qcq-04a). The
   * runner's next statement is the adapter call, guarded by `.ok`.
   */
  enterProvider(sessionId: string, leaseToken: string, providerUnit?: string, gate?: Pick<EntryContext, "runtimeBoundMs" | "autopilot">): EntryResult {
    const entry = enterProvider(this.db, { sessionId, path: "harness", leaseToken, ...(providerUnit ? { providerUnit } : {}), ...(gate ?? {}) }, this.now);
    // qcq-04b: an attempt with a unit is watched from entry, so its registration is seen while it runs.
    if (entry.ok && entry.attempt.provider_unit) watchExit(this.db, entry.attempt.attempt_id, this.now);
    return entry;
  }

  /** qcq-04b: the unit this attempt's provider will run in (`AttemptStore.unitFor`). */
  unitFor(attemptId: string, scopedSpawn: boolean): string | undefined {
    return new AttemptStore(this.db, this.now).unitFor(attemptId, scopedSpawn);
  }

  /** qcq-04b: the adapter's spawn-closed report for an entered attempt with a unit. */
  registerSpawn(attemptId: string, closed: () => boolean): void {
    registerSpawn(this.db, attemptId, closed);
  }

  /** #268 review finding 5: the attempt's provider call settled and its event stream has closed. */
  providerStreamClosed(attemptId: string): void {
    providerStreamClosed(this.db, attemptId, this.now);
  }

  /** The attempt carrying this session, if any. */
  attemptOf(sessionId: string): AttemptRow | undefined {
    return new AttemptStore(this.db, this.now).forSession(sessionId);
  }

  get(sessionId: string): ExecutionSession | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(sessionId) as RunRow | undefined;
    return row ? toSession(row) : undefined;
  }

  forRequest(executionRequestId: string): ExecutionSession | undefined {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE execution_request_id = ?")
      .get(executionRequestId) as RunRow | undefined;
    return row ? toSession(row) : undefined;
  }

  /** All sessions whose `session_state` is non-terminal — the boot-reconcile worklist (§9). */
  liveSessions(): ExecutionSession[] {
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE execution_request_id IS NOT NULL AND session_state IS NOT NULL")
      .all() as RunRow[];
    return rows.map(toSession).filter((s) => !isSessionTerminal(s.state));
  }

  /** Legacy `runs.state` vocabulary for the dual-field read window (§5). */
  legacyState(session: ExecutionSession): string {
    return SESSION_STATE_TO_RUN_STATE[session.state];
  }

  // --- CAS transitions (every session write is fenced on the lease, H-I12) ---

  transition(sessionId: string, input: TransitionInput): ExecutionSession {
    const next = this.db.transaction(() => this.transitionInTransaction(sessionId, input))();
    this.committed(sessionId);
    return next;
  }

  private transitionInTransaction(sessionId: string, input: TransitionInput): ExecutionSession {
    assertSessionTransition(input.from, input.to);
    const sets: string[] = ["session_state = ?", "state = ?", "version = version + 1"];
    const params: unknown[] = [input.to, SESSION_STATE_TO_RUN_STATE[input.to]];

    if (input.patch?.providerSessionRef !== undefined) {
      sets.push("provider_session_ref = ?");
      params.push(input.patch.providerSessionRef);
    }
    if (input.patch?.providerStartAcked !== undefined) {
      sets.push("provider_start_acked = ?");
      params.push(input.patch.providerStartAcked ? 1 : 0);
    }
    if (input.claimSettlement !== undefined) {
      sets.push("settlement_owner = ?");
      params.push(input.claimSettlement);
    }
    if (isSessionTerminal(input.to)) {
      sets.push("ended_at = ?");
      params.push(this.iso());
    }

    // CAS guards: version + source state + a live lease held by this runner
    // (token match AND not expired — a stalled runner past its TTL loses, §9).
    let where =
      "WHERE id = ? AND version = ? AND session_state = ? AND lease_token = ? AND lease_expires_at > ?";
    params.push(sessionId, input.expectedVersion, input.from, input.leaseToken, this.iso());
    if (input.claimSettlement !== undefined) where += " AND settlement_owner IS NULL";

    const info = this.db
      .prepare(`UPDATE runs SET ${sets.join(", ")} ${where}`)
      .run(...(params as Parameters<ReturnType<Db["prepare"]>["run"]>));
    if (info.changes !== 1) {
      throw new SessionCasConflictError(
        sessionId,
        `expected version=${input.expectedVersion} state=${input.from} under a live lease` +
          (input.claimSettlement !== undefined ? " with settlement unclaimed" : ""),
      );
    }
    if (input.patch?.providerSessionRef) runSessionRefStored(this.db, sessionId);
    // qcq-04a: the provider returned its handle (or the session reached RUNNING), so the entered
    // attempt is `live` (packet 2.1). Never moves anything but `starting`.
    if (input.patch?.providerStartAcked || (input.from === "STARTING" && input.to === "RUNNING")) {
      this.db.prepare("UPDATE execution_attempts SET state = 'live', updated_at = ? WHERE session_id = ? AND state = 'starting'").run(this.iso(), sessionId);
    }
    const origin = this.db.prepare(`SELECT er.id, er.origin_envelope_id FROM execution_requests er JOIN runs r ON r.execution_request_id = er.id WHERE r.id = ?`).get(sessionId) as { id: string; origin_envelope_id: string | null };
    if (origin?.origin_envelope_id) {
      const handoff = new HandoffService(this.db, this.now);
      const env = handoff.get(origin.origin_envelope_id);
      if (input.from === 'PREPARED' && input.to === 'STARTING') handoff.enterStartAmbiguous(origin.origin_envelope_id, origin.id);
      if (input.patch?.providerStartAcked && env && ['claimed','start_ambiguous'].includes(env.state)) handoff.markConsumed(env.id, origin.id);
      if (isSessionTerminal(input.to) && env?.state === 'claimed') handoff.release(env.id, origin.id);
    }
    return this.get(sessionId)!;
  }

  /**
   * Atomically CAS to a terminal state AND persist the one `ExecutionResult`
   * row (H-I3). Either both land or neither does. Requires the fencing lease and
   * claims `settlement_owner` in the same CAS — two racing settlers collapse to
   * one winner (§9).
   */
  terminalize(
    sessionId: string,
    input: TransitionInput & {
      to: TerminalSessionState;
      settlementOwner: string;
      result: ExecutionResult;
      /**
       * Runs inside the SAME transaction as the terminal CAS + result insert.
       * The handoff/reroute path uses it to commit the envelope + `handoffs` row
       * atomically with the source session's terminalization (§7). Throwing
       * rolls the whole terminalization back.
       */
      extra?: (db: Db) => void;
    },
  ): ExecutionResult {
    if (input.result.sessionId !== sessionId) {
      throw new Error(`result.sessionId ${input.result.sessionId} != ${sessionId}`);
    }
    if (input.result.terminalState !== input.to) {
      throw new Error(`result.terminalState ${input.result.terminalState} != transition target ${input.to}`);
    }
    if (input.result.outcome !== outcomeOf(input.to)) {
      throw new Error(`result.outcome ${input.result.outcome} != derived ${outcomeOf(input.to)}`);
    }
    let released: Released[] = [];
    const tx = this.db.transaction(() => {
      this.transition(sessionId, { ...input, claimSettlement: input.settlementOwner });
      this.db
        .prepare(
          `INSERT INTO execution_results (session_id, terminal_state, outcome, result, at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(sessionId, input.to, input.result.outcome, JSON.stringify(input.result), this.iso());
      // The session-terminal rule (packet 2.1): a session that ends without the provider-entry commit
      // drops its `held` attempt and releases its claims, in this same transaction. After the result
      // row, so an entered attempt with no unit reads its session as no longer owning it (qcq-04b).
      released = new AttemptStore(this.db, this.now).sessionEnded(sessionId);
      this.settlePendingApprovals(sessionId, input.to);
      input.extra?.(this.db);
    });
    tx();
    announceReleased(this.db, released);
    this.committed(sessionId);
    return input.result;
  }

  /**
   * A terminal session can never deliver an answer, so its pending approvals are
   * closed in the terminal transaction: `expired` with a reason, plus one
   * `approval.settled` event each. Answered/delivering rows are left to recovery.
   */
  private settlePendingApprovals(sessionId: string, to: TerminalSessionState): void {
    const pending = this.db
      .prepare("SELECT provider_request_id FROM approvals WHERE session_id = ? AND state = 'pending' ORDER BY created_at, id")
      .all(sessionId) as Array<{ provider_request_id: string }>;
    if (pending.length === 0) return;
    const reason: ApprovalSettledReason = to === "CANCELLED" ? "cancelled_with_task" : "ended_with_session";
    const at = this.iso();
    this.db
      .prepare("UPDATE approvals SET state = 'expired', settled_reason = ?, updated_at = ? WHERE session_id = ? AND state = 'pending'")
      .run(reason, at, sessionId);
    let seq = (
      this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE run_id = ?").get(sessionId) as { n: number }
    ).n;
    const insert = this.db.prepare(
      "INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES (?, ?, ?, 'approval.settled', ?, ?)",
    );
    for (const { provider_request_id: requestId } of pending) {
      const payload: ApprovalSettledPayload = { requestId, reason, terminalState: to };
      insert.run(sessionId, ++seq, at, `approval ${requestId} settled: ${reason}`, JSON.stringify(payload));
    }
  }

  result(sessionId: string): ExecutionResult | undefined {
    const row = this.db
      .prepare("SELECT result FROM execution_results WHERE session_id = ?")
      .get(sessionId) as { result: string } | undefined;
    return row ? (JSON.parse(row.result) as ExecutionResult) : undefined;
  }

  // --- start-intent / start-ack markers (§9) ---------------------------

  /**
   * Handle acquired (still no stream). A version-bumping CAS under the live lease
   * while STARTING — recovery can then tell "start returned but stream never
   * began" from "stream was live". The stream-began ack is folded into the
   * STARTING→RUNNING transition (`patch.providerStartAcked`), which is what the
   * first streamed event triggers.
   */
  /**
   * Record the model the PROVIDER reported serving (I-M5). Evidence-only: never
   * called with a requested selector, and first evidence wins so a later event
   * cannot rewrite what the start actually reported.
   */
  recordResolvedModel(sessionId: string, modelId: string, source: "run.started" | "result"): void {
    this.db
      .prepare("UPDATE runs SET model_resolved = ?, model_resolved_source = ? WHERE id = ? AND model_resolved IS NULL")
      .run(modelId, source, sessionId);
  }

  /**
   * Record the provider CLI version the PROVIDER reported on `run.started` (K13 A2). Evidence-only
   * and write-once like `recordResolvedModel`: the first report wins, a blank or non-string
   * version is ignored so the column stays NULL rather than holding a guess.
   */
  recordHarnessCliVersion(sessionId: string, version: unknown): void {
    if (typeof version !== "string" || version.trim() === "") return;
    this.db
      .prepare("UPDATE runs SET harness_cli_version = ? WHERE id = ? AND harness_cli_version IS NULL")
      .run(version.trim(), sessionId);
  }

  /**
   * Record the reasoning effort the PROVIDER reported on `run.started` (P1-5, migration 057).
   * Evidence-only and write-once like `recordResolvedModel`: the first report wins, and a value
   * that is not a short effort token is ignored so the column stays NULL (effort `unknown`)
   * rather than holding a guess. Never called with a requested or profile-chosen effort.
   */
  recordReportedEffort(sessionId: string, effort: unknown): void {
    const value = normalizeReportedEffort(effort);
    if (value === undefined) return;
    // The provider's own report outranks the effort the plane applied at launch (a CLI may
    // downgrade silently), so it replaces an `applied` value; it never replaces another report.
    this.db
      .prepare(
        "UPDATE runs SET effort_reported = ?, effort_reported_source = 'run.started' WHERE id = ? AND (effort_reported IS NULL OR effort_reported_source = 'applied')",
      )
      .run(value, sessionId);
  }

  /**
   * P1-5 follow-up: the effort the plane handed the adapter at launch (`RunSpec.effort`, opt-in via
   * `models.selection.applyEffort`), recorded with source `applied` so cohorts see what ran. Only
   * into an empty column: a provider report already there is stronger evidence.
   */
  recordAppliedEffort(sessionId: string, effort: string): void {
    const value = normalizeReportedEffort(effort);
    if (value === undefined) return;
    this.db
      .prepare("UPDATE runs SET effort_reported = ?, effort_reported_source = 'applied' WHERE id = ? AND effort_reported IS NULL")
      .run(value, sessionId);
  }

  ackHandle(
    sessionId: string,
    ref: ProviderSessionRef,
    input: { expectedVersion: number; leaseToken: string },
  ): ExecutionSession {
    this.db.transaction(() => {
      const info = this.db
        .prepare(
          `UPDATE runs SET provider_session_ref = ?, version = version + 1
           WHERE id = ? AND version = ? AND session_state = 'STARTING'
             AND lease_token = ? AND lease_expires_at > ?`,
        )
        .run(ref, sessionId, input.expectedVersion, input.leaseToken, this.iso());
      if (info.changes !== 1) throw new SessionCasConflictError(sessionId, "ackHandle: stale version/state or dead lease");
      // qcq-04a (packet 2.1, section 8.1 note 5; #264 review): the returned handle is the provider's
      // acknowledgment, so the entered attempt is `live` in this same write, not at the first event.
      this.db.prepare("UPDATE execution_attempts SET state = 'live', updated_at = ? WHERE session_id = ? AND state = 'starting'").run(this.iso(), sessionId);
    })();
    runSessionRefStored(this.db, sessionId);
    return this.get(sessionId)!;
  }

  /**
   * Stores a provider session ref the provider reported AFTER start() returned (Claude learns
   * its session id from `system/init`, which arrives as run.started), so ackHandle had none to
   * write. Fenced like every session write (version + live lease) and write-once: a run that
   * already has a ref (acked at start, or a resume) is left unchanged. Any non-terminal state,
   * because the first event also moves STARTING to RUNNING. Fenced on the lease, not the
   * version: a concurrent version bump (a cancel request) must not lose the ref, and the
   * caller adopts the returned version only when it is exactly one past its own. Returns the
   * new session when it wrote, undefined when it did not; a write tells the usage ledger.
   */
  recordLateSessionRef(
    sessionId: string,
    ref: ProviderSessionRef,
    input: { leaseToken: string },
  ): ExecutionSession | undefined {
    const info = this.db
      .prepare(
        `UPDATE runs SET provider_session_ref = ?, version = version + 1
         WHERE id = ? AND provider_session_ref IS NULL
           AND session_state IN ('STARTING','RUNNING','AWAITING_APPROVAL','PAUSED','RESUMING')
           AND lease_token = ? AND lease_expires_at > ?`,
      )
      .run(ref, sessionId, input.leaseToken, this.iso());
    if (info.changes !== 1) return undefined;
    runSessionRefStored(this.db, sessionId);
    return this.get(sessionId)!;
  }

  /**
   * qcq-04c part 2 (packet 2.7): the session's attempt was asked to stop (a race loss) even though
   * no cancel was recorded on the session. The runner reads it with `cancelRequested` once the
   * provider call resolves, so a loser that was still `starting` is cancelled the moment it has a handle.
   */
  attemptStopRequested(sessionId: string): boolean {
    return new AttemptStore(this.db, this.now).forSession(sessionId)?.stop_requested_at != null;
  }

  /**
   * Durable cancellation intent (§4, §9). The plane/user may set it at ANY time
   * without holding the lease — it is a monotonic 0→1 flag. The version bump is
   * the wakeup: the owning runner's next fenced CAS fails, it re-reads, sees the
   * intent and runs the cancel path. Idempotent; no-ops on a terminal session.
   */
  requestCancel(sessionId: string): boolean {
    const placeholders = SESSION_TERMINAL_STATES.map(() => "?").join(", ");
    return this.db.transaction(() => {
      const info = this.db
        .prepare(
          `UPDATE runs SET cancel_requested = 1, version = version + 1
           WHERE id = ? AND cancel_requested = 0 AND session_state NOT IN (${placeholders})`,
        )
        .run(sessionId, ...SESSION_TERMINAL_STATES);
      // qcq-04b (packet 2.6.1): an entered attempt goes `stopping` with its claims held until its proof.
      if (info.changes === 1) {
        const attempts = new AttemptStore(this.db, this.now);
        const a = attempts.forSession(sessionId);
        if (a) attempts.requestStop(a, "session cancel requested");
      }
      return info.changes === 1;
    })();
  }

  // --- leases with fencing (§9) --------------------------------------

  /** Acquire the lease iff it is free or expired. Returns the fencing token, or undefined. */
  acquireLease(sessionId: string, ttlMs = LEASE_TTL_MS): string | undefined {
    const token = `lease_${cryptoRandom()}`;
    const nowIso = this.iso();
    const expiresIso = new Date(this.now().getTime() + ttlMs).toISOString();
    // The holder is recorded with the lease (#272 review): a second plane's boot reads it to leave
    // this session alone, whether or not a provider was entered yet.
    const holder = ensureIncarnationRow(this.db, nowIso);
    const info = this.db
      .prepare(
        `UPDATE runs SET lease_token = ?, lease_expires_at = ?, lease_incarnation = ?, heartbeat_seq = heartbeat_seq + 1
         WHERE id = ? AND (lease_token IS NULL OR lease_expires_at < ?)`,
      )
      .run(token, expiresIso, holder, sessionId, nowIso);
    return info.changes === 1 ? token : undefined;
  }

  /** Extend a lease this runner still holds. A lease already past its TTL cannot be renewed. */
  renewLease(sessionId: string, token: string, ttlMs = LEASE_TTL_MS): boolean {
    const expiresIso = new Date(this.now().getTime() + ttlMs).toISOString();
    const info = this.db
      .prepare(
        `UPDATE runs SET lease_expires_at = ?, heartbeat_seq = heartbeat_seq + 1
         WHERE id = ? AND lease_token = ? AND lease_expires_at > ?`,
      )
      .run(expiresIso, sessionId, token, this.iso());
    return info.changes === 1;
  }

  /** Drop a lease this runner holds (clean handback when a run finishes). */
  releaseLease(sessionId: string, token: string): boolean {
    const info = this.db
      .prepare(
        "UPDATE runs SET lease_token = NULL, lease_expires_at = NULL WHERE id = ? AND lease_token = ?",
      )
      .run(sessionId, token);
    return info.changes === 1;
  }

  /**
   * Record a guard directive as `pending`, keyed to its triggering event seq
   * (§4). Meant to be called from inside the recorder batch's `inTransaction`
   * hook so it commits atomically with that event. Returns the row id; the
   * runner CASes it to `applied` once the action succeeds. A crash between the
   * two leaves a `pending` row for the Phase 7 replay worker.
   */
  recordPendingDirective(
    sessionId: string,
    eventSeq: number,
    guard: string,
    directive: string,
    payload: unknown,
  ): number {
    const info = this.db
      .prepare(
        `INSERT INTO guard_directives (session_id, event_seq, guard, directive, payload, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(sessionId, eventSeq, guard, directive, JSON.stringify(payload), this.iso());
    return Number(info.lastInsertRowid);
  }

  markDirectiveApplied(id: number): void {
    this.db
      .prepare("UPDATE guard_directives SET status = 'applied', applied_at = ? WHERE id = ? AND status = 'pending'")
      .run(this.iso(), id);
  }

  /** Recovery replay bookkeeping (§4): bump the attempt counter, return the new count. */
  incrementDirectiveAttempt(id: number): number {
    this.db.prepare("UPDATE guard_directives SET attempts = attempts + 1 WHERE id = ?").run(id);
    return (
      this.db.prepare("SELECT attempts FROM guard_directives WHERE id = ?").get(id) as {
        attempts: number;
      }
    ).attempts;
  }

  /** A directive that permanently fails replay — its session is orphan-failed (§9). */
  markDirectiveFailed(id: number): void {
    this.db
      .prepare("UPDATE guard_directives SET status = 'failed', applied_at = ? WHERE id = ?")
      .run(this.iso(), id);
  }

  /**
   * Atomic §4-recovery settlement of a relayed approval whose delivery a crash
   * left unconfirmed: mark the approval `delivered` AND CAS the paused session
   * `AWAITING_APPROVAL → RUNNING` in ONE transaction, so a crash can never leave
   * a `delivered` approval on a still-`AWAITING_APPROVAL` session (a state the
   * recovery worklist would then never revisit).
   */
  resumeFromApproval(
    sessionId: string,
    providerRequestId: string,
    input: { expectedVersion: number; leaseToken: string },
  ): ExecutionSession {
    const at = this.iso();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE approvals SET state = 'delivered', delivered_at = ?, delivery_note = NULL, updated_at = ?
           WHERE session_id = ? AND provider_request_id = ?
             AND state IN ('answered','delivering','delivery_unknown')`,
        )
        .run(at, at, sessionId, providerRequestId);
      this.transition(sessionId, {
        expectedVersion: input.expectedVersion,
        from: "AWAITING_APPROVAL",
        to: "RUNNING",
        leaseToken: input.leaseToken,
      });
    });
    tx();
    this.committed(sessionId);
    return this.get(sessionId)!;
  }

  /** True iff a `recovery.decision` event with this `action` is already on the timeline. */
  hasRecoveryDecision(sessionId: string, action: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM events WHERE run_id = ? AND type = 'recovery.decision' AND json_extract(payload, '$.action') = ? LIMIT 1",
      )
      .get(sessionId, action);
  }

  /** Parsed `usage.updated` payloads for a session, in seq order — for recovery budget recompute (§9). */
  usageEvents(sessionId: string): Array<{ inputTokens?: number; outputTokens?: number }> {
    return (
      this.db
        .prepare("SELECT payload FROM events WHERE run_id = ? AND type = 'usage.updated' ORDER BY seq")
        .all(sessionId) as Array<{ payload: string | null }>
    )
      .map((r) => {
        try {
          return r.payload ? (JSON.parse(r.payload) as { inputTokens?: number; outputTokens?: number }) : {};
        } catch {
          return {};
        }
      });
  }

  /**
   * Append a `recovery.decision` audit event to a session's timeline (§9, §11).
   * Append-only, next-seq — the caller holds the lease, so no CAS is needed for
   * a witness that never mutates session state; the `UNIQUE(run_id, seq)` index
   * still rejects a racing double-insert.
   */
  appendRecoveryEvent(sessionId: string, action: string, detail?: string): number {
    const seq =
      (
        this.db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM events WHERE run_id = ?").get(sessionId) as {
          n: number;
        }
      ).n;
    this.db
      .prepare(
        "INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES (?, ?, ?, 'recovery.decision', ?, ?)",
      )
      .run(sessionId, seq, this.iso(), `recovery: ${action}${detail ? ` — ${detail}` : ""}`, JSON.stringify({ action, detail }));
    return seq;
  }

  pendingDirectives(sessionId: string): Array<{ id: number; guard: string; directive: string; payload: unknown }> {
    return (
      this.db
        .prepare("SELECT id, guard, directive, payload FROM guard_directives WHERE session_id = ? AND status = 'pending' ORDER BY id")
        .all(sessionId) as Array<{ id: number; guard: string; directive: string; payload: string }>
    ).map((r) => ({ id: r.id, guard: r.guard, directive: r.directive, payload: JSON.parse(r.payload) }));
  }

  /**
   * Atomic approval pause (§4, H-I14): insert the durable approvals row AND CAS
   * the session RUNNING → AWAITING_APPROVAL in one transaction, so a pending
   * approval and a paused session can never disagree. The `approval.requested`
   * audit event is already durable from the preceding recorder batch.
   */
  pauseForApproval(
    sessionId: string,
    input: { expectedVersion: number; leaseToken: string; approvalId: string; providerRequestId: string; grantKey?: string },
  ): ExecutionSession {
    const at = this.iso();
    const tx = this.db.transaction(() => {
      const asked = this.db
        .prepare(
          `INSERT INTO approvals (id, session_id, provider_request_id, state, created_at, updated_at)
           VALUES (?, ?, ?, 'pending', ?, ?)
           ON CONFLICT(session_id, provider_request_id) DO NOTHING`,
        )
        .run(input.approvalId, sessionId, input.providerRequestId, at, at);
      if (asked.changes === 1 && input.grantKey) {
        this.db.prepare("INSERT INTO approval_replies (approval_id, grant_key) VALUES (?, ?)").run(input.approvalId, input.grantKey);
      }
      this.transition(sessionId, {
        expectedVersion: input.expectedVersion,
        from: "RUNNING",
        to: "AWAITING_APPROVAL",
        leaseToken: input.leaseToken,
      });
    });
    tx();
    this.committed(sessionId);
    return this.get(sessionId)!;
  }

  /**
   * Boot: no SessionRunner is alive in this single-process architecture, so every
   * live session's lease is conservatively void (§9). Terminal rows are left
   * untouched — nothing will ever write them again.
   */
  voidAllLeases(): number {
    const placeholders = SESSION_TERMINAL_STATES.map(() => "?").join(", ");
    return this.db
      .prepare(`UPDATE runs SET lease_token = NULL, lease_expires_at = NULL, lease_incarnation = NULL WHERE lease_token IS NOT NULL AND session_state NOT IN (${placeholders})`)
      .run(...SESSION_TERMINAL_STATES).changes;
  }

  private iso(): string {
    return this.now().toISOString();
  }
}

function toSession(row: RunRow): ExecutionSession {
  return {
    sessionId: row.id as ExecutionSession["sessionId"],
    executionRequestId: row.execution_request_id ?? "",
    state: row.session_state as ExecutionSessionState,
    version: row.version,
    leaseToken: row.lease_token ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined,
    providerSessionRef: (row.provider_session_ref as ProviderSessionRef | null) ?? undefined,
    providerStartAcked: row.provider_start_acked === 1,
    cancelRequested: row.cancel_requested === 1,
    settlementOwner: row.settlement_owner ?? undefined,
    attempt: row.attempt,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
  };
}

function cryptoRandom(): string {
  return (globalThis as unknown as { crypto: { randomUUID(): string } }).crypto.randomUUID();
}
