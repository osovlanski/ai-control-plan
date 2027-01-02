import { HandoffService } from './harness/handoff.js';
import { randomUUID } from 'node:crypto';
import { canTransition, PERSONAL_SCHEDULING_POLICY, WORK_SCHEDULING_POLICY, isTerminal, type AssistantId, redactValue, type ContinuationIntent, type Dispatch, type DispatchOrigin, type PauseKind, type TaskIntent, type TaskState, type OnDependencyFailure, type ResourcePool, type RoutingExplanation, type SchedulerEvent, type WaitInput, type WaitCondition, type WindowBound, windowState } from '@agent-plane/core';
import type { Db } from '../db/index.js';
import type { ResolvedConfig } from '../config.js';
import { clearChoiceStands, clearMoveUpEnded } from './clear-trial.js';
import type { TaskStore } from './tasks.js';
import { cancelParts } from './plan-cancel.js';
import { SiblingBaseError, type SiblingBase } from './sibling-base.js';
import { directPlan, RevisionRequiredError, type DirectPlan, type DispatchComposition, type Orchestrator, type RecomposeOrigin } from './orchestrator.js';
import type { QuotaProbeService } from './quota-probe.js';
import { ScheduleService } from './schedules.js';
import { AutopilotLaunchRefused, type AutopilotPark, type AutopilotRefusalReason } from './autopilot.js';
import type { TaskEventBus } from './sse.js';
import { ADMISSION_BLOCKED, AdmissionBlocked, admitted, type TaskAdmission, type TaskTicket } from './task-admission.js';
import { sizePolicy } from "./router.js";
import { windowRecheckDepsOf, ADMISSION_REFUSAL, AttemptStore, WINDOW_HOLD_REFUSALS, WINDOW_REPARK_REFUSALS, announceReleased, attemptStatuses, configureAccounts, configureAdmission, configureBarrier, isWindowHold, onClaimsReleased, windowRecheck, type AttemptRow, type AttemptStatus, type Released } from './attempts.js';
import { exitEvidence } from './exit-evidence.js';
import type { ParkedEntryRefusal } from './harness/session-runner.js';
import { DEFAULT_ACCOUNTS, accountConfigHash, accountHashCompatible, accountKey, accountLimit, type ResolvedAccountsConfig } from './accounts.js';

/** R's outcome (qcq-04b, packet 2.4). */
type Reservation = { outcome: 'held' } | { outcome: 'waiting'; reason: string } | { outcome: 'refused' };

const RECHECK_MS = 60_000;
/** Past a provider's stated reset, so a wake never lands before the quota evidence has cleared. */
const QUOTA_RESET_MARGIN_MS = 5_000;
const RECOVERY_WINDOW_MS = 60_000;
const DEFAULT_MAX_AUTO_WAKES = 3;
/** `created_by` of the condition a stopped manual handoff parks its task on. */
const HANDOFF_PARK = 'handoff';
/** A failed dependency is not the scheduler's decision to make on its own. */
const DEFAULT_ON_DEPENDENCY_FAILURE: OnDependencyFailure = 'wait-input';

export type Actor = 'timer' | 'event' | 'operator';


/**
 * The confirm origin a dispatch recomposes under. A continuation deferred for a pool slot is a
 * failover or a manual handoff whatever wake granted it; otherwise the dispatch's own origin.
 */
function recomposeOrigin(origin: DispatchOrigin, intent: ContinuationIntent | undefined): RecomposeOrigin {
  if (intent) return 'failover';
  return origin === 'intake' ? 'wake' : origin;
}
type WakeResult = { outcome: 'stale'; reason: string } | { outcome: 'dispatched'; dispatchId: string };
export interface SchedulerDeps {
  db: Db; tasks: TaskStore; orchestrator: Orchestrator; bus: TaskEventBus; config: ResolvedConfig;
  /** Optional idle quota probes (K3). Absent or disabled: quota waits use run-stream evidence alone. */
  probes?: QuotaProbeService;
  /**
   * P0-2: the autopilot's side of a refused launch. Absent = no task is the autopilot's and a
   * typed refusal can never be thrown. `refused` runs inside the park transaction.
   */
  autopilot?: { owns(taskId: string): boolean; refused(taskId: string, reason: AutopilotRefusalReason): AutopilotPark; heldReason(taskId: string): string | undefined };
  /**
   * qcq-05: a fresh recommendation for a deferred task whose window closed (packet section 3). A new
   * `run-in-window` bound, or why there is none. Absent: a closed window always pauses for the operator.
   */
  windowing?: { replan(taskId: string, prior: WindowBound): WindowBound | { action: string; reasons: string[] } };
  /**
   * Agentic OS C2a: the workspace admission gate, present only in the guarded composition. With it, every
   * reservation, grant, wait an operator writes and schedule occurrence needs the ticket of the event or request
   * that asked for it, and a dispatch keeps the ticket it was reserved under. Releases and re-parks need none:
   * they record what already happened and authorize nothing.
   */
  admission?: TaskAdmission;
  now?: () => Date;
  /** Deterministic fault injection at committed crash boundaries. */
  boundary?: (phase: 'reserved' | 'routed' | 'materialized' | 'start_attempted' | 'session_created', dispatch: Dispatch) => Promise<void>;
  onError?: (error: unknown) => void;
}

/** One process, one SQLite owner, one re-armed timer. No provider execution exactly-once claim. */
/**
 * A direct start that would have to wait for its account cannot queue while the scheduler is disabled:
 * nothing would ever grant it. `reserveDirect` throws this inside the start's transaction, so the
 * task stays CREATED and nothing is written.
 */
export class DirectQueueUnavailableError extends Error {
  constructor(readonly account: string, readonly detail: string) {
    super(`account ${account} is full and the scheduler is disabled, so this start cannot queue; nothing started`);
  }
}

