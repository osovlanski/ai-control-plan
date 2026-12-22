/**
 * P0-2 (docs/agentic-os-auto-copilot-plan.md §C.2) — autopilot core.
 *
 * What lives here: the durable autopilot state (running or not), windows, window charges, the
 * billing attestation, attempts with the §C.2.1 states, per-session runtime, and the ONE launch
 * check (`launchCheck`) that the orchestrator calls early and the session runner calls last,
 * immediately before a provider process exists (§C.2.3).
 *
 * What does not: picking work and reserving it on GitHub (`selectNext`, P0-6, in
 * `autopilot-dispatcher.ts`, which calls `reserve`, `reservationOwned`/`reservationFailed`,
 * `external` and `admit` here), acceptance (P0-4), publication (P0-5) and the host gate's own
 * probes (P0-3, injected here as `hostGate`).
 *
 * Every write is a SQLite transaction on the plane's own database. Nothing here calls a provider,
 * GitHub or the network.
 */
import { randomUUID } from "node:crypto";
import { isTerminal, redactSecrets, type ExecutionRequest, type ExecutionResult, type TaskState, type WaitCondition, type WaitInput } from "@agent-plane/core";
import type { ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { admitted, type TaskAdmission, type TaskTicket } from "./task-admission.js";
import type { CreateTaskInput, TaskStore } from "./tasks.js";

export const AUTOPILOT_REFUSAL_REASONS = [
  "stopped", "window_closed", "budget_exhausted", "billing_expired", "host_busy", "composition_unavailable", "not_owner",
] as const;
export type AutopilotRefusalReason = (typeof AUTOPILOT_REFUSAL_REASONS)[number];

/** §C.2.3: the typed refusal. The scheduler catches exactly this type before `start_attempted`. */
export class AutopilotLaunchRefused extends Error {
  constructor(readonly taskId: string, readonly reason: AutopilotRefusalReason, readonly detail: string) {
    super(`Autopilot launch refused for task ${taskId}: ${reason} (${detail})`);
    this.name = "AutopilotLaunchRefused";
  }
}

/** §C.2.10: a start that the instance's settings cannot honour. `setting` is the key to change. */
export class AutopilotStartRefused extends Error {
  constructor(readonly setting: string, detail: string) {
    super(`Autopilot start refused: ${setting} ${detail}`);
    this.name = "AutopilotStartRefused";
  }
}

export const NON_FINAL_ATTEMPT_STATES = ["reserving", "admitted", "running", "suspended", "settled", "accepting", "accepted", "publishing", "publish_uncertain"] as const;
export const FINAL_ATTEMPT_STATES = ["published", "closed", "failed", "blocked", "cancelled", "conflict", "external"] as const;
export type AttemptState = (typeof NON_FINAL_ATTEMPT_STATES)[number] | (typeof FINAL_ATTEMPT_STATES)[number];
const isFinal = (state: string): boolean => (FINAL_ATTEMPT_STATES as readonly string[]).includes(state);

export interface AutopilotAttempt {
  id: string; itemId: string; attemptNo: number; reservationId: string; reservationSha?: string; workBaseSha?: string; taskId?: string;
  state: AttemptState; reason?: string; runtimeBudgetMs: number; runtimeUsedMs: number;
  deadlineAt?: string; deadlineBound?: "budget" | "window"; createdAt: string; updatedAt: string; finalAt?: string;
  /** P0-6: the reservation's provenance (absent on attempts made in-process before P0-6). */
  repo?: string; baseSha?: string; reservationDate?: string; itemRevision?: string; backlogSha?: string;
  reservationOutcome?: "created" | "owned" | "reused";
  /** An operator released this `blocked` attempt for a retry. */
  requeuedAt?: string; requeuedBy?: string;
}
export interface AutopilotWindow {
  id: string; opensAt: string; closesAt: string; maxItems: number; charged: number;
  /** P0-7b (§C.5): the restore detected while this window was open. Such a window admits no launch. */
  exhaustedByRestore?: string;
}

/**
 * P0-7b (§C.5 "treats the current window as exhausted"): the restore, if any, that the plane
 * detected while the window `[opensAt, closesAt)` was open. Every such window admits nothing,
 * even after a start, so the first launch after a restore is in the next window. Keyed on the
 * detection time, so a window added after the restore that covers that moment counts too.
 */
export function restoreInsideWindow(db: Db, opensAt: string, closesAt: string): string | undefined {
  return (db.prepare("SELECT id FROM autopilot_restores WHERE detected_at >= ? AND detected_at < ? ORDER BY detected_at LIMIT 1").get(opensAt, closesAt) as { id: string } | undefined)?.id;
}

/** P0-7b: what a pending restore says about a start. Set by the composition root. */
export interface AutopilotStartGate {
  /** Why a start must be refused now, named like a setting; undefined = no restore is pending. */
  blocker(): { setting: string; detail: string } | undefined;
  /** Called in the start's transaction once the start is accepted: the pending restore is cleared. */
  cleared(by: string): void;
}

/** What the scheduler does with a refused launch (§C.2.3 table). Decided here, applied there, in one transaction. */
export type AutopilotPark =
  | { kind: "time"; notBefore: string }
  /** `WAITING_INPUT` with the reason as the blocker; only `release` moves it on. */
  | { kind: "hold" }
  | { kind: "cancel" }
  /** The attempt went final (`failed`); its task ends with it. */
  | { kind: "fail" };

export interface AutopilotLaunch { attemptId: string; windowId: string; deadlineAtMs: number; remainingMs: number; bound: "budget" | "window" }

/** The slice of the scheduler `admit` and `release` need. Set by the composition root. */
export interface AutopilotSchedulerPort {
  attach(taskId: string, input: WaitInput, ticket?: TaskTicket): WaitCondition;
  autopilotRelease(taskId: string, ticket?: TaskTicket): WaitCondition;
  publish(taskId: string): void;
}

export interface AutopilotDeps {
  db: Db;
  config: ResolvedConfig;
  tasks: TaskStore;
  /** Agentic OS C2a: present only in the guarded composition. Then an intent and its task each need a current ticket. */
  admission?: TaskAdmission;
  now?: () => Date;
  /** §C.2.6 host gate. P0-3 supplies the real probes; absent = admitted. Unreadable must answer `ok: false`. */
  hostGate?: () => { ok: true } | { ok: false; detail: string };
}

interface AttemptRow {
  id: string; item_id: string; attempt_no: number; reservation_id: string; reservation_sha: string | null; task_id: string | null;
  state: AttemptState; reason: string | null; runtime_budget_ms: number; deadline_at: string | null; deadline_bound: "budget" | "window" | null;
  created_at: string; updated_at: string; final_at: string | null;
  repo: string | null; base_sha: string | null; reservation_date: string | null; item_revision: string | null; backlog_sha: string | null;
  reservation_outcome: "created" | "owned" | "reused" | null;
  requeued_at: string | null; requeued_by: string | null;
  work_base_sha: string | null;
}
interface WindowRow { id: string; opens_at: string; closes_at: string; max_items: number }

const ISO_TZ = /T.*(?:Z|[+-]\d\d:\d\d)$/;
function isoInstant(value: unknown, name: string): string {
  if (typeof value !== "string" || !ISO_TZ.test(value) || !Number.isFinite(Date.parse(value))) throw new Error(`${name} must be an ISO timestamp including timezone`);
  return new Date(value).toISOString();
}

/** P0-7c: an external record (§C.5) as the API shows it. */
export interface AutopilotExternal {
  id: number;
  kind: "reservation" | "publication";
  repo: string;
  head: string;
  itemId: string | null;
  sha: string | null;
  reservationId: string | null;
  prNumber: number | null;
  marker: string | null;
  detail: string;
  restoreId: string | null;
  recordedAt: string;
  resolution: { action: "dismissed"; at: string; by: string; note: string | null } | null;
}
interface ExternalRow {
  id: number; kind: "reservation" | "publication"; repo: string; head: string; item_id: string | null; sha: string | null;
  reservation_id: string | null; pr_number: number | null; marker: string | null; detail: string; restore_id: string | null; recorded_at: string;
  resolved_at: string | null; resolved_by: string | null; resolution: "dismissed" | null; resolution_note: string | null;
}
const toExternal = (r: ExternalRow): AutopilotExternal => ({
  id: r.id, kind: r.kind, repo: r.repo, head: r.head, itemId: r.item_id, sha: r.sha, reservationId: r.reservation_id, prNumber: r.pr_number,
  marker: r.marker, detail: r.detail, restoreId: r.restore_id, recordedAt: r.recorded_at,
  resolution: r.resolved_at ? { action: r.resolution ?? "dismissed", at: r.resolved_at, by: r.resolved_by ?? "operator", note: r.resolution_note } : null,
});
export class ExternalNotFound extends Error {}
export class ExternalInvalid extends Error {}

/** An operator named an attempt that does not exist. */
export class AttemptNotFound extends Error {}

export class AutopilotService {
  private readonly db: Db;
  private readonly now: () => Date;
  scheduler?: AutopilotSchedulerPort;
  /** P0-6: called after an attempt reaches `settled`, so the dispatcher starts acceptance without waiting for its timer. */
  onSettled?: () => void;
  /** P0-7b: the restore gate on `start` (§C.5). Absent = no restore gate (tests that build the service alone). */
  startGate?: AutopilotStartGate;
  /** A final-check refusal, held until the refused session settles and the orchestrator parks its task. */
  private readonly finalRefusals = new Map<string, AutopilotRefusalReason>();

  constructor(private readonly d: AutopilotDeps) {
    this.db = d.db;
    this.now = d.now ?? (() => new Date());
  }

  private iso(): string { return this.now().toISOString(); }
  private get cfg() { return this.d.config.autopilot; }

  /* ------------------------------------------------------------- state -- */

  status() {
    const state = this.db.prepare("SELECT status, stop_reason, started_by, updated_at FROM autopilot_state WHERE id = 1").get() as
      { status: "stopped" | "draining" | "running"; stop_reason: string | null; started_by: string | null; updated_at: string };
    const attempt = this.currentAttempt();
    const attestation = this.attestation();
    return {
      status: state.status,
      ...(state.stop_reason ? { stopReason: state.stop_reason } : {}),
      ...(state.started_by ? { startedBy: state.started_by } : {}),
      updatedAt: state.updated_at,
      window: this.openWindow() ?? null,
      nextWindowOpensAt: this.nextOpening() ?? null,
      attempt: attempt ?? null,
      billingAttestation: attestation ? { attestedAt: attestation.attested_at, expiresAt: attestation.expires_at, current: this.attestationCurrent(attestation) } : null,
      settings: this.settingProblems(),
    };
  }

  /** The settings an autopilot start depends on (§C.2.10, §C.0), each named by its config key. */
  private settingProblems(): Array<{ setting: string; detail: string }> {
    const c = this.d.config;
    const problems: Array<{ setting: string; detail: string }> = [];
    if (!c.execution.harnessModes.single) problems.push({ setting: "execution.harnessModes.single", detail: "must be true: the autopilot launches on the Harness path only" });
    if (!c.composer.requireRevision) problems.push({ setting: "composer.requireRevision", detail: "must be true: an autopilot run never downgrades to route-only" });
    if (!c.composer.enabled) problems.push({ setting: "composer.enabled", detail: "must be true: an autopilot run is a composed run" });
    if (!c.execution.agentUser) problems.push({ setting: "execution.agentUser", detail: "must be set: autopilot providers run as the agent user" });
    if (!Object.prototype.hasOwnProperty.call(c.scheduler?.resources ?? {}, this.cfg.pool)) {
      problems.push({ setting: `scheduler.resources.${this.cfg.pool}`, detail: "must be declared: every autopilot task waits on this pool" });
    }
    return problems;
  }

  /** `autopilot.operate` only (the route enforces it). Refuses, naming the setting, when the instance cannot honour a start. */
  start(startedBy: string): ReturnType<AutopilotService["status"]> {
    const problem = this.settingProblems()[0];
    if (problem) throw new AutopilotStartRefused(problem.setting, problem.detail);
    this.db.transaction(() => {
      // P0-7b (§C.5): a restored database starts only after its reconciliation report was read back.
      const blocked = this.startGate?.blocker();
      if (blocked) throw new AutopilotStartRefused(blocked.setting, blocked.detail);
      this.db.prepare("UPDATE autopilot_state SET status = 'running', stop_reason = NULL, started_by = ?, updated_at = ? WHERE id = 1").run(startedBy, this.iso());
      this.startGate?.cleared(startedBy);
    })();
    return this.status();
  }

  /**
   * §C.2.9. `drain` and `now` both stop every later launch (a launch is something new; the phase
   * that is already running finishes under `drain`). `now` also ends a running attempt: the
   * returned task id is the one the caller must cancel, which stops its scope. An `admitted` or
   * `suspended` attempt is left for the typed park `stopped` at its next launch.
   */
  stop(mode: "drain" | "now", reason = "operator"): { status: ReturnType<AutopilotService["status"]>; cancelTaskId?: string } {
    const cancelTaskId = this.db.transaction((): string | undefined => {
      this.db.prepare("UPDATE autopilot_state SET status = ?, stop_reason = ?, updated_at = ? WHERE id = 1")
        .run(mode === "drain" ? "draining" : "stopped", mode === "drain" ? "drain" : reason, this.iso());
      if (mode !== "now") return undefined;
      const attempt = this.currentRow();
      if (attempt?.state !== "running" || !attempt.task_id) return undefined;
      this.finalize(attempt, "cancelled", `stop: ${reason}`);
      return attempt.task_id;
    })();
    return { status: this.status(), ...(cancelTaskId ? { cancelTaskId } : {}) };
  }

  /** A failure that must stop the loop without an operator (for example `github-auth`, P0-5). */
  halt(reason: string): void {
    this.db.prepare("UPDATE autopilot_state SET status = 'stopped', stop_reason = ?, updated_at = ? WHERE id = 1 AND status <> 'stopped'").run(reason, this.iso());
  }

  /* ----------------------------------------------- windows + attestation -- */

  addWindow(input: { opensAt?: unknown; closesAt?: unknown; maxItems?: unknown }, createdBy: string): AutopilotWindow {
    const opensAt = isoInstant(input.opensAt, "opensAt");
    const closesAt = isoInstant(input.closesAt, "closesAt");
    if (closesAt <= opensAt) throw new Error("closesAt must be after opensAt");
    if (Date.parse(closesAt) <= this.now().getTime()) throw new Error("the window is already over");
    const maxItems = input.maxItems ?? this.cfg.itemsPerWindow;
    if (!Number.isInteger(maxItems) || (maxItems as number) < 1) throw new Error("maxItems must be a positive integer");
    const overlap = this.db.prepare("SELECT id FROM autopilot_windows WHERE opens_at < ? AND closes_at > ?").get(closesAt, opensAt) as { id: string } | undefined;
    if (overlap) throw new Error(`the window overlaps ${overlap.id}`);
    const id = `apw_${randomUUID()}`;
    this.db.prepare("INSERT INTO autopilot_windows(id, opens_at, closes_at, max_items, created_by, created_at) VALUES(?,?,?,?,?,?)")
      .run(id, opensAt, closesAt, maxItems, createdBy, this.iso());
    return this.window(id)!;
  }

  windows(): AutopilotWindow[] {
    return (this.db.prepare("SELECT * FROM autopilot_windows WHERE closes_at > ? ORDER BY opens_at").all(this.iso()) as WindowRow[]).map((w) => this.toWindow(w));
  }
  private window(id: string): AutopilotWindow | undefined {
    const row = this.db.prepare("SELECT * FROM autopilot_windows WHERE id = ?").get(id) as WindowRow | undefined;
    return row ? this.toWindow(row) : undefined;
  }
  private toWindow(w: WindowRow): AutopilotWindow {
    const charged = (this.db.prepare("SELECT COUNT(*) AS n FROM autopilot_window_charges WHERE window_id = ?").get(w.id) as { n: number }).n;
    const exhaustedByRestore = restoreInsideWindow(this.db, w.opens_at, w.closes_at);
    return { id: w.id, opensAt: w.opens_at, closesAt: w.closes_at, maxItems: w.max_items, charged, ...(exhaustedByRestore ? { exhaustedByRestore } : {}) };
  }
  private openWindowRow(): WindowRow | undefined {
    const at = this.iso();
    return this.db.prepare("SELECT * FROM autopilot_windows WHERE opens_at <= ? AND closes_at > ? ORDER BY opens_at DESC LIMIT 1").get(at, at) as WindowRow | undefined;
  }
  openWindow(): AutopilotWindow | undefined {
    const row = this.openWindowRow();
    return row ? this.toWindow(row) : undefined;
  }
  nextOpening(): string | undefined {
    return (this.db.prepare("SELECT MIN(opens_at) AS at FROM autopilot_windows WHERE opens_at > ?").get(this.iso()) as { at: string | null }).at ?? undefined;
  }

  /** D-13: the operator states both are off. Anything else is recorded and admits nothing. */
  attest(input: { extraUsageOff: unknown; autoReloadOff: unknown }, attestedBy: string) {
    if (typeof input.extraUsageOff !== "boolean" || typeof input.autoReloadOff !== "boolean") throw new Error("extraUsageOff and autoReloadOff must be booleans");
    const at = this.now();
    const expiresAt = new Date(at.getTime() + this.cfg.attestationMaxAgeDays * 86_400_000).toISOString();
    this.db.prepare("INSERT INTO autopilot_billing_attestations(attested_at, expires_at, extra_usage_off, auto_reload_off, attested_by) VALUES(?,?,?,?,?)")
      .run(at.toISOString(), expiresAt, input.extraUsageOff ? 1 : 0, input.autoReloadOff ? 1 : 0, attestedBy);
    return { attestedAt: at.toISOString(), expiresAt, current: input.extraUsageOff && input.autoReloadOff };
  }
  private attestation() {
    return this.db.prepare("SELECT attested_at, expires_at, extra_usage_off, auto_reload_off FROM autopilot_billing_attestations ORDER BY id DESC LIMIT 1").get() as
      { attested_at: string; expires_at: string; extra_usage_off: number; auto_reload_off: number } | undefined;
  }
  private attestationCurrent(a: { expires_at: string; extra_usage_off: number; auto_reload_off: number } | undefined): boolean {
    return !!a && a.extra_usage_off === 1 && a.auto_reload_off === 1 && Date.parse(a.expires_at) > this.now().getTime();
  }

  /* ----------------------------------------------------------- attempts -- */

  private toAttempt(r: AttemptRow): AutopilotAttempt {
    return {
      id: r.id, itemId: r.item_id, attemptNo: r.attempt_no, reservationId: r.reservation_id,
      ...(r.reservation_sha ? { reservationSha: r.reservation_sha } : {}), ...(r.task_id ? { taskId: r.task_id } : {}),
      state: r.state, ...(r.reason ? { reason: r.reason } : {}), runtimeBudgetMs: r.runtime_budget_ms, runtimeUsedMs: this.usedMs(r.id),
      ...(r.deadline_at ? { deadlineAt: r.deadline_at } : {}), ...(r.deadline_bound ? { deadlineBound: r.deadline_bound } : {}),
      createdAt: r.created_at, updatedAt: r.updated_at, ...(r.final_at ? { finalAt: r.final_at } : {}),
      ...(r.work_base_sha ? { workBaseSha: r.work_base_sha } : {}), ...(r.repo ? { repo: r.repo } : {}), ...(r.base_sha ? { baseSha: r.base_sha } : {}), ...(r.reservation_date ? { reservationDate: r.reservation_date } : {}),
      ...(r.item_revision ? { itemRevision: r.item_revision } : {}), ...(r.backlog_sha ? { backlogSha: r.backlog_sha } : {}),
      ...(r.reservation_outcome ? { reservationOutcome: r.reservation_outcome } : {}),
      ...(r.requeued_at ? { requeuedAt: r.requeued_at } : {}), ...(r.requeued_by ? { requeuedBy: r.requeued_by } : {}),
    };
  }
  private row(id: string): AttemptRow | undefined {
    return this.db.prepare("SELECT * FROM autopilot_attempts WHERE id = ?").get(id) as AttemptRow | undefined;
  }
  private rowOfTask(taskId: string): AttemptRow | undefined {
    return this.db.prepare("SELECT * FROM autopilot_attempts WHERE task_id = ?").get(taskId) as AttemptRow | undefined;
  }
  private currentRow(): AttemptRow | undefined {
    return this.db.prepare(`SELECT * FROM autopilot_attempts WHERE state IN (${NON_FINAL_ATTEMPT_STATES.map(() => "?").join(",")})`).get(...NON_FINAL_ATTEMPT_STATES) as AttemptRow | undefined;
  }
  attempt(id: string): AutopilotAttempt | undefined { const r = this.row(id); return r ? this.toAttempt(r) : undefined; }
  attemptOfTask(taskId: string): AutopilotAttempt | undefined { const r = this.rowOfTask(taskId); return r ? this.toAttempt(r) : undefined; }
  /** The one non-final attempt, if any (invariant 1). */
  currentAttempt(): AutopilotAttempt | undefined { const r = this.currentRow(); return r ? this.toAttempt(r) : undefined; }
  attempts(limit = 50): AutopilotAttempt[] {
    return (this.db.prepare("SELECT * FROM autopilot_attempts ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as AttemptRow[]).map((r) => this.toAttempt(r));
  }
  /** P0-7b: the reservation id of an unresolved external reservation the restore reconciliation recorded for this item, if any. */
  externalReservationOf(itemId: string): string | undefined {
    const r = this.db.prepare("SELECT reservation_id, sha FROM autopilot_externals WHERE kind = 'reservation' AND item_id = ? AND resolved_at IS NULL ORDER BY id LIMIT 1").get(itemId) as { reservation_id: string | null; sha: string | null } | undefined;
    return r ? (r.reservation_id ?? `(no reservation commit, ${r.sha?.slice(0, 12) ?? "?"})`) : undefined;
  }
  /** P0-7c: the external records, unresolved first then newest; resolved ones only when asked. */
  externals(opts: { includeResolved?: boolean } = {}): AutopilotExternal[] {
    const rows = this.db.prepare(`SELECT * FROM autopilot_externals ${opts.includeResolved ? "" : "WHERE resolved_at IS NULL"}
      ORDER BY (resolved_at IS NULL) DESC, id DESC LIMIT 200`).all() as ExternalRow[];
    return rows.map(toExternal);
  }
  /**
   * P0-7c (§C.5): itay's decision on an external record. `dismiss` is the only action: the record
   * stays as history and its item is no longer blocked by it. This does not touch GitHub. The
   * dispatcher still reads the item's `os/<id>` ref before selecting it: while the ref exists the
   * item is reported held (`running`, a manual lane) or `blocked`, never selected, so only a deleted
   * or merged ref makes it eligible again.
   */
  resolveExternal(id: number, action: unknown, note: unknown, by: string): AutopilotExternal {
    if (action !== "dismiss") throw new ExternalInvalid("action must be dismiss");
    if (note !== undefined && (typeof note !== "string" || note.length > 500)) throw new ExternalInvalid("note must be a string of at most 500 characters");
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM autopilot_externals WHERE id = ?").get(id) as ExternalRow | undefined;
      if (!row) throw new ExternalNotFound(`unknown external record ${id}`);
      if (row.resolved_at) throw new Error(`external record ${id} was already ${row.resolution} by ${row.resolved_by} at ${row.resolved_at}`);
      this.db.prepare("UPDATE autopilot_externals SET resolved_at = ?, resolved_by = ?, resolution = 'dismissed', resolution_note = ? WHERE id = ?")
        .run(this.iso(), by, (note as string | undefined)?.trim() || null, id);
      return toExternal(this.db.prepare("SELECT * FROM autopilot_externals WHERE id = ?").get(id) as ExternalRow);
    })();
  }
  /** Whether this task belongs to an autopilot attempt, in any state. */
  owns(taskId: string): boolean { return !!this.rowOfTask(taskId); }

  private setState(id: string, state: AttemptState, reason?: string | null): void {
    const at = this.iso();
    this.db.prepare("UPDATE autopilot_attempts SET state = ?, reason = ?, updated_at = ?, final_at = ? WHERE id = ?")
      .run(state, reason ?? null, at, isFinal(state) ? at : null, id);
  }

  /**
   * Invariant 3: when an attempt goes final, the same transaction cancels its task's open waits
   * and dispatches, so nothing can launch that task afterwards. The task's own state is moved by
   * the caller that knows where it is in the state machine.
   */
  private finalize(attempt: AttemptRow, state: (typeof FINAL_ATTEMPT_STATES)[number], reason: string): void {
    this.setState(attempt.id, state, reason);
    if (!attempt.task_id) return;
    this.db.prepare("UPDATE wait_conditions SET state = 'cancelled' WHERE task_id = ? AND state = 'active'").run(attempt.task_id);
    this.db.prepare("UPDATE dispatches SET phase = 'cancelled', reason = ?, updated_at = ? WHERE task_id = ? AND phase = 'reserved'")
      .run(`autopilot attempt ${state}`, this.iso(), attempt.task_id);
  }

  /**
   * First row of the §C.2.1 table: an intent. P0-6's `selectNext` is the caller; it then creates
   * the ref and calls `admit` or `external`. Refuses while any attempt is non-final (invariant 1,
   * also a unique index) and past the per-item attempt limit.
   */
  reserve(input: {
    itemId: string; reservationId: string; reservationSha?: string;
    /** P0-6: the intent's provenance, persisted before any GitHub request. */
    repo?: string; baseSha?: string; reservationDate?: string; itemRevision?: string; backlogSha?: string;
  }, ticket?: TaskTicket): AutopilotAttempt {
    if (!input.itemId || !input.reservationId) throw new Error("an attempt needs an item id and a reservation id");
    return admitted(this.db, this.d.admission, ticket, () => {
      const open = this.currentRow();
      if (open) throw new Error(`attempt ${open.id} is ${open.state}; the autopilot runs one attempt at a time`);
      const last = (this.db.prepare("SELECT MAX(attempt_no) AS n FROM autopilot_attempts WHERE item_id = ?").get(input.itemId) as { n: number | null }).n ?? 0;
      if (last >= this.cfg.attemptsPerItem) throw new Error(`item ${input.itemId} has used its ${this.cfg.attemptsPerItem} attempt(s)`);
      const id = `apa_${randomUUID()}`;
      const at = this.iso();
      this.db.prepare(`INSERT INTO autopilot_attempts(id, item_id, attempt_no, reservation_id, reservation_sha, state, runtime_budget_ms, created_at, updated_at,
        repo, base_sha, reservation_date, item_revision, backlog_sha)
        VALUES(?,?,?,?,?,'reserving',?,?,?,?,?,?,?,?)`).run(id, input.itemId, last + 1, input.reservationId, input.reservationSha ?? null, this.cfg.runtimeBudgetMs, at, at,
        input.repo ?? null, input.baseSha ?? null, input.reservationDate ?? null, input.itemRevision ?? null, input.backlogSha ?? null);
      this.d.admission?.issue("autopilot_attempt", id, ticket);
      return this.toAttempt(this.row(id)!);
    });
  }

  /**
   * P0-6 (§C.2.2): the ref is ours. Still `reserving`: `admit` moves it on with the task. `sha` is
   * the reservation commit the branch starts from (GitHub's answer to the commit create, or an
   * earlier attempt's commit when a retry reuses its ref), which the task is based on and the
   * publication leases against.
   */
  reservationOwned(attemptId: string, sha: string, outcome: "created" | "owned" | "reused"): AutopilotAttempt {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("a reservation SHA is a full commit SHA");
    return this.db.transaction(() => {
      const row = this.row(attemptId);
      if (row?.state !== "reserving") throw new Error(`attempt ${attemptId} is ${row?.state ?? "unknown"}, not reserving`);
      this.db.prepare("UPDATE autopilot_attempts SET reservation_sha = ?, reservation_outcome = ?, updated_at = ? WHERE id = ?").run(sha, outcome, this.iso(), attemptId);
      return this.toAttempt(this.row(attemptId)!);
    })();
  }

  /** P0-6: a reservation that cannot go on (a ref of ours that carries work, an inconsistent answer). `reserving` → `failed`. */
  reservationFailed(attemptId: string, reason: string): AutopilotAttempt {
    return this.db.transaction(() => {
      const row = this.row(attemptId);
      if (row?.state !== "reserving") throw new Error(`attempt ${attemptId} is ${row?.state ?? "unknown"}, not reserving`);
      this.finalize(row, "failed", reason);
      return this.toAttempt(this.row(attemptId)!);
    })();
  }

  /** P0-6: every attempt of an item, newest first. */
  attemptsOfItem(itemId: string): AutopilotAttempt[] {
    return (this.db.prepare("SELECT * FROM autopilot_attempts WHERE item_id = ? ORDER BY attempt_no DESC").all(itemId) as AttemptRow[]).map((r) => this.toAttempt(r));
  }
  /** P0-6: the attempt that made a reservation, by the id its reservation commit carries. */
  attemptOfReservation(reservationId: string): AutopilotAttempt | undefined {
    const r = this.db.prepare("SELECT * FROM autopilot_attempts WHERE reservation_id = ?").get(reservationId) as AttemptRow | undefined;
    return r ? this.toAttempt(r) : undefined;
  }
  /**
   * P0-6 (§C.2.2 lineage): the commit an autopilot task's worktree is created at. The
   * orchestrator uses it instead of the composer's base, so a stale local HEAD never matters.
   */
  baseCommitOf(taskId: string): string | undefined {
    const row = this.rowOfTask(taskId);
    return row?.work_base_sha ?? row?.reservation_sha ?? undefined;
  }

  /**
   * A reused reservation can be far behind the base branch. The dispatcher records the merge of the
   * current base into it here, and the task starts there; `reservation_sha` stays the ref's head.
   */
  setWorkBase(attemptId: string, sha: string): AutopilotAttempt {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("a work base is a full commit SHA");
    return this.db.transaction(() => {
      const row = this.row(attemptId);
      if (row?.state !== "reserving") throw new Error(`attempt ${attemptId} is ${row?.state ?? "unknown"}, not reserving`);
      this.db.prepare("UPDATE autopilot_attempts SET work_base_sha = ?, updated_at = ? WHERE id = ?").run(sha, this.iso(), attemptId);
      return this.toAttempt(this.row(attemptId)!);
    })();
  }

  /**
   * Agentic OS C2b-3: an operator ends a `reserving` attempt whose admission generation is over, after the
   * dispatcher looked for its ref. `cancelled`, so the item is retried only by a requeue in the current generation.
   * A ref of ours is recorded and kept: the retry reuses it. Allowed under a hold, since it only stops work.
   */
  reservationAbandoned(attemptId: string, reason: string, ref?: { sha: string; outcome: "owned" }): AutopilotAttempt {
    return this.db.transaction(() => {
      const row = this.row(attemptId);
      if (row?.state !== "reserving") throw new Error(`attempt ${attemptId} is ${row?.state ?? "unknown"}, not reserving`);
      if (!this.reservationIsStale(attemptId)) throw new Error(`attempt ${attemptId} belongs to the current admission generation; the dispatcher finishes it`);
      if (ref) this.reservationOwned(attemptId, ref.sha, ref.outcome);
      this.finalize(row, "cancelled", reason);
      return this.toAttempt(this.row(attemptId)!);
    }).immediate();
  }
  /**
   * Agentic OS C2c: the ticket for what follows an attempt's session (acceptance, publication). It is still the work
   * of the request that session ran under, or of the operator who last continued the attempt. Null when neither is
   * current, so what a close stopped stays parked after the reopen.
   */
  phaseTicket(attemptId: string): TaskTicket {
    const gate = this.d.admission;
    if (!gate) return null;
    const session = this.db.prepare(`SELECT e.attempt_id FROM autopilot_sessions s JOIN execution_attempts e ON e.session_id = s.session_id
      WHERE s.attempt_id = ? ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1`).get(attemptId) as { attempt_id: string } | undefined;
    const tickets = [gate.issued("autopilot_attempt", attemptId), session ? gate.issued("attempt", session.attempt_id) : null];
    return tickets.find((t) => gate.holds(t)) ?? null;
  }
  /** `autopilot.operate`: an attempt whose acceptance or publication a close stopped may go on, under the ticket of this request. It starts nothing itself. */
  continueAttempt(attemptId: string, ticket?: TaskTicket): AutopilotAttempt {
    const gate = this.d.admission;
    if (!gate) throw new Error("the workspace has no admission gate");
    return admitted(this.db, gate, ticket, () => {
      const row = this.row(attemptId);
      if (!row) throw new AttemptNotFound(`unknown attempt ${attemptId}`);
      const waits = ["settled", "accepting", "accepted", "publishing"].includes(row.state) || (row.state === "suspended" && !!row.task_id && this.taskState(row.task_id) === "COMPLETED");
      if (!waits) throw new Error(`attempt ${attemptId} is ${row.state}; it does not wait for acceptance or publication`);
      if (this.db.prepare("SELECT 1 FROM acceptance_runs WHERE attempt_id = ? AND state IN ('preparing','running')").get(attemptId)) throw new Error(`an acceptance run of attempt ${attemptId} is still running`);
      if (gate.holds(this.phaseTicket(attemptId))) throw new Error(`attempt ${attemptId} is not held; the dispatcher drives it`);
      gate.renew(attemptId, ticket);
      return this.toAttempt(row);
    });
  }

  /** Whether the generation this attempt was reserved in is over. Never in the unguarded composition. */
  reservationIsStale(attemptId: string): boolean {
    return !!this.d.admission?.over(this.d.admission.issued("autopilot_attempt", attemptId));
  }

  /** `reserving` → `external`: the ref belongs to another lane. Never re-run. */
  external(attemptId: string): AutopilotAttempt {
    return this.db.transaction(() => {
      const row = this.row(attemptId);
      if (row?.state !== "reserving") throw new Error(`attempt ${attemptId} is ${row?.state ?? "unknown"}, not reserving`);
      this.finalize(row, "external", "foreign reservation");
      return this.toAttempt(this.row(attemptId)!);
    })();
  }

  /**
   * `reserving` → `admitted`, once the reservation is owned. The task, its pool wait and the
   * attempt's `task_id` commit in ONE transaction (invariant 2): a crash leaves either all three
   * or an attempt that is still `reserving`. The task runs as the agent user, always.
   */
  admit(attemptId: string, task: Pick<CreateTaskInput, "goal" | "repoPath" | "constraints" | "profile">, ticket?: TaskTicket): AutopilotAttempt {
    const scheduler = this.scheduler;
    if (!scheduler) throw new Error("the autopilot has no scheduler");
    if (!task.repoPath) throw new Error("an autopilot task needs a repository");
    const taskId = admitted(this.db, this.d.admission, ticket, (): string => {
      const row = this.row(attemptId);
      if (row?.state !== "reserving") throw new Error(`attempt ${attemptId} is ${row?.state ?? "unknown"}, not reserving`);
      const created = this.d.tasks.create({ ...task, runAs: "agent" }, ticket);
      scheduler.attach(created.taskId, { kind: "resource", resource: this.cfg.pool, units: 1, reason: `autopilot item ${row.item_id} attempt ${row.attempt_no}` }, ticket);
      this.db.prepare("UPDATE autopilot_attempts SET state = 'admitted', task_id = ?, updated_at = ? WHERE id = ?").run(created.taskId, this.iso(), attemptId);
      return created.taskId;
    });
    scheduler.publish(taskId);
    return this.attempt(attemptId)!;
  }

  /**
   * P0-5 (§C.2.1 publication rows, §C.2.4): the publisher moves the attempt through the states it
   * owns. Called inside the publisher's own transaction, so the attempt and the publication move
   * together. Anything outside these edges is a bug and throws.
   */
  publicationMoved(attemptId: string, to: "publishing" | "publish_uncertain" | "published" | "closed" | "conflict" | "failed" | "cancelled", reason?: string): void {
    const row = this.row(attemptId);
    if (!row) throw new Error(`attempt ${attemptId} does not exist`);
    if (row.state === to) return;
    const allowed: Record<string, readonly string[]> = {
      accepted: ["publishing"],
      publishing: ["publish_uncertain", "published", "closed", "conflict", "failed", "cancelled"],
      // `publishing` is the operator's `retry`; `cancelled` is `abandon`.
      publish_uncertain: ["publishing", "published", "closed", "conflict", "failed", "cancelled"],
    };
    if (!allowed[row.state]?.includes(to)) throw new Error(`attempt ${attemptId} is ${row.state}; a publication cannot move it to ${to}`);
    if (isFinal(to)) this.finalize(row, to as (typeof FINAL_ATTEMPT_STATES)[number], reason ?? to);
    else this.setState(attemptId, to, reason ?? null);
  }

  /** Autopilot run state, for the publisher's re-check before each mutation (§C.2.4). */
  runState(): "stopped" | "draining" | "running" {
    return (this.db.prepare("SELECT status FROM autopilot_state WHERE id = 1").get() as { status: "stopped" | "draining" | "running" }).status;
  }

  /* ------------------------------------------------------------ runtime -- */

  private usedMs(attemptId: string): number {
    return (this.db.prepare("SELECT COALESCE(SUM(ms),0) AS ms FROM autopilot_runtime WHERE attempt_id = ?").get(attemptId) as { ms: number }).ms;
  }
  private liveSession(attemptId: string): string | undefined {
    return (this.db.prepare(`SELECT s.session_id AS id FROM autopilot_sessions s JOIN runs r ON r.id = s.session_id
      WHERE s.attempt_id = ? AND r.ended_at IS NULL LIMIT 1`).get(attemptId) as { id: string } | undefined)?.id;
  }

  /**
   * Invariant 4: one runtime row per ended session, keyed by the session, so it is written once
   * however many times settlement, a launch check and a boot each ask. The time is the session's
   * own `runs` start to end (one clock, the runner's). A session still live is not counted yet;
   * one with no `runs` row never ran a provider and counts nothing.
   */
  private syncRuntime(attemptId?: string): void {
    const rows = this.db.prepare(`SELECT s.session_id, s.attempt_id, r.started_at, r.ended_at, r.id AS run_id FROM autopilot_sessions s
      LEFT JOIN runs r ON r.id = s.session_id
      WHERE NOT EXISTS (SELECT 1 FROM autopilot_runtime t WHERE t.session_id = s.session_id) AND (? IS NULL OR s.attempt_id = ?)`)
      .all(attemptId ?? null, attemptId ?? null) as Array<{ session_id: string; attempt_id: string; started_at: string | null; ended_at: string | null; run_id: string | null }>;
    for (const r of rows) {
      if (r.run_id && !r.ended_at) continue; // still live
      const ms = r.run_id && r.started_at && r.ended_at ? Date.parse(r.ended_at) - Date.parse(r.started_at) : 0;
      this.db.prepare("INSERT OR IGNORE INTO autopilot_runtime(session_id, attempt_id, ms, recorded_at) VALUES(?,?,?,?)")
        .run(r.session_id, r.attempt_id, Number.isFinite(ms) ? Math.max(0, ms) : 0, this.iso());
    }
  }

  /* ------------------------------------------------------- launch check -- */

  /**
   * §C.2.3: the one check, run early (`startTask`, beside `assertLaunchClaim`) and final (the
   * runner, after the start queue, immediately before `adapter.start`). Undefined for a task that
   * is not the autopilot's. Throws `AutopilotLaunchRefused` otherwise, or returns the absolute
   * deadline this launch runs under: `min(now + budget − used, closes_at − graceMs)`, recomputed
   * every time, so a replayed request never reuses a stored timeout.
   *
   * The final pass also commits what "a provider started" means for the attempt, in the same
   * transaction as the checks: `running`, the window charge if this is the attempt's first launch
   * in the window, and the session's row. `precheck` runs every check and writes nothing: the
   * runner's early refusal and the read half of the provider-entry commit (qcq-04b, packet 2.4.1
   * step 3), which then calls the `final` pass only after every other refusal has passed.
   */
  launchCheck(taskId: string, dispatchId: string | undefined, phase: "early" | "precheck" | "final", ctx: { composed: boolean; sessionId?: string }): AutopilotLaunch | undefined {
    return this.db.transaction((): AutopilotLaunch | undefined => {
      const attempt = this.rowOfTask(taskId);
      if (!attempt) return undefined;
      const refuse = (reason: AutopilotRefusalReason, detail: string): never => { throw new AutopilotLaunchRefused(taskId, reason, detail); };
      const nowMs = this.now().getTime();

      // 1. The attempt is non-final and owns this task (invariant 3).
      if (isFinal(attempt.state)) refuse("not_owner", `attempt ${attempt.id} is ${attempt.state}`);
      this.syncRuntime(attempt.id);
      const live = this.liveSession(attempt.id);
      if (live && live !== ctx.sessionId) refuse("host_busy", `session ${live} of this attempt is still live`);
      if (!["admitted", "suspended", "running"].includes(attempt.state)) refuse("not_owner", `attempt ${attempt.id} is ${attempt.state}; nothing launches from there`);

      // 2. The dispatch's attempt (qcq-04a, packet 2.3.2) requires the autopilot pool and holds a live
      // claim with this dispatch for every requirement it lists.
      const requirements = dispatchId ? this.db.prepare(`SELECT r.resource, r.units,
          (SELECT c.units FROM resource_claims c WHERE c.attempt_id = a.attempt_id AND c.resource = r.resource AND c.dispatch_id = a.dispatch_id AND c.released_at IS NULL) AS held
        FROM execution_attempts a JOIN attempt_requirements r ON r.attempt_id = a.attempt_id
        WHERE a.dispatch_id = ? AND a.task_id = ?`).all(dispatchId, taskId) as { resource: string; units: number; held: number | null }[] : [];
      if (!dispatchId || !requirements.some((r) => r.resource === this.cfg.pool) || requirements.some((r) => (r.held ?? 0) < r.units)) {
        refuse("not_owner", `dispatch ${dispatchId ?? "(none)"} holds no live ${this.cfg.pool} claim for the task`);
      }

      // 3. The autopilot is running.
      const status = (this.db.prepare("SELECT status FROM autopilot_state WHERE id = 1").get() as { status: string }).status;
      if (status !== "running") refuse("stopped", `autopilot is ${status}`);

      // 4. Inside an open window with at least minSliceMs left.
      const window = this.openWindowRow();
      if (!window) refuse("window_closed", "no window is open");
      const closesMs = Date.parse(window!.closes_at);
      if (closesMs - nowMs < this.cfg.minSliceMs) refuse("window_closed", `the window closes in ${closesMs - nowMs} ms, below minSliceMs ${this.cfg.minSliceMs}`);
      // P0-7b (§C.5): a window that was open when a restore was detected is exhausted.
      const restore = restoreInsideWindow(this.db, window!.opens_at, window!.closes_at);
      if (restore) refuse("window_closed", `restore ${restore} was detected inside window ${window!.id}; nothing launches until the next window`);

      // 5. Attempt budget left.
      const remainingBudget = attempt.runtime_budget_ms - this.usedMs(attempt.id);
      if (remainingBudget <= 0) refuse("budget_exhausted", `attempt used ${attempt.runtime_budget_ms - remainingBudget} of ${attempt.runtime_budget_ms} ms`);

      // 6. The window charge is present or chargeable.
      const charged = !!this.db.prepare("SELECT 1 FROM autopilot_window_charges WHERE window_id = ? AND attempt_id = ?").get(window!.id, attempt.id);
      const count = (this.db.prepare("SELECT COUNT(*) AS n FROM autopilot_window_charges WHERE window_id = ?").get(window!.id) as { n: number }).n;
      if (!charged && count >= window!.max_items) refuse("window_closed", `window count: ${count} of ${window!.max_items} items already charged`);

      // 7. The billing attestation is current.
      if (!this.attestationCurrent(this.attestation())) refuse("billing_expired", "no current billing attestation");

      // 8. The host gate passes. A probe that throws is unreadable, and unreadable is not admitted.
      let host: { ok: true } | { ok: false; detail: string };
      try { host = this.d.hostGate?.() ?? { ok: true }; } catch (err) { host = { ok: false, detail: `host gate unreadable: ${err instanceof Error ? err.message : String(err)}` }; }
      if (!host.ok) refuse("host_busy", host.detail);

      // 9. Composition is a verified revision, never route-only.
      if (!ctx.composed) refuse("composition_unavailable", "the dispatch carries no composition revision");

      const byBudget = nowMs + remainingBudget;
      const byWindow = closesMs - this.cfg.graceMs;
      const deadlineAtMs = Math.min(byBudget, byWindow);
      if (deadlineAtMs - nowMs < 1000) refuse("window_closed", "no runtime left before the window's grace period");
      const bound = byBudget <= byWindow ? "budget" as const : "window" as const;

      if (phase === "final") {
        if (!ctx.sessionId) throw new Error("the final launch check needs the session id");
        const at = this.iso();
        const deadlineAt = new Date(deadlineAtMs).toISOString();
        this.db.prepare("UPDATE autopilot_attempts SET state = 'running', reason = NULL, deadline_at = ?, deadline_bound = ?, updated_at = ? WHERE id = ?")
          .run(deadlineAt, bound, at, attempt.id);
        this.db.prepare("INSERT OR IGNORE INTO autopilot_window_charges(window_id, attempt_id, charged_at) VALUES(?,?,?)").run(window!.id, attempt.id, at);
        this.db.prepare("INSERT OR REPLACE INTO autopilot_sessions(session_id, attempt_id, window_id, admitted_at, deadline_at) VALUES(?,?,?,?,?)")
          .run(ctx.sessionId, attempt.id, window!.id, at, deadlineAt);
      }
      return { attemptId: attempt.id, windowId: window!.id, deadlineAtMs, remainingMs: deadlineAtMs - nowMs, bound };
    })();
  }

  /**
   * The runner's `beforeProviderStart` hook (§C.2.3 final check). `refuse` means no provider
   * process may be created for this session; the reason is kept until the session settles.
   */
  beforeProviderStart(request: ExecutionRequest, sessionId: string, phase: "precheck" | "final" = "final"): { remainingMs: number } | { refuse: AutopilotRefusalReason; detail: string } | undefined {
    try {
      const launch = this.launchCheck(request.taskId, request.executionRequestId, phase, { composed: !!request.compositionRevisionId, sessionId });
      return launch ? { remainingMs: launch.remainingMs } : undefined;
    } catch (err) {
      if (!(err instanceof AutopilotLaunchRefused)) throw err;
      this.finalRefusals.set(sessionId, err.reason);
      return { refuse: err.reason, detail: err.detail };
    }
  }
  /** Test-and-clear: the reason this session was refused at the final check, if it was. */
  takeFinalRefusal(sessionId: string): AutopilotRefusalReason | undefined {
    const reason = this.finalRefusals.get(sessionId);
    this.finalRefusals.delete(sessionId);
    return reason;
  }

  /**
   * The attempt's side of a refused launch, and the wait the scheduler must write (§C.2.3 table).
   * Called INSIDE the scheduler's park transaction, so the attempt, the dispatch and the wait
   * move together.
   *
   * Two readings the table leaves open, decided here:
   * - `budget_exhausted` ends the attempt (`failed`) and its task. An attempt's budget never
   *   refills, and invariant 3 forbids a final attempt's task from launching, so a time wait
   *   would be a wait that can never be granted.
   * - `window_closed` with no later window on record holds in `WAITING_INPUT`: there is no time
   *   to wait until. Adding a window and releasing continues it.
   */
  refused(taskId: string, reason: AutopilotRefusalReason): AutopilotPark {
    const attempt = this.rowOfTask(taskId);
    if (!attempt || isFinal(attempt.state)) return { kind: "cancel" };
    const hold = (): AutopilotPark => {
      // An attempt that has launched before and cannot now is `suspended`; one that never has stays `admitted`.
      this.setState(attempt.id, this.hasLaunched(attempt.id) ? "suspended" : "admitted", reason);
      return { kind: "hold" };
    };
    switch (reason) {
      case "not_owner":
        this.finalize(attempt, "cancelled", reason);
        return { kind: "cancel" };
      case "budget_exhausted":
        this.finalize(attempt, "failed", reason);
        return { kind: "fail" };
      case "host_busy":
        this.setState(attempt.id, this.hasLaunched(attempt.id) ? "suspended" : "admitted", reason);
        return { kind: "time", notBefore: new Date(this.now().getTime() + this.cfg.hostRetryMs).toISOString() };
      case "window_closed": {
        const next = this.nextOpening();
        if (!next) return hold();
        this.setState(attempt.id, this.hasLaunched(attempt.id) ? "suspended" : "admitted", reason);
        return { kind: "time", notBefore: next };
      }
      case "stopped":
      case "billing_expired":
      case "composition_unavailable":
        return hold();
    }
  }
  private hasLaunched(attemptId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM autopilot_sessions WHERE attempt_id = ?").get(attemptId);
  }

  /** The reason a task is held in `WAITING_INPUT` by a typed park, if it is. Only `release` continues it. */
  heldReason(taskId: string): string | undefined {
    const attempt = this.rowOfTask(taskId);
    const task = this.d.tasks.get(taskId);
    if (!attempt || isFinal(attempt.state) || task?.state !== "WAITING_INPUT" || !attempt.reason) return undefined;
    return (AUTOPILOT_REFUSAL_REASONS as readonly string[]).includes(attempt.reason) ? attempt.reason : undefined;
  }

  /**
   * `autopilot.operate`: put the held attempt's task back in the pool queue. It does not launch
   * anything: the task waits its turn and passes both checks like any other launch, so releasing
   * while the cause still holds parks it again.
   */
  release(ticket?: TaskTicket): { taskId: string; reason: string } {
    const scheduler = this.scheduler;
    if (!scheduler) throw new Error("the autopilot has no scheduler");
    const attempt = this.currentRow();
    const reason = attempt?.task_id ? this.heldReason(attempt.task_id) : undefined;
    if (!attempt?.task_id || !reason) throw new Error("no autopilot task is held");
    scheduler.autopilotRelease(attempt.task_id, ticket);
    return { taskId: attempt.task_id, reason };
  }

  /* --------------------------------------------------------- settlement -- */

  /**
   * Whether this session was cut by the window (§C.2.5): it ended at or after the deadline it
   * was admitted under, that deadline was the window's, and it did not complete. The attempt is
   * then `suspended`, not failed. A session the plane never saw end (systemd killed the scope
   * while the plane was down) reads the same way from the recovered result.
   */
  cutByWindow(taskId: string, sessionId: string, result: ExecutionResult): boolean {
    if (result.outcome !== "timed_out" && result.outcome !== "failed") return false;
    const attempt = this.rowOfTask(taskId);
    if (attempt?.state !== "running" || attempt.deadline_bound !== "window") return false;
    const session = this.db.prepare("SELECT deadline_at FROM autopilot_sessions WHERE session_id = ? AND attempt_id = ?").get(sessionId, attempt.id) as { deadline_at: string } | undefined;
    return !!session && this.now().getTime() >= Date.parse(session.deadline_at) - 5000;
  }

  /**
   * After the orchestrator settled a session of an autopilot task, whatever it decided: write the
   * session's runtime row, then move a `running` attempt by where its task now is (§C.2.1).
   * An attempt a park, a stop or an approval refusal already moved is left alone.
   */
  afterSettle(taskId: string): void {
    let settled = false;
    this.db.transaction(() => {
      const attempt = this.rowOfTask(taskId);
      if (!attempt) return;
      this.syncRuntime(attempt.id);
      if (attempt.state !== "running" || this.liveSession(attempt.id)) return;
      const state = this.d.tasks.get(taskId)?.state as TaskState | undefined;
      if (state === "COMPLETED") { this.setState(attempt.id, "settled"); settled = true; }
      else if (state === "FAILED") this.finalize(attempt, "failed", this.failureCause(taskId));
      else if (state === "CANCELLED") this.finalize(attempt, "cancelled", "task cancelled");
      // More work is needed (a quota re-park, a context continuation, a failover) or a person is.
      else if (state && !isTerminal(state)) this.setState(attempt.id, "admitted", attempt.reason);
    })();
    if (settled) try { this.onSettled?.(); } catch { /* a trigger; the dispatcher's timer covers a lost one */ }
  }

  /**
   * Why a task that had a session failed, for the attempt's reason (G5 retro: four attempts ended
   * as a bare `task failed`). It is what the plane already stored, never a guess: the latest
   * session result's failure kind and message, or, for a session that completed, that the task's
   * checks did not pass. Redacted and capped; with no session result the reason stays `task failed`.
   */
  private failureCause(taskId: string): string {
    const row = this.db.prepare(
      `SELECT e.outcome, e.result FROM execution_results e JOIN runs r ON r.id = e.session_id
        WHERE r.task_id = ? ORDER BY e.at DESC, e.rowid DESC LIMIT 1`,
    ).get(taskId) as { outcome: string; result: string } | undefined;
    if (!row) return "task failed";
    let detail: string;
    try {
      const failure = (JSON.parse(row.result) as ExecutionResult).failure;
      detail = failure ? `${failure.kind}: ${failure.message}` : row.outcome === "completed" ? "session completed, verification did not pass" : `session ${row.outcome}`;
    } catch {
      detail = `session ${row.outcome}`;
    }
    const text = redactSecrets(detail.replace(/\s+/g, " ").trim());
    return `task failed: ${text.length > 200 ? `${text.slice(0, 199)}…` : text}`;
  }

  /**
   * P0-6: a task that ends before any session starts (a launch refusal, a stale capability record,
   * a worktree or adapter failure) never reaches `afterSettle`, so its `admitted` attempt would
   * wait for ever and hold the one attempt slot. The dispatcher calls this for an `admitted`
   * attempt: a FAILED or CANCELLED task with no live session ends it (§C.2.1: `failed` or
   * `cancelled`), and the per-item retry rule applies as for any other failure.
   */
  taskEndedBeforeStart(attemptId: string): AutopilotAttempt | undefined {
    return this.db.transaction(() => {
      const attempt = this.row(attemptId);
      // `suspended` too: a held attempt (a typed park) whose task an operator then cancelled would
      // otherwise stay suspended for ever, and `requeue` needs a cancelled attempt.
      if (!attempt || (attempt.state !== "admitted" && attempt.state !== "suspended") || !attempt.task_id || this.liveSession(attempt.id)) return undefined;
      const state = this.d.tasks.get(attempt.task_id)?.state as TaskState | undefined;
      const when = attempt.state === "suspended" ? "while suspended" : "before a session started";
      if (state === "FAILED") this.finalize(attempt, "failed", `task failed ${when}`);
      else if (state === "CANCELLED") this.finalize(attempt, "cancelled", `task cancelled ${when}`);
      else return undefined;
      return this.attempt(attemptId);
    })();
  }

  /** P0-6: the attempt's task state, for the dispatcher (a `suspended` attempt with a completed task goes to acceptance). */
  taskState(taskId: string): TaskState | undefined {
    return this.d.tasks.get(taskId)?.state as TaskState | undefined;
  }

  /**
   * Operator requeue of a `blocked` or `cancelled` attempt (first live run: an expired approval ended an
   * attempt `blocked`, which nothing retries; an operator cancels a parked task to free the slot). The
   * attempt stays final; it is marked requeued, which makes it retryable like `failed`, and it still
   * counts toward `attemptsPerItem`.
   */
  requeue(attemptId: string, by: string): AutopilotAttempt {
    return this.db.transaction(() => {
      const attempt = this.row(attemptId);
      if (!attempt) throw new Error(`unknown attempt ${attemptId}`);
      if (attempt.state !== "blocked" && attempt.state !== "cancelled") throw new Error(`attempt ${attemptId} is ${attempt.state}; only a blocked or cancelled attempt can be requeued`);
      if (attempt.requeued_at) throw new Error(`attempt ${attemptId} was already requeued`);
      this.db.prepare("UPDATE autopilot_attempts SET requeued_at = ?, requeued_by = ? WHERE id = ?").run(this.iso(), by, attemptId);
      return this.toAttempt(this.row(attemptId)!);
    })();
  }

  /**
   * §C.2.8: a denied or expired approval in an unattended run. One transaction: the attempt is
   * `blocked` (not retried) and the task's waits and dispatches are cancelled. Returns true when
   * the session must be cancelled, which the runner then does through its own cancel path.
   */
  approvalRefused(taskId: string, kind: "denied" | "expired"): boolean {
    return this.db.transaction((): boolean => {
      const attempt = this.rowOfTask(taskId);
      if (!attempt) return false;
      if (!isFinal(attempt.state)) this.finalize(attempt, "blocked", `approval ${kind}`);
      return true;
    })();
  }

  /**
   * P0-7b (§C.5): the restore reconciliation's rule for a `running` attempt whose session did not
   * survive (no live `runs` row): the session was cut, as by a window close (§C.2.1 `running` →
   * `suspended`). It resumes in a later window and is charged again there. Nothing launches here.
   * Returns false when the attempt is not `running` or a session of it is still live.
   */
  suspendLostSession(attemptId: string, reason: string): boolean {
    return this.db.transaction((): boolean => {
      const attempt = this.row(attemptId);
      if (attempt?.state !== "running") return false;
      this.syncRuntime(attempt.id);
      if (this.liveSession(attempt.id)) return false;
      this.setState(attempt.id, "suspended", reason);
      return true;
    })();
  }

  /**
   * P0-7b (§C.5): a `reserving` attempt whose reservation commit the reconciliation found at the
   * head of `os/<item>`'s history: record the SHA so the dispatcher admits instead of creating
   * again. Same rule as an owned 422 (§C.2.2). No-op when the outcome is already recorded.
   */
  reattachReservation(attemptId: string, sha: string): boolean {
    const row = this.row(attemptId);
    if (row?.state !== "reserving" || row.reservation_outcome) return false;
    this.reservationOwned(attemptId, sha, "owned");
    return true;
  }

  /**
   * Boot: runtime rows for sessions that ended while the plane was down, and attempts left
   * `running` by a crash moved by where their task is. Called after Harness recovery has settled
   * every session, and before the scheduler dispatches anything.
   */
  reconcileOnBoot(resumeOffered?: (sessionId: string) => boolean): void {
    this.syncRuntime();
    for (const r of this.db.prepare("SELECT id, task_id FROM autopilot_attempts WHERE state = 'running' AND task_id IS NOT NULL").all() as { id: string; task_id: string }[]) {
      this.afterSettle(r.task_id);
      if (resumeOffered) this.suspendResumeOffered(r.id, resumeOffered);
    }
  }

  /**
   * G3 (§C.2.1, §C.5): boot after a crash mid-session. Harness recovery offered the dead plane's
   * session for resume, so its `runs` row stays live and `afterSettle` leaves the attempt `running`
   * though nothing runs. When every live session of a `running` attempt is such an offer, the
   * session was cut, as by a window close: the attempt is `suspended` (the same rule
   * `suspendLostSession` applies after a restore), and each lost session gets its runtime row now,
   * counted from its start to the boot or its deadline, whichever is earlier. That is an upper
   * bound: on the host the scope cannot outlive the deadline (`RuntimeMaxSec`), and the plane
   * cannot know when the session stopped. Nothing launches here; a resume goes through the restart
   * route and the launch check, which charges a window at most once.
   */
  private suspendResumeOffered(attemptId: string, resumeOffered: (sessionId: string) => boolean): boolean {
    return this.db.transaction((): boolean => {
      const attempt = this.row(attemptId);
      if (attempt?.state !== "running") return false;
      const live = this.db.prepare(`SELECT s.session_id, s.deadline_at, r.started_at FROM autopilot_sessions s JOIN runs r ON r.id = s.session_id
        WHERE s.attempt_id = ? AND r.ended_at IS NULL`).all(attemptId) as Array<{ session_id: string; deadline_at: string; started_at: string | null }>;
      if (!live.length || !live.every((s) => resumeOffered(s.session_id))) return false;
      const nowMs = this.now().getTime();
      for (const s of live) {
        const end = Math.min(nowMs, Date.parse(s.deadline_at));
        const ms = s.started_at ? end - Date.parse(s.started_at) : 0;
        this.db.prepare("INSERT OR IGNORE INTO autopilot_runtime(session_id, attempt_id, ms, recorded_at) VALUES(?,?,?,?)")
          .run(s.session_id, attemptId, Number.isFinite(ms) ? Math.max(0, ms) : 0, this.iso());
      }
      this.setState(attemptId, "suspended", "plane restarted mid-session; recovery offered a resume");
      return true;
    })();
  }
}