export class Scheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private lastTick: string | null = null;
  private readonly now: () => Date;
  private inFlight = new Map<string, Promise<void>>();
  /** K5 recurring schedules. Shares this scheduler's timer; no second loop. */
  readonly schedules: ScheduleService;
  /** qcq-04a: the attempt rows that own every claim (packet 2.1). */
  private readonly attempts: AttemptStore;
  private passScheduled = false;
  private passTicket?: TaskTicket;
  /** Set by the entry until boot has reconciled everything (#272 round 6): nothing is woken, granted or started by an event meanwhile. */
  private bootHeld = false;
  private readonly unlisten: () => void;
  /** Set by the server: ends the review loop on a task, if one runs, as a person's stop does. */
  stopLoop?: (taskId: string) => void;
  constructor(private d: SchedulerDeps) {
    this.now = d.now ?? (() => new Date());
    this.attempts = new AttemptStore(d.db, this.now);
    // A release made outside the scheduler (the session-terminal rule in `SessionStore.terminalize`)
    // still hands the freed units to the next FIFO waiter, after its transaction committed.
    this.unlisten = onClaimsReleased(d.db, released => this.afterRelease(released));
    configureAccounts(d.db, () => this.accounts);
    configureBarrier(d.db, () => this.bootHeld);
    configureAdmission(d.db, d.admission);
    d.orchestrator.scheduler = this;
    d.tasks.onTerminal = taskId => this.taskTerminal(taskId);
    this.schedules = new ScheduleService({
      db: d.db, tasks: d.tasks, now: this.now, onError: d.onError, admission: d.admission,
      // An occurrence is parked on a due time wait, so the existing K1 wake
      // protocol dispatches it. K5 adds no execution path of its own.
      park: (taskId, occurrenceAt, reason, ticket) => this.attach(taskId, { kind: 'time', notBefore: occurrenceAt, reason }, ticket),
      // A disabled scheduler promotes no queued occurrence, exactly as it fires
      // no schedule and evaluates no condition. The backlog stays durable.
      schedulerEnabled: () => this.enabled,
      // C6: the daily cap on user schedules and the calendar it counts in.
      maxFiresPerDay: () => this.d.config.schedules?.maxFiresPerDay,
      capTimezone: () => this.d.config.scheduling?.timezone
        ?? (this.d.config.workspace === 'personal' ? PERSONAL_SCHEDULING_POLICY : WORK_SCHEDULING_POLICY).timezone,
    });
  }
  /** The entry calls this before it reconciles anything; `reconcileOnBoot` lifts it once every recovery has run. */
  holdBoot(): void { this.bootHeld = true; }
  get enabled(): boolean { return this.d.config.scheduler?.enabled !== false; }
  private iso(): string { return this.now().toISOString(); }
  /** The ticket of an event happening now. Read it before any microtask or await, then carry it. */
  private ticket(): TaskTicket | undefined { return this.d.admission?.capture(); }
  /** An early stop before an await or an outside call; the write that follows proves the ticket again. */
  blocked(ticket: TaskTicket | undefined): boolean { return !!this.d.admission && !this.d.admission.holds(ticket); }
  /** One transaction that commits only under this ticket (see `admitted`); a plain transaction without the gate. */
  admitted<T>(ticket: TaskTicket | undefined, work: () => T): T { return admitted(this.d.db, this.d.admission, ticket, work); }
  /** In the transaction that moves the task to ROUTING: the ticket its provider entry will need. */
  admitStart(taskId: string, ticket: TaskTicket | undefined): void { this.d.admission?.issue('start', taskId, ticket); }
  /** The ticket a run entered its provider under. What the plane starts because of how that run ended is still that request's work. */
  ticketOf(sessionId: string): TaskTicket | undefined {
    if (!this.d.admission) return undefined;
    const attempt = this.attempts.forSession(sessionId);
    return attempt ? this.d.admission.issued('attempt', attempt.attempt_id) : null;
  }
  status() {
    const due = this.d.db.prepare("SELECT COUNT(*) AS count FROM wait_conditions WHERE state = 'active' AND not_before <= ?").get(this.iso()) as { count: number };
    const open = this.d.db.prepare("SELECT COUNT(*) AS count FROM dispatches WHERE phase IN ('reserved','start_attempted')").get() as { count: number };
    const schedules = this.d.db.prepare('SELECT COUNT(*) AS count FROM schedules WHERE enabled = 1').get() as { count: number };
    return { enabled: this.enabled, armed: !this.stopped && this.enabled && this.timer !== undefined, dueConditions: due.count, openDispatches: open.count, lastTick: this.lastTick,
      enabledSchedules: schedules.count, nextScheduleFireAt: this.schedules.nextDeadline(),
      probesEnabled: this.d.probes?.enabled ?? false, probes: this.d.probes?.status() ?? [],
      resources: this.pools() };
  }

  /* ------------------------------------------------------------------ K4b --
   * Resource slots. Capacity is config; occupancy is the live claim sum. Both
   * are read fresh inside the wake transaction, so nothing about a pool is ever
   * cached or projected forward — an "available" number is only ever as of now.
   * ---------------------------------------------------------------------- */

  /**
   * The ONE place a pool's capacity is read, and the only definition of "this
   * pool exists". Fail closed on both halves:
   *
   *  - OWN property only. A pool name is durable task data, not a config key, so
   *    an ordinary lookup would let `constructor`, `toString` or a prototype an
   *    earlier merge injected answer for a pool nobody declared. An inherited
   *    answer is not a declaration.
   *  - a validated non-negative integer, or nothing. A non-numeric value would
   *    turn every capacity comparison into `NaN` — false for BOTH `>` and `<` —
   *    which is exactly how a capacity check gets bypassed rather than failed.
   *
   * Anything else is `undefined`: the pool is undeclared, which `validate`
   * rejects at attach and `resourceGate` treats as unsatisfiable. No claim, no
   * dispatch, no arithmetic on a value that was never a number.
   */
  private capacity(resource: string): number | undefined {
    // qcq-04b (packet 2.2): an account key's capacity is its group's limit, only while enforcement is on.
    if (resource.startsWith('account:')) return this.accounts.enforce ? accountLimit(this.accounts, resource) : undefined;
    const resources = this.d.config.scheduler?.resources;
    if (!resources || !Object.prototype.hasOwnProperty.call(resources, resource)) return undefined;
    const declared: unknown = (resources as Record<string, unknown>)[resource];
    return Number.isInteger(declared) && (declared as number) >= 0 ? declared as number : undefined;
  }

  /** Live claimed units for a pool. Inside a wake transaction this is the authority. */
  private claimed(resource: string): number {
    const claimed = ((this.d.db.prepare('SELECT COALESCE(SUM(units),0) AS units FROM resource_claims WHERE resource = ? AND released_at IS NULL')
      .get(resource) as { units: number }).units);
    // An account also counts the owners that predate enforcement and hold no claim (packet 2.8.2 step 3). Host pools do not.
    return resource.startsWith('account:') ? claimed + this.attempts.occupancyUnits(resource) : claimed;
  }
  /**
   * qcq-04b (packet 2.5.3): units in use = live claims plus what in-flight reservations (W to R) are
   * known to need, so the gap between a wake and its route never lets a second wake take the slot.
   */
  private inUse(resource: string, exceptAttempt?: string): number {
    return this.claimed(resource) + this.attempts.pendingUnits(resource, exceptAttempt);
  }
  /** `scheduling.accounts`. Tests set `config.accounts` directly: the enforcement seam of packet 2.12. */
  private get accounts(): ResolvedAccountsConfig { return this.d.config.accounts ?? DEFAULT_ACCOUNTS; }

  /**
   * The one readiness rule (CR-34): may this requirement compete for pool units
   * right now? It asks only about the conditions OTHER than the pool — the pool
   * itself is `resourceGate` — and it has no side effects, so the FIFO, the grant
   * and both read surfaces can call it and cannot disagree.
   *
   * A requirement whose other preconditions are unmet could not be granted if it
   * were at the head of the line, so it must not hold that head: otherwise free
   * capacity sits idle behind a task that is going to refuse it every sweep.
   *
   * Every clause defers to the authority the wake path already uses — there is no
   * second dependency or quota policy here:
   *  - not due yet: the same `notBefore` test `wake` applies.
   *  - dependency: `dependencyStatus`. Pending subjects are not ready. A FAILED
   *    subject under cancel/wait-input is not ready either — the task's own wake
   *    performs that transition, and until it does the requirement is not
   *    competing. `wake-anyway` is ready, because that wake does dispatch.
   *  - quota: `quotaPlan().quotaBlocked` — every candidate this task could use is
   *    blocked by live evidence. Unknown or stale evidence is NOT blocked, so K2's
   *    bounded revalidation (wake, re-route, re-park) is unchanged.
   * An operator wake skips the FIFO, so it skips these too — but never capacity.
   */
  private resourceReady(c: WaitCondition, actor: Actor = 'timer'): { ready: true } | { ready: false; reason: string } {
    const queuedId = this.conditionAttempt(c.taskId, c.generation);
    const held = queuedId ? this.attempts.get(queuedId)?.assistant_id : undefined;
    if (held && windowRecheckDepsOf(this.d.db)?.quota(held)) return { ready: false, reason: `Quota still blocks ${held}` };
    if (actor === 'operator') return { ready: true };
    if (Date.parse(c.notBefore) > this.now().getTime()) return { ready: false, reason: `Not due until ${c.notBefore}` };
    // qcq-05: the recommended window is an extra bound on every kind of wait (W, G and the pool queue read this).
    const win = windowState(c.window, this.now().getTime());
    if (win === 'early') return { ready: false, reason: `Recommended window opens at ${c.window!.start}` };
    if (win === 'closed') return { ready: false, reason: `Recommended window closed at ${c.window!.end}` };
    if (c.kind === 'dependency') {
      const { pending, failed } = this.dependencyStatus(c.dependsOn ?? []);
      if (pending.length) return { ready: false, reason: `Waiting on ${pending.length} unfinished ${pending.length === 1 ? 'dependency' : 'dependencies'}` };
      const policy = c.onDependencyFailure ?? DEFAULT_ON_DEPENDENCY_FAILURE;
      if (failed.length && policy !== 'wake-anyway') return { ready: false, reason: `Dependency failed; awaiting ${policy}` };
    }
    if (c.kind === 'quota' && this.d.orchestrator.quotaPlan(c.taskId).quotaBlocked) {
      return { ready: false, reason: 'Quota evidence still blocks every candidate' };
    }
    return { ready: true };
  }

  /**
   * FIFO order a release wakes in: the pool's READY requirements, oldest
   * requirement first (`resource_queued_at`, not this condition's `created_at`),
   * stable id tie-break.
   *
   * Ordering by the requirement's own age is what makes a re-park free: a quota
   * re-park, a context continuation or a recovery re-park writes a NEW condition
   * but carries the same age, so it re-enters exactly where it was rather than
   * behind everything that arrived while it was ineligible.
   */
  private queued(resource: string): { ready: WaitCondition[]; notReady: WaitCondition[] } {
    const ready: WaitCondition[] = []; const notReady: WaitCondition[] = [];
    for (const r of this.d.db.prepare(`SELECT * FROM wait_conditions
      WHERE state = 'active' AND resource = ? ORDER BY resource_queued_at, task_id`).all(resource) as Record<string, unknown>[]) {
      const c = this.toCondition(r);
      (this.resourceReady(c).ready ? ready : notReady).push(c);
    }
    return { ready, notReady };
  }
  private queue(resource: string): WaitCondition[] { return this.queued(resource).ready; }

  /** Every pool an operator can see: declared pools plus any pool with live claims or waiters. */
  pools(): ResourcePool[] {
    const names = new Set<string>(Object.keys(this.d.config.scheduler?.resources ?? {}));
    for (const r of this.d.db.prepare("SELECT DISTINCT resource FROM resource_claims WHERE released_at IS NULL").all() as { resource: string }[]) names.add(r.resource);
    for (const r of this.d.db.prepare("SELECT DISTINCT resource FROM wait_conditions WHERE state = 'active' AND resource IS NOT NULL").all() as { resource: string }[]) names.add(r.resource);
    // An account that only owners from before enforcement occupy is listed too, with the occupancy counted.
    for (const r of this.d.db.prepare("SELECT DISTINCT occupies_account AS resource FROM execution_attempts WHERE occupies_account IS NOT NULL AND state IN ('starting','live','stopping','ambiguous')").all() as { resource: string }[]) names.add(r.resource);
    return [...names].sort().map(resource => {
      const capacity = this.capacity(resource);
      const claimedUnits = this.claimed(resource);
      // The same readiness split the grant path uses, so the pool panel and the
      // per-task readout can never tell the operator different stories.
      const q = this.queued(resource);
      return { resource, capacity, claimedUnits,
        availableUnits: Math.max(0, (capacity ?? 0) - claimedUnits),
        waitingTaskIds: q.ready.map(c => c.taskId),
        notReadyTaskIds: q.notReady.map(c => c.taskId) };
    });
  }

  /**
   * Why this task is not running, as of now. Derived, never stored: a persisted
   * occupancy number goes stale the moment another task claims, and a stale slot
   * count is worse than no slot count.
   *
   * `condition` means the pool is not what is holding this task: another
   * precondition is, so the task is outside the queue and has no position in it.
   * Reporting `eligible` there because capacity happens to be free would be a
   * lie the operator would act on.
   */
  resourceWaitStatus(taskId: string): { resource: string; units: number; capacity?: number; claimedUnits: number; availableUnits: number; queuePosition: number; queueLength: number; blockedBy: 'capacity' | 'queue' | 'undeclared' | 'unsatisfiable' | 'condition' | 'eligible'; blockedReason?: string; waitKind: WaitCondition['kind'];
    /** Set only when the carrying wait is a dependency wait whose subjects FAILED. */
    dependencyFailure?: { failed: string[]; policy: OnDependencyFailure } } | undefined {
    const c = this.condition(taskId);
    if (!c || c.state !== 'active' || !c.resource) return undefined;
    const units = c.units ?? 1;
    const capacity = this.capacity(c.resource);
    const claimedUnits = this.claimed(c.resource);
    const availableUnits = Math.max(0, (capacity ?? 0) - claimedUnits);
    const q = this.queue(c.resource);
    const ready = this.resourceReady(c);
    const queuePosition = q.findIndex(r => r.taskId === taskId) + 1;
    const blockedBy = capacity === undefined ? 'undeclared'
      : units > capacity ? 'unsatisfiable'
      : !ready.ready ? 'condition'
      : queuePosition > 1 ? 'queue'
      : availableUnits < units ? 'capacity' : 'eligible';
    // A failed dependency is NOT "waiting for the dependency to clear": the next
    // wake cancels, parks or continues by the recorded policy, and the operator
    // reading this needs the action, not a wait that will never end. Derived from
    // the same `dependencyStatus` authority the wake itself applies.
    const failed = c.kind === 'dependency' ? this.dependencyStatus(c.dependsOn ?? []) : undefined;
    return { resource: c.resource, units, capacity, claimedUnits, availableUnits, queuePosition, queueLength: q.length, blockedBy,
      blockedReason: ready.ready ? undefined : ready.reason, waitKind: c.kind,
      ...(failed?.failed.length && !failed.pending.length
        ? { dependencyFailure: { failed: failed.failed, policy: c.onDependencyFailure ?? DEFAULT_ON_DEPENDENCY_FAILURE } } : {}) };
  }

  /** Account enforcement is on: continuations of a single-path task are recorded as intent and go through W, R and G (packet 2.9). */
  enforcesAccounts(): boolean { return this.accounts.enforce; }

  /**
   * A continuation (failover, manual handoff) of this task is not started inline: it owes the pool a slot, or
   * enforcement is on and its account is decided at the grant. A task that is not on the single path starts
   * as before.
   */
  continuesThroughWait(taskId: string): boolean {
    if (this.poolRequirement(taskId)) return true;
    return this.accounts.enforce && this.d.tasks.get(taskId)?.mode === 'single';
  }

  /**
   * The pool requirement a task still CARRIES, which outlives any one condition:
   * a condition that was consumed by a dispatch, expired by an unsatisfiable
   * request or replaced by an operator still records what the task needs in
   * order to run. Only a task whose latest condition names no pool owes the pool
   * nothing.
   */
  requirement(taskId: string): { resource: string; units: number } | undefined {
    const c = this.condition(taskId);
    return c?.resource ? { resource: c.resource, units: c.units ?? 1 } : undefined;
  }

  /**
   * The part of the requirement that outlives a route: a shared pool. An account belongs to the assistant an
   * attempt was routed to, so a wait that is routed again names none; the new route resolves its own.
   */
  poolRequirement(taskId: string): { resource: string; units: number } | undefined {
    const need = this.requirement(taskId);
    return need?.resource.startsWith('account:') ? undefined : need;
  }

  /**
   * The launch-funnel invariant (defence in depth): a task that carries a pool
   * requirement must not reach a provider unless the live claim backing it is
   * the one THIS start's dispatch owns. A claim belongs to the dispatch it was
   * granted to, and that dispatch ends with the session it launched — so a
   * claim left behind by a settled predecessor is not capacity a successor may
   * run on, and a start that owns no dispatch owns no claim at all.
   *
   * That is why there is no dispatchless exception here: a continuation of a
   * task that still owes the pool a slot re-enters `deferForResource`, which
   * releases the predecessor's claim with the predecessor's ownership and lets
   * the successor acquire its own inside the wake transaction.
   *
   * It is a closed gate, never an acquisition path — the only place a claim is
   * ever granted is the wake transaction — so anything that arrives here
   * unclaimed fails before a provider is called rather than quietly running
   * outside the pool's capacity.
   */
  assertLaunchClaim(taskId: string, dispatchId?: string, direct?: { assistantId: string; attemptId?: string }): void {
    // With enforcement off no start claims an account, so one that an earlier wait still names is history here. A
    // dispatch still answers for every requirement of its own attempt, and so does the entry commit.
    let need = this.accounts.enforce || dispatchId ? this.requirement(taskId) : this.poolRequirement(taskId);
    // A held direct start may have a consumed account wait. Check the new reservation
    // for this destination, never a claim from that wait. A pool still requires a dispatch.
    if (direct && !dispatchId && need?.resource.startsWith('account:')) {
      const key = accountKey(this.accounts, direct.assistantId, this.d.tasks.get(taskId)?.run_as === 'agent' ? 'agent' : 'plane').key;
      if (!key) return;
      need = { resource: key, units: 1 };
    }
    if (!need) return;
    // qcq-04a (packet 2.3.2): per attempt. The start's attempt is the one bound to its dispatch; it
    // must be `held` and hold a live claim for the requirement with at least the required units.
    // An early check only: the provider-entry commit is authoritative.
    const attempt = dispatchId ? this.attempts.forDispatch(dispatchId) : direct?.attemptId ? this.attempts.get(direct.attemptId) : undefined;
    if (!dispatchId && attempt && (attempt.kind !== 'direct' || attempt.task_id !== taskId || attempt.dispatch_id ||
      attempt.assistant_id !== direct?.assistantId || attempt.account_key !== need.resource)) {
      throw new Error(`Task ${taskId} does not own this direct reservation`);
    }
    const held = attempt ? this.attempts.claimsOf(attempt.attempt_id).find(c => c.resource === need.resource) : undefined;
    if (!held || held.units < need.units || attempt?.state !== 'held') {
      const owner = this.claim(taskId);
      if (owner && owner.resource === need.resource && owner.units >= need.units && owner.dispatch_id !== dispatchId) {
        throw new Error(`Task ${taskId} holds ${need.resource} for dispatch ${owner.dispatch_id}; ${dispatchId ? `dispatch ${dispatchId}` : 'a start that owns no dispatch'} does not own that claim`);
      }
      throw new Error(`Task ${taskId} needs ${need.units} unit(s) of ${need.resource}; execution cannot start without a live resource claim`);
    }
    // #264 review: every requirement the attempt carries, not only the task wait's pool (2.3.2).
    const claims = this.attempts.claimsOf(attempt.attempt_id);
    for (const r of this.attempts.requirements(attempt.attempt_id)) {
      const units = claims.filter(c => c.resource === r.resource).reduce((n, c) => n + c.units, 0);
      if (units < r.units) throw new Error(`Task ${taskId} needs ${r.units} unit(s) of ${r.resource}; execution cannot start without a live resource claim`);
    }
  }

  /**
   * The continuation anchor a `WAITING_RESOURCE` transition will accept: the
   * latest checkpoint belonging to the settled predecessor run, which is exactly
   * what `TaskStore` enforces. A checkpoint written without a run (a manual
   * handoff of a task that is not running) is not a continuation anchor.
   */
  private anchor(taskId: string): string | undefined {
    return (this.d.db.prepare(`SELECT c.id FROM checkpoints c
      WHERE c.task_id = ? AND c.run_id = (SELECT id FROM runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1)
      ORDER BY c.at DESC, c.rowid DESC LIMIT 1`).get(taskId, taskId) as { id: string } | undefined)?.id;
  }

  /**
   * A continuation (manual handoff, automatic quota/failure failover) of a task
   * that still carries a pool requirement. It does NOT start anything: it
   * re-enters the one funnel that can grant a slot —
   *
   *   release the predecessor's claim -> WAITING_RESOURCE
   *     -> wake(taskId, generation, actor)
   *     -> capacity check -> claim + dispatch reservation (one transaction)
   *     -> route -> materialize -> start
   *
   * Two rules decide everything here.
   *
   * OWNERSHIP. A claim belongs to the dispatch it was granted to, and that
   * dispatch ends when its session settles. So the predecessor's claim is
   * released HERE, by the ownership truth `releaseIfIdle` already applies — not
   * carried into the successor. Inheriting it looked cheaper and was not: the
   * idle sweep releases exactly that claim the moment the predecessor settles,
   * so a successor built on it is a successor whose capacity a routine tick can
   * remove between the check and the start. The successor acquires its own
   * claim, inside the wake transaction, backed by its own dispatch.
   *
   * AUTHORITY. `actor` is the caller's, not a constant. An operator picking a
   * task to continue may skip the FIFO — choosing what runs next is an operator
   * decision — and never the capacity. An automatic failover is ordinary
   * scheduler work: it waits its turn like every other waiter (`resourceReady`,
   * FIFO, capacity), and it is recorded as `scheduler`, never as an operator.
   *
   * Returns `undefined` when the task owes the pool nothing, and the caller
   * starts normally. The requirement, its `resource_queued_at` seniority, the
   * continuation anchor and the caller's intent all survive the deferral; only
   * the routing decision is left to the grant, where it is made from current
   * evidence rather than replayed from a target that may have become ineligible
   * while waiting.
   */
  async deferForResource(taskId: string, options: { reason: string; intent: ContinuationIntent; actor: Actor; checkpointId?: string; onPark?: () => void; ticket?: TaskTicket;
    /** The wait (its generation) that an operator redirects: it is replaced here, with its queued attempt, or nothing changes. */ redirect?: number }): Promise<WakeResult | undefined> {
    const need = this.poolRequirement(taskId);
    if (!need && options.redirect === undefined && !this.continuesThroughWait(taskId)) return undefined;
    // The predecessor's claim ends with the predecessor. `releaseIfIdle` is the
    // same ownership test the sweep and every settle path use, so this releases
    // exactly when a live session no longer owns the slot and never while one does.
    this.releaseIfIdle(taskId, `continuation: ${options.intent.trigger} handoff, predecessor settled`);
    const defer = (): number => {
      const row = this.d.tasks.get(taskId);
      if (!row || isTerminal(row.state)) throw new Error(`Task ${taskId} is ${row?.state ?? 'unknown'}; there is nothing to continue`);
      if (this.hasOwner(taskId)) throw new Error('Existing execution prevents a resource deferral');
      // One durable continuation per task, decided by the condition row itself:
      // whoever writes the intent owns the successor. A second concurrent
      // continuation loses here, before it can replace the winner's target or
      // add a second pending handoff record — no process-local lock involved.
      const active = this.condition(taskId);
      if (active?.state === 'active' && active.continuation) {
        throw new Error(`Task ${taskId} already has a pending ${active.continuation.trigger} continuation${active.resource ? ` waiting for ${active.units ?? 1} unit(s) of ${active.resource}` : ''}`);
      }
      if (options.redirect !== undefined) {
        if (row.state !== 'WAITING_RESOURCE' || active?.state !== 'active' || active.generation !== options.redirect) throw new Error(`Task ${taskId} no longer waits as it did; read it again`);
        const queued = this.conditionAttempt(taskId, active.generation);
        if (queued) this.attempts.dropQueued(queued, 'the operator handed the task to another assistant');
      }
      this.d.db.prepare("UPDATE wait_conditions SET state = 'replaced' WHERE task_id = ? AND state = 'active'").run(taskId);
      // qcq-04d part 2 (packet 2.9): with enforcement on, a continuation owes no pool but still goes through W, R
      // and G, because its account is known only once the successor is routed. The wait is due now and carries
      // the intent; the grant routes, R resolves the account and either holds or re-parks `resource_wait`.
      this.insert(taskId, need ? { kind: 'resource', notBefore: this.iso(), reason: options.reason, resource: need.resource, units: need.units }
        : { kind: 'time', notBefore: this.iso(), reason: options.reason },
        // The caller's own continuation checkpoint when it has one: the record it
        // wrote and the condition it parked must name the SAME anchor, or the
        // continuation would be closed against a checkpoint nobody is waiting on.
        options.actor === 'operator' ? 'operator' : 'scheduler', 0, this.condition(taskId)?.history ?? [], options.checkpointId ?? this.anchor(taskId), [], 'failover',
        { resource: need?.resource, units: need?.units, continuation: options.intent,
          // A recommended window was for the start this one replaces.
          ...(options.redirect !== undefined ? { window: null } : {}) });
      // The grant is an operator exception only when an operator asked for it;
      // an automatic continuation parks from LIMIT_PAUSED, which needs none.
      if (row.state !== 'WAITING_RESOURCE') this.d.tasks.transition(taskId, 'WAITING_RESOURCE', undefined, options.actor === 'operator' ? 'resource-continuation' : undefined);
      const generation = this.condition(taskId)!.generation;
      this.record(taskId, 'wait.attached', generation, undefined, { resource: need?.resource, units: need?.units, continuation: options.intent, reason: options.reason, actor: options.actor });
      // Records the caller owes the parked continuation (the pending handoff row)
      // commit with the intent that justifies them, or not at all.
      options.onPark?.();
      return generation;
    };
    // An operator's continuation is a new request and needs its ticket to be written at all. An automatic one is a
    // re-park: under a hold it stays a durable wait, which a later tick grants under its own ticket.
    const generation = options.actor === 'operator' ? this.admitted(options.ticket, defer) : this.d.db.transaction(defer)();
    this.publish(taskId); this.arm();
    return this.wakeUnder(options.ticket, taskId, generation, options.actor);
  }

  /**
   * The ONE repairable intervention (CR-35): a resource request the pool can no
   * longer satisfy. The scheduler expires such a request rather than letting it
   * block the queue forever, and the operator's repair — a smaller request, a
   * different pool, or the same request once the config is restored — is itself
   * a wait, which is why this pause and no other may be replaced by one.
   *
   * The evidence is the durable pair the expiry itself wrote: an expired
   * condition that still names the pool, and the `resource.unsatisfiable` event
   * at that generation. Every other `intervention_required` pause, and every
   * approval, verification or comparison pause, stays a human decision.
   */
  resourceRepairable(taskId: string): boolean {
    const row = this.d.tasks.get(taskId);
    if (row?.state !== 'WAITING_INPUT' || row.pause_kind !== 'intervention_required') return false;
    const c = this.condition(taskId);
    if (!c || c.state !== 'expired' || !c.resource) return false;
    return !!this.d.db.prepare("SELECT 1 FROM scheduler_events WHERE task_id = ? AND generation = ? AND type = 'resource.unsatisfiable'")
      .get(taskId, c.generation);
  }

  /**
   * The K4b `resourceClaim` projection (packet 2.3.2): the live POOL claim of the task's single-path
   * owner when that claim carries a `dispatch_id`, or nothing. A direct-owner or candidate claim is
   * never projected here; it appears only in `attempts`.
   */
  claim(taskId: string): { claim_id: number; resource: string; units: number; dispatch_id: string; claimed_at: string } | undefined {
    return this.d.db.prepare(`SELECT c.claim_id, c.resource, c.units, c.dispatch_id, c.claimed_at FROM resource_claims c
      JOIN execution_attempts a ON a.attempt_id = c.attempt_id
      WHERE c.task_id = ? AND c.released_at IS NULL AND c.dispatch_id IS NOT NULL AND a.candidate_slot = 0 AND c.resource NOT LIKE 'account:%'
      ORDER BY c.claim_id LIMIT 1`)
      .get(taskId) as { claim_id: number; resource: string; units: number; dispatch_id: string; claimed_at: string } | undefined;
  }

  /** qcq-04a: the task's open attempts, each with its slot, account, requirements and live claims. */
  attemptsOf(taskId: string): AttemptStatus[] { return attemptStatuses(this.d.db, taskId); }

  /**
   * Releases what the task no longer needs, and wakes the next FIFO waiter. qcq-04a (packet 2.12):
   * per attempt, at exactly the points K4b released before. A `held` attempt whose task is terminal
   * or that nothing owns is dropped `never_entered`. An entered one meets its exit-proof test
   * (qcq-04b, packet 2.6.1): a task's terminal transition alone releases nothing that entered
   * (2.13 item 4); the attempt's unit, or with none the end of its stream, decides. Each release frees its claims in the
   * same transaction. That makes leaks impossible to express rather than merely unlikely: every park,
   * abort, cancel, settle and boot path already ends with no owner, and the sweep re-checks anything
   * that missed its event.
   */
  releaseIfIdle(taskId: string, reason: string, mode: 'runtime' | 'boot' = 'runtime'): void {
    let expiredCandidate = false;
    const released = this.d.db.transaction((): Released[] => {
      // A granted direct start that never reached its session or the provider before its launch
      // deadline (2c, PR #300 review finding 6): the sweep drops it, and the task needs the operator.
      const expired = mode === 'runtime' ? this.attempts.expiredLaunches(taskId) : [];
      const freed = this.attempts.settleIdle(taskId, mode, reason);
      expiredCandidate = expired.some(id => this.attempts.get(id)?.kind === 'candidate' && this.attempts.get(id)?.state === 'dropped');
      if (expired.some(id => this.attempts.get(id)?.state === 'dropped') && this.d.tasks.get(taskId)?.state === 'ROUTING') {
        this.d.tasks.transition(taskId, 'WAITING_INPUT', 'harness_error'); // the drop is on the record as `attempt.dropped`
      }
      return freed;
    })();
    this.afterRelease(released);
    // A candidate the sweep dropped (its launch deadline passed) may have been the last one the group waited for.
    if (expiredCandidate) void this.d.orchestrator.settleGroupAfterDrop(taskId).catch(error => this.d.onError?.(error));
  }

  /**
   * qcq-04b (packet 2.6.1): the operator's `operator_confirmed` proof for one attempt. Refused while
   * its unit reads populated (stop it first, `stopUnit`) or while a live execution still owns it.
   */
  confirmStopped(attemptId: string): ReturnType<AttemptStore['confirmStopped']> {
    const result = this.d.db.transaction(() => this.attempts.confirmStopped(attemptId, 'operator confirmed the provider stopped'))();
    if (result.ok) { this.afterRelease(result.released); this.publish(result.attempt.task_id); }
    return result;
  }

  /** qcq-04b: stops an attempt's registered unit (the operator's step before `confirmStopped`). */
  async stopUnit(attemptId: string): Promise<{ ok: true; unit: string } | { ok: false; code: 'unknown' | 'no_unit' | 'not_open' | 'stop_unavailable' }> {
    const a = this.attempts.get(attemptId);
    if (!a) return { ok: false, code: 'unknown' };
    if (!a.provider_unit) return { ok: false, code: 'no_unit' };
    if (!['starting', 'live', 'stopping', 'ambiguous'].includes(a.state)) return { ok: false, code: 'not_open' };
    // Under the manager the unit was assigned under at entry, not today's configuration (#268
    // review). A stop no manager could be asked for is refused, not reported done (#272 review).
    const issued = await exitEvidence(this.d.db).stopUnit(a.provider_unit, a.run_as === 'agent' ? 'agent' : 'plane', this.attempts.unitOwner(attemptId));
    if (!issued) return { ok: false, code: 'stop_unavailable' };
    this.d.db.transaction(() => { const now = this.attempts.get(attemptId); if (now) this.attempts.requestStop(now, 'operator stopped the unit'); })();
    // The proof follows on the next read: the exit watch, or the sweep.
    this.releaseIfIdle(a.task_id, 'operator stopped the unit');
    return { ok: true, unit: a.provider_unit };
  }

  /** After commit: the board update and the freed pools' next waiters. */
  private afterRelease(released: Released[]): void {
    if (!released.length) return;
    for (const taskId of new Set(released.map(r => r.taskId))) this.publish(taskId);
    for (const resource of new Set(released.map(r => r.resource))) this.notifyResource(resource);
    this.schedulePass();
  }

  /**
   * Release on a microtask. Several callers (settle paths, `runNow`'s ambiguity
   * re-arm) run inside a transaction, and a release must neither nest inside that
   * transaction nor be able to fail the caller it is a consequence of.
   */
  private releaseSoon(taskId: string, reason: string): void {
    queueMicrotask(() => { try { this.releaseIfIdle(taskId, reason); } catch (error) { this.d.onError?.(error); } });
  }

  /** Sweeps every open attempt. The bounded fallback for a release event we never got. */
  private releaseIdleClaims(mode: 'runtime' | 'boot' = 'runtime'): void {
    const queued = this.attempts.queuedInOrder().map(a => a.task_id);
    for (const taskId of new Set([...this.attempts.open().map(a => a.task_id), ...queued])) {
      try { this.releaseIfIdle(taskId, mode === 'boot' ? 'boot: no execution owner' : 'sweep: no execution owner', mode); } catch (error) { this.d.onError?.(error); }
    }
  }

  /**
   * Whether this wait may take its units right now. Read inside the wake
   * transaction so the answer and the claim commit together.
   *
   * An operator run-now may skip the QUEUE (picking which task runs is an operator
   * decision) but never the CAPACITY: over-allocating is not a thing an operator
   * can ask for, because the slot count would stop being true.
   */
  private resourceGate(c: WaitCondition, actor: Actor): { outcome: 'grant' } | { outcome: 'wait' | 'unsatisfiable'; reason: string } {
    const resource = c.resource!;
    const units = c.units ?? 1;
    const capacity = this.capacity(resource);
    if (capacity === undefined) return { outcome: 'unsatisfiable', reason: `Resource pool ${resource} is no longer declared` };
    if (units > capacity) return { outcome: 'unsatisfiable', reason: `Resource pool ${resource} capacity ${capacity} is below the ${units} units requested` };
    // The one readiness rule again, on the grant side: a requirement that may not
    // compete for the pool may not be granted from it either. Without this, a
    // condition the FIFO excludes could still take units the moment its own wake
    // fired, and the queue would stop describing what actually happens.
    const ready = this.resourceReady(c, actor);
    if (!ready.ready) return { outcome: 'wait', reason: `Resource ${resource}: ${ready.reason}` };
    const front = this.queue(resource)[0];
    if (actor !== 'operator' && front && front.taskId !== c.taskId) {
      return { outcome: 'wait', reason: `Resource ${resource}: task ${front.taskId} is ahead in the wait queue` };
    }
    const claimedUnits = this.inUse(resource);
    if (capacity - claimedUnits < units) {
      return { outcome: 'wait', reason: `Resource ${resource}: ${capacity - claimedUnits} of ${capacity} units free, ${units} needed` };
    }
    return { outcome: 'grant' };
  }

  /**
   * A pool changed: wake the FIFO front waiter if the pool can now satisfy it.
   * Strict FIFO — a smaller request behind the front waiter does not jump it, so
   * a large request cannot starve. The timer sweep covers a missed notify.
   */
  private notifyResource(resource: string): void {
    if (!this.enabled || this.bootHeld) return;
    const front = this.queue(resource)[0];
    if (!front) return;
    const ticket = this.ticket();
    queueMicrotask(() => { void this.wakeUnder(ticket, front.taskId, front.generation, 'event').catch(error => this.d.onError?.(error)); });
  }

  validate(input: WaitInput): WaitInput {
    if (!input || !['time','quota','dependency','resource'].includes(input.kind)) throw new Error('A wait requires kind time, quota, dependency or resource');
    // Dependency and resource wakes are event-driven, so notBefore is an optional earliest re-check.
    const notBefore = input.kind === 'dependency' || input.kind === 'resource' ? (input.notBefore ?? this.iso()) : input.notBefore;
    if (typeof notBefore !== 'string' || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(notBefore) || !Number.isFinite(Date.parse(notBefore))) {
      throw new Error('A wait requires an ISO timestamp including timezone');
    }
    if (input.kind === 'quota' && input.assistants !== undefined && (!Array.isArray(input.assistants) || input.assistants.some(id => typeof id !== 'string' || !this.d.config.assistants[id]))) throw new Error('Quota subjects must name configured assistants');
    if (input.kind === 'dependency') {
      if (!Array.isArray(input.dependsOn) || !input.dependsOn.length || input.dependsOn.some(id => typeof id !== 'string' || !id)) throw new Error('A dependency wait requires at least one dependency task id');
      if (input.onDependencyFailure !== undefined && !['cancel','wake-anyway','wait-input'].includes(input.onDependencyFailure)) throw new Error('onDependencyFailure must be cancel, wake-anyway or wait-input');
    }
    if (input.kind === 'resource') {
      // Fail closed on both halves: an undeclared pool has no honest capacity, and
      // a request larger than capacity could never be granted, so it is a config
      // error at attach rather than a task that waits forever.
      if (typeof input.resource !== 'string' || !input.resource) throw new Error('A resource wait requires a resource pool name');
      const capacity = this.capacity(input.resource);
      if (capacity === undefined) throw new Error(`Unknown resource pool ${input.resource}; declare it in scheduler.resources`);
      if (input.units !== undefined && (!Number.isInteger(input.units) || input.units < 1)) throw new Error('resource units must be a positive integer');
      const units = input.units ?? 1;
      if (units > capacity) throw new Error(`Resource pool ${input.resource} has capacity ${capacity}; ${units} units can never be granted`);
    }
    if (input.reason !== undefined && typeof input.reason !== 'string') throw new Error('reason must be a string');
    const fallback = input.kind === 'dependency' ? 'Waiting on dependencies'
      : input.kind === 'resource' ? `Waiting for ${input.units ?? 1} unit(s) of ${input.resource}`
      : 'Scheduled time wait';
    return { ...input, notBefore: new Date(notBefore).toISOString(), reason: input.reason ?? fallback };
  }

  condition(taskId: string): WaitCondition | undefined {
    const r = this.d.db.prepare('SELECT * FROM wait_conditions WHERE task_id = ? ORDER BY generation DESC LIMIT 1').get(taskId) as Record<string, unknown> | undefined;
    return r ? this.toCondition(r) : undefined;
  }
  /** qcq-05b: one generation of a task's conditions. */
  private conditionAt(taskId: string, generation: number): WaitCondition | undefined {
    const r = this.d.db.prepare('SELECT * FROM wait_conditions WHERE task_id = ? AND generation = ?').get(taskId, generation) as Record<string, unknown> | undefined;
    return r ? this.toCondition(r) : undefined;
  }
  /**
   * One row, one condition. The pool queue reads whole conditions through this too,
   * so the queue and the wake that grants from it judge the same object rather
   * than two hand-rolled projections of the same row.
   */
  private toCondition(r: Record<string, unknown>): WaitCondition {
    const taskId = r.task_id as string;
    return { schemaVersion: 1, taskId, generation: r.generation as number, state: r.state as WaitCondition['state'], kind: r.kind as WaitCondition['kind'], checkpointId: (r.checkpoint_id ?? undefined) as string | undefined, origin: (r.origin ?? undefined) as WaitCondition['origin'], blockers: JSON.parse(r.blockers as string), assistants: JSON.parse(r.assistants as string),
      dependsOn: JSON.parse(r.depends_on as string) as string[], onDependencyFailure: (r.on_dependency_failure ?? undefined) as OnDependencyFailure | undefined,
      resource: (r.resource ?? undefined) as string | undefined, units: (r.resource_units ?? undefined) as number | undefined,
      resourceQueuedAt: (r.resource_queued_at ?? undefined) as string | undefined,
      continuation: r.continuation ? JSON.parse(r.continuation as string) as ContinuationIntent : undefined,
      ...(r.window_json ? { window: JSON.parse(r.window_json as string) as WindowBound } : {}),
      notBefore: r.not_before as string, createdBy: r.created_by as string, createdAt: r.created_at as string,
      autoWakes: r.auto_wakes as number, history: JSON.parse(r.history as string) as WaitCondition['history'],
      consumedAt: (r.consumed_at ?? undefined) as string | undefined, consumedBy: (r.consumed_by ?? undefined) as string | undefined, reason: r.reason as string };
  }
  dispatch(id: string): Dispatch { return this.d.db.prepare('SELECT * FROM dispatches WHERE dispatch_id = ?').get(id) as Dispatch; }
  dispatches(taskId: string): Dispatch[] { return this.d.db.prepare('SELECT * FROM dispatches WHERE task_id = ? ORDER BY created_at, rowid').all(taskId) as Dispatch[]; }
  events(taskId: string): SchedulerEvent[] {
    return (this.d.db.prepare('SELECT * FROM scheduler_events WHERE task_id = ? ORDER BY id').all(taskId) as Array<Record<string, unknown>>).map(r => ({
      id: r.id as number, taskId, generation: r.generation as number, dispatchId: r.dispatch_id as string,
      type: r.type as SchedulerEvent['type'], at: r.at as string, payload: JSON.parse(r.payload as string) as Record<string, unknown>,
    }));
  }
  private record(taskId: string, type: SchedulerEvent['type'], generation?: number, dispatchId?: string, payload: Record<string, unknown> = {}): void {
    this.d.db.prepare('INSERT INTO scheduler_events(task_id,generation,dispatch_id,type,at,payload) VALUES(?,?,?,?,?,?)')
      .run(taskId, generation ?? null, dispatchId ?? null, type, this.iso(), JSON.stringify(redactValue(payload)));
  }
  /** Durable evidence of what a dependent subtask was built on, and of a sibling it started without. */
  recordSiblingBase(taskId: string, base: SiblingBase): void {
    this.record(taskId, 'dependency.base', this.condition(taskId)?.generation, undefined, { ...base });
  }
  publish(taskId: string): void {
    if (this.d.db.inTransaction) return;
    this.d.bus.publish(taskId, { kind: 'state', state: { state: this.d.tasks.get(taskId)!.state, wait: this.condition(taskId), schedulerEnabled: this.enabled } });
    // #264 review finding 6: qcq-04a's `attempt.*` rows are durable history only. The live stream
    // keeps its pre-04a outcome, the newest scheduler event of every other kind: a settlement row
    // written after its release must not displace `resource.released`.
    const event = [...this.events(taskId)].reverse().find((e) => !e.type.startsWith('attempt.'));
    if (event) this.d.bus.publish(taskId, { kind: 'scheduler', scheduler: event });
  }
  private hasOwner(taskId: string): boolean {
    return !!this.d.db.prepare(`SELECT 1 FROM runs r WHERE task_id = ? AND (ended_at IS NULL OR
      (execution_request_id IS NOT NULL AND (session_state NOT IN ('COMPLETED','FAILED','CANCELLED','TIMED_OUT','YIELDED') OR
       NOT EXISTS (SELECT 1 FROM execution_results er WHERE er.session_id = r.id))))`).get(taskId) ||
      !!this.d.db.prepare("SELECT 1 FROM dispatches WHERE task_id = ? AND phase IN ('reserved','start_attempted')").get(taskId);
  }
  private insert(taskId: string, input: WaitInput, actor: string, autoWakes = 0, history: WaitCondition['history'] = [], checkpointId?: string, blockers: WaitCondition['blockers'] = [], origin?: DispatchOrigin,
    /** A resource requirement (and its deferred continuation intent) carried forward. */
    carry?: { resource?: string; units?: number; continuation?: ContinuationIntent; attemptId?: string; queuedAt?: string; window?: WindowBound | null }): void {
    const previous = this.condition(taskId);
    // qcq-05: a window bound is carried by every re-park until the task's provider is entered (packet section 3:
    // "carried forward ... including a resource_wait re-park"). `null` drops it explicitly.
    const window = carry?.window === null ? null : carry?.window ?? this.inheritedWindow(taskId, previous);
    const generation = (previous?.generation ?? 0) + 1;
    // A carried account is kept only with the attempt that was routed to it (`poolRequirement`).
    const carried = carry?.resource?.startsWith('account:') && !carry.attemptId ? undefined : carry?.resource;
    const resource = (input.kind === 'resource' ? input.resource : carried) ?? null;
    const units = resource === null ? null : input.kind === 'resource' ? input.units ?? 1 : carry?.units ?? 1;
    // Seniority is the REQUIREMENT's, not the row's: the same pool and the same
    // units means the same requirement, still waiting, so it keeps the age it has
    // waited with across a quota re-park, a continuation or a recovery re-park. A
    // different request is a new one and starts now. `created_at` below is
    // untouched and still means when THIS condition was written.
    const carriedAge = carry?.queuedAt ?? (resource !== null && previous?.resource === resource && (previous.units ?? 1) === units ? previous.resourceQueuedAt : undefined);
    // The continuation intent is carried EXPLICITLY, never inherited: it describes
    // a handoff that has not happened yet, so only a path that knows the
    // continuation is still owed (the deferral itself, a handoff park and its
    // run-now re-arm, or a re-park of a dispatch that never started) passes it on.
    const continuation = carry?.continuation ? JSON.stringify(redactValue(carry.continuation)) : null;
    this.d.db.prepare(`INSERT INTO wait_conditions(task_id,generation,state,kind,not_before,created_by,created_at,auto_wakes,history,reason,checkpoint_id,blockers,assistants,depends_on,on_dependency_failure,origin,resource,resource_units,resource_queued_at,continuation,attempt_id,window_json)
      VALUES(?,?,'active',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(taskId, generation, input.kind, input.notBefore!, actor, this.iso(), autoWakes, JSON.stringify(history.slice(-10)), redactValue(input.reason ?? 'Scheduled wait'), checkpointId ?? null, JSON.stringify(redactValue(blockers)), JSON.stringify(redactValue(input.kind === 'quota' ? input.assistants ?? [] : [])),
      JSON.stringify(input.kind === 'dependency' ? input.dependsOn : []), input.kind === 'dependency' ? (input.onDependencyFailure ?? DEFAULT_ON_DEPENDENCY_FAILURE) : null, origin ?? null,
      resource, units, resource === null ? null : carriedAge ?? this.iso(), continuation, carry?.attemptId ?? null, window ? JSON.stringify(window) : null);
  }
  /**
   * qcq-05: the bound the previous condition had, while it still applies: not when an operator consumed that
   * condition (run-now overrides the recommendation), and not once an attempt of the task entered a provider
   * after the bound was written (the deferred start happened).
   */
  private inheritedWindow(taskId: string, previous: WaitCondition | undefined): WindowBound | null {
    const w = previous?.window;
    if (!w || previous!.consumedBy === 'operator') return null;
    // A task paused because its window closed with nothing to re-plan to: the operator's next wait is unbounded.
    if (this.d.tasks.get(taskId)?.pause_kind === 'window_replan') return null;
    const entered = this.d.db.prepare('SELECT 1 FROM execution_attempts WHERE task_id = ? AND entered_at IS NOT NULL AND entered_at >= ?').get(taskId, w.recordedAt);
    return entered ? null : w;
  }

  /**
   * qcq-05 (packet section 3, "window closed"): a deferred task whose window closed before it started. Nothing
   * starts: a fresh `run-in-window` recommendation writes a new bound on the same wait (one auto-wake), otherwise
   * the task pauses `WAITING_INPUT` (`window_replan`) with the explanation. Inside the caller's transaction.
   */
  private replanWindowInTx(c: WaitCondition): void {
    const taskId = c.taskId;
    const prior = c.window!;
    const next = this.d.windowing?.replan(taskId, prior);
    const count = c.autoWakes + 1;
    const max = this.d.config.scheduler?.maxAutoWakes ?? DEFAULT_MAX_AUTO_WAKES;
    const attemptId = this.conditionAttempt(taskId, c.generation);
    const replanned = next && 'start' in next && count < max ? next : undefined;
    const why = replanned ? `window ${prior.start}..${prior.end} closed; re-planned to ${replanned.start}..${replanned.end}`
      : !next ? `window ${prior.start}..${prior.end} closed; no re-planner`
      : 'start' in next ? `window ${prior.start}..${prior.end} closed; auto-wake budget ${max} spent`
      : `window ${prior.start}..${prior.end} closed; the recommendation is now ${next.action}`;
    const history = [...c.history, { at: this.iso(), actor: 'scheduler', outcome: replanned ? 'replanned' : 'paused', reason: `window_replan: ${why}` }].slice(-10);
    if (replanned) {
      this.d.db.prepare("UPDATE wait_conditions SET state = 'replaced' WHERE task_id = ? AND generation = ?").run(taskId, c.generation);
      const notBefore = new Date(Math.max(Date.parse(c.notBefore), Date.parse(replanned.start))).toISOString();
      const input: WaitInput = c.kind === 'resource' ? { kind: 'resource', notBefore, reason: c.reason, resource: c.resource!, units: c.units ?? 1 }
        : c.kind === 'dependency' ? { kind: 'dependency', notBefore, reason: c.reason, dependsOn: c.dependsOn ?? [], ...(c.onDependencyFailure ? { onDependencyFailure: c.onDependencyFailure } : {}) }
        : c.kind === 'quota' ? { kind: 'quota', notBefore, reason: c.reason, assistants: c.assistants ?? [] }
        : { kind: 'time', notBefore, reason: c.reason };
      this.insert(taskId, input, 'scheduler', count, history, c.checkpointId, c.blockers ?? [], c.origin,
        { resource: c.resource, units: c.units, continuation: c.continuation, ...(attemptId ? { attemptId } : {}), queuedAt: c.resourceQueuedAt,
          window: { ...replanned, replans: prior.replans + 1 } });
    } else {
      this.d.db.prepare("UPDATE wait_conditions SET state = 'expired', auto_wakes = ?, history = ? WHERE task_id = ? AND generation = ?")
        .run(count, JSON.stringify(history), taskId, c.generation);
      if (attemptId && this.attempts.get(attemptId)?.state === 'queued') this.attempts.dropQueued(attemptId, `window_replan: ${why}`);
      this.d.tasks.transition(taskId, 'WAITING_INPUT', 'window_replan');
    }
    this.record(taskId, 'window.replanned', c.generation, undefined, { outcome: replanned ? 'replanned' : 'paused', detail: why,
      prior: { start: prior.start, end: prior.end }, ...(replanned ? { window: { start: replanned.start, end: replanned.end } } : {}),
      ...(next && !('start' in next) ? { recommendation: next.action, reasons: next.reasons } : {}), autoWakes: count });
  }

  /**
   * qcq-05: defers a CREATED task to its recommended window (`POST /api/tasks/:id/start` with `deferToWindow`).
   * The task waits `WAITING_RESOURCE` on a time wait at the window start, bounded by the window. Nothing is
   * routed, reserved or claimed now: the wake at the window start goes through W, R, G and the commit as any
   * scheduler start does. Inside the caller's transaction (the start's idempotency record commits with it).
   */
  deferToWindow(taskId: string, bound: WindowBound, ticket?: TaskTicket): WaitCondition {
    this.d.admission?.check(ticket);
    const row = this.d.tasks.get(taskId);
    if (!row || row.mode !== 'single' || row.state !== 'CREATED') throw new Error('Only a CREATED single task can be deferred to a window');
    if (this.hasOwner(taskId)) throw new Error('Existing execution prevents a deferral');
    if (this.condition(taskId)?.state === 'active') throw new Error('The task already has an active wait');
    this.insert(taskId, { kind: 'time', notBefore: bound.start, reason: `deferred to the recommended ${bound.kind} window` }, 'user', 0, [], undefined, [], undefined, { window: bound });
    this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
    const c = this.condition(taskId)!;
    this.record(taskId, 'wait.attached', c.generation, undefined, { reason: 'deferred_to_window', window: { kind: bound.kind, start: bound.start, end: bound.end }, assistantId: bound.assistantId });
    return c;
  }
  /** After `deferToWindow` committed. */
  deferred(taskId: string): void { this.publish(taskId); this.arm(); }
  /**
   * qcq-05b (packet section 3, "a bound, not a replacement"): bounds the task's active wait (time, quota,
   * dependency or resource) by a recommended window. The wait keeps its kind, readiness, attempt and age; the
   * bound only adds `start <= now < end - minSlice`. Refused on a task paused for an operator decision, on a
   * wait already bounded, and when `generation` (if given) is not the active one.
   */
  boundWait(taskId: string, bound: WindowBound, generation?: number, ticket?: TaskTicket): WaitCondition {
    const c = this.admitted(ticket, () => {
      const row = this.d.tasks.get(taskId);
      if (!row) throw new Error('Unknown task');
      if (row.state === 'WAITING_INPUT') throw new Error('The task is paused for an operator decision; a window bound never answers one');
      const c = this.condition(taskId);
      if (row.state !== 'WAITING_RESOURCE' || c?.state !== 'active') throw new Error('The task has no active wait to bound');
      if (generation !== undefined && c.generation !== generation) throw new Error(`The active wait is generation ${c.generation}, not ${generation}`);
      if (c.window) throw new Error('The wait is already bounded by a recommended window');
      this.d.db.prepare("UPDATE wait_conditions SET window_json = ? WHERE task_id = ? AND generation = ? AND state = 'active'").run(JSON.stringify(bound), taskId, c.generation);
      this.record(taskId, 'wait.bounded', c.generation, undefined, { kind: c.kind, window: { kind: bound.kind, start: bound.start, end: bound.end }, assistantId: bound.assistantId });
      return this.condition(taskId)!;
    });
    this.publish(taskId); this.arm();
    return c;
  }
  attach(taskId: string, input: WaitInput, ticket?: TaskTicket): WaitCondition {
    input = this.validate(input);
    this.admitted(ticket, () => {
      const row = this.d.tasks.get(taskId);
      if (!row || row.mode !== 'single' || !['CREATED','WAITING_RESOURCE','WAITING_INPUT','LIMIT_PAUSED'].includes(row.state)) throw new Error('Only single tasks in a wait-eligible state may be deferred');
      if (this.hasOwner(taskId)) throw new Error('Existing execution prevents a new time wait');
      if (input.kind === 'dependency') this.assertAcyclic(taskId, input.dependsOn);
      const old = this.condition(taskId);
      const repair = input.kind === 'resource' && this.resourceRepairable(taskId);
      if (row.state === 'WAITING_RESOURCE' && old?.state !== 'active') throw new Error('No active condition to replace');
      this.d.db.prepare("UPDATE wait_conditions SET state = 'replaced' WHERE task_id = ? AND state = 'active'").run(taskId);
      // The one authorized exception: an operator repairing a request the pool can
      // no longer satisfy. It must be a RESOURCE wait — the repair is the new
      // request — and `resourceRepairable` demands the durable evidence that this
      // specific pause came from `resource.unsatisfiable`.
      if (row.state === 'WAITING_INPUT' && !repair && !['limit','provider_unavailable','no_candidate','harness_error','window_replan','dependency_unchanged'].includes(row.pause_kind ?? '')) throw new Error('Pause requires an operator decision');
      const cp = this.d.db.prepare('SELECT id FROM checkpoints WHERE task_id = ? ORDER BY at DESC, rowid DESC LIMIT 1').get(taskId) as { id: string } | undefined;
      if (this.d.db.prepare('SELECT 1 FROM runs WHERE task_id = ?').get(taskId) && !cp) throw new Error('Continuation requires a checkpoint');
      // A start refused by the admission gate leaves a session of its own (or a checkpoint of none) behind the
      // continuation it was for; the wait must name the newest run's checkpoint, or it could never be written.
      const anchor = this.d.admission ? this.anchor(taskId) : undefined;
      this.insert(taskId, input, old ? 'operator' : 'user', old?.autoWakes, old?.history, anchor ?? old?.checkpointId ?? cp?.id,
        input.kind === 'quota' ? this.d.orchestrator.quotaPlan(taskId).blockers : [], undefined,
        // Replacing a wait is not a way to drop a pool requirement the task still has.
        { resource: old?.resource, units: old?.units });
      if (row.state !== 'WAITING_RESOURCE') this.d.tasks.transition(taskId, 'WAITING_RESOURCE', undefined, repair ? 'resource-repair' : undefined);
      this.record(taskId, old ? 'wait.replaced' : 'wait.attached', this.condition(taskId)!.generation, undefined, repair ? { repair: 'resource.unsatisfiable' } : {});
    });
    this.publish(taskId); this.arm();
    return this.condition(taskId)!;
  }

  parkQuota(taskId: string, checkpointId: string): boolean {
    const plan = this.d.orchestrator.quotaPlan(taskId);
    if (!plan.notBefore) return false;
    const parked = this.d.db.transaction(() => {
      if (this.hasOwner(taskId) || !['LIMIT_PAUSED','WAITING_INPUT'].includes(this.d.tasks.get(taskId)?.state ?? '')) return false;
      const old = this.condition(taskId);
      const count = (old?.autoWakes ?? 0) + (old?.state === 'consumed' ? 1 : 0);
      const history = [...(old?.history ?? []), { at: this.iso(), actor: 'failover', outcome: 'reparked', reason: 'quota blocked' }].slice(-10);
      if (count >= (this.d.config.scheduler?.maxAutoWakes ?? DEFAULT_MAX_AUTO_WAKES)) {
        this.d.tasks.transition(taskId, 'WAITING_INPUT', 'limit');
        if (old) this.d.db.prepare("UPDATE wait_conditions SET state = 'expired', auto_wakes = ?, history = ? WHERE task_id = ? AND generation = ?").run(count, JSON.stringify(history), taskId, old.generation);
        return true;
      }
      this.insert(taskId, { kind: 'quota', notBefore: plan.notBefore!, reason: 'Quota retry; revalidation required' }, 'failover', count, history, checkpointId, plan.blockers, undefined,
        { resource: old?.resource, units: old?.units });
      this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
      this.record(taskId, 'wait.attached', this.condition(taskId)!.generation, undefined, { blockers: plan.blockers });
      return true;
    })();
    if (parked) { this.publish(taskId); this.arm(); this.releaseSoon(taskId, 'parked on quota'); }
    return parked;
  }

  /**
   * An unattended autopilot task that hit its assistant's quota has nowhere else to go (the other
   * adapters cannot launch as the agent user), so it waits for the SAME assistant's cooldown and
   * relaunches from the yield checkpoint. A time wait carries no handoff intent, so the grant
   * routes without excluding the source. Bounded by the same auto-wake budget as a quota park.
   */
  parkSameAssistant(taskId: string, checkpointId: string, notBefore: string, reason: string): boolean {
    const parked = this.d.db.transaction(() => {
      if (!this.enabled || this.hasOwner(taskId) || !['LIMIT_PAUSED', 'WAITING_INPUT'].includes(this.d.tasks.get(taskId)?.state ?? '')) return false;
      const old = this.condition(taskId);
      const count = (old?.autoWakes ?? 0) + (old?.state === 'consumed' ? 1 : 0);
      const history = [...(old?.history ?? []), { at: this.iso(), actor: 'failover', outcome: 'reparked', reason: 'same-assistant quota resume' }].slice(-10);
      if (count >= (this.d.config.scheduler?.maxAutoWakes ?? DEFAULT_MAX_AUTO_WAKES)) return false;
      this.d.db.prepare("UPDATE wait_conditions SET state = 'replaced' WHERE task_id = ? AND state = 'active'").run(taskId);
      this.insert(taskId, { kind: 'time', notBefore, reason }, 'failover', count, history, checkpointId, [], undefined,
        { resource: old?.resource, units: old?.units });
      this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
      this.record(taskId, 'wait.attached', this.condition(taskId)!.generation, undefined, { origin: 'same-assistant-resume', checkpointId, reason });
      return true;
    })();
    if (parked) { this.publish(taskId); this.arm(); this.releaseSoon(taskId, 'parked on same-assistant quota resume'); }
    return parked;
  }

  /**
   * K11: a settled `YIELDED(context)` parks the task on an immediately-due wait
   * anchored to the yield checkpoint, so the ORDINARY K1 dispatch path owns the
   * successor — same reservation, same routing entry point, same crash
   * boundaries, same `uq_dispatch_open` / `uq_live_successor` guarantees. No
   * second continuation queue exists.
   *
   * The predecessor is already terminal with its result persisted by the time
   * the orchestrator calls this, and `hasOwner` re-checks it inside the
   * transaction: there is never a live predecessor and a live successor.
   */
  parkContextContinuation(taskId: string, checkpointId: string, reason: string): boolean {
    return this.parkContinuation(taskId, checkpointId, reason, 'context-yield', 'context-yield');
  }

  /** A clear task's one move to the stronger model after the plane's checks failed: the same due wait, and an ordinary wake. */
  parkClearMoveUp(taskId: string, checkpointId: string, reason: string): boolean {
    return this.parkContinuation(taskId, checkpointId, reason, 'clear-task-rule');
  }

  /**
   * API 2.81: the owner sent a finished result back with what to fix. Anchored to that run's checkpoint and due now,
   * so the ordinary dispatch path owns the next run: routing, limits, accounts and a pool apply as for any start.
   * `record` writes the decision in the same commit. A person asked, so it needs its admission ticket.
   */
  async continueWithFix(taskId: string, checkpointId: string, record: () => void, ticket?: TaskTicket): Promise<WakeResult> {
    const generation = this.admitted(ticket, () => {
      if (this.hasOwner(taskId)) throw new Error('Existing execution prevents a fix');
      record();
      const old = this.condition(taskId);
      this.d.db.prepare("UPDATE wait_conditions SET state = 'replaced' WHERE task_id = ? AND state = 'active'").run(taskId);
      this.insert(taskId, { kind: 'time', notBefore: this.iso(), reason: 'The fix you asked for is next' }, 'operator', 0, old?.history ?? [], checkpointId, [], undefined,
        { resource: old?.resource, units: old?.units, window: null });
      this.d.tasks.transition(taskId, 'WAITING_RESOURCE', undefined, 'owner-fix');
      const { generation } = this.condition(taskId)!;
      this.record(taskId, 'wait.attached', generation, undefined, { origin: 'owner-fix', checkpointId });
      return generation;
    });
    this.publish(taskId); this.arm();
    // The decision stands from here on. A start that did not work is on the task, as for any other wake.
    return this.wakeUnder(ticket, taskId, generation, 'operator').catch((error: unknown) => {
      this.d.onError?.(error);
      return { outcome: 'stale' as const, reason: error instanceof Error ? error.message : String(error) };
    });
  }

  private parkContinuation(taskId: string, checkpointId: string, reason: string, actor: 'context-yield' | 'clear-task-rule', origin?: DispatchOrigin): boolean {
    const parked = this.d.db.transaction(() => {
      if (!this.enabled || this.hasOwner(taskId)) return false;
      const row = this.d.tasks.get(taskId);
      // A cancellation or another settler may have moved the task since the
      // yield; parking is never worth forcing an illegal transition for.
      if (!row || row.mode !== 'single' || !canTransition(row.state as TaskState, 'WAITING_RESOURCE', row.pause_kind ?? undefined)) return false;
      this.d.db.prepare("UPDATE wait_conditions SET state = 'replaced' WHERE task_id = ? AND state = 'active'").run(taskId);
      const old = this.condition(taskId);
      this.insert(taskId, { kind: 'time', notBefore: this.iso(), reason }, actor, 0, [], checkpointId, [], origin,
        { resource: old?.resource, units: old?.units });
      this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
      this.record(taskId, 'wait.attached', this.condition(taskId)!.generation, undefined, { origin: actor, checkpointId, reason });
      return true;
    })();
    if (parked) { this.publish(taskId); this.arm(); this.releaseSoon(taskId, `parked on ${actor === 'context-yield' ? 'context yield' : actor}`); }
    return parked;
  }

  /**
   * Terminal status of a dependency wait's subjects. A dependency task that no
   * longer exists is FAILED (CR-23): a deleted subject can never complete.
   */
  private dependencyStatus(dependsOn: string[]): { pending: string[]; failed: string[] } {
    const pending: string[] = []; const failed: string[] = [];
    for (const id of dependsOn) {
      const row = this.d.tasks.get(id);
      if (!row) failed.push(id);
      else if (!isTerminal(row.state)) pending.push(id);
      else if (row.state !== 'COMPLETED') failed.push(id);
    }
    return { pending, failed };
  }

  /**
   * Self-dependency and cycle rejection at attach time. The graph is the active
   * dependency conditions of non-terminal tasks; a terminal task can never close
   * a cycle because its wait can no longer be woken.
   */
  private assertAcyclic(taskId: string, dependsOn: string[]): void {
    if (dependsOn.includes(taskId)) throw new Error('A task cannot depend on itself');
    const seen = new Set<string>([taskId]);
    const stack = [...dependsOn];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === taskId) throw new Error(`Dependency cycle: ${taskId} is reachable from its own dependencies`);
      if (seen.has(id)) continue;
      seen.add(id);
      const row = this.d.tasks.get(id);
      if (!row || isTerminal(row.state)) continue;
      const c = this.condition(id);
      if (c?.state === 'active' && c.kind === 'dependency') stack.push(...(c.dependsOn ?? []));
    }
  }

  /**
   * Event-driven half of K4: a task reaching a terminal state wakes every active
   * dependency wait naming it. Called from `TaskStore.transition`, possibly
   * inside a transaction, so the wakes are deferred to a microtask — which runs
   * only after the (synchronous) enclosing transaction has committed.
   */
  private taskTerminal(taskId: string): void {
    // A terminal task can never run again, so its slot goes back even with the
    // scheduler disabled; only the wake that follows is gated on `enabled`. The
    // transition may be inside a transaction, so both halves run on a microtask,
    // which fires only after the (synchronous) enclosing transaction committed.
    this.releaseSoon(taskId, 'task terminal');
    queueMicrotask(() => {
      try { this.d.orchestrator.releaseScratch(taskId); } catch (err) { this.d.onError?.(err); }
    });
    if (!this.enabled || this.bootHeld) return;
    const waiters = (this.d.db.prepare("SELECT task_id, generation, depends_on FROM wait_conditions WHERE kind = 'dependency' AND state = 'active'")
      .all() as { task_id: string; generation: number; depends_on: string }[])
      .filter(r => (JSON.parse(r.depends_on) as string[]).includes(taskId));
    // K5 `overlap: queue`: a schedule's occurrence task settling is what lets the
    // next queued occurrence become a task. Same microtask discipline as the
    // claim release above — the transition may still be inside a transaction.
    const schedule = this.schedules.scheduleOf(taskId);
    const ticket = this.ticket();
    if (schedule) queueMicrotask(() => { try { this.schedules.promote(schedule, ticket); } catch (error) { this.d.onError?.(error); } });
    if (!waiters.length) return;
    queueMicrotask(() => {
      for (const w of waiters) void this.wakeUnder(ticket, w.task_id, w.generation, 'event').catch(error => this.d.onError?.(error));
    });
  }

  /** `wake` with a ticket where the gate exists, and exactly as before where it does not. */
  private wakeUnder(ticket: TaskTicket | undefined, taskId: string, generation: number, actor: Actor): Promise<WakeResult> {
    return this.d.admission ? this.wake(taskId, generation, actor, ticket) : this.wake(taskId, generation, actor);
  }

  async wake(taskId: string, expectedGeneration: number, actor: Actor, ticket?: TaskTicket): Promise<WakeResult> {
    if (this.bootHeld) return { outcome: 'stale', reason: 'The plane is booting' }; // boot's own tick wakes what is due once it is done
    // Before the quota probe, which asks a provider. The reservation below proves the ticket again.
    if (this.blocked(ticket)) return { outcome: 'stale', reason: ADMISSION_BLOCKED };
    await this.revalidateQuota(taskId, expectedGeneration, ticket);
    // A stale wake that nevertheless MOVED the task (a failed dependency, an
    // unsatisfiable resource request) still owes the board an update.
    let stateChanged = false;
    /** Set when this wake granted a claim, so the pool is re-evaluated after commit. */
    let claimedResource: string | undefined;
    let passWanted = false;
    const released: Released[] = [];
    const reserve = (): WakeResult => {
      const c = this.condition(taskId);
      if (!c || c.state !== 'active' || c.generation !== expectedGeneration || this.d.tasks.get(taskId)?.state !== 'WAITING_RESOURCE' || this.hasOwner(taskId)) {
        return { outcome: 'stale', reason: 'Condition generation or task ownership changed' };
      }
      if (actor !== 'operator' && Date.parse(c.notBefore) > this.now().getTime()) return { outcome: 'stale', reason: 'Condition is not due' };
      // qcq-05: before the grant-pass hand-off below, so a routed attempt whose window closed also re-plans.
      const win = actor === 'operator' ? undefined : windowState(c.window, this.now().getTime());
      if (win === 'early') return { outcome: 'stale', reason: `Recommended window opens at ${c.window!.start}` };
      if (win === 'closed') {
        this.replanWindowInTx(c);
        stateChanged = true;
        return { outcome: 'stale', reason: 'Recommended window closed; re-planned' };
      }
      // qcq-04b (packet 2.5.2): a wait whose attempt already has its route is granted by the pass (G),
      // never consumed by a wake.
      if (this.conditionAttempt(taskId, c.generation)) { passWanted = true; return { outcome: 'stale', reason: 'Attempt waits for the grant pass' }; }
      if (c.kind === 'dependency' && actor !== 'operator') {
        // The same `dependencyStatus` truth `resourceReady` reads; this branch adds
        // the side effects (the record and the failure transition) that a readiness
        // question must not have. Keep the two in step.
        const { pending, failed } = this.dependencyStatus(c.dependsOn ?? []);
        // Every required dependency must be terminal before any of them decides anything.
        if (pending.length) return { outcome: 'stale', reason: `Waiting on ${pending.length} unfinished ${pending.length === 1 ? 'dependency' : 'dependencies'}` };
        if (failed.length) {
          const policy = c.onDependencyFailure ?? DEFAULT_ON_DEPENDENCY_FAILURE;
          this.record(taskId, 'dependency.failed', c.generation, undefined, { failed, policy });
          if (policy !== 'wake-anyway') {
            this.d.db.prepare(`UPDATE wait_conditions SET state = ?, history = ? WHERE task_id = ? AND generation = ?`)
              .run(policy === 'cancel' ? 'cancelled' : 'expired',
                JSON.stringify([...c.history, { at: this.iso(), actor: 'scheduler', outcome: policy, reason: `dependency failed: ${failed.join(', ')}` }].slice(-10)), taskId, c.generation);
            // No session and no open dispatch here (hasOwner is false), so the
            // whole cancellation is this transition; nothing to release.
            this.d.tasks.transition(taskId, policy === 'cancel' ? 'CANCELLED' : 'WAITING_INPUT', 'dependency_failed');
            return { outcome: 'stale', reason: `Dependency failed; applied ${policy}` };
          }
        }
      }
      if (c.resource) {
        const gate = this.resourceGate(c, actor);
        if (gate.outcome !== 'grant') {
          if (gate.outcome === 'unsatisfiable') {
            // Capacity fell below this request (or the pool was undeclared) while the
            // task waited. Parking forever would also block every waiter behind it,
            // so this becomes an operator decision and the queue moves on.
            this.d.db.prepare("UPDATE wait_conditions SET state = 'expired', history = ? WHERE task_id = ? AND generation = ?")
              .run(JSON.stringify([...c.history, { at: this.iso(), actor: 'scheduler', outcome: 'expired', reason: gate.reason }].slice(-10)), taskId, c.generation);
            this.record(taskId, 'resource.unsatisfiable', c.generation, undefined, { resource: c.resource, units: c.units, reason: gate.reason });
            this.d.tasks.transition(taskId, 'WAITING_INPUT', 'intervention_required');
            stateChanged = true;
          }
          return { outcome: 'stale', reason: gate.reason };
        }
      }
      const id = `dispatch_${randomUUID()}`;
      // An attempt whose execution ended but whose settlement event was missed would otherwise still
      // own slot 0. The same ownership test K4b's release applies; nothing owned is touched.
      released.push(...this.attempts.settleIdle(taskId, 'runtime', 'wake: no execution owner'));
      this.d.db.prepare("UPDATE wait_conditions SET state = 'consumed', consumed_at = ?, consumed_by = ? WHERE task_id = ? AND generation = ?").run(this.iso(), actor, taskId, expectedGeneration);
      const path = this.d.config.execution.harnessModes.single ? 'harness' : 'legacy';
      this.d.db.prepare(`INSERT INTO dispatches(dispatch_id,task_id,condition_generation,origin,execution_path,phase,created_at,updated_at,checkpoint_id)
        VALUES(?,?,?,?,?,'reserved',?,?,?)`).run(id, taskId, expectedGeneration, c.origin ?? (actor === 'operator' ? 'run-now' : 'wake'), path, this.iso(), this.iso(), c.checkpointId ?? null);
      // W (qcq-04b, packet 2.5.2): the attempt is created `queued`, its route in flight. No claim: the
      // reservation in the route transaction (R) writes it once the route is fixed. Its known
      // requirement (the pool) counts as in use from now, so no other wake can take the slot.
      const queuedAt = c.resourceQueuedAt ?? c.createdAt;
      // Inherited keys (packet 2.5.1, enforcement on): a continuation's successor takes its predecessor's global
      // `queue_key` for at most `maxInheritedKeys` hops along its lineage, then its own age (never the pool age the
      // wait carried forward, which is the predecessor's key again). The requirement keeps its own pool age.
      const inherit = this.accounts.enforce && c.continuation ? this.attempts.inheritedKey(taskId, this.accounts.maxInheritedKeys) : undefined;
      // Entry refused before any work. Carry only the policy limits and the owner of a stored
      // model pin across retries, including another wake that finds no eligible candidate.
      const previous = c.autoWakes && !c.continuation && ['entry_refused: quota_exhausted', 'quota_exhausted', 'no_candidate', 'start_not_entered'].includes(c.reason ?? '')
        ? this.d.db.prepare('SELECT assistant_id, launch_plan_json FROM execution_attempts WHERE task_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(taskId) as Pick<AttemptRow, 'assistant_id' | 'launch_plan_json'> | undefined
        : undefined;
      const queued = this.attempts.createQueued({ taskId, dispatchId: id, path,
        runAs: this.d.tasks.get(taskId)?.run_as === 'agent' ? 'agent' : 'plane', queueKey: inherit?.queueKey ?? (this.accounts.enforce && c.continuation ? this.iso() : queuedAt), inheritedHops: inherit?.hops ?? 0,
        requirements: c.resource ? [{ resource: c.resource, units: c.units ?? 1, queuedAt }] : [], reason: 'wake' });
      if (previous) {
        const prior = directPlan(previous.launch_plan_json);
        const task = JSON.parse(this.d.tasks.get(taskId)!.intent_json) as TaskIntent;
        const modelOwner = task.overrides?.model ? prior?.modelOwner ?? previous.assistant_id : undefined;
        if (modelOwner || prior?.limits) this.d.db.prepare('UPDATE execution_attempts SET launch_plan_json = ? WHERE attempt_id = ?')
          .run(JSON.stringify({ modelOwner, limits: prior?.limits }), queued.attempt_id);
      }
      if (c.resource) claimedResource = c.resource;
      this.d.tasks.transition(taskId, 'ROUTING');
      this.record(taskId, 'dispatch.reserved', c.generation, id, { actor });
      this.d.admission?.issue('dispatch', id, ticket);
      return { outcome: 'dispatched', dispatchId: id };
    };
    let result: WakeResult;
    try { result = this.admitted(ticket, reserve); } catch (error) {
      if (!(error instanceof AdmissionBlocked)) throw error;
      return { outcome: 'stale', reason: ADMISSION_BLOCKED }; // rolled back: the wait is as it was
    }
    this.afterRelease(released);
    if (passWanted) this.schedulePass();
    if (result.outcome === 'stale' && (stateChanged || result.reason.startsWith('Dependency failed'))) this.publish(taskId);
    if (result.outcome === 'dispatched') {
      // A release can free more units than the front waiter takes, and only the front
      // waiter is woken per event. Re-evaluating after a grant drains the remaining
      // headroom now instead of leaving it idle until the next tick. The queue shrinks
      // with every grant, so the chain terminates.
      if (claimedResource) this.notifyResource(claimedResource);
      this.publish(taskId);
      if (this.d.boundary) await this.d.boundary('reserved', this.dispatch(result.dispatchId));
      await this.continueDispatch(result.dispatchId);
    }
    this.arm();
    return result;
  }
  /**
   * Revalidates quota evidence before the wake decides anything. A probe is an
   * observation, not a wake: attempts are recorded in `history` with
   * `outcome: 'probe'` and never increment `autoWakes`. A probe that fails
   * writes no observation, so the projection is unchanged.
   */
  private probe(ids: string[] | undefined, ticket?: TaskTicket) {
    const ask = async () => await this.d.probes?.refresh(ids, () => this.blocked(ticket)) ?? [];
    return this.d.admission ? this.d.admission.track('quota probe', ask) : ask();
  }
  private async revalidateQuota(taskId: string, generation: number, ticket?: TaskTicket): Promise<void> {
    if (!this.d.probes?.enabled) return;
    const c = this.condition(taskId);
    if (!c || c.state !== 'active' || c.generation !== generation || c.kind !== 'quota') return;
    // P0-8 (plan §C.0): K3 stays off for the autopilot lane. Its tasks run as
    // `aos-agent`, whose login the plane must not read, and the plane's own
    // account is not theirs; they rely on K2's limit events instead.
    if (this.d.tasks.get(taskId)?.run_as === 'agent') return;
    const attempts = await this.probe(c.assistants, ticket).catch(error => { this.d.onError?.(error); return []; });
    if (!attempts.length) return;
    const history = [...c.history, { at: this.iso(), actor: 'scheduler', outcome: 'probe',
      reason: attempts.map(a => `${a.assistantId}: ${a.status}`).join('; ') }].slice(-10);
    this.d.db.prepare("UPDATE wait_conditions SET history = ? WHERE task_id = ? AND generation = ? AND state = 'active'")
      .run(JSON.stringify(redactValue(history)), taskId, generation);
    this.publish(taskId);
  }

  /**
   * A manual handoff that drained its source and then stopped (refused, blocked, failed) parks the
   * task WAITING_INPUT on this row, anchored to the source's checkpoint. It is written `expired`
   * because nothing may wake it on its own; an operator consumes it, either by `/handoff` (which
   * continues from its checkpoint) or by `runNow`, which re-arms it where the pause allows a wait.
   * The park keeps the handoff's intent (its excluded source and any explicit target, decision D2
   * on #209), so a run-now routes the continuation the way the handoff would have.
   * Called inside the orchestrator's park transaction.
   */
  parkHandoff(taskId: string, checkpointId: string | undefined, reason: string, intent?: ContinuationIntent): void {
    this.d.db.prepare("UPDATE wait_conditions SET state = 'replaced' WHERE task_id = ? AND state = 'active'").run(taskId);
    const old = this.condition(taskId);
    this.insert(taskId, { kind: 'time', notBefore: this.iso(), reason }, HANDOFF_PARK, 0, old?.history ?? [], checkpointId, [], undefined,
      { resource: old?.resource, units: old?.units, continuation: intent });
    this.d.db.prepare("UPDATE wait_conditions SET state = 'expired' WHERE task_id = ? AND state = 'active'").run(taskId);
  }

  /** The handoff park a parked task still carries, i.e. the one the next `/handoff` or `runNow` consumes. */
  handoffPark(taskId: string): WaitCondition | undefined {
    const c = this.condition(taskId);
    return c?.state === 'expired' && c.createdBy === HANDOFF_PARK && this.d.tasks.get(taskId)?.state === 'WAITING_INPUT' ? c : undefined;
  }

  /** A handoff that went ahead consumed its park; a later `runNow` must not re-arm it. */
  retireHandoffPark(taskId: string, generation: number): void {
    this.d.db.prepare("UPDATE wait_conditions SET state = 'replaced' WHERE task_id = ? AND generation = ? AND state = 'expired' AND created_by = ?")
      .run(taskId, generation, HANDOFF_PARK);
  }

  /**
   * A manual handoff whose own pool wake reserved a dispatch and claim and then failed before any
   * provider start has already been refused to the operator. Rolls back that dispatch, its claim
   * and the wait it consumed, so no later tick starts a successor nobody is waiting for. Called
   * inside the orchestrator's park transaction, which then replaces the restored wait with its park.
   * False when an open dispatch is not this handoff's to roll back: a start was attempted (outcome
   * unknown, recovery decides) or a tick is driving it right now.
   */
  rollbackRefusedDispatch(taskId: string, reason: string): boolean {
    const open = this.d.db.prepare("SELECT * FROM dispatches WHERE task_id = ? AND phase IN ('reserved','start_attempted')").all(taskId) as Dispatch[];
    if (open.some(d => d.phase !== 'reserved' || this.inFlight.has(d.dispatch_id))) return false;
    for (const d of open) {
      const envelope = this.d.db.prepare("SELECT id, state FROM handoff_envelopes WHERE claimed_by_request_id = ?").get(d.dispatch_id) as { id: string; state: string } | undefined;
      if (envelope?.state === 'claimed') new HandoffService(this.d.db).release(envelope.id, d.dispatch_id);
      this.d.db.prepare('UPDATE execution_requests SET superseded = 1 WHERE id = ?').run(d.dispatch_id);
      this.phase(d.dispatch_id, 'aborted', reason);
      this.d.db.prepare("UPDATE wait_conditions SET state = 'active', consumed_at = NULL, consumed_by = NULL WHERE task_id = ? AND generation = ? AND state = 'consumed'")
        .run(taskId, d.condition_generation);
      this.record(taskId, 'dispatch.aborted', d.condition_generation, d.dispatch_id, { reason });
      // The dispatch's attempt never entered (still `reserved`): dropped, every claim released.
      const attempt = this.attempts.forDispatch(d.dispatch_id);
      const released = attempt ? this.attempts.finalize(attempt, 'never_entered', reason) : [];
      // After the caller's transaction commits, the freed units go to the next FIFO waiter.
      for (const r of released) queueMicrotask(() => this.notifyResource(r.resource));
    }
    return true;
  }

  /**
   * `runNow` on a handoff park: the same wait `/wait` would attach, from the park's anchor, carrying
   * the park's handoff intent so the grant excludes the source and applies the explicit target (D2).
   */
  private rearmHandoffPark(taskId: string, park: WaitCondition, ticket?: TaskTicket): number | string {
    try {
      return this.admitted(ticket, (): number | string => {
        const row = this.d.tasks.get(taskId)!;
        if (!canTransition('WAITING_INPUT', 'WAITING_RESOURCE', row.pause_kind ?? undefined)) return `Task ${taskId} is paused (${row.pause_kind}) for an operator decision; use handoff`;
        if (!park.checkpointId) return `Task ${taskId} has no checkpoint to continue from; use handoff`;
        if (this.hasOwner(taskId)) return 'Existing execution prevents a run-now';
        this.insert(taskId, { kind: 'time', notBefore: this.iso(), reason: park.reason }, 'operator', park.autoWakes, park.history, park.checkpointId, [], undefined,
          { resource: park.resource, units: park.units, continuation: park.continuation });
        this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
        const generation = this.condition(taskId)!.generation;
        this.record(taskId, 'wait.attached', generation, undefined, { rearmed: 'handoff park', from: park.generation });
        return generation;
      });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  runNow(taskId: string, generation = this.condition(taskId)?.generation ?? 0, confirmNoLiveOwner = false, ticket?: TaskTicket): Promise<WakeResult> {
    if (this.blocked(ticket)) return Promise.resolve({ outcome: 'stale', reason: ADMISSION_BLOCKED });
    const park = this.handoffPark(taskId);
    if (park && park.generation === generation) {
      const rearmed = this.rearmHandoffPark(taskId, park, ticket);
      if (typeof rearmed === 'string') return Promise.resolve({ outcome: 'stale', reason: rearmed });
      this.publish(taskId);
      generation = rearmed;
    }
    const ambiguous = this.dispatches(taskId).find(d => d.phase === 'start_attempted' && d.execution_path === 'legacy');
    if (ambiguous && this.d.tasks.get(taskId)?.state === 'ROUTING') {
      if (!confirmNoLiveOwner || this.inFlight.has(ambiguous.dispatch_id)) return Promise.resolve({ outcome: 'stale', reason: 'Ambiguous legacy start: reconcile the provider, then confirmNoLiveOwner to re-arm' });
      const rearmed = this.d.db.transaction(() => {
        // #264 review finding 4: the evidence that refuses is a run row of THIS dispatch. A run of an
        // earlier dispatch (an ended handoff predecessor) is not execution of the ambiguous start.
        if (this.condition(taskId)?.generation !== generation || this.d.db.prepare('SELECT 1 FROM runs WHERE dispatch_id = ?').get(ambiguous.dispatch_id)) return false;
        // The operator's confirmation is the exit proof of the ambiguous attempt, through the same
        // check as `POST /api/attempts/:id/confirm-stopped`.
        const attempt = this.attempts.forDispatch(ambiguous.dispatch_id);
        if (attempt) {
          const confirmed = this.attempts.confirmStopped(attempt.attempt_id, 'Operator confirmed no live execution owner');
          if (!confirmed.ok && confirmed.code !== 'not_open') return false;
          if (confirmed.ok) announceReleased(this.d.db, confirmed.released);
        }
        this.repark(ambiguous, 'start_ambiguous');
        return true;
      })();
      if (!rearmed) return Promise.resolve({ outcome: 'stale', reason: 'Generation changed or execution evidence exists' });
      generation = this.condition(taskId)!.generation;
      this.record(taskId, 'dispatch.aborted', ambiguous.condition_generation, ambiguous.dispatch_id, { reason: 'Operator confirmed no live execution owner' });
    }
    return this.wakeUnder(ticket, taskId, generation, 'operator');
  }
  /** Cancels the task and, when it was split, its parts that never ran and their review loop (`plan-cancel.ts`). */
  async cancel(taskId: string): Promise<{ stillRunning: string[] }> {
    const { orchestrator, db } = this.d;
    // Orchestrator co-commits task/condition/dispatch and durable Harness cancel intent.
    const parts = db.transaction(() => {
      orchestrator.recordCancel(taskId);
      return cancelParts(db, taskId, { cancel: id => orchestrator.recordCancel(id), stopLoop: id => this.stopLoop?.(id) });
    })();
    // The parts first: only the parent can have a provider to reach, and that call can fail.
    for (const id of [...parts.cancelled, taskId]) {
      await orchestrator.finishCancel(id);
      this.publish(id);
    }
    this.arm();
    return { stillRunning: parts.stillRunning };
  }
  private continueDispatch(id: string): Promise<void> {
    const pending = this.inFlight.get(id);
    if (pending) return pending;
    const work = this.start(id).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, work);
    return work;
  }
  private async start(id: string): Promise<void> {
    const dispatch = this.dispatch(id);
    if (dispatch.phase !== 'reserved') return;
    const taskId = dispatch.task_id;
    if (this.d.tasks.get(taskId)?.state === 'CANCELLED') { this.phase(id, 'cancelled'); return; }
    // The dispatch runs under the ticket it was reserved with, whoever drives it now. Once that generation is over
    // it is never started, also after a reopen: the next tick or boot parks it (`parkStale`).
    const ticket = this.d.admission?.issued('dispatch', id);
    if (this.blocked(ticket)) return;
    // Only the dependency's own wake asks: the owner's run-now, or a wait the owner gave the task since, is their decision.
    if (dispatch.origin === 'wake' && this.conditionAt(taskId, dispatch.condition_generation)?.kind === 'dependency') {
      const unchanged = await this.d.orchestrator.unchangedDependency(taskId);
      if (this.blocked(ticket)) return;
      if (unchanged) { this.block(dispatch, `${unchanged} completed without changing any file, so there is nothing to build on`, 'dependency_unchanged'); return; }
    }
    // A continuation that had to defer for a slot: the operator's target and the
    // assistant it is moving away from steer THIS routing decision, and the
    // reason is what the receiving agent is shown. Routing itself still runs now.
    const intent = this.intent(taskId, dispatch.condition_generation);
    const task = JSON.parse(this.d.tasks.get(taskId)!.intent_json) as TaskIntent;
    // A clear task's automatic next try that waited, and the rule is off or changed since. Nothing starts by itself:
    // the task waits for a person with its failed checks, as when the rule is off. A person's run-now or handoff goes on.
    if (dispatch.origin === 'wake' && !intent && this.ofClearRule(taskId, dispatch.condition_generation) && clearMoveUpEnded(this.d.db, this.d.config, taskId, task)) {
      this.block(dispatch, 'the clear-task rule no longer starts a next try here', 'verification_failed'); return;
    }
    let disabledStored: string | undefined;
    /** A request was written from a clear-task choice that no longer stands. No provider has seen it. */
    let staleRequest = false;
    /** R's outcome for this dispatch's attempt (packet 2.4), decided in the route transaction. */
    let reservation: Reservation = { outcome: 'held' };
    const route = () => {
      const current = this.dispatch(id);
      if (current.routing_decision_id !== null) {
        const row = this.d.db.prepare('SELECT explanation FROM routing_decisions WHERE id = ? AND task_id = ?').get(current.routing_decision_id, taskId) as { explanation: string };
        const stored = JSON.parse(row.explanation) as RoutingExplanation;
        // Crash recovery replays a decision made before the crash. Nothing has started yet (still
        // `reserved`), so a disable since then (workspace config or operator overlay) must win.
        if (stored.chosen) disabledStored = this.d.orchestrator.disabledForNewStart([stored.chosen as AssistantId]);
        // A queued or interrupted start keeps its place, but not a choice of the clear-task rule that a setting has ended since.
        const now = sizePolicy(this.d.config);
        const prior = stored.sizePolicy;
        // Preserve the position and assistant, but discard an unsent automatic choice after rollback.
        const staleSize = prior
          ? prior.appliedJudge !== now.appliedJudge || prior.sizeEnabled !== now.sizeEnabled || prior.applyEffort !== now.applyEffort
          : !!stored.taskSize && (!now.sizeEnabled || (!now.appliedJudge && stored.taskSize.rule?.startsWith("judged")));
        if (stored.chosen && !disabledStored && (staleSize || !clearChoiceStands(this.d.db, this.d.config, taskId, task, stored))) {
          staleRequest = !!this.d.db.prepare('SELECT 1 FROM execution_requests WHERE id = ? AND superseded = 0').get(id);
          if (staleRequest) return { explanation: stored, routingDecisionId: current.routing_decision_id };
          const again = this.d.orchestrator.routeTask(taskId, dispatch.origin, { dispatchId: id, exclude: intent?.from, handedOff: intent?.trigger === 'manual', heldOn: stored.chosen, override: intent?.to });
          this.d.db.prepare('UPDATE dispatches SET routing_decision_id = ?, updated_at = ? WHERE dispatch_id = ?').run(again.routingDecisionId, this.iso(), id);
          const held = this.attempts.forDispatch(id);
          if (held) this.attempts.redecide(held.attempt_id, again.routingDecisionId);
          if (again.explanation.chosen) reservation = this.reserveInTx(this.dispatch(id), again.explanation.chosen, again.routingDecisionId);
          return again;
        }
        // #264 review finding 1: a replayed decision needs its attempt as much as a fresh one does
        // (a claimless dispatch reserved before the upgrade has none).
        if (stored.chosen && !disabledStored) reservation = this.reserveInTx(current, stored.chosen, current.routing_decision_id);
        return { explanation: stored, routingDecisionId: current.routing_decision_id };
      }
      // qcq-05 (#329 review B1): a deferred start routes the assistant the operator confirmed when it deferred, the
      // way `/start` routed its override; the router still applies its hard filters, so a disabled or ineligible
      // confirmation is not silently swapped for another assistant (the commit refuses `route_changed`).
      const confirmed = this.boundFor(current)?.assistantId as AssistantId | undefined;
      const modelOwner = directPlan(this.attempts.forDispatch(id)?.launch_plan_json)?.modelOwner;
      const result = this.d.orchestrator.routeTask(taskId, dispatch.origin, { dispatchId: id, exclude: intent?.from,
        handedOff: intent?.trigger === 'manual', override: intent?.to ?? confirmed, heldOn: modelOwner });
      this.d.db.prepare('UPDATE dispatches SET routing_decision_id = ?, updated_at = ? WHERE dispatch_id = ?').run(result.routingDecisionId, this.iso(), id);
      if (result.explanation.chosen) reservation = this.reserveInTx(this.dispatch(id), result.explanation.chosen, result.routingDecisionId);
      return result;
    };
    let routed: ReturnType<typeof route>;
    try { routed = this.admitted(ticket, route); } catch (error) {
      if (error instanceof AdmissionBlocked) return;
      throw error;
    }
    const reserved = reservation as Reservation; // assigned inside the transaction callback
    if (reserved.outcome !== 'held') {
      // The re-park (resource_wait) or the refusal (account_requires_harness) committed with the route.
      this.publish(taskId);
      if (reserved.outcome === 'waiting') this.schedulePass();
      return;
    }
    if (this.d.boundary) await this.d.boundary('routed', this.dispatch(id));
    if (this.blocked(ticket)) return;
    // qcq-05: the window may close while the route is made (early check at R; the commit is authoritative).
    if (this.windowClosedFor(dispatch)) { this.repark(dispatch, 'recommendation_window_closed'); return; }
    // qcq-05b: a bounded start's rechecks before any other outcome of the route, so a confirmed assistant that is
    // now disabled or quota-blocked (the router found no candidate for it) is named for what it is. The digest is
    // checked after recomposition, below.
    const bound = this.boundFor(dispatch);
    const early = bound ? windowRecheck(this.d.db, bound, { taskId, assistantId: routed.explanation.chosen ?? null }, this.now().getTime()) : undefined;
    if (early) { this.refuseBounded(dispatch, early.reason, early.detail, 'route'); return; }
    const plan = directPlan(this.attempts.forDispatch(id)?.launch_plan_json);
    // A fresh wait has no start-only overrides. Never silently discard them on re-route.
    if (disabledStored || !routed.explanation.chosen) {
      const reason = disabledStored ? 'assistant_disabled' : 'no_candidate';
      if (plan?.confirm) this.block(dispatch, reason, 'intervention_required');
      else this.repark(dispatch, reason);
      return;
    }
    // A crash can leave a held grant that never returns through the resource queue.
    // Do not prepare a provider session while that grant's destination is exhausted.
    if (!bound && routed.explanation.chosen && windowRecheckDepsOf(this.d.db)?.quota(routed.explanation.chosen)) {
      if (plan?.confirm) this.block(dispatch, 'quota_exhausted', 'intervention_required');
      else this.repark(dispatch, 'quota_exhausted');
      return;
    }
    if (staleRequest) {
      // The request's id is this dispatch's, so a successor dispatch writes the new one. What a person confirmed is not swapped.
      if (plan?.confirm) this.block(dispatch, 'composition_changed', 'intervention_required');
      else this.repark(dispatch, 'clear_rule_changed');
      return;
    }
    // M2 S6 (I-S1): a dispatch composes a new revision over the route it just made; a K11
    // continuation on the same assistant reuses its revision. No composer: nothing changes.
    const recomposed = await this.d.orchestrator.recompose(taskId, routed.explanation.chosen, recomposeOrigin(dispatch.origin, intent), routed.routingDecisionId, id, plan);
    if (this.blocked(ticket)) return;
    if (recomposed?.kind === 'blocked') {
      // §C.2.10: an autopilot run is never downgraded and never left to a generic pause. No
      // revision (Cockpit's bundle service down, no budget) is the typed `composition_unavailable`.
      if (this.d.autopilot?.owns(taskId)) this.autopilotPark(dispatch, 'composition_unavailable', recomposed.reason);
      else this.block(dispatch, recomposed.reason, recomposed.pauseKind);
      return;
    }
    // 2c (packet 8.4 note 4): a start the operator confirmed against a composition digest runs only
    // that composition. A queued start recomposes at its grant, and a different result is not what was confirmed.
    if (this.compositionChangedSinceConfirm(id, recomposed, plan)) { this.block(dispatch, 'composition_changed', 'intervention_required'); return; }
    // qcq-05b (packet section 3): a bounded start's rechecks, early, so a doomed start does no work. The commit
    // repeats them authoritatively. A replay (no recomposition) leaves the digest to the commit.
    if (bound) {
      const digest = recomposed === undefined ? (this.d.orchestrator.dispatchComposer ? undefined : null)
        : recomposed.kind === 'compose' ? recomposed.composition.compositionDigest ?? null : null;
      const why = windowRecheck(this.d.db, bound, { taskId, assistantId: routed.explanation.chosen, compositionDigest: digest }, this.now().getTime());
      if (why) { this.refuseBounded(dispatch, why.reason, why.detail, 'route'); return; }
    }
    try {
      const { runId } = await this.d.orchestrator.startTask(taskId, routed.explanation.chosen, {
        continuation: dispatch.checkpoint_id ? { kind: 'checkpoint', checkpointId: dispatch.checkpoint_id } : { kind: 'fresh' }, dispatchId: id, routingDecisionRef: String(routed.routingDecisionId),
        ...(intent ? { reason: intent.reason, fromAssistantId: intent.from, handoffTrigger: intent.trigger } : {}),
        ...(recomposed?.kind === 'compose' ? { composition: recomposed.composition } : {}),
        beforeStart: async () => {
          if (this.d.boundary) await this.d.boundary('materialized', this.dispatch(id));
          this.admitted(ticket, () => {
            if (this.dispatch(id).phase !== 'reserved' || this.d.tasks.get(taskId)?.state !== 'ROUTING') throw new Error('Dispatch no longer owns task');
            this.phase(id, 'start_attempted');
            this.record(taskId, 'dispatch.start_attempted', dispatch.condition_generation, id);
          });
          if (this.d.boundary) await this.d.boundary('start_attempted', this.dispatch(id));
        },
      });
      // Session/run identity is durable independently of the final phase update.
      if (this.d.boundary) await this.d.boundary('session_created', this.dispatch(id));
      this.d.db.transaction(() => {
        this.d.db.prepare('UPDATE dispatches SET session_id = ? WHERE dispatch_id = ?').run(runId, id);
        if (this.dispatch(id).phase !== 'cancelled') this.phase(id, 'started');
        this.record(taskId, 'dispatch.started', dispatch.condition_generation, id, { sessionId: runId });
      })();
      this.publish(taskId);
    } catch (error) {
      // Refused at `start_attempted`: the dispatch is still `reserved` and no provider was called.
      if (error instanceof AdmissionBlocked && this.dispatch(id).phase === 'reserved') return;
      // §C.2.3: a typed refusal is thrown by the early check, before `start_attempted`, so the
      // dispatch is still `reserved` and no provider was called. It is parked by its reason, not
      // left reserved for the sweep to retry and not counted as an automatic wake.
      if (error instanceof AutopilotLaunchRefused && this.dispatch(id).phase === 'reserved') {
        this.autopilotPark(dispatch, error.reason, error.detail);
        return;
      }
      // Thrown while the worktree is prepared, before `start_attempted`: no provider was called. The operator
      // repairs the branches or gives the task another wait, which `harness_error` allows and `intervention_required` does not.
      if (error instanceof SiblingBaseError && this.dispatch(id).phase === 'reserved') {
        this.block(dispatch, error.message, 'harness_error');
        return;
      }
      // Refused before a worktree or a run existed: a retry would compose no more than this one did.
      if (error instanceof RevisionRequiredError && this.dispatch(id).phase === 'reserved') {
        this.block(dispatch, error.reason, 'intervention_required');
        return;
      }
      // The commit refused the start for a changed account and dropped the attempt: nothing ran. The dispatch
      // re-parks (one wake spent) instead of staying `start_attempted` for an operator (F1, PR #310 review).
      if (this.dispatch(id).phase === 'start_attempted' && this.neverEntered(this.dispatch(id)) && /account_changed/.test(this.attempts.forDispatch(id)?.reason ?? '')) {
        this.rerouteNeverEntered(this.dispatch(id), 'its account changed before the commit', true);
        return;
      }
      // qcq-05: the legacy commit refused because the recommended window closed; the re-route carries the
      // bound, so its wake re-plans.
      // qcq-05b: the other bounded-start rechecks: quota re-routes the same way, the rest hold for an operator.
      const windowRefusal = this.dispatch(id).phase === 'start_attempted' && this.neverEntered(this.dispatch(id))
        ? [ADMISSION_REFUSAL, ...WINDOW_REPARK_REFUSALS, ...WINDOW_HOLD_REFUSALS].find((r) => this.attempts.forDispatch(id)?.reason === `provider entry refused: ${r}`) : undefined;
      // The admission generation it was reserved under is over: held for an operator, never started again by itself.
      if (windowRefusal && (windowRefusal === ADMISSION_REFUSAL || isWindowHold(windowRefusal))) { this.holdNeverEntered(this.dispatch(id), windowRefusal); return; }
      if (windowRefusal) {
        this.rerouteNeverEntered(this.dispatch(id), windowRefusal === 'recommendation_window_closed' ? 'its recommended window closed before the commit' : `${windowRefusal} at the commit`, true);
        return;
      }
      if (this.dispatch(id).phase === 'start_attempted') {
        this.record(taskId, 'dispatch.ambiguous', dispatch.condition_generation, id, { reason: 'Start outcome unknown; recovery required' });
        this.publish(taskId);
      }
      throw error;
    }
  }
  /** The digest the operator confirmed (stored on the attempt at R) against what the grant recomposed. */
  private compositionChangedSinceConfirm(dispatchId: string, recomposed: DispatchComposition | undefined, plan?: DirectPlan): boolean {
    if (!plan) return false;
    const { confirm } = plan;
    // A committed request already has its own revision. Otherwise a missing composer cannot drop a bound choice.
    if (recomposed === undefined) return !!(plan.limits || confirm?.compositionDigest) &&
      !this.d.db.prepare("SELECT 1 FROM execution_requests WHERE id = ? AND superseded = 0 AND request_json IS NOT NULL").get(dispatchId);
    if (confirm?.model && (recomposed.kind !== "compose" || recomposed.composition.selectedModel !== confirm.model)) return true;
    if (!confirm || !Object.hasOwn(confirm, 'compositionDigest')) return false;
    const actual = recomposed.kind === 'compose' ? recomposed.composition.compositionDigest ?? null : null;
    return (confirm.compositionDigest ?? null) !== actual;
  }

  /**
   * R, the launch reservation (qcq-04b, packet 2.4 steps 2 to 5), inside the route transaction. The
   * dispatch's `queued` attempt gets its route and account; then either every requirement is granted
   * (claims, `held`) or none is, and the dispatch re-parks `resource_wait` with the attempt kept. A
   * replayed route whose attempt is already `held` (G granted it) changes nothing.
   */
  private reserveInTx(dispatch: Dispatch, chosen: string, routingDecisionId: number): Reservation {
    const attempt = this.attempts.forDispatch(dispatch.dispatch_id);
    if (!attempt || attempt.state !== 'queued') return { outcome: 'held' };
    const identity = this.accounts.enforce ? accountKey(this.accounts, chosen, attempt.run_as) : { key: null, source: 'none' as const, limit: null };
    if (identity.key && attempt.execution_path === 'legacy') {
      this.refuseAccountInTx(dispatch, attempt.attempt_id, identity.key);
      return { outcome: 'refused' };
    }
    this.attempts.setRoute(attempt.attempt_id, { routingDecisionId, assistantId: chosen,
      account: { key: identity.key, source: identity.source, hash: accountConfigHash(this.accounts, identity) } });
    const blocked = this.grantBlocker(attempt.attempt_id);
    if (blocked) {
      this.resourceWaitInTx(dispatch, attempt.attempt_id, blocked);
      return { outcome: 'waiting', reason: blocked };
    }
    this.grantInTx(attempt.attempt_id, dispatch.dispatch_id, dispatch.condition_generation, dispatch.task_id);
    return { outcome: 'held' };
  }

  /**
   * R for a direct `/start` (qcq-04b part 2b, packet 2.4 table row 2), inside the caller's
   * `CREATED -> ROUTING` transaction. Only an account requirement makes a direct start wait: with
   * enforcement off, or no account for (chosen, runAs), it is `none` and the start runs as today.
   * Otherwise the direct attempt is created with its route and account and either granted (`held`,
   * claims without a dispatch; the session binds to it) or queued: the task goes `WAITING_RESOURCE`
   * on a wait naming the attempt, and the grant pass launches it later on this route. On the legacy
   * path an account is refused (`account_requires_harness`).
   */
  reserveDirect(taskId: string, chosen: string, routingDecisionId: number, path: 'harness' | 'legacy', plan?: DirectPlan, ticket?: TaskTicket):
    { outcome: 'none' } | { outcome: 'held'; attemptId: string } | { outcome: 'refused'; account: string } |
    { outcome: 'waiting'; attemptId: string; account: string; limit: number | null; reason: string; liveOwners: number } {
    this.admitStart(taskId, ticket); // also with enforcement off: the caller's transaction starts the task
    if (!this.accounts.enforce) return { outcome: 'none' };
    const task = this.d.tasks.get(taskId);
    if (!task || task.mode !== 'single') return { outcome: 'none' };
    const runAs = task.run_as === 'agent' ? 'agent' : 'plane';
    const identity = accountKey(this.accounts, chosen, runAs);
    if (!identity.key) return { outcome: 'none' };
    const at = this.iso();
    const attempt = this.attempts.createQueued({ taskId, kind: 'direct', dispatchId: null, path, runAs, queueKey: at, requirements: [], reason: 'direct start' });
    this.attempts.setRoute(attempt.attempt_id, { routingDecisionId, assistantId: chosen,
      account: { key: identity.key, source: identity.source, hash: accountConfigHash(this.accounts, identity) } });
    if (plan) this.d.db.prepare('UPDATE execution_attempts SET launch_plan_json = ? WHERE attempt_id = ?').run(JSON.stringify(plan), attempt.attempt_id);
    if (path === 'legacy') {
      this.attempts.dropQueued(attempt.attempt_id, `account_requires_harness: ${identity.key} is enforced and this start runs on the legacy path`);
      // The refusal is on the record as the attempt's `attempt.dropped`, with this reason.
      this.d.tasks.transition(taskId, 'WAITING_INPUT', 'intervention_required');
      return { outcome: 'refused', account: identity.key };
    }
    const blocked = this.grantBlocker(attempt.attempt_id);
    if (!blocked) {
      for (const claim of this.attempts.grant(attempt.attempt_id, null, null)) {
        this.record(taskId, 'resource.claimed', undefined, undefined, { resource: claim.resource, units: claim.units,
          capacity: this.capacity(claim.resource), claimedUnitsAfter: this.claimed(claim.resource), attemptId: attempt.attempt_id });
      }
      return { outcome: 'held', attemptId: attempt.attempt_id };
    }
    // Nothing grants a queued attempt while the scheduler is disabled: refuse, rolling the whole start back.
    if (!this.enabled) throw new DirectQueueUnavailableError(identity.key, blocked);
    this.insert(taskId, { kind: 'resource', notBefore: at, reason: `resource_wait: ${blocked}`, resource: identity.key, units: 1 }, 'scheduler', 0,
      [{ at, actor: 'scheduler', outcome: 'reparked', reason: `resource_wait: ${blocked}` }], undefined, [], 'intake',
      { resource: identity.key, units: 1, attemptId: attempt.attempt_id, queuedAt: at });
    this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
    this.record(taskId, 'wait.attached', this.condition(taskId)!.generation, undefined, { reason: 'resource_wait', detail: blocked, account: identity.key, attemptId: attempt.attempt_id, start: 'direct' });
    return { outcome: 'waiting', attemptId: attempt.attempt_id, account: identity.key, limit: identity.limit, reason: blocked, liveOwners: this.claimed(identity.key) };
  }

  /**
   * R for a start nobody reserved (qcq-04d part 3, packet 2.4): a start that reaches `startTask` with no
   * reservation, no dispatch and no candidate attempt. With enforcement on and an account for (chosen, runAs)
   * it claims the account now (`held`, with the claim) or is refused; it never waits, because its caller is
   * already starting. `none` means no account applies and the caller takes the account-free held attempt.
   * Inside the caller's transaction.
   */
  reserveStartNow(taskId: string, chosen: string, path: 'harness' | 'legacy'):
    { outcome: 'none' } | { outcome: 'held'; attemptId: string } | { outcome: 'refused'; reason: string } {
    if (!this.accounts.enforce) return { outcome: 'none' };
    const task = this.d.tasks.get(taskId);
    if (!task || task.mode !== 'single') return { outcome: 'none' };
    const runAs = task.run_as === 'agent' ? 'agent' : 'plane';
    const identity = accountKey(this.accounts, chosen, runAs);
    if (!identity.key) return { outcome: 'none' };
    if (path === 'legacy') return { outcome: 'refused', reason: `account_requires_harness: ${identity.key} is enforced and this start runs on the legacy path` };
    announceReleased(this.d.db, this.attempts.settleIdle(taskId, 'runtime', 'start: no execution owner'));
    const at = this.iso();
    const attempt = this.attempts.createQueued({ taskId, kind: 'direct', dispatchId: null, path, runAs, queueKey: at, requirements: [], reason: 'direct start' });
    this.attempts.setRoute(attempt.attempt_id, { routingDecisionId: null, assistantId: chosen,
      account: { key: identity.key, source: identity.source, hash: accountConfigHash(this.accounts, identity) } });
    const blocked = this.grantBlocker(attempt.attempt_id);
    if (blocked) {
      this.attempts.dropQueued(attempt.attempt_id, `account_busy: ${blocked}`);
      return { outcome: 'refused', reason: `account_busy: ${identity.key} has no free unit (${blocked}); start the task through /start to queue it` };
    }
    for (const claim of this.attempts.grant(attempt.attempt_id, null, null)) {
      this.record(taskId, 'resource.claimed', undefined, undefined, { resource: claim.resource, units: claim.units,
        capacity: this.capacity(claim.resource), claimedUnitsAfter: this.claimed(claim.resource), attemptId: attempt.attempt_id });
    }
    return { outcome: 'held', attemptId: attempt.attempt_id };
  }

  /**
   * Group open (qcq-04c part 1, packet 2.7 step 1 and 2.5.2 R), in the caller's transaction after the
   * worktrees exist: every candidate attempt is created (slots 1..n, `queued`, with its bound launch
   * plan), routed to its assistant and account, and the task moves to `RUNNING`. A legacy candidate
   * that needs an account is `dropped` (`account_requires_harness`). Each other candidate is granted
   * in slot order (claims, `held`) when its requirements are free and open, otherwise it stays
   * `queued`. A group is never reserved as a whole, so a compare at limit 1 cannot deadlock.
   * With enforcement off nothing is written and the candidates start as before (K4b).
   */
  openGroup(taskId: string, candidates: Array<{ assistantId: string; path: 'harness' | 'legacy'; plan: unknown }>):
    { outcome: 'none' } | { outcome: 'opened'; slots: Array<{ slot: number; attemptId: string; assistantId: string; state: 'held' | 'queued' | 'dropped'; account: string | null; reason?: string }> } {
    if (!this.accounts.enforce) return { outcome: 'none' };
    const task = this.d.tasks.get(taskId);
    const runAs = task?.run_as === 'agent' ? 'agent' as const : 'plane' as const;
    const at = this.iso();
    const slots: Array<{ slot: number; attemptId: string; assistantId: string; state: 'held' | 'queued' | 'dropped'; account: string | null; reason?: string }> = [];
    if (this.d.tasks.get(taskId)?.state !== 'RUNNING') this.d.tasks.transition(taskId, 'RUNNING');
    for (const c of candidates) {
      const slot = this.attempts.nextCandidateSlot(taskId);
      const identity = accountKey(this.accounts, c.assistantId, runAs);
      const attempt = this.attempts.createCandidate({ taskId, slot, path: c.path, runAs, queueKey: at, plan: c.plan });
      this.attempts.setRoute(attempt.attempt_id, { routingDecisionId: null, assistantId: c.assistantId,
        account: { key: identity.key, source: identity.source, hash: accountConfigHash(this.accounts, identity) } });
      if (identity.key && c.path === 'legacy') {
        const reason = `account_requires_harness: ${identity.key} is enforced and this start runs on the legacy path`;
        this.attempts.dropQueued(attempt.attempt_id, reason);
        slots.push({ slot, attemptId: attempt.attempt_id, assistantId: c.assistantId, state: 'dropped', account: identity.key, reason });
        continue;
      }
      const blocked = this.grantBlocker(attempt.attempt_id);
      if (blocked) {
        this.record(taskId, 'wait.attached', undefined, undefined, { reason: 'resource_wait', detail: blocked, account: identity.key, attemptId: attempt.attempt_id, start: 'candidate', slot });
        slots.push({ slot, attemptId: attempt.attempt_id, assistantId: c.assistantId, state: 'queued', account: identity.key, reason: blocked });
        continue;
      }
      for (const claim of this.attempts.grant(attempt.attempt_id, null, null)) {
        this.record(taskId, 'resource.claimed', undefined, undefined, { resource: claim.resource, units: claim.units,
          capacity: this.capacity(claim.resource), claimedUnitsAfter: this.claimed(claim.resource), attemptId: attempt.attempt_id });
      }
      slots.push({ slot, attemptId: attempt.attempt_id, assistantId: c.assistantId, state: 'held', account: identity.key });
    }
    return { outcome: 'opened', slots };
  }

  /** A group's candidate settled or was decided (04c): a freed slot or a closed group changes who is ready. */
  groupChanged(): void { this.schedulePass(); }

  /** After a group open committed: a queued candidate may already be grantable, and the task changed (packet 2.5.1). */
  groupOpened(taskId: string): void { this.publish(taskId); this.schedulePass(); }

  /** After a direct start's transaction committed: a queued one may already be grantable (packet 2.5.1). */
  directQueued(taskId: string): void { this.publish(taskId); this.schedulePass(); }

  /**
   * Why this attempt cannot be granted now, or undefined when it can (packet 2.5.1): a requirement
   * without enough free units, or one an attempt ahead of it in the global order is waiting for.
   */
  private grantBlocker(attemptId: string, closed: ReadonlySet<string> = new Set(), free?: Map<string, number>): string | undefined {
    const a = this.attempts.get(attemptId)!;
    for (const r of this.attempts.requirements(attemptId)) {
      const capacity = this.capacity(r.resource);
      if (capacity === undefined) return `Resource ${r.resource} is not declared`;
      if (closed.has(r.resource)) return `Resource ${r.resource}: an earlier attempt is waiting for it`;
      const available = free?.get(r.resource) ?? capacity - this.inUse(r.resource, attemptId);
      if (available < r.units) return `Resource ${r.resource}: ${Math.max(0, available)} of ${capacity} units free, ${r.units} needed`;
      // Strict FIFO across attempts: an older routed attempt that needs this resource and is ready goes first.
      const ahead = this.attempts.queuedInOrder().find(o => o.attempt_id !== attemptId && (o.routing_decision_id !== null || o.kind === 'candidate') && o.dispatch_id === null
        && (o.queue_key < a.queue_key || (o.queue_key === a.queue_key && o.task_id < a.task_id))
        && this.attempts.requirements(o.attempt_id).some(x => x.resource === r.resource) && this.attemptReady(o));
      if (ahead) return `Resource ${r.resource}: task ${ahead.task_id} is ahead in the wait queue`;
    }
    return undefined;
  }

  /** Inside G, before capacity and FIFO checks. Keep pool requirements and queue age. */
  private redirectExhausted(a: AttemptRow, changed: Set<string>): void {
    if (a.kind === 'candidate' || a.dispatch_id || !a.routing_decision_id || directPlan(a.launch_plan_json)?.confirm ||
        !a.assistant_id || !windowRecheckDepsOf(this.d.db)?.quota(a.assistant_id)) return;
    const c = this.condition(a.task_id);
    if (!c || c.state !== 'active' || c.window || c.continuation?.trigger === 'manual' || this.ofClearRule(a.task_id, c.generation) ||
        this.conditionAttempt(a.task_id, c.generation) !== a.attempt_id || this.hasOwner(a.task_id)) return;
    const task = this.d.tasks.get(a.task_id);
    if (task?.state !== 'WAITING_RESOURCE') return;
    const { overrides } = JSON.parse(task.intent_json) as TaskIntent;
    if (overrides?.assistantId || overrides?.model || this.d.db.prepare(
      "SELECT json_extract(explanation, '$.userOverride') FROM routing_decisions WHERE id = ?").pluck().get(a.routing_decision_id)) return;
    const next = this.d.orchestrator.quotaAlternative(a.task_id, c.origin ?? 'wake', a.assistant_id, c.continuation?.from);
    if (!next) return;
    const identity = this.accounts.enforce ? accountKey(this.accounts, next.assistantId, a.run_as) : { key: null, source: 'none' as const, limit: null };
    this.attempts.setRoute(a.attempt_id, { ...next,
      account: { key: identity.key, source: identity.source, hash: accountConfigHash(this.accounts, identity) } });
    if (c.resource?.startsWith('account:')) {
      this.d.db.prepare(`UPDATE wait_conditions SET resource = ?, resource_units = ?, resource_queued_at = ?
        WHERE task_id = ? AND generation = ?`).run(identity.key, identity.key ? 1 : null, identity.key ? a.queue_key : null, a.task_id, c.generation);
    }
    const reason = `resource_wait: ${identity.key ?? next.assistantId} (re-routed from ${a.assistant_id} after quota exhaustion)`;
    const history = [...c.history, { at: this.iso(), actor: 'scheduler', outcome: 'rerouted', reason }].slice(-10);
    this.d.db.prepare('UPDATE wait_conditions SET reason = ?, history = ? WHERE task_id = ? AND generation = ?')
      .run(reason, JSON.stringify(history), a.task_id, c.generation);
    this.record(a.task_id, 'wait.replaced', c.generation, undefined, { reason, from: a.assistant_id, to: next.assistantId, resource: identity.key });
    changed.add(a.task_id);
  }

  /** A routed `queued` attempt competes when its wait is active and ready (the K4b readiness rule). */
  private attemptReady(a: { attempt_id: string; task_id: string; kind?: string }): boolean {
    // A candidate is ready while its group is open (packet 2.5): it has no wait condition of its own.
    if (a.kind === 'candidate') {
      const held = this.attempts.get(a.attempt_id)?.assistant_id;
      return this.attempts.groupOpen(a.task_id) && !(held && windowRecheckDepsOf(this.d.db)?.quota(held));
    }
    const c = this.condition(a.task_id);
    return !!c && c.state === 'active' && this.conditionAttempt(a.task_id, c.generation) === a.attempt_id && this.resourceReady(c).ready;
  }

  /** qcq-05: the bound on the condition this dispatch consumed (an operator run-now has none). */
  private boundFor(dispatch: Dispatch): WindowBound | undefined {
    const r = this.d.db.prepare('SELECT window_json, consumed_by FROM wait_conditions WHERE task_id = ? AND generation = ?')
      .get(dispatch.task_id, dispatch.condition_generation) as { window_json: string | null; consumed_by: string | null } | undefined;
    if (!r?.window_json || r.consumed_by === 'operator') return undefined;
    return JSON.parse(r.window_json) as WindowBound;
  }
  /** qcq-05b: what a refusal of a bounded start names: the recommendation used and the route it confirmed. */
  private windowEvidence(c: WaitCondition | undefined): Record<string, unknown> {
    const w = c?.window;
    return w ? { window: { kind: w.kind, start: w.start, end: w.end, assistantId: w.assistantId, compositionDigest: w.compositionDigest, approvalMode: w.approvalMode,
      readOnly: w.readOnly, estimatorVersion: w.estimatorVersion, evidenceRunIds: w.evidenceRunIds, policyHash: w.policyHash } } : {};
  }
  /** qcq-05b: a bounded start refused at R (early). Quota and the window re-park (the bound is carried); the rest hold. */
  private refuseBounded(dispatch: Dispatch, reason: string, detail: string, at: 'route'): void {
    const c = this.conditionAt(dispatch.task_id, dispatch.condition_generation);
    if (!isWindowHold(reason)) { this.repark(dispatch, reason); this.record(dispatch.task_id, 'window.refused', dispatch.condition_generation, dispatch.dispatch_id, { reason, detail, outcome: 'reparked', at, ...this.windowEvidence(c) }); return; }
    this.block(dispatch, reason, 'intervention_required');
    this.record(dispatch.task_id, 'window.refused', dispatch.condition_generation, dispatch.dispatch_id, { reason, detail, outcome: 'held', at, ...this.windowEvidence(c) });
  }
  /** qcq-05b, C2b: a legacy dispatch the commit refused for a hold reason (the attempt is already dropped `never_entered`). */
  private holdNeverEntered(dispatch: Dispatch, reason: string): void {
    this.d.db.transaction(() => {
      if (this.d.tasks.get(dispatch.task_id)?.state !== 'ROUTING' || !['reserved', 'start_attempted'].includes(this.dispatch(dispatch.dispatch_id).phase)) return;
      this.releaseDispatchInTx(dispatch, reason);
      if (reason === ADMISSION_REFUSAL) { this.d.tasks.transition(dispatch.task_id, 'WAITING_INPUT', 'harness_error'); return; } // as in `parkEntryRefused`
      this.d.tasks.transition(dispatch.task_id, 'WAITING_INPUT', 'intervention_required');
      this.record(dispatch.task_id, 'window.refused', dispatch.condition_generation, dispatch.dispatch_id, { reason, outcome: 'held', at: 'commit',
        ...this.windowEvidence(this.conditionAt(dispatch.task_id, dispatch.condition_generation)) });
    })();
    this.publish(dispatch.task_id);
    this.arm();
  }
  /**
   * Agentic OS C2b-3: a dispatch whose admission generation is over and which provably never entered a provider.
   * It gives back its slot, account and handoff claim, and the task pauses for an operator (`/wait` after the
   * reopen). It never becomes a new wait: a later tick would serve that, and so renew what the close ended.
   * Allowed under a hold, since it only stops work. False when there is nothing to park, or no proof yet.
   */
  private parkStale(seen: Dispatch): boolean {
    const gate = this.d.admission;
    if (!gate || this.inFlight.has(seen.dispatch_id)) return false;
    let released: Released[] = [];
    const parked = this.d.db.transaction((): boolean => {
      const dispatch = this.dispatch(seen.dispatch_id);
      if (!['reserved', 'start_attempted'].includes(dispatch.phase) || this.d.tasks.get(dispatch.task_id)?.state !== 'ROUTING') return false;
      if (!gate.over(gate.issued('dispatch', dispatch.dispatch_id))) return false;
      if (this.d.db.prepare('SELECT 1 FROM runs WHERE dispatch_id = ? OR execution_request_id = ?').get(dispatch.dispatch_id, dispatch.dispatch_id)) return false;
      const attempt = this.attempts.forDispatch(dispatch.dispatch_id);
      // The entry invariant (packet 2.4.1): only a commit moves an attempt past `held`, and it comes before the provider call.
      // With no attempt at all, a Harness start with no session after the recovery window is the proof `repark` uses.
      const notEntered = dispatch.phase === 'reserved' || (attempt ? ['queued', 'held'].includes(attempt.state) || attempt.exit_proof === 'never_entered'
        : dispatch.execution_path === 'harness' && this.now().getTime() - Date.parse(dispatch.updated_at) >= RECOVERY_WINDOW_MS);
      if (!notEntered) return false;
      this.releaseDispatchInTx(dispatch, ADMISSION_REFUSAL);
      if (attempt?.state === 'held') released = this.attempts.finalize(attempt, 'never_entered', ADMISSION_REFUSAL);
      else if (attempt) this.attempts.dropQueued(attempt.attempt_id, ADMISSION_REFUSAL);
      this.d.tasks.transition(dispatch.task_id, 'WAITING_INPUT', 'harness_error'); // as in `parkEntryRefused`
      this.record(dispatch.task_id, 'dispatch.reparked', dispatch.condition_generation, dispatch.dispatch_id, { reason: ADMISSION_REFUSAL, held: true });
      return true;
    }).immediate();
    if (!parked) return false;
    this.afterRelease(released);
    this.publish(seen.task_id);
    return true;
  }
  private parkStaleDispatches(): void {
    if (!this.d.admission) return;
    for (const d of this.d.db.prepare("SELECT * FROM dispatches WHERE phase IN ('reserved','start_attempted')").all() as Dispatch[]) {
      try { this.parkStale(d); } catch (error) { this.d.onError?.(error); }
    }
  }
  /** qcq-05: whether the bound on the condition this dispatch consumed has closed. */
  private windowClosedFor(dispatch: Dispatch): boolean {
    const bound = this.boundFor(dispatch);
    return !!bound && windowState(bound, this.now().getTime()) !== 'open';
  }

  private conditionAttempt(taskId: string, generation: number): string | undefined {
    return (this.d.db.prepare('SELECT attempt_id FROM wait_conditions WHERE task_id = ? AND generation = ?').get(taskId, generation) as { attempt_id: string | null } | undefined)?.attempt_id ?? undefined;
  }

  /** Grants every requirement of the attempt to this dispatch (R or G). Claims first become visible here. */
  private grantInTx(attemptId: string, dispatchId: string, generation: number, taskId: string): void {
    for (const claim of this.attempts.grant(attemptId, dispatchId, generation)) {
      this.record(taskId, 'resource.claimed', generation, dispatchId, { resource: claim.resource, units: claim.units,
        capacity: this.capacity(claim.resource), claimedUnitsAfter: this.claimed(claim.resource), attemptId });
    }
  }

  /**
   * R's no-grant branch (packet 2.5.3), in R's own transaction: the dispatch re-parks `resource_wait`
   * without spending a wake, the attempt stays `queued` with its route and `queue_key`, and a new
   * `resource` wait names it. G binds it to a fresh dispatch later.
   */
  private resourceWaitInTx(dispatch: Dispatch, attemptId: string, reason: string, code: 'resource_wait' | 'start_not_entered' = 'resource_wait'): void {
    const taskId = dispatch.task_id;
    this.releaseDispatchInTx(dispatch, code);
    this.attempts.unbindQueued(attemptId);
    const old = this.condition(taskId)!;
    const reqs = this.attempts.requirements(attemptId);
    const pool = reqs.find(r => !r.resource.startsWith('account:')) ?? reqs[0]!;
    const history = [...old.history, { at: this.iso(), actor: 'scheduler', outcome: 'reparked', reason: `${code}: ${reason}` }].slice(-10);
    this.insert(taskId, { kind: 'resource', notBefore: this.iso(), reason: `${code}: ${reason}`, resource: pool.resource, units: pool.units },
      'scheduler', old.autoWakes, history, old.checkpointId, [], old.origin,
      { resource: pool.resource, units: pool.units, continuation: old.continuation, attemptId, queuedAt: pool.queuedAt });
    this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
    this.record(taskId, 'dispatch.reparked', dispatch.condition_generation, dispatch.dispatch_id, { reason: code, detail: reason, autoWakes: old.autoWakes, attemptId });
  }

  /**
   * The Harness-only rule (packet 2.2, itay 2026-11-24): with enforcement on, an account requirement
   * on the legacy path is refused. Nothing is held and nothing starts; the task needs the operator.
   */
  private refuseAccountInTx(dispatch: Dispatch, attemptId: string, key: string): void {
    const taskId = dispatch.task_id;
    this.releaseDispatchInTx(dispatch, 'account_requires_harness');
    this.attempts.dropQueued(attemptId, `account_requires_harness: ${key} is enforced and this start runs on the legacy path`);
    const old = this.condition(taskId);
    this.d.tasks.transition(taskId, 'WAITING_INPUT', 'intervention_required');
    this.record(taskId, 'dispatch.reparked', dispatch.condition_generation, dispatch.dispatch_id,
      { reason: 'account_requires_harness', account: key, autoWakes: old?.autoWakes ?? 0 });
  }

  /** The dispatch gives up the task (re-park or refusal): its handoff claim and request are released. */
  private releaseDispatchInTx(dispatch: Dispatch, reason: string): void {
    const claim = this.d.db.prepare("SELECT id, state FROM handoff_envelopes WHERE claimed_by_request_id = ?").get(dispatch.dispatch_id) as { id: string; state: string } | undefined;
    if (claim?.state === 'claimed') new HandoffService(this.d.db).release(claim.id, dispatch.dispatch_id);
    this.d.db.prepare('UPDATE execution_requests SET superseded = 1 WHERE id = ?').run(dispatch.dispatch_id);
    this.phase(dispatch.dispatch_id, 'reparked', reason);
  }

  /** One grant pass per event-loop turn, however many events asked for one (packet 2.5.1). */
  private schedulePass(): void {
    if (!this.enabled || this.bootHeld) return;
    // The latest event's ticket: a pass is asked for by every event it stands for, so the newest one may carry it.
    this.passTicket = this.ticket();
    if (this.passScheduled) return;
    this.passScheduled = true;
    queueMicrotask(() => {
      this.passScheduled = false;
      void this.grantPass(this.passTicket).catch(error => this.d.onError?.(error));
    });
  }

  /**
   * G, the grant pass (qcq-04b, packet 2.5.1 and 2.5.2). Every `queued` dispatch attempt in the
   * global order, in one immediate transaction. A pending one (W to R) closes its known resources; a
   * routed, ready one is granted when every requirement is free and open, otherwise it closes them.
   * A granted attempt gets a fresh `reserved` dispatch carrying its route, its claims and the task's
   * move to ROUTING, in that order; the dispatch then launches on the route it waited for.
   */
  async grantPass(ticket?: TaskTicket): Promise<string[]> {
    const changed = new Set<string>();
    const candidates: string[] = [];
    if (this.blocked(ticket)) return [];
    const grant = (): string[] => {
      const closed = new Set<string>();
      const free = new Map<string, number>();
      const freeOf = (r: string) => { if (!free.has(r)) free.set(r, (this.capacity(r) ?? 0) - this.inUse(r)); return free.get(r)!; };
      const out: string[] = [];
      for (const a of this.attempts.queuedInOrder()) {
        this.redirectExhausted(a, changed);
        const reqs = this.attempts.requirements(a.attempt_id);
        if (a.account_source === 'pending' && a.dispatch_id) { for (const r of reqs) closed.add(r.resource); continue; }
        if (a.kind === 'candidate') {
          // A candidate (packet 2.5.2 G): the same global order and closing rule, no dispatch. Granted, it is `held` with its claims and launched from its plan.
          if (!this.attemptReady(a)) continue;
          for (const r of reqs) freeOf(r.resource);
          if (reqs.some(r => closed.has(r.resource) || this.capacity(r.resource) === undefined || freeOf(r.resource) < r.units)) { for (const r of reqs) closed.add(r.resource); continue; }
          for (const claim of this.attempts.grant(a.attempt_id, null, null)) {
            this.record(a.task_id, 'resource.claimed', undefined, undefined, { resource: claim.resource, units: claim.units,
              capacity: this.capacity(claim.resource), claimedUnitsAfter: this.claimed(claim.resource), attemptId: a.attempt_id });
          }
          this.d.admission?.issue('attempt', a.attempt_id, ticket); // this pass grants it, not the request that queued it
          for (const r of reqs) free.set(r.resource, freeOf(r.resource) - r.units);
          candidates.push(a.attempt_id);
          continue;
        }
        if (a.routing_decision_id === null || a.dispatch_id !== null || !this.attemptReady(a)) continue;
        for (const r of reqs) freeOf(r.resource);
        const blocked = reqs.some(r => closed.has(r.resource) || this.capacity(r.resource) === undefined || freeOf(r.resource) < r.units)
          || reqs.some(r => { const front = this.queue(r.resource)[0]; return front !== undefined && front.taskId !== a.task_id; });
        if (blocked) { for (const r of reqs) closed.add(r.resource); continue; }
        const id = this.grantWaitingInTx(a.attempt_id, ticket);
        if (!id) continue;
        for (const r of reqs) free.set(r.resource, freeOf(r.resource) - r.units);
        out.push(id);
      }
      return out;
    };
    let granted: string[];
    try { granted = this.d.admission ? this.admitted(ticket, grant) : this.d.db.transaction(grant).immediate(); } catch (error) {
      if (error instanceof AdmissionBlocked) return [];
      throw error;
    }
    for (const taskId of changed) if (this.condition(taskId)?.state === 'active') this.publish(taskId);
    for (const id of granted) {
      const d = this.dispatch(id);
      this.publish(d.task_id);
      if (this.d.boundary) await this.d.boundary('reserved', d);
      void this.continueDispatch(id).catch(error => this.d.onError?.(error));
    }
    // A granted candidate launches from its bound plan (packet 2.5.2 `grantCandidate`); a launch that cannot start drops it.
    // Under a hold it is not launched: its launch deadline passes and the sweep drops it with its claims.
    if (candidates.length && this.blocked(ticket)) return granted;
    for (const id of candidates) void this.d.orchestrator.launchGrantedCandidate(id).catch(error => this.d.onError?.(error));
    return granted;
  }

  /** G for one single-path attempt, in the order packet 2.5.2 fixes. Returns the new dispatch id. */
  private grantWaitingInTx(attemptId: string, ticket?: TaskTicket): string | undefined {
    const a = this.attempts.get(attemptId)!;
    const taskId = a.task_id;
    const c = this.condition(taskId);
    if (!c || c.state !== 'active' || this.d.tasks.get(taskId)?.state !== 'WAITING_RESOURCE' || this.hasOwner(taskId)) return undefined;
    const id = `dispatch_${randomUUID()}`;
    // 1. The effective path, as R checks it: an account requirement on the legacy path is refused.
    const account = this.attempts.requirements(attemptId).find(r => r.resource.startsWith('account:'));
    // 2. Consume the wait; 3. the reserved dispatch carrying the attempt's route.
    this.d.db.prepare("UPDATE wait_conditions SET state = 'consumed', consumed_at = ?, consumed_by = 'grant' WHERE task_id = ? AND generation = ?").run(this.iso(), taskId, c.generation);
    this.d.db.prepare(`INSERT INTO dispatches(dispatch_id,task_id,condition_generation,origin,execution_path,phase,routing_decision_id,created_at,updated_at,checkpoint_id)
      VALUES(?,?,?,?,?,'reserved',?,?,?,?)`).run(id, taskId, c.generation, c.origin ?? 'wake', a.execution_path, a.routing_decision_id, this.iso(), this.iso(), c.checkpointId ?? null);
    if (account && a.execution_path === 'legacy') {
      this.d.tasks.transition(taskId, 'ROUTING');
      this.refuseAccountInTx(this.dispatch(id), attemptId, account.resource);
      return undefined;
    }
    // 4. bind and hold, then the claims with that dispatch; 5. the task moves to ROUTING.
    this.grantInTx(attemptId, id, c.generation, taskId);
    this.d.tasks.transition(taskId, 'ROUTING');
    this.record(taskId, 'dispatch.reserved', c.generation, id, { actor: 'grant', attemptId });
    this.d.admission?.issue('dispatch', id, ticket);
    return id;
  }

  /** Whether this wait goes back to the clear-task rule's own next try, and not to a wait that a person gave the task since. */
  private ofClearRule(taskId: string, generation: number): boolean {
    const by = this.d.db.prepare(`SELECT created_by FROM wait_conditions WHERE task_id = ? AND generation <= ? AND created_by IN ('clear-task-rule', 'operator', 'user')
      ORDER BY generation DESC LIMIT 1`).get(taskId, generation) as { created_by: string } | undefined;
    return by?.created_by === 'clear-task-rule';
  }

  /** The continuation intent recorded on the condition this dispatch consumed. */
  private intent(taskId: string, generation: number): ContinuationIntent | undefined {
    const r = this.d.db.prepare('SELECT continuation FROM wait_conditions WHERE task_id = ? AND generation = ?')
      .get(taskId, generation) as { continuation: string | null } | undefined;
    return r?.continuation ? JSON.parse(r.continuation) as ContinuationIntent : undefined;
  }
  private phase(id: string, phase: Dispatch['phase'], reason?: string): void {
    this.d.db.prepare('UPDATE dispatches SET phase = ?, reason = ?, updated_at = ? WHERE dispatch_id = ?').run(phase, reason ?? null, this.iso(), id);
  }
  private repark(dispatch: Dispatch, reason: string): void {
    this.d.db.transaction(() => {
      if (this.d.tasks.get(dispatch.task_id)?.state !== 'ROUTING') return;
      const claim = this.d.db.prepare("SELECT id, state FROM handoff_envelopes WHERE claimed_by_request_id = ?").get(dispatch.dispatch_id) as { id: string; state: string } | undefined;
      if (claim?.state === 'start_ambiguous') return; // recovery must establish the claim's outcome
      if (claim?.state === 'claimed') new HandoffService(this.d.db).release(claim.id, dispatch.dispatch_id);
      this.d.db.prepare('UPDATE execution_requests SET superseded = 1 WHERE id = ?').run(dispatch.dispatch_id);
      this.phase(dispatch.dispatch_id, reason === 'start_ambiguous' ? 'aborted' : 'reparked', reason);
      const old = this.condition(dispatch.task_id)!;
      const plan0 = this.d.orchestrator.quotaPlan(dispatch.task_id, old.autoWakes + 1);
      // An unattended autopilot task whose every candidate is quota-blocked waits for the reset
      // however many times the wake lands early (G15: a wake 0.17 s before the provider's reset
      // saw 100% and dead-ended in WAITING_INPUT/no_candidate). That wait is evidence-bound, not
      // a guess, so it does not spend the auto-wake budget; the next wake is the reset plus a margin.
      const quotaWait = reason === 'no_candidate' && !!this.d.autopilot?.owns(dispatch.task_id) && plan0.quotaBlocked && !!plan0.notBefore;
      const count = quotaWait ? old.autoWakes : old.autoWakes + 1;
      const plan = plan0;
      const history = [...old.history, { at: this.iso(), actor: 'scheduler', outcome: 'reparked', reason }].slice(-10);
      if ((!quotaWait && count >= (this.d.config.scheduler?.maxAutoWakes ?? DEFAULT_MAX_AUTO_WAKES)) || plan.interventionRequired || (old.kind === 'quota' && !plan.notBefore && reason !== 'start_ambiguous')) {
        this.d.db.prepare("UPDATE wait_conditions SET state = 'expired', auto_wakes = ?, history = ? WHERE task_id = ? AND generation = ?").run(count, JSON.stringify(history), old.taskId, old.generation);
        this.d.tasks.transition(dispatch.task_id, 'WAITING_INPUT', plan.interventionRequired ? 'intervention_required' : 'no_candidate');
      } else {
        // A consumed dependency condition had all its subjects terminal; what failed
        // is the dispatch, so the re-park is a bounded time retry, not a second
        // dependency wait (which would re-decide an already settled dependency set).
        const retry = quotaWait ? new Date(Date.parse(plan.notBefore!) + QUOTA_RESET_MARGIN_MS).toISOString()
          : plan.notBefore ?? new Date(this.now().getTime() + RECHECK_MS).toISOString();
        // A resource re-park stays a resource wait and must RE-acquire: the claim this
        // dispatch held is released below, so the successor re-enters the pool queue
        // rather than inheriting a slot its dispatch no longer owns.
        const next: WaitInput = old.kind === 'resource'
          ? { kind: 'resource', notBefore: retry, reason, resource: old.resource!, units: old.units ?? 1 }
          : old.kind === 'quota' ? { kind: 'quota', notBefore: retry, reason }
          : { kind: 'time', notBefore: retry, reason };
        this.insert(dispatch.task_id, next, 'scheduler', count, history, old.checkpointId, plan.blockers, old.origin,
          // This dispatch never started, so a continuation it was carrying is still owed.
          { resource: old.resource, units: old.units, continuation: old.continuation });
        this.d.tasks.transition(dispatch.task_id, 'WAITING_RESOURCE');
      }
      this.record(dispatch.task_id, 'dispatch.reparked', dispatch.condition_generation, dispatch.dispatch_id, { reason, autoWakes: count, history });
    })();
    this.publish(dispatch.task_id);
    // The dispatch no longer owns the task, so it no longer owns the slot. This
    // follows exactly the evidence the re-park itself acted on (no session row, or
    // an operator-confirmed non-start) — it never guesses that a provider is idle.
    this.releaseSoon(dispatch.task_id, `dispatch ${reason}`);
  }

  /**
   * §C.2.3 typed park: a launch the autopilot refused BEFORE `start_attempted`. One transaction:
   * the dispatch is `reparked` and its request superseded, the K4b claim is released while the
   * task keeps its pool requirement, `autoWakes` is untouched, and exactly one wait (or a hold,
   * or the end of the task) is written, chosen by the reason. The attempt moves in the same
   * transaction (`autopilot.refused`).
   */
  private autopilotPark(dispatch: Dispatch, reason: AutopilotRefusalReason, detail: string): void {
    const taskId = dispatch.task_id;
    const released = this.d.db.transaction((): string | undefined => {
      if (this.dispatch(dispatch.dispatch_id).phase !== 'reserved' || this.d.tasks.get(taskId)?.state !== 'ROUTING') return undefined;
      const handoff = this.d.db.prepare("SELECT id, state FROM handoff_envelopes WHERE claimed_by_request_id = ?").get(dispatch.dispatch_id) as { id: string; state: string } | undefined;
      if (handoff?.state === 'claimed') new HandoffService(this.d.db).release(handoff.id, dispatch.dispatch_id);
      this.d.db.prepare('UPDATE execution_requests SET superseded = 1 WHERE id = ?').run(dispatch.dispatch_id);
      this.phase(dispatch.dispatch_id, 'reparked', `autopilot: ${reason}`);
      const resource = this.autopilotApply(taskId, reason, detail, 'ROUTING');
      this.record(taskId, 'dispatch.reparked', dispatch.condition_generation, dispatch.dispatch_id, { reason: `autopilot: ${reason}`, detail, autoWakes: this.condition(taskId)?.autoWakes ?? 0 });
      return resource;
    })();
    this.publish(taskId);
    if (released) this.notifyResource(released);
    this.arm();
  }

  /**
   * The same park for a launch refused at the FINAL check (the runner, after provisioning, with
   * no provider process created). The refused session has settled, the dispatch is `started` and
   * the task is `RUNNING`; the wait and the attempt follow the same table.
   */
  autopilotParkSettled(taskId: string, reason: AutopilotRefusalReason, detail: string): void {
    const released = this.d.db.transaction((): string | undefined => {
      if (this.d.tasks.get(taskId)?.state !== 'RUNNING') return undefined;
      return this.autopilotApply(taskId, reason, detail, 'RUNNING');
    })();
    this.publish(taskId);
    if (released) this.notifyResource(released);
    this.arm();
  }

  /**
   * 2c: a session ended because the provider-entry commit refused its attempt (nothing ran, the
   * attempt is already `dropped` with its claims released). `account_changed` re-routes: a time wait
   * for now that spends one wake (the next wake routes and reserves under the live configuration),
   * and a hold for an operator (`intervention_required`) when the wake budget is spent. A task that
   * owed a pool keeps owing it (a resource wait with its age), the autopilot's included. Nothing ran, so
   * a continuation it carried is still owed too, with its target and excluded source.
   */
  parkEntryRefused(taskId: string, reason: ParkedEntryRefusal, confirmed = false): void {
    this.d.db.transaction(() => {
      if (this.d.tasks.get(taskId)?.state !== 'RUNNING') return;
      const old = this.condition(taskId);
      if (reason === ADMISSION_REFUSAL) {
        // A pause an operator may defer again (`/wait`) once the workspace is open; no timer does. The dropped attempt has the reason.
        this.d.tasks.transition(taskId, 'WAITING_INPUT', 'harness_error');
        return;
      }
      // Stored task pins survive a wake. Only start-only choices require the owner's retry.
      if (reason === 'quota_exhausted' && confirmed) {
        this.d.tasks.transition(taskId, 'WAITING_INPUT', 'intervention_required');
        return;
      }
      // qcq-05b: a bounded start the commit refused for something a timer may not decide holds for an operator.
      if (isWindowHold(reason)) {
        this.d.tasks.transition(taskId, 'WAITING_INPUT', 'intervention_required');
        this.record(taskId, 'window.refused', old?.generation, undefined, { reason, outcome: 'held', at: 'commit', ...this.windowEvidence(old) });
        return;
      }
      const count = (old?.autoWakes ?? 0) + 1;
      if (count >= (this.d.config.scheduler?.maxAutoWakes ?? DEFAULT_MAX_AUTO_WAKES)) {
        this.d.tasks.transition(taskId, 'WAITING_INPUT', 'intervention_required');
        return;
      }
      const history = [...(old?.history ?? []), { at: this.iso(), actor: 'scheduler', outcome: 'reparked', reason: `entry_refused: ${reason}` }].slice(-10);
      // A task that owed a pool slot (K4b, or the autopilot's pool) still owes it: the re-route waits for
      // the pool again with the age it had, instead of running unpooled on a bare time wait.
      const pool = old?.resource && !old.resource.startsWith('account:') ? { resource: old.resource, units: old.units ?? 1 } : undefined;
      this.insert(taskId, pool ? { kind: 'resource', notBefore: this.iso(), reason: `entry_refused: ${reason}`, ...pool } : { kind: 'time', notBefore: this.iso(), reason: `entry_refused: ${reason}` },
        'scheduler', count, history, this.anchor(taskId) ?? old?.checkpointId, [], old?.origin, { ...pool, queuedAt: pool && old?.resourceQueuedAt, continuation: old?.continuation });
      this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
    })();
    this.publish(taskId);
    this.arm();
  }

  /** Inside a transaction: the attempt's move, the one wait, the task transition and the claim release. Returns the pool released. */
  private autopilotApply(taskId: string, reason: AutopilotRefusalReason, detail: string, from: 'ROUTING' | 'RUNNING'): string | undefined {
    const old = this.condition(taskId);
    // A wait must be anchored to the settled predecessor's checkpoint (`TaskStore.transition`).
    const park = this.d.autopilot!.refused(taskId, reason);
    const history = [...(old?.history ?? []), { at: this.iso(), actor: 'autopilot', outcome: 'parked', reason }].slice(-10);
    if (park.kind === 'time') {
      // The same requirement, still owed: it keeps its seniority and re-acquires its own claim.
      const next: WaitInput = old?.resource
        ? { kind: 'resource', notBefore: park.notBefore, reason: `autopilot: ${reason}`, resource: old.resource, units: old.units ?? 1 }
        : { kind: 'time', notBefore: park.notBefore, reason: `autopilot: ${reason}` };
      this.insert(taskId, next, 'autopilot', old?.autoWakes ?? 0, history, this.anchor(taskId) ?? old?.checkpointId, [], old?.origin,
        { resource: old?.resource, units: old?.units, continuation: from === 'ROUTING' ? old?.continuation : undefined });
      this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
    } else if (park.kind === 'hold') {
      this.d.tasks.transition(taskId, 'WAITING_INPUT', 'intervention_required');
    } else {
      this.d.tasks.transition(taskId, park.kind === 'cancel' ? 'CANCELLED' : 'FAILED');
    }
    this.record(taskId, 'autopilot.parked', old?.generation, undefined, { reason, detail, park: park.kind, ...(park.kind === 'time' ? { notBefore: park.notBefore } : {}) });
    // The slot goes back in THIS transaction, so no sweep can observe a refused launch still holding
    // capacity. An attempt refused before the entry commit is `held` and drops `never_entered`
    // whatever still points at it (K4b released this claim unconditionally); one whose session
    // entered and has since ended settles like any other idle attempt (`stream_closed_unverified`).
    const released = [
      ...this.attempts.ofTask(taskId, true).filter(a => a.state === 'held')
        .flatMap(a => this.attempts.finalize(a, 'never_entered', `autopilot: ${reason}`)),
      ...this.attempts.settleIdle(taskId, 'runtime', `autopilot: ${reason}`),
    ];
    return released[0]?.resource;
  }

  /**
   * `autopilot.operate` release of a typed hold: the task re-enters its pool queue with the
   * requirement and seniority it had. Nothing starts here; the grant and both launch checks decide.
   */
  autopilotRelease(taskId: string, ticket?: TaskTicket): WaitCondition {
    this.admitted(ticket, () => {
      const reason = this.d.autopilot?.heldReason(taskId);
      if (!reason) throw new Error(`Task ${taskId} is not held by the autopilot`);
      if (this.hasOwner(taskId)) throw new Error('Existing execution prevents a release');
      const old = this.condition(taskId);
      if (!old?.resource) throw new Error(`Task ${taskId} carries no pool requirement`);
      this.d.db.prepare("UPDATE wait_conditions SET state = 'replaced' WHERE task_id = ? AND state = 'active'").run(taskId);
      const history = [...old.history, { at: this.iso(), actor: 'operator', outcome: 'released', reason }].slice(-10);
      this.insert(taskId, { kind: 'resource', notBefore: this.iso(), reason: `autopilot release after ${reason}`, resource: old.resource, units: old.units ?? 1 },
        'operator', old.autoWakes, history, this.anchor(taskId) ?? old.checkpointId, [], old.origin, { resource: old.resource, units: old.units, continuation: old.continuation });
      this.d.tasks.transition(taskId, 'WAITING_RESOURCE', undefined, 'resource-continuation');
      this.record(taskId, 'wait.attached', this.condition(taskId)!.generation, undefined, { autopilot: 'release', after: reason });
    });
    this.publish(taskId); this.arm();
    return this.condition(taskId)!;
  }

  /**
   * M2 S6: a recomposition at the grant refused to start (no budget left, or no revision possible
   * under `composer.requireRevision`). Unlike a re-park this is not retried: the dispatch aborts
   * and the task waits for an operator, its continuation anchor and claim released as a re-park
   * would release them. The attempt row already says why.
   */
  private block(dispatch: Dispatch, reason: string, pauseKind: PauseKind): void {
    this.d.db.transaction(() => {
      if (this.dispatch(dispatch.dispatch_id).phase !== 'reserved' || this.d.tasks.get(dispatch.task_id)?.state !== 'ROUTING') return;
      const claim = this.d.db.prepare("SELECT id, state FROM handoff_envelopes WHERE claimed_by_request_id = ?").get(dispatch.dispatch_id) as { id: string; state: string } | undefined;
      if (claim?.state === 'claimed') new HandoffService(this.d.db).release(claim.id, dispatch.dispatch_id);
      this.phase(dispatch.dispatch_id, 'aborted', reason);
      this.d.tasks.transition(dispatch.task_id, 'WAITING_INPUT', pauseKind);
      this.record(dispatch.task_id, 'dispatch.aborted', dispatch.condition_generation, dispatch.dispatch_id, { reason });
    })();
    this.publish(dispatch.task_id);
    this.releaseSoon(dispatch.task_id, `dispatch ${reason}`);
  }

  /** Called after Harness and legacy execution recovery, before arming the timer. */
  async reconcileOnBoot(): Promise<void> {
    // A dispatch reserved before attempts existed gets its attempt once, here (packet 2.3.1).
    announceReleased(this.d.db, this.d.db.transaction(() => this.attempts.backfillReservedDispatches())());
    // Packet 2.8.2 step 3: attempts first, so no continuation below sees a stale route or account.
    this.reconcileAccounts();
    const reserved: Dispatch[] = [];
    for (const dispatch of this.d.db.prepare("SELECT * FROM dispatches WHERE phase IN ('reserved','start_attempted')").all() as Dispatch[]) {
      try {
        if (this.d.tasks.get(dispatch.task_id)?.state === 'CANCELLED') { this.phase(dispatch.dispatch_id, 'cancelled'); continue; }
        const session = this.d.db.prepare('SELECT id FROM runs WHERE dispatch_id = ? OR execution_request_id = ?').get(dispatch.dispatch_id, dispatch.dispatch_id) as { id: string } | undefined;
        if (session) {
          this.d.db.prepare("UPDATE dispatches SET phase = 'started', session_id = ?, updated_at = ? WHERE dispatch_id = ?").run(session.id, this.iso(), dispatch.dispatch_id);
          this.record(dispatch.task_id, 'dispatch.started', dispatch.condition_generation, dispatch.dispatch_id, { sessionId: session.id, recovered: true });
        } else if (this.parkStale(dispatch)) {
          continue;
        } else if (dispatch.phase === 'reserved') {
          const held = this.attempts.forDispatch(dispatch.dispatch_id);
          if (held?.state === 'held' && this.attempts.accountChanged(held)) {
            // Granted before the restart under an account the declaration no longer resolves: the commit
            // would refuse it. It goes back to `queued` and the account is resolved again below (F1, PR #310 review).
            this.notEntered(dispatch, 'its account changed while the plane was down');
          } else {
            reserved.push(dispatch); // continued once the barrier is open (packet 2.8.2 step 5)
            continue;
          }
        } else if (this.attempts.forDispatch(dispatch.dispatch_id)?.state === 'held') {
          // The entry invariant (packet 2.4.1): a `held` attempt never ran the commit, so the provider
          // was never called, on either path. The dispatch re-parks at once without spending a wake.
          this.notEntered(dispatch, 'the start never entered a provider');
        } else if (this.neverEntered(dispatch)) {
          // The commit refused it before the restart and dropped the attempt `never_entered`: no provider
          // call either, whatever the legacy path did with the refusal (F1, PR #310 review).
          if (this.attempts.forDispatch(dispatch.dispatch_id)?.reason === `provider entry refused: ${ADMISSION_REFUSAL}`) this.holdNeverEntered(dispatch, ADMISSION_REFUSAL);
          else this.rerouteNeverEntered(dispatch, 'the start was refused before it entered a provider', false);
        } else {
          // Fresh Harness starts always persist a session BEFORE calling the provider.
          // No session proves no call on that path. Legacy has no such evidence.
          if (dispatch.execution_path === 'harness' && this.now().getTime() - Date.parse(dispatch.updated_at) >= RECOVERY_WINDOW_MS) {
            this.repark(dispatch, 'start_ambiguous');
          } else {
            this.record(dispatch.task_id, 'dispatch.ambiguous', dispatch.condition_generation, dispatch.dispatch_id,
              { reason: 'start_ambiguous', recovery: dispatch.execution_path === 'legacy' ? 'operator reconciliation required; no automatic retry' : 'awaiting recovery window' });
          }
        }
        this.publish(dispatch.task_id);
      } catch (error) { this.d.onError?.(error); }
    }
    // A claim only ever means "this task's dispatch or session owns execution". A
    // restart that ended either one leaves the claim with nothing behind it, and the
    // sweep is the same ownership test every other release path uses.
    // Attempts requeued above carry the account they were granted under: resolve them again now.
    this.reconcileAccounts();
    this.releaseIdleClaims('boot');
    // Group recovery (packet 2.8.2): each compare or race group settles once, from every candidate, now that
    // the sweep has given each attempt its proof and returned the ones that never entered to `queued`.
    try { this.reconcileCandidateAccounts(); } catch (error) { this.d.onError?.(error); }
    try { await this.d.orchestrator.recoverGroupsAtBoot(); } catch (error) { this.d.onError?.(error); }
    // Every recovery has run: the barrier opens (packet 2.8.1). From here a release may wake the next
    // waiter, and the reserved dispatches, the grant pass and the tick pick up what the hold deferred.
    this.bootHeld = false;
    for (const dispatch of reserved) {
      try { await this.continueDispatch(dispatch.dispatch_id); this.publish(dispatch.task_id); } catch (error) { this.d.onError?.(error); }
    }
    this.schedulePass();
    if (this.enabled) await this.tick();
    // A disabled boot still has to leave the durable mark the next enable reads.
    else this.schedules.observeEnabled(false);
  }

  /**
   * Boot (packet 2.8.2): a `reserved` or `start_attempted` dispatch whose `held` attempt never entered
   * (or whose account changed, so the commit would refuse it). The dispatch re-parks
   * `start_not_entered` (no wake spent). An attempt with a requirement goes back to `queued` with its
   * route and `queue_key` and is granted again by a pass; one with none is dropped and the wait is a
   * plain time wait, so a wake creates its successor.
   */
  private notEntered(dispatch: Dispatch, why: string): void {
    const released = this.d.db.transaction((): Released[] => {
      if (this.d.tasks.get(dispatch.task_id)?.state !== 'ROUTING' || !['reserved', 'start_attempted'].includes(this.dispatch(dispatch.dispatch_id).phase)) return [];
      const attempt = this.attempts.forDispatch(dispatch.dispatch_id);
      if (!attempt || attempt.state !== 'held') return [];
      const freed = this.attempts.requeueNotEntered(attempt.attempt_id, `boot: ${why}`);
      if (this.attempts.requirements(attempt.attempt_id).length > 0) {
        this.resourceWaitInTx(this.dispatch(dispatch.dispatch_id), attempt.attempt_id, why, 'start_not_entered');
      } else {
        this.attempts.dropQueued(attempt.attempt_id, `boot: ${why}`);
        this.writeReroute(dispatch, why, false);
      }
      return freed;
    })();
    this.afterRelease(released);
  }

  /** An attempt the commit refused and dropped `never_entered`, still bound to a dispatch that never finished. */
  private neverEntered(dispatch: Dispatch): boolean {
    const a = this.attempts.forDispatch(dispatch.dispatch_id);
    return a?.state === 'dropped' && a.exit_proof === 'never_entered';
  }

  /**
   * A dispatch whose attempt is already dropped `never_entered` (the legacy path leaves it at
   * `start_attempted` when the commit refuses): the task re-routes, keeping the pool it owed. At boot
   * no wake is spent; at runtime one is, so a start that is refused again and again is bounded.
   */
  private rerouteNeverEntered(dispatch: Dispatch, why: string, spendWake: boolean): void {
    const released = this.d.db.transaction((): Released[] => {
      if (this.d.tasks.get(dispatch.task_id)?.state !== 'ROUTING' || !['reserved', 'start_attempted'].includes(this.dispatch(dispatch.dispatch_id).phase)) return [];
      this.writeReroute(dispatch, why, spendWake);
      return [];
    })();
    this.afterRelease(released);
    this.publish(dispatch.task_id);
    this.arm();
  }

  /** Inside a transaction: the dispatch re-parks `start_not_entered` and the task waits to route again, or holds when the wake budget is spent. */
  private writeReroute(dispatch: Dispatch, why: string, spendWake: boolean): void {
    const taskId = dispatch.task_id;
    const old = this.condition(taskId);
    const count = (old?.autoWakes ?? 0) + (spendWake ? 1 : 0);
    this.releaseDispatchInTx(dispatch, 'start_not_entered');
    if (spendWake && count >= (this.d.config.scheduler?.maxAutoWakes ?? DEFAULT_MAX_AUTO_WAKES)) {
      this.d.tasks.transition(taskId, 'WAITING_INPUT', 'intervention_required');
      this.record(taskId, 'dispatch.reparked', dispatch.condition_generation, dispatch.dispatch_id, { reason: 'start_not_entered', detail: why, autoWakes: old?.autoWakes ?? 0, held: true });
      return;
    }
    const pool = old?.resource && !old.resource.startsWith('account:') ? { resource: old.resource, units: old.units ?? 1 } : undefined;
    const history = [...(old?.history ?? []), { at: this.iso(), actor: 'scheduler', outcome: 'reparked', reason: 'start_not_entered' }].slice(-10);
    this.insert(taskId, pool ? { kind: 'resource', notBefore: this.iso(), reason: 'start_not_entered', ...pool } : { kind: 'time', notBefore: this.iso(), reason: 'start_not_entered' },
      'scheduler', count, history, old?.checkpointId, [], old?.origin, { ...pool, queuedAt: pool && old?.resourceQueuedAt,
        // This dispatch never entered, so a continuation it was carrying is still owed: its target and excluded source with it.
        continuation: old?.continuation });
    this.d.tasks.transition(taskId, 'WAITING_RESOURCE');
    this.record(taskId, 'dispatch.reparked', dispatch.condition_generation, dispatch.dispatch_id, { reason: 'start_not_entered', detail: why, autoWakes: count });
  }

  /** `reconcileQueuedAccounts`, with a failure reported and not allowed to abort boot with the barrier closed. */
  private reconcileAccounts(): void {
    try { this.reconcileOwnerAccounts(); } catch (error) { this.d.onError?.(error); }
    try { this.reconcileQueuedAccounts(); } catch (error) { this.d.onError?.(error); }
  }

  /**
   * Boot (packet 2.8.2 step 3, owner rows): see `AttemptStore.reconcileOwners`. Owners are counted before
   * anything is granted, so the first enabled boot and every boot after a regrouping open the barrier on a
   * complete count. A released claim wakes the next waiter only once the barrier is open.
   */
  private reconcileOwnerAccounts(): void {
    const { released, changed } = this.d.db.transaction(() => this.attempts.reconcileOwners(this.accounts))();
    announceReleased(this.d.db, released);
    for (const taskId of new Set(changed)) this.publish(taskId);
  }

  /**
   * Boot (packet 2.8.2 step 3, `queued` rows): the account of a queued attempt is resolved again
   * from the current declaration. An unchanged account (a changed limit only refreshes the stored
   * hash) is kept. A changed one drops the attempt: on the legacy path that is the Harness-only
   * refusal (the task waits for the operator); otherwise the task is parked to route again under the
   * live declaration, keeping its pool requirement and age, with no wake spent.
   */
  private reconcileQueuedAccounts(): void {
    const changed: string[] = [];
    this.d.db.transaction(() => {
      for (const a of this.attempts.queuedInOrder()) {
        // A queued candidate is reconciled with its group, after the boot sweep has returned the granted ones to
        // `queued` (`reconcileCandidateAccounts`); its routing decision is null, so it would be skipped below anyway.
        if (a.kind === 'candidate') continue;
        if (a.routing_decision_id === null || !a.assistant_id || a.account_source === 'pending') continue;
        const identity = this.accounts.enforce ? accountKey(this.accounts, a.assistant_id, a.run_as) : { key: null, source: 'none' as const, limit: null };
        const hash = accountConfigHash(this.accounts, identity);
        if ((identity.key ?? null) === (a.account_key ?? null) && accountHashCompatible(a.account_config_hash, hash)) {
          if (hash !== a.account_config_hash) this.attempts.setRoute(a.attempt_id, { routingDecisionId: a.routing_decision_id, assistantId: a.assistant_id, account: { key: identity.key, source: identity.source, hash } });
          continue;
        }
        const taskId = a.task_id;
        const c = this.condition(taskId);
        const legacyRefused = !!identity.key && a.execution_path === 'legacy';
        this.attempts.dropQueued(a.attempt_id, legacyRefused ? `account_requires_harness: ${identity.key} is enforced and this start runs on the legacy path` : `account_changed: ${a.account_key ?? 'none'} is now ${identity.key ?? 'none'}`);
        if (!c || c.state !== 'active' || this.conditionAttempt(taskId, c.generation) !== a.attempt_id) continue;
        this.d.db.prepare("UPDATE wait_conditions SET state = 'expired' WHERE task_id = ? AND generation = ?").run(taskId, c.generation);
        if (legacyRefused) {
          this.d.tasks.transition(taskId, 'WAITING_INPUT', 'intervention_required');
        } else {
          // A pool wait keeps its requirement and age; a direct start's own wait named the account, so it re-routes on time.
          const pool = c.resource && !c.resource.startsWith('account:') ? { resource: c.resource, units: c.units ?? 1 } : undefined;
          const history = [...c.history, { at: this.iso(), actor: 'scheduler', outcome: 'reparked', reason: 'boot: account_changed' }].slice(-10);
          this.insert(taskId, pool ? { kind: 'resource', notBefore: this.iso(), reason: 'boot: account_changed', ...pool } : { kind: 'time', notBefore: this.iso(), reason: 'boot: account_changed' },
            'scheduler', c.autoWakes, history, c.checkpointId, [], c.origin, pool ? { ...pool, continuation: c.continuation, queuedAt: c.resourceQueuedAt } : { continuation: c.continuation });
        }
        changed.push(taskId);
      }
    })();
    for (const taskId of new Set(changed)) this.publish(taskId);
  }

  /**
   * Boot (packet 2.8.2), after the sweep: a queued candidate of a live group is resolved against the current
   * declaration again. The pass can only grant a candidate whose account still has a capacity, so one whose
   * account changed, was removed or is no longer enforced would stay `queued` for ever and keep its group
   * `RUNNING`. It is dropped (`account_changed`, or `account_requires_harness` for a legacy start that now needs
   * an account) and the group settles on what is left. An unchanged account (a changed limit only refreshes the
   * stored hash) is kept for the grant pass.
   */
  private reconcileCandidateAccounts(): void {
    const dropped = new Set<string>();
    this.d.db.transaction(() => {
      for (const a of this.attempts.queuedInOrder()) {
        if (a.kind !== 'candidate' || !a.assistant_id || !this.attempts.groupAlive(a.task_id)) continue;
        const identity = this.accounts.enforce ? accountKey(this.accounts, a.assistant_id, a.run_as) : { key: null, source: 'none' as const, limit: null };
        const hash = accountConfigHash(this.accounts, identity);
        if ((identity.key ?? null) === (a.account_key ?? null) && accountHashCompatible(a.account_config_hash, hash)) {
          if (hash !== a.account_config_hash) this.attempts.setRoute(a.attempt_id, { routingDecisionId: a.routing_decision_id, assistantId: a.assistant_id, account: { key: identity.key, source: identity.source, hash } });
          continue;
        }
        const legacyRefused = !!identity.key && a.execution_path === 'legacy';
        this.attempts.dropQueued(a.attempt_id, legacyRefused ? `account_requires_harness: ${identity.key} is enforced and this start runs on the legacy path` : `account_changed: ${a.account_key ?? 'none'} is now ${identity.key ?? 'none'}`);
        dropped.add(a.task_id);
      }
    })();
    for (const taskId of dropped) this.publish(taskId);
  }

  startTimer(): void { this.stopped = false; this.arm(); }
  stop(): void { this.stopped = true; this.unlisten(); if (this.timer) clearTimeout(this.timer); this.timer = undefined; }

  /**
   * Absolute deadline of the bounded fallback sweep. It advances because a TICK
   * happened, never because `arm` was called: `arm` runs on attach, publish,
   * stale wake, schedule edit and every resource notification, and a deadline
   * recomputed from "now" on each of those is a deadline any busy instance can
   * postpone forever — which is exactly how the waits that are deliberately
   * excluded from exact deadlines below stopped being re-evaluated at all.
   * 0 means "not established yet": the next `arm` sets it one cadence out, so a
   * restart schedules its first sweep instead of busy-looping on a past one.
   */
  private nextSweepAt = 0;
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.stopped || !this.enabled) return;
    const now = this.now().getTime();
    if (!this.nextSweepAt) this.nextSweepAt = now + RECHECK_MS;
    // Exact deadlines may fire EARLIER than the sweep, never later. Dependency
    // waits and anything carrying a pool requirement are event-driven and their
    // notBefore is only an earliest re-check, so they never set an exact
    // deadline — an already-past re-check would spin the timer at 1 ms, and a
    // requirement can stay active and due for as long as the pool (or a carried
    // quota/dependency) withholds it, which a time or quota wait without one
    // never does. The absolute sweep below is what still re-evaluates them, and
    // it is bounded by construction.
    const next = this.d.db.prepare("SELECT MIN(not_before) AS at FROM wait_conditions WHERE state = 'active' AND kind NOT IN ('dependency','resource') AND resource IS NULL").get() as { at: string | null };
    // One timer for both waits and schedules (I-S3): the earlier of the two wins.
    const fire = this.schedules.nextDeadline();
    // Under an admission hold a tick grants and fires nothing, so an overdue deadline would stay overdue and spin
    // the timer: only the sweep below runs, and it finds the reopened workspace within its cadence.
    const at = (this.d.admission && !this.ticket() ? [] : [next.at, fire]).filter((v): v is string => !!v).map(v => Date.parse(v));
    const delay = Math.max(1, Math.min(this.nextSweepAt, ...at) - now);
    this.timer = setTimeout(() => { void this.tick().catch(e => this.d.onError?.(e)).finally(() => this.arm()); }, delay);
    this.timer.unref();
  }
  /** Runtime observations trigger the same generation-aware wake once its retry is due. */
  quotaObserved(): void {
    if (!this.enabled) return;
    this.schedulePass();
    const ticket = this.ticket();
    for (const row of this.d.db.prepare("SELECT task_id, generation FROM wait_conditions WHERE kind = 'quota' AND state = 'active' AND not_before <= ?").all(this.iso()) as { task_id: string; generation: number }[]) {
      void this.wakeUnder(ticket, row.task_id, row.generation, 'event').catch(error => this.d.onError?.(error));
    }
  }

  async tick(): Promise<void> {
    // One tick, one ticket: whatever this sweep does after an await is still under the generation it began in.
    const ticket = this.ticket();
    // The sweep deadline advances HERE, on the sweep actually happening. Every
    // wait excluded from an exact deadline depends on this cadence being bounded.
    this.nextSweepAt = this.now().getTime() + RECHECK_MS;
    // Under a hold only ended work, and work that can no longer start, gives its claims back. The durable "was disabled" mark below stays unread, so the
    // first open tick still sees it.
    if (this.enabled && this.blocked(ticket)) { this.lastTick = this.iso(); this.parkStaleDispatches(); this.releaseIdleClaims(); return; }
    // Recorded even while disabled: the next enable needs to know it was off.
    const wasDisabled = this.schedules.observeEnabled(this.enabled);
    if (!this.enabled) return;
    this.lastTick = this.iso();
    // Schedules fire before the wake sweep, so an occurrence created now is
    // dispatched by this same tick rather than waiting for the next one.
    this.schedules.fireDue(wasDisabled ? 'disabled' : 'catch-up', ticket);
    // K5 queue: the bounded fallback for a terminal notification lost across a
    // crash. It arms no deadline of its own — K4b's absolute sweep already
    // bounds this cadence, and a queue deadline would be the sliding re-arm
    // that sweep exists to replace. A missed event costs one tick, never
    // permanent starvation.
    this.schedules.drain(ticket);
    // Bounded re-evaluation: a missed release event costs one tick, never a hang.
    this.parkStaleDispatches();
    this.releaseIdleClaims();
    await this.grantPass(ticket).catch(error => this.d.onError?.(error));
    for (const d of this.d.db.prepare("SELECT * FROM dispatches WHERE phase = 'reserved'").all() as Dispatch[]) {
      void this.continueDispatch(d.dispatch_id).catch(error => this.d.onError?.(error));
    }
    for (const r of this.d.db.prepare("SELECT task_id, generation FROM wait_conditions WHERE state = 'active' AND not_before <= ?").all(this.iso()) as { task_id: string; generation: number }[]) {
      void this.wake(r.task_id, r.generation, 'timer', ticket).catch(error => this.d.onError?.(error));
    }
    for (const d of this.d.db.prepare("SELECT * FROM dispatches WHERE phase = 'start_attempted' AND execution_path = 'harness'").all() as Dispatch[]) {
      // Under the gate a start whose generation is over is not turned into a fresh wait. What could be proven is parked above.
      if (this.blocked(this.d.admission?.issued('dispatch', d.dispatch_id))) continue;
      if (!this.inFlight.has(d.dispatch_id) && this.now().getTime() - Date.parse(d.updated_at) >= RECOVERY_WINDOW_MS &&
          !this.d.db.prepare('SELECT 1 FROM runs WHERE execution_request_id = ?').get(d.dispatch_id)) this.repark(d, 'start_ambiguous');
    }
    // Idle headroom: due probes for every enabled assistant, not only the ones
    // some task is parked on. Rate-limited per assistant inside the service.
    if (this.d.probes?.enabled && !this.blocked(ticket)) await this.probe(undefined, ticket).catch(error => this.d.onError?.(error));
  }
}
