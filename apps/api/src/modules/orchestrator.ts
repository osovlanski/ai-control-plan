import { clearMoveUp, failedFirstTry } from "./clear-trial.js";
import { freshAccountCatalog, hadCatalogDenial, unavailableModel } from "./account-catalog.js";
import { SessionStore } from './harness/session-store.js';
import { HandoffService } from './harness/handoff.js';
import { VERIFICATION_LIMIT_MS, buildExecutionRequest, composedExecutionPolicy, effectiveMaxRuntimeMs, stricterApproval } from './harness/control-plane-bridge.js';
import type { ModelCatalogService } from './model-catalog.js';
import type { ExecutionRequest, WaitCondition, UnbindableReason, VerificationCheckResult } from '@agent-plane/core';
import { QuotaProjection, controllingRetry } from './quota.js';
import type { Scheduler } from './scheduler.js';
import { join } from "node:path";
import type {
  ComposerOverrides,
  AgentSpec,
  ContextPolicy,
  CompositionDecision,
  ContextYieldRequest,
  Continuation,
  QuotaBlocker,
  TaskIntent,
  PauseKind,
  AgentAdapter,
  AssistantId,
  ExecutionResult,
  ExecutionSessionState,
  ExecutionTarget,
  RoutingExplanation,
  NormalizedEvent,
  ProviderSessionRef,
  RunHandle,
  TaskEnvelope,
  TaskState,
} from "@agent-plane/core";
import {
  DEFAULT_CONTEXT_POLICY,
  DEFAULT_REDACTION_RULES,
  HARNESS_MAJOR,
  isSessionTerminal,
  isTaskState,
  isTerminal as isTerminalState,
  newHandoffId,
  redactEvent,
  pickModel,
  redactText,
  stageModelSource,
  type ModelPrecedenceSource,
} from "@agent-plane/core";
import { PausableRunTimer } from "./run-timer.js";
import type { ApprovalReply } from "./harness/approval-service.js";
import { approvalWaitMsFor, worktreesRoot, type ApprovalMode, type ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import type { RepositoryIdentityRegistry } from "../repo/identity-registry.js";
import {
  attachWorktree,
  createAssistantWorktree,
  createTaskBranch,
  createTaskWorktree,
  shareWorktreeWithGroup,
  mergeWinner,
  type TaskWorktree,
  runDiffSummary,
  worktreeSaved,
} from "../repo/git.js";
import { renderCommittedHandoff, renderHandoffPrompt } from "../render/handoff.js";
import { renderTaskPrompt } from "../render/prompt.js";
import { ensureScratch, removeScratch, sweepScratch } from "../repo/scratch.js";
import type { Checkpoint, CheckpointReason, CheckpointService } from "./checkpoint.js";
import type { HarnessBridge } from "./harness/control-plane-bridge.js";
import { PARKED_ENTRY_REFUSALS } from "./harness/session-runner.js";
import type { AutopilotRefusalReason, AutopilotService } from "./autopilot.js";
import { deriveEnvelopeUpdate } from "./harness/envelope-derivation.js";
import { quotaOf, snapshotQuota } from "./harness/quota-snapshot.js";
import { effectiveStateSql, effectiveUsageJoin, effectiveUsageSql } from "./harness/state-vocab.js";
import type { CooldownStore } from "./cooldown.js";
import type { Registry } from "./registry.js";
import { openFix } from "./result-decisions.js";
import { taskKindOf } from "./telemetry.js";
import { approvalFloor, explainRoute, type RouteOrigin, needsProfile, selectorOffers, persistRoutingDecision, route, routeInputs, routeTask } from "./router.js";
import { RepositoryBase, type RepositoryStart } from "./repository-base.js";
import { SiblingBaseError, SiblingBaseResolver } from "./sibling-base.js";
import { NOT_ISOLATED, fixBaseCommit, repairSource, reviewRules } from "./review-rules.js";
import { decideContextContinuation } from "./context-continuation.js";
import { messagesToCarry } from "./session-input.js";
import { runSessionRefStored } from "./usage.js";
import { ADMISSION_REFUSAL, AttemptStore, announceReleased, enterProvider, providerStreamClosed } from "./attempts.js";
import { conformanceBlock } from "./runtime-lifecycle.js";
import type { TaskEventBus } from "./sse.js";
import { ADMISSION_BLOCKED, AdmissionBlocked, type TaskTicket } from "./task-admission.js";
import type { TaskRow, TaskStore } from "./tasks.js";
import type { ProjectVerificationDiscovery } from "./project-verification.js";

/** What a legacy start has acquired so far, so its catch knows what it must undo (#264 review finding 5). */
interface LegacyStart {
  attemptId?: string;
  /** The adapter returned a handle that no registered run consumes yet. */
  started?: { adapter: AgentAdapter; handle: RunHandle; attemptId: string; dispatch?: boolean };
}
/** How long a start that failed after its handle drains the cancelled provider's stream. */
const LEGACY_ABANDON_DRAIN_MS = 10_000;

interface ActiveRun {
  runId: string;
  taskId: string;
  assistantId: string;
  adapter: AgentAdapter;
  handle: RunHandle;
  /** A4: the run limit, paused while the run awaits an approval answer. */
  timeout: PausableRunTimer;
  /** Set when the provider reported a hard limit — drives failover on drain. */
  limit?: { reason: string; resetsAt?: string };
  /** Set once a soft-threshold checkpoint has been taken, so it happens once. */
  softCheckpointed?: boolean;
  /**
   * An actual provider error was observed. A run can end !ok without one — a
   * user denying an approval, for instance — and that is not a provider fault
   * to fail over from: the next assistant would just ask the same thing.
   */
  sawError?: boolean;
  /** A handoff is driving this run's end; settleRun must not finalize the task. */
  handingOff?: boolean;
  /**
   * The run lost a decided race and is only being drained: its events and run row are recorded, but they
   * no longer shape the finished task's envelope or take checkpoints for it (#317 review N1).
   */
  loser?: boolean;
}

export type StartTrigger = "initial" | "handoff";
/**
 * A manual handoff either starts a successor now, or — when the task still owes
 * a K4b pool claim — hands ownership back to the scheduler, which starts it the
 * moment the pool can grant the slot.
 */
export type HandoffResult =
  | { runId: string; assistantId: string }
  | { deferred: 'resource'; resource: string; units: number }
  // qcq-04d part 2: recorded as intent and waiting to be granted with no pool named yet (the successor's account is decided at the grant).
  | { deferred: 'continuation'; reason: string };

/** What one manual handoff has done so far, for the park its failure leaves behind. */
interface HandoffAttempt {
  /** The handoff owns the task's next transition: a throw from here on parks the task. */
  owns: boolean;
  /** The drained source run or Harness session. */
  sourceRunId?: string;
  /** The continuation anchor: the drained source's checkpoint, or the retried park's. */
  checkpoint?: Checkpoint;
  /** Why the handoff stopped, when that is a known pause rather than an error. */
  pause?: PauseKind;
  /** The assistant handed off from, and the operator's explicit target: the park keeps both (D2). */
  from?: AssistantId;
  to?: AssistantId;
  /** When the source's cancel acknowledgment and drain must both have finished (M1). */
  deadline?: number;
  /**
   * The source never settled and its settlement is plane-owned, so nothing but this handoff will
   * move the task: it is parked even though the session is still live (M2).
   */
  stranded?: boolean;
  /** `handoffs` rows this attempt wrote. A refusal deletes the open ones, a start closes its own (M5). */
  records: string[];
}

/** Why a pool continuation's own grant started nothing, read from the dispatch it reserved (M3). */
type RefusedContinuation = { refused: string; pauseKind: PauseKind };

/** A direct start no longer owns its reserved attempt or its task (its launch deadline passed and the sweep dropped it). */
export class DirectStartLostError extends Error {
  readonly reason = "launch_expired";
  constructor(taskId: string) { super(`The start of task ${taskId} no longer owns its reservation: its launch deadline passed and the task is held for the operator`); this.name = "DirectStartLostError"; }
}

/** One candidate of an opened group (qcq-04c): its attempt and whether it was granted, queued or refused. */
export interface OpenedCandidate { slot: number; attemptId: string; assistantId: string; state: "held" | "queued" | "dropped"; account: string | null; reason?: string }

/** Validated start choices only. A web preview digest alone is checked at Start, never replayed. */
export interface DirectPlan {
  modelOwner?: AssistantId;
  confirm?: { assistantId?: string; compositionDigest?: string | null; overrides?: ComposerOverrides; model?: string };
  limits?: Pick<AgentSpec["policy"], "permission" | "budget">;
}

export function directPlan(json: string | null | undefined): DirectPlan | undefined {
  return json ? JSON.parse(json) as DirectPlan : undefined;
}

export interface StartOptions {
  directPlan?: DirectPlan;
  trigger?: StartTrigger;
  continuation?: Continuation;
  dispatchId?: string;
  /**
   * qcq-04b 2c: the held attempt a direct start's reservation (R) granted. The start proceeds only
   * while it still owns it and the task: a start that hung past its launch deadline was dropped by
   * the sweep and its task held, and waking later must not undo that hold (PR #307 review B1).
   */
  reservedAttemptId?: string;
  /** qcq-04c: the candidate attempt group open created (queued, then granted `held`); a legacy candidate start runs under it instead of writing its own. */
  candidateAttemptId?: string;
  beforeStart?: () => Promise<void>;
  /** Handoff reason, rendered into the receiving agent's prompt. */
  reason?: string;
  fromAssistantId?: string;
  /**
   * This run is one competitor in a parallel group. Kept separate from the
   * worktree because a non-repo comparison (planning, research) has no
   * worktree at all — conflating them made the second competitor trip the
   * single-run guard.
   */
  parallel?: boolean;
  /** The competitor's own worktree, when the task touches a repository. */
  worktree?: { worktreePath: string; branch: string; baseRef: string };
  /**
   * routing_decisions row id for THIS start (from `computeRoute` / failover /
   * manual handoff). Flag-ON `startTask` threads it into the ExecutionRequest;
   * absent ⇒ a fresh minimal decision is persisted (PLAN.md 8c.5).
   */
  routingDecisionRef?: string;
  /**
   * `handoffs.trigger` this start closes out. A continuation that had to defer
   * for a K4b pool slot recorded its row before parking, so the start that
   * finally happens must claim THAT row rather than opening a second one.
   */
  handoffTrigger?: string;
  /**
   * M2 S5: an operator-confirmed composition for THIS start (plans/m2-composer.md §2 stage 6).
   * Only the non-dispatch Harness path binds it; the worktree branches from `baseCommit`.
   */
  composition?: StartComposition;
}

/** The workspace a revision is persisted with: opaque ids only, known once the worktree identity exists. */
export interface CompositionWorkspace { repositoryId: string; branch: string; worktreeId: string }

/**
 * A composed, confirmed composition waiting for its workspace. `bind` persists the revision (and
 * its attempt row) once the worktree identity exists, or records why it could not; `attachRun`
 * binds the run it then executes. Implemented by the Composer service; the orchestrator only
 * calls it, so it imports nothing composer-side.
 */
export interface StartComposition {
  /** The base commit the composition's repo signals were read at; the worktree branches from it. */
  readonly baseCommit?: string;
  /** `composer.requireRevision`: a start that cannot persist the revision fails instead of running route-only. */
  readonly required: boolean;
  /** The digest of the composition a fresh compose produced; a reused revision has none. */
  readonly selectedModel?: string;
  readonly compositionDigest?: string | null;
  bind(workspace: CompositionWorkspace | undefined):
    | { ok: true; compositionRevisionId: string; policy: AgentSpec["policy"] }
    | { ok: false; reason: string };
  attachRun(runId: string, compositionRevisionId: string): void;
}

/**
 * The model a run requests and which rule chose it (`runs.model_requested_source`): the task's
 * model override, the bound revision's stage-2 operator override, a K13 selector committed in
 * applied mode, or the bound revision's model.primary. `revisionModel` is set only when a bound
 * revision names a different model than the one requested: the source is the named reason.
 */
export interface LaunchModel { id: string; source: 'task-override' | 'stage-override' | 'k13-applied' | 'task-clear' | 'task-size' | 'revision' | 'account-catalog' | 'cost-routing'; revisionModel?: string }

/** `pickModel`'s source names as `runs.model_requested_source` values; at launch the default is the revision. */
const LAUNCH_MODEL_SOURCE: Readonly<Record<ModelPrecedenceSource, LaunchModel['source']>> = {
  'task-override': 'task-override', 'stage-override': 'stage-override', 'k13-applied': 'k13-applied', 'task-clear': 'task-clear', 'task-size': 'task-size', default: 'revision',
};

/** `composer.requireRevision` is on and a start that is not a review carries no revision. Nothing was started. */
export class RevisionRequiredError extends Error {
  readonly reason = 'revision_required';
  constructor(readonly taskId: string) {
    super(`composer.requireRevision is on and this start of ${taskId} carries no composition revision; nothing was started`);
    this.name = 'RevisionRequiredError';
  }
}

/** A bound revision names a model its assistant does not offer: the start fails, never falls back. */
export class LaunchModelRefusedError extends Error {
  readonly reason = 'revision_model_refused';
  constructor(readonly compositionRevisionId: string, readonly assistantId: string, readonly model: string, offered: readonly string[]) {
    super(`revision_model_refused: revision ${compositionRevisionId} binds model ${model}, which ${assistantId} does not offer (offers ${offered.join(', ')}); the start does not fall back to another model`);
    this.name = 'LaunchModelRefusedError';
  }
}

/** The non-interactive starts that recompose at dispatch (plans/m2-composer.md §2 stage 6, I-S1). */
export type RecomposeOrigin = 'wake' | 'run-now' | 'failover' | 'context-yield';

/**
 * What a recomposition at dispatch decided. `compose` carries a new revision or, for a K11
 * continuation on the same assistant, the reused one; `route_only` starts as before (Q3), its
 * attempt row already written; `blocked` starts nothing and needs an operator (`budget_exhausted`,
 * or `composer.requireRevision` with no revision possible).
 */
export type DispatchComposition =
  | { kind: 'compose'; composition: StartComposition }
  | { kind: 'route_only' }
  | { kind: 'blocked'; reason: string; pauseKind: PauseKind };

/**
 * M2 S6: the Composer, seen from the run lifecycle. Implemented by the Composer service and set by
 * the server when `composer.enabled` is on; absent, every start is exactly as before.
 */
export interface DispatchComposer {
  composeForDispatch(input: {
    taskId: string; assistantId: string; origin: RecomposeOrigin; routingDecisionId: number; plan?: DirectPlan;
    /** Why this start can never carry a revision (`compositionUnbindable`); the attempt row says so. */
    unbindable?: string;
    /** Compare or race: how many candidates compose together; each gets an equal share of the task's remainder. */
    budgetShare?: number;
  }): Promise<DispatchComposition>;
  /** Binds a replayed dispatch's run to the revision its saved request already names. */
  attachRun(runId: string, compositionRevisionId: string): void;
  /** A run settled: append any `budget.overrun` its revision's runs now owe (§5). Never throws. */
  settled(runId: string): void;
}

const DEFAULT_MAX_RUNTIME_MS = 30 * 60 * 1000;

/**
 * Run lifecycle owner. Phase 2 adds the limit monitor and the failover loop:
 * a provider limit checkpoints the task and reroutes it to the next eligible
 * assistant, which resumes from the portable handoff package (arch §8).
 */
export class EntryQuotaBlocked extends Error {}

/** A legacy start's entry refusal. An admission refusal keeps its type: the task holds for an operator instead of failing. */
const entryError = (entry: { kind: "not_owner" | "refused"; reason: string }): Error =>
  entry.reason === ADMISSION_REFUSAL ? new AdmissionBlocked()
    : entry.reason === "quota_exhausted" ? new EntryQuotaBlocked(entry.reason)
    : new Error(`Provider entry ${entry.kind === "not_owner" ? "not owned" : "refused"}: ${entry.reason}`);

/** An answer that looks like it holds a secret: nothing of it was stored or sent. */
export class ApprovalAnswerRefused extends Error {
  constructor() { super("Your answer looks like it contains a password or a key, so it was not sent. Remove it and send again."); }
}

const UNSAVED_WORK = "Could not confirm that Git saved your changes. Check the files in the worktree before retrying.";

export class Orchestrator {
  /**
   * Keyed by runId, not taskId: since Phase 5 a task may have several runs in
   * flight at once (one worktree per competing assistant).
   */
  private active = new Map<string, ActiveRun>();
  /** Legacy settlements still running, including the final checkpoint. */
  private readonly settling = new Map<string, Promise<void>>();
  private readonly siblingBase: SiblingBaseResolver;
  private readonly repositoryBase = new RepositoryBase();
  /** Tasks with a manual handoff in flight (`handoff` is single-flight per task). */
  private readonly handoffsInFlight = new Set<string>();
  /** How long a manual handoff waits for its source's cancel acknowledgment and drain; injectable for tests. */
  handoffDrainMs = 10_000;
  scheduler?: Scheduler;
  /** P0-2: set by the composition root. Absent = no task is the autopilot's. */
  autopilot?: AutopilotService;
  /** M2 S6: recomposition at dispatch and failover, and budget settlement. Absent with the composer off. */
  dispatchComposer?: DispatchComposer;
  /** M6 S1: projects a settled revision-bound session into `asset_usage`. Never throws. */
  assetTelemetry?: { project(sessionId: string): unknown; backfill(): unknown };
  /** O6 S5: settled composed sessions propose memory from their last message; boot backfills. */
  memoryProposals?: { propose(sessionId: string): unknown; backfill(): unknown };
  /** qcq-02: stores the advisory estimate as it stood when a run started. Record-only; never throws. */
  estimateSnapshots?: { recordAtStart(runId: string, taskId: string, assistantId: string): unknown };
  /** K11 thresholds and task-level bounds; injectable for deterministic tests. */
  contextPolicy?: ContextPolicy;
  /** Validate immutable user intent against live offers without substituting a different model. */
  private assertPinOwners(model: string, targets: AssistantId[], lane: "agent" | "plane"): void {
    const { owners, catalogs } = selectorOffers(this.config, this.registry.list(), lane, this.now(), model);
    for (const id of targets) {
      if (owners.size && !owners.has(id)) throw new Error(`${id} does not advertise the explicit selector ${model}`);
      const catalog = catalogs.get(id);
      const refusal = catalog && unavailableModel(catalog, model);
      if (refusal) throw new Error(refusal);
    }
  }

  /**
   * The selector this run will REQUEST (CR-33), and which rule chose it. One order, the same
   * `pickModel` the composer's stage 2 uses (decision D2: the task's override wins everywhere):
   *
   *  1. the operator's explicit `intent.overrides.model` — hard intent, and it
   *     outranks any recommendation;
   *  2. an operator's stage-2 model override;
   *  3. the model an ACTIVE K13 decision committed, read back from the durable
   *     routing decision this dispatch already owns;
   *  4. the clear-task rule's model, then the task-size rule's, read back from the same routing decision;
   *  5. the bound revision's `model.primary` (plan §3.1: the revision binds the run). A
   *     failover recomposes, so its destination's own revision applies.
   *
   * A bound revision's `model.primary` IS the composer's answer to 2–5 (stage 2 ran this order), so
   * with a revision bound, 2 to 4 take part only as the revision recorded them: a stage-2 override
   * its decision records, a K13 or small-task selector equal to its model. A run therefore requests the task's
   * override or the revision's model, never a third. When the task's override differs from the
   * revision's model (a revision reused by another task), `revisionModel` names the outranked one.
   *
   * It is only ever READ from committed records, never recomputed here: a
   * recovery of an already committed dispatch must re-materialize the same
   * request, not a newer opinion formed from telemetry that arrived since.
   * Whatever this returns becomes `ExecutionRequest.model`, and the bridge
   * remains the only place that becomes `RunSpec.model`. A revision model the
   * assistant does not offer throws `LaunchModelRefusedError` (unless the revision's stage 2
   * records an operator override to exactly that model); it never falls back to the CLI default.
   */
  private requestedModel(taskId: string, assistantId?: AssistantId, routingDecisionRef?: string, compositionRevisionId?: string): LaunchModel | undefined {
    const row = this.tasks.get(taskId);
    const taskOverride = row ? (JSON.parse(row.intent_json) as TaskIntent).overrides?.model : undefined;
    if (taskOverride && assistantId) this.assertPinOwners(taskOverride, [assistantId], row?.run_as === "agent" ? "agent" : "plane");
    const routeModels = this.routeModels(taskId, assistantId, routingDecisionRef);
    const applied = routeModels?.applied;
    // A task override outranks the revision, so an unoffered revision model does not refuse it.
    const revision = this.boundRevision(compositionRevisionId, assistantId, !taskOverride);
    const picked = pickModel(revision
      ? {
        'task-override': taskOverride,
        'stage-override': revision.stageOverride,
        'k13-applied': applied !== undefined && applied === revision.model ? applied : undefined,
        'task-clear': routeModels?.clear !== undefined && routeModels.clear === revision.model ? routeModels.clear : undefined,
        'task-size': routeModels?.small !== undefined && routeModels.small === revision.model ? routeModels.small : undefined,
        default: revision.model,
      }
      : { 'task-override': taskOverride, 'k13-applied': applied, 'task-clear': routeModels?.clear, 'task-size': routeModels?.small, default: routeModels?.costModel ?? routeModels?.accountModel });
    this.assertRoutingCost(taskId, routeModels, picked?.id, revision?.maxCostUsd);
    if (!picked) return undefined;
    const catalog = assistantId && freshAccountCatalog(this.config, assistantId, row?.run_as === "agent" ? "agent" : "plane", this.now());
    const refusal = catalog && unavailableModel(catalog, picked.id);
    if (refusal) throw new Error(refusal);
    return {
      id: picked.id,
      source: !revision && picked.source === 'default'
        ? routeModels?.costModel ? 'cost-routing' : 'account-catalog'
        : LAUNCH_MODEL_SOURCE[picked.source],
      ...(revision?.model !== undefined && revision.model !== picked.id ? { revisionModel: revision.model } : {}),
    };
  }

  /**
   * The bound revision's `model.primary`, and the model its stage 2 records as an operator override
   * (stage 2 recorded the override as the winning source). With `refuse`, a `model.primary` the assistant does
   * not offer throws, unless that stage 2 records an operator override to exactly it.
   */
  private boundRevision(compositionRevisionId: string | undefined, assistantId: AssistantId | undefined, refuse: boolean): { model?: string; stageOverride?: string; maxCostUsd?: number } | undefined {
    if (!compositionRevisionId || !assistantId) return undefined;
    const row = this.db.prepare('SELECT spec_json FROM agent_specs WHERE composition_revision_id = ?')
      .get(compositionRevisionId) as { spec_json: string } | undefined;
    if (!row) throw new Error(`Bound revision ${compositionRevisionId} does not exist`);
    const spec = JSON.parse(row.spec_json) as AgentSpec;
    const model = spec.model?.primary?.id || undefined;
    const stage = this.harnessModelDecision(compositionRevisionId);
    const override = stage?.override;
    const ref = `${assistantId}/`;
    const modelOf = (refs: readonly string[] | undefined) => refs?.find((r) => r.startsWith(ref))?.slice(ref.length);
    const to = modelOf(override?.to);
    const from = modelOf(override?.from);
    const source = model ? stageModelSource(stage?.why, model) : undefined;
    const stageOverride = source === 'stage-override' && to === model ? to
      : source === undefined && to !== undefined && from !== undefined && to !== from ? to : undefined;
    if (refuse && model) {
      const offered = this.registry.manifest(assistantId)?.core.models ?? [];
      if (offered.length && !offered.some((m) => m.id === model) && !(override?.to.includes(`${ref}${model}`) ?? false)) {
        throw new LaunchModelRefusedError(compositionRevisionId, assistantId, model, offered.map((m) => m.id));
      }
    }
    return { ...(model ? { model } : {}), ...(stageOverride ? { stageOverride } : {}), maxCostUsd: spec.policy.budget.max_cost_usd };
  }

  private harnessModelDecision(compositionRevisionId: string) {
    const row = this.db.prepare('SELECT decision_json FROM composition_decisions WHERE composition_revision_id = ?')
      .get(compositionRevisionId) as { decision_json: string } | undefined;
    if (!row) return undefined;
    return (JSON.parse(row.decision_json) as CompositionDecision).stages.find((s) => s.stage === 'harness_model');
  }

  /**
   * Which rule chose a committed request's model, for a replayed dispatch. The sources are
   * immutable records, so re-resolving gives the same answer; anything else is left unknown.
   */
  private committedModelSource(request: ExecutionRequest): LaunchModel | undefined {
    if (!request.model?.id) return undefined;
    try {
      const resolved = this.requestedModel(request.taskId, request.assistantId, request.routingDecisionRef, request.compositionRevisionId);
      return resolved?.id === request.model.id ? resolved : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * `runs.model_requested_source`: which rule chose `model_requested` (migration 035). When a bound
   * revision names another model, that source is the recorded reason, and the task hears it.
   */
  private recordModelSource(taskId: string, runId: string, launch: LaunchModel | undefined): void {
    if (!launch) return;
    this.db.prepare('UPDATE runs SET model_requested_source = ? WHERE id = ?').run(launch.source, runId);
    if (launch.revisionModel !== undefined) {
      this.notice(taskId, 'info', `run requests model ${launch.id} from ${launch.source}, which outranks the bound revision's model ${launch.revisionModel}`);
    }
  }

  /** Model commitments belong to the routing decision for this task and assistant. */
  private routeModels(taskId: string, assistantId?: AssistantId, routingDecisionRef?: string) {
    if (!assistantId || !routingDecisionRef) return undefined;
    const row = this.db.prepare('SELECT explanation, chosen_assistant_id FROM routing_decisions WHERE id = ? AND task_id = ?')
      .get(Number(routingDecisionRef), taskId) as { explanation: string; chosen_assistant_id: string | null } | undefined;
    if (row?.chosen_assistant_id !== assistantId) return undefined;
    const { accountModel, costModel, remainingUsd, candidates, taskClear, taskSize, modelRecommendation: recommendation } = JSON.parse(row.explanation) as RoutingExplanation;
    const applied = recommendation?.mode === 'applied' && recommendation.applied?.assistantId === assistantId
      ? recommendation.applied.selector : undefined;
    const highUsd = candidates.find(candidate => candidate.assistantId === assistantId)?.cost?.estimate?.highUsd;
    return { accountModel, applied, clear: taskClear?.choice?.selector, small: taskSize?.selector, costModel, remainingUsd, highUsd };
  }

  private assertRoutingCost(taskId: string, route: ReturnType<Orchestrator["routeModels"]>, selector?: string, revisionCap?: number) {
    const policy = this.config.models.costRouting;
    if (!policy || this.tasks.get(taskId)?.mode !== "single") return;
    const cap = Math.min(
      revisionCap ?? Infinity, policy.maxTaskUsd ?? Infinity,
      (this.config.composer.enabled ? this.config.composer.policy.budget.maxCostUsd : undefined) ?? Infinity,
      route?.remainingUsd === null ? -Infinity : route?.remainingUsd ?? Infinity,
    );
    if (cap !== Infinity && (!route?.costModel || route.costModel !== selector || route.highUsd === undefined || route.highUsd > cap)) {
      throw new Error("USD budget requires a sufficient estimate for the exact assistant and model being launched; re-route the task");
    }
  }

  quotaPlan(taskId: string, attempt = 0) {
    const intent = JSON.parse(this.tasks.get(taskId)!.intent_json) as TaskIntent;
    // The operator overlay removes a candidate here exactly as route() does, so a disabled
    // assistant never makes a task look runnable (or quota-blocked) on its behalf.
    // A clear task that moves up runs on its own assistant only, so another one's free quota is no reason to wake it.
    const moveUp = this.scheduler?.condition(taskId)?.continuation?.trigger === 'manual' ? undefined : clearMoveUp(this.db, this.config, taskId, intent);
    const candidates = this.registry.list().filter(a => a.enabled && a.operator_state !== 'disabled' && a.manifestParsed && !conformanceBlock(this.db, this.config, a) &&
      (!moveUp || moveUp.assistantId === a.id) && (!intent.overrides?.assistantId || intent.overrides.assistantId === a.id) &&
      (!intent.repository || (a.manifestParsed.core.execution.filesystem && a.manifestParsed.core.execution.shell &&
        this.config.repoAllowlist.some(p => intent.repository!.path === p || intent.repository!.path.startsWith(`${p}/`)))));
    const eligible = candidates.filter(a => a.manifestParsed!.core.auth.state === 'ok');
    const projections = eligible.map(a => ({ id: a.id, ...new QuotaProjection(this.db, this.now).for(a.id, a.manifestParsed, attempt) }));
    const blockers = projections.flatMap(p => p.blockers);
    const interventions: QuotaBlocker[] = candidates.filter(a => a.manifestParsed!.core.auth.state !== 'ok').map(a => ({
      assistantId: a.id as AssistantId, kind: 'intervention-required', scope: { account: a.manifestParsed!.core.auth.account },
      source: 'local-config', observedAt: a.manifest_updated_at ?? this.now().toISOString(), retryAt: this.now().toISOString(),
      resetProvenance: 'fallback', reason: `auth ${a.manifestParsed!.core.auth.state}`,
    }));
    return { blockers: [...blockers, ...interventions], notBefore: controllingRetry(blockers, projections.map(p => p.id)),
      interventionRequired: eligible.length === 0 && interventions.length > 0,
      // K4b: every candidate this task could actually use is quota-blocked right
      // now. `notBefore` cannot answer that — it is the earliest retry among the
      // BLOCKED candidates, and stays set while another candidate is free. No
      // eligible candidate at all is not quota evidence, so it is not this flag:
      // that case still routes and re-parks through the existing K2 path.
      quotaBlocked: projections.length > 0 && projections.every(p => p.blockers.length > 0) };
  }

  constructor(
    private db: Db,
    private config: ResolvedConfig,
    private registry: Registry,
    private tasks: TaskStore,
    private bus: TaskEventBus,
    private checkpoints: CheckpointService,
    private cooldowns: CooldownStore,
    private maxRuntimeMs = DEFAULT_MAX_RUNTIME_MS,
    /**
     * Execution-Harness boot reconcile (execution-harness §9). When present it
     * decides every live Harness session's fate (resume-offer / orphan+checkpoint
     * / complete-from-verifying) BEFORE the legacy blanket fail-all below, which
     * is then scoped to legacy `runs` rows only. `quarantineSession` forcibly
     * terminalises a session regardless of mode (increment 3, mixed ownership).
     */
    private harnessRecovery?: { reconcileOnBoot(): Promise<unknown>; quarantineSession(sessionId: string): Promise<unknown>; releaseResumeOffered?(sessionId: string): Promise<unknown>; isResumeOffered?(sessionId: string): boolean },
    /**
     * Single-mode seam to `SessionRunner` (PLAN.md 8c). Injected by `buildServer`
     * for every internal composition root (increment 3, D6) — its presence does
     * NOT mean routing is on. `harnessRouting()` gates new starts on
     * `config.execution.harnessModes.single`; `harnessOwns()` keeps an
     * already-started session on the Harness branch regardless of the flag.
     */
    private harnessBridge?: HarnessBridge,
    /** Authority-backed project snapshot + pure planner adapter, injected by the composition root. */
    private projectVerification?: (worktreePath: string) => ProjectVerificationDiscovery,
    /** Control Plane-owned stable identity resolver; only used for repository-backed Harness requests. */
    private repositoryIdentities?: Pick<RepositoryIdentityRegistry, "resolve">,
    /** Kernel clock; every quota/freshness read goes through it (K1-K3 share one clock). */
    private now: () => Date = () => new Date(),
    /**
     * K7 catalog, for the K13 SHADOW model recommendation recorded on every
     * routing decision. Optional and advisory: without it the decision simply
     * carries no recommendation, and with it nothing about execution changes.
     */
    private modelCatalog?: ModelCatalogService,
  ) {
    this.siblingBase = new SiblingBaseResolver(db, async (id) => { await this.settling.get(id); });
  }

  /** Wait for a legacy run to finish settling. */
  async settled(taskId: string): Promise<void> { await this.settling.get(taskId); }

  /** The finished part this task waited on that should have changed files and changed none, if there is one. */
  unchangedDependency(taskId: string): Promise<string | undefined> { return this.siblingBase.unchanged(taskId); }

  /** qcq-04b part 2b: the execution path a direct `/start` of this task takes (packet 2.2 Harness-only rule). */
  directPath(taskId: string): "harness" | "legacy" {
    return this.harnessRouting(taskId, {}) ? "harness" : "legacy";
  }

  /** `harnessModes.single` routing applies to this start (non-parallel, non-compare/race). */
  private harnessRouting(taskId: string, options: StartOptions): boolean {
    if (options.dispatchId) {
      const dispatch = this.db.prepare('SELECT execution_path FROM dispatches WHERE dispatch_id = ?').get(options.dispatchId) as { execution_path: string } | undefined;
      if (dispatch?.execution_path === 'harness' && !this.harnessBridge) throw new Error('Harness dispatch requires the Harness bridge');
      return dispatch?.execution_path === 'harness';
    }
    if (!this.config.execution?.harnessModes?.single || !this.harnessBridge) return false;
    if (options.parallel) return false;
    const mode = this.tasks.get(taskId)?.mode;
    return mode !== "compare" && mode !== "race";
  }

  /**
   * The newest `runs` row for the task is a Harness session — so every control
   * op stays on the Harness branch through the post-terminal / pre-settle
   * window (PLAN.md R1 #12).
   */
  private harnessOwns(taskId: string): boolean {
    if (!this.harnessBridge) return false;
    const row = this.db
      .prepare("SELECT execution_request_id FROM runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1")
      .get(taskId) as { execution_request_id: string | null } | undefined;
    return !!row && row.execution_request_id !== null;
  }

  private hasLiveLegacyRun(taskId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM runs WHERE task_id = ? AND execution_request_id IS NULL AND ended_at IS NULL LIMIT 1")
      .get(taskId);
  }

  private hasLiveHarnessSession(taskId: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM runs WHERE task_id = ? AND execution_request_id IS NOT NULL
           AND session_state NOT IN ('COMPLETED','FAILED','CANCELLED','TIMED_OUT','YIELDED') LIMIT 1`,
      )
      .get(taskId);
  }

  /**
   * A task with both a live legacy run and a live Harness session is an
   * ambiguity `harnessOwns()`'s newest-row heuristic cannot resolve safely
   * (increment 3, §2 step 16). Interactive control ops refuse it; the boot
   * sweep quarantines it instead (never aborts — see `reconcileOnBoot`).
   */
  private assertNoMixedOwnership(taskId: string): void {
    const conflicting = this.db.prepare(`SELECT 1 FROM dispatches d JOIN runs r ON r.task_id = d.task_id
      WHERE d.task_id = ? AND d.phase IN ('reserved','start_attempted') AND r.ended_at IS NULL
      AND (r.dispatch_id IS NULL OR r.dispatch_id != d.dispatch_id)`).get(taskId);
    if (conflicting || (this.hasLiveLegacyRun(taskId) && this.hasLiveHarnessSession(taskId))) {
      throw new Error(`Task ${taskId} has mixed live ownership (legacy/Harness or unrelated dispatch/session)`);
    }
  }

  /**
   * A Harness task whose session boot recovery has decided: settle it from the session's terminal
   * result, or park it for a manual restart when there is none.
   */
  private async settleRecoveredHarnessTask(row: TaskRow): Promise<void> {
    const sid = this.harnessBridge!.latestSessionId(row.id);
    const assistantId = this.lastAssistant(row.id) ?? "";
    const result = sid ? this.harnessBridge!.result(sid) : undefined;
    if (result) {
      await this.settleFromResult(row.id, assistantId, sid!, result);
      return;
    }
    // Crashed mid-ROUTING/HANDING_OFF, or a resume_offered session this pass cannot act on — park,
    // never leave in an in-flight state, never blanket-fail (same shape as settleFromResult(..., null)).
    try {
      const envelope = this.tasks.transition(row.id, "WAITING_INPUT", "harness_error");
      this.publishState(row.id, envelope);
      this.notice(
        row.id,
        "warn",
        `execution harness task recovered at boot in ${row.state} with no terminal session result — manual restart required`,
      );
    } catch {
      // already moved on by step 1 / a concurrent settle
    }
  }

  /** Crash recovery (arch §5): tasks left in-flight by a dead process are failed with a record. */
  async reconcileOnBoot(): Promise<number> {
    // Step 1 — per-session Harness recovery (§9): decides every live Harness
    // session (resume-offer / orphan+checkpoint / complete-from-verifying),
    // writing a terminal execution_results row for the settled cases.
    await this.harnessRecovery?.reconcileOnBoot();

    // Step 1.5 — mixed-live-ownership quarantine (increment 3, §2 step 16),
    // BEFORE the Harness sweep. A task with both a live legacy run and a live
    // Harness session is an ambiguity `harnessOwns()`'s newest-row heuristic
    // cannot resolve safely. Quarantine it — terminalise the Harness session,
    // fail the task — and CONTINUE reconciling every other task: a boot-wide
    // throw here would strand unrelated sessions, the exact failure the
    // rollback guarantee must not have.
    if (this.harnessBridge && this.harnessRecovery) {
      for (const row of this.tasks.runningTasks()) {
        if (this.isRecoverableGroup(row)) continue; // a group's candidates are recovered one by one (packet 2.8.2)
        if (!this.hasLiveLegacyRun(row.id) || !this.hasLiveHarnessSession(row.id)) continue;
        const sid = this.harnessBridge.latestSessionId(row.id);
        try {
          if (sid) await this.harnessRecovery.quarantineSession(sid);
          this.tasks.transition(row.id, "FAILED");
          this.db
            .prepare(
              "UPDATE runs SET state = 'ENDED_ERROR', ended_at = ? WHERE task_id = ? AND ended_at IS NULL AND execution_request_id IS NULL",
            )
            .run(new Date().toISOString(), row.id);
        } catch (err) {
          this.notice(row.id, "warn", `mixed-ownership quarantine failed to settle cleanly: ${message(err)}`);
        }
      }
    }

    // Step 2 — Harness in-flight sweep, BEFORE the legacy blanket-fail
    // (PLAN.md 8c.3, Codex R4/R5). Over every in-flight task state
    // runningTasks() returns (RUNNING / ROUTING / HANDING_OFF):
    if (this.harnessBridge) {
      for (const row of this.tasks.runningTasks()) {
        if (this.isRecoverableGroup(row)) continue; // settled once, from every candidate, by `recoverGroupsAtBoot`
        if (!this.harnessOwns(row.id)) continue;
        if (this.db.prepare("SELECT 1 FROM dispatches WHERE task_id = ? AND phase IN ('reserved','start_attempted') AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.dispatch_id = dispatches.dispatch_id)").get(row.id)) continue;
        await this.settleRecoveredHarnessTask(row);
      }
    }

    // Step 3 — legacy blanket-fail, scoped to legacy-owned tasks at BOTH the
    // task-transition level and the runs UPDATE (a Harness-owned task is handled
    // by step 2 and is never stomped here).
    let reconciled = 0;
    for (const row of this.tasks.runningTasks()) {
      if (this.isRecoverableGroup(row)) {
        // The dead process's legacy candidates are over. The task is not: its group settles below.
        this.db.prepare("UPDATE runs SET state = 'ENDED_ERROR', ended_at = ? WHERE task_id = ? AND ended_at IS NULL AND execution_request_id IS NULL")
          .run(new Date().toISOString(), row.id);
        continue;
      }
      if (this.harnessOwns(row.id)) continue;
      if (this.db.prepare(`SELECT 1 FROM dispatches d WHERE d.task_id = ? AND d.phase IN ('reserved','start_attempted')
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.dispatch_id = d.dispatch_id)`).get(row.id)) continue;
      try {
        this.tasks.transition(row.id, "FAILED");
      } catch {
        continue;
      }
      this.db
        .prepare(
          "UPDATE runs SET state = 'ENDED_ERROR', ended_at = ? WHERE task_id = ? AND ended_at IS NULL AND execution_request_id IS NULL",
        )
        .run(new Date().toISOString(), row.id);
      reconciled += 1;
    }
    // K19k: scratch left by a task that went terminal while the plane was down.
    sweepScratch(this.config.dir, (taskId) => {
      const row = this.tasks.get(taskId);
      return row !== undefined && !isTerminal(row.state);
    });
    // M6: a session settled before a crash (or before M6) with no projection yet.
    this.assetTelemetry?.backfill();
    this.memoryProposals?.backfill();
    // P0-2: runtime rows and `running` attempts left by a crash, now that every session is settled.
    // G3: a `running` attempt whose session recovery offered for resume is suspended, not left running.
    const recovery = this.harnessRecovery;
    this.autopilot?.reconcileOnBoot(recovery?.isResumeOffered ? (sid) => recovery.isResumeOffered!(sid) : undefined);
    return reconciled;
  }

  /**
   * A compare or race group opened under account enforcement (a candidate carries its launch plan). Boot
   * does not settle it as a single task: the latest candidate's result is not the group's (packet 2.8.2).
   */
  private isRecoverableGroup(row: TaskRow): boolean {
    return (row.mode === "compare" || row.mode === "race") && new AttemptStore(this.db).hasPlannedCandidates(row.id);
  }

  /**
   * Group recovery (packet 2.8.2 step 3, qcq-04c part 3). Runs once at boot, after the sessions are
   * recovered and the attempts reconciled (a granted candidate that never entered is `queued` again, an
   * entered one has its proof) and before the launch barrier opens. For each running group:
   *  - a candidate session still not final (a resume offer) parks the group for the operator;
   *  - a race whose winner's result was persisted before the crash is decided now;
   *  - otherwise the group settles on what is left. A queued candidate keeps it `RUNNING`: the pass that
   *    follows the barrier grants it, and its own settlement does the rest.
   */
  async recoverGroupsAtBoot(): Promise<void> {
    for (const row of this.tasks.runningTasks()) {
      if (!this.isRecoverableGroup(row) || row.state !== "RUNNING") continue;
      const mode = row.mode as "compare" | "race";
      try {
        const attempts = new AttemptStore(this.db);
        if (this.db.prepare("SELECT 1 FROM comparisons WHERE task_id = ?").get(row.id)) continue;
        const winner = mode === "race" ? attempts.raceWinner(row.id) : undefined;
        if (winner) {
          // The same decision as at runtime: what has not entered is dropped, what has is asked to stop, and a
          // loser session still offered for resume is released (#318 review N1), so no later boot recovers it again.
          announceReleased(this.db, this.db.transaction(() => {
            const released = attempts.dropUnenteredCandidates(row.id, "race_decided");
            attempts.stopLosers(row.id, winner.sessionId, "race_decided");
            return released;
          })());
          for (const sid of this.liveHarnessSessions(row.id)) {
            if (sid === winner.sessionId) continue;
            this.harnessBridge?.markPlaneOwnsTerminal(sid);
            try { await this.harnessRecovery?.releaseResumeOffered?.(sid); }
            catch { try { await this.harnessRecovery?.quarantineSession(sid); } catch { /* the next boot reads it again */ } }
          }
          await this.finishComparison(row.id, winner.sessionId, "race", `${winner.assistantId ?? "a candidate"} finished first (recovered at boot)`);
          continue;
        }
        if (this.liveHarnessSessions(row.id).length > 0) {
          this.publishState(row.id, this.tasks.transition(row.id, "WAITING_INPUT", "intervention_required"));
          this.notice(row.id, "warn", `${mode} group recovered at boot with a candidate session that is not final — manual restart required`);
          continue;
        }
        await this.settleGroupIfDone(row.id, mode);
      } catch (err) {
        this.notice(row.id, "warn", `${mode} group recovery failed: ${message(err)}`);
      }
    }
  }

  /** K19k: a terminal task never runs again, so its scratch directory goes. */
  releaseScratch(taskId: string): void {
    removeScratch(this.config.dir, taskId);
  }

  private runsOfTask(taskId: string): ActiveRun[] {
    return [...this.active.values()].filter((r) => r.taskId === taskId);
  }

  /** The sole active run, when a task has exactly one (single-mode paths). */
  private soleRun(taskId: string): ActiveRun | undefined {
    const runs = this.runsOfTask(taskId);
    return runs.length === 1 ? runs[0] : undefined;
  }

  isActive(taskId: string): boolean {
    return this.runsOfTask(taskId).length > 0 || this.harnessBridge?.liveSessionId(taskId) !== undefined;
  }

  runtimeLimitMs(capMs?: number): number {
    return effectiveMaxRuntimeMs(this.maxRuntimeMs, capMs);
  }

  async startTask(
    taskId: string,
    assistantId: AssistantId,
    options: StartOptions = {},
  ): Promise<{ runId: string }> {
    // qcq-04a: a legacy start that fails before its provider-entry commit leaves its attempt `held`;
    // the catch drops it `never_entered` (packet 2.4.1). One whose provider call rejected (no handle,
    // so no provider this process holds) settles `stream_closed_unverified`. One that failed AFTER the
    // adapter returned a handle has a provider that may be running with nothing consuming it: the
    // catch cancels it and drains its stream first (`abandonStartedHandle`).
    const legacy: LegacyStart = {};
    try {
      return await this.startTaskInner(taskId, assistantId, options, legacy);
    } catch (error) {
      const reason = `start failed: ${redactText(message(error), DEFAULT_REDACTION_RULES)}`;
      if (legacy.started) {
        try { await this.abandonStartedHandle(legacy, reason); }
        catch { /* the start's own error is the one to report */ }
      } else if (legacy.attemptId) {
        try { announceReleased(this.db, this.db.transaction(() => new AttemptStore(this.db).startFailed(legacy.attemptId!, reason))()); }
        catch { /* the start's own error is the one to report */ }
      }
      throw error;
    }
  }

  /**
   * #264 review finding 5: the adapter returned a handle, then a later step of the start failed
   * before the run was registered (`active`), so nothing consumes or cancels the provider. Cancel
   * it, end any run row the start wrote, and drain its stream for a bounded time. A direct or
   * candidate attempt settles `stream_closed_unverified` only once the stream has ended; otherwise
   * it is `ambiguous` and keeps its slot until a restart's boot proof. A dispatch's attempt is left
   * to the dispatch's own ambiguity (operator run-now with `confirmNoLiveOwner`).
   */
  private async abandonStartedHandle(legacy: LegacyStart, reason: string): Promise<void> {
    const { adapter, handle, attemptId, dispatch } = legacy.started!;
    try { await adapter.cancel(handle); } catch { /* still drained below */ }
    this.db.prepare("UPDATE runs SET state = 'ENDED_ERROR', ended_at = ? WHERE id = ? AND ended_at IS NULL").run(new Date().toISOString(), handle.runId);
    let drained = false;
    const drain = (async () => { for await (const _ of adapter.events(handle)) { /* discarded: the start failed */ } drained = true; })().catch(() => { drained = true; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([drain, new Promise<void>((r) => { timer = setTimeout(r, LEGACY_ABANDON_DRAIN_MS); timer.unref?.(); })]);
    if (timer) clearTimeout(timer);
    // #268 review finding 5: the attempt's stream is closed only once the drain ends, which may be
    // after this bounded wait; then it meets its proof test again.
    void drain.then(() => { try { providerStreamClosed(this.db, attemptId); } catch { /* the sweep re-reads it */ } });
    if (dispatch) return;
    const store = new AttemptStore(this.db);
    if (drained) announceReleased(this.db, this.db.transaction(() => store.abandonedStart(attemptId, `${reason}; provider cancelled and its stream ended`, true))());
    else this.db.transaction(() => store.abandonedStart(attemptId, `${reason}; provider cancelled, its stream did not end`, false))();
  }

  private async startTaskInner(
    taskId: string,
    assistantId: AssistantId,
    options: StartOptions,
    legacy: LegacyStart,
  ): Promise<{ runId: string }> {
    if (!options.parallel && this.isActive(taskId)) {
      throw new Error(`Task ${taskId} already has an active run`);
    }
    // K4b launch funnel: a task that carries a pool requirement does not reach a
    // provider unless the live claim for it is the one this dispatch owns. This
    // is a closed gate, never a second way to acquire a slot — the wake
    // transaction is the only grant — so anything arriving here unclaimed is a
    // defect that fails here instead of running outside the pool's capacity.
    this.scheduler?.assertLaunchClaim(taskId, options.dispatchId);
    // P0-2 (§C.2.3): the EARLY autopilot launch check, so a doomed start does no work. It throws
    // the typed `AutopilotLaunchRefused`, which the scheduler parks by its reason. The same check
    // runs again, last, in the session runner (`beforeProviderStart`). Undefined for every task
    // that is not the autopilot's.
    const savedRequest = options.dispatchId
      ? (this.db.prepare('SELECT request_json FROM execution_requests WHERE id = ? AND superseded = 0').get(options.dispatchId) as { request_json: string | null } | undefined)?.request_json
      : undefined;
    const composedStart = savedRequest ? !!(JSON.parse(savedRequest) as ExecutionRequest).compositionRevisionId : options.composition !== undefined;
    const autopilotLaunch = this.autopilot?.launchCheck(taskId, options.dispatchId, "early", { composed: composedStart });
    this.assertRevision(taskId, composedStart);
    if (!composedStart && this.requiresProfile(taskId, assistantId)) throw new Error("This assistant or app requires a composed execution profile");
    if (this.autopilot?.owns(taskId) && options.parallel) throw new Error(`Task ${taskId} is an autopilot task and never runs in parallel`);
    // P0-A2: only the Harness path can launch as the agent user. Any other route would run the
    // provider as the plane user, so it is refused here, before a worktree or a run exists.
    const runAs = this.tasks.get(taskId)?.run_as === "agent" ? "agent" as const : undefined;
    if (runAs && (options.parallel || !this.harnessRouting(taskId, options))) {
      throw new Error(`Task ${taskId} runs as the agent user and can only start on the Harness single path`);
    }
    if (options.dispatchId) {
      const saved = this.db.prepare('SELECT request_json FROM execution_requests WHERE id = ? AND superseded = 0').get(options.dispatchId) as { request_json: string | null } | undefined;
      if (saved?.request_json) {
        const request = JSON.parse(saved.request_json) as ExecutionRequest;
        this.assertRoutingCost(taskId, this.routeModels(taskId, request.assistantId, request.routingDecisionRef), request.model?.id, request.policy.budget.maxCostUsd);
        const catalog = freshAccountCatalog(this.config, request.assistantId, runAs ?? "plane", this.now());
        const refusal = catalog && unavailableModel(catalog, request.model?.id ?? "default");
        if (refusal) throw new Error(refusal);
        if (request.context.scratchPath) ensureScratch(this.config.dir, taskId);
        request.runSpec.prompt = this.dispatchPrompt(request, options);
        // A saved request must not outlive a tightened policy: the replay never runs looser than today's baseline.
        const mode = this.tightenedApproval(request.policy.approval.mode, taskId);
        request.policy.approval.mode = mode;
        request.runSpec.permissionPolicy = { ...request.runSpec.permissionPolicy, mode };
        new SessionStore(this.db).recordRequest(request); // fingerprint witnesses semantic replay
        const replayed = await this.executeDispatch(request, options, legacy);
        this.recordModelSource(taskId, replayed.runId, this.committedModelSource(request));
        // M2 S6: the saved request already names its revision; the replayed run binds to it.
        if (request.compositionRevisionId) this.dispatchComposer?.attachRun(replayed.runId, request.compositionRevisionId);
        return replayed;
      }
    }
    const adapter = this.registry.adapter(assistantId);
    let row = this.tasks.get(taskId);
    if (!row) throw new Error(`Unknown task ${taskId}`);
    // API 2.48: a review always starts from its own prompt. A successor (failover, wake) reviews afresh:
    // half a review by another model is not a checkpoint worth continuing.
    const review = reviewRules(this.db, taskId);
    const isolation = review ? { isolation: "review" as const } : {};
    if (review) {
      if (this.registry.manifest(assistantId)?.harness?.reviewIsolation !== true) throw new Error(`${assistantId} ${NOT_ISOLATED}`);
      options = { ...options, continuation: undefined };
    }
    let envelope = this.tasks.envelope(taskId);
    // qcq-04a/04d (packet 2.12): a legacy direct start or candidate owns a `held` attempt, written by R,
    // before any preparation, so a cancel during the worktree await drops it and the commit refuses.
    if (!options.dispatchId && !options.reservedAttemptId) {
      const harness = this.harnessRouting(taskId, options);
      // A Harness start binds to its held attempt at the session insert; only an account needs reserving before that.
      if (!harness || (!options.candidateAttemptId && this.scheduler?.enforcesAccounts())) legacy.attemptId = options.candidateAttemptId ?? this.reserveStartAttempt(taskId, assistantId, options, harness);
    }

    // Repo tasks run in an isolated worktree on branch task/<id>. A handoff
    // reuses the existing tree so the next assistant inherits the work; a
    // parallel competitor brings its own so two assistants never share one.
    // K19k: a task with no repository runs in its own kernel-owned scratch
    // directory, never in the workspace directory beside the DB and credentials.
    const scratchPath = !envelope.repository && !options.worktree && !row.worktree_path ? ensureScratch(this.config.dir, taskId) : undefined;
    let workdir = options.worktree?.worktreePath ?? row.worktree_path ?? scratchPath ?? this.config.dir;
    if (envelope.repository && !options.worktree && !row.worktree_path) {
      // P0-6 (§C.2.2 lineage): an autopilot task starts at its reservation commit, never at the
      // composer's base or the clone's branch, so the publication is a fast-forward of `os/<item>`.
      const autopilotBase = this.autopilot?.baseCommitOf(taskId);
      if (this.autopilot?.owns(taskId) && !autopilotBase) throw new Error(`Task ${taskId} is an autopilot task with no reservation commit`);
      // A subtask that waited on a sibling builds on that sibling's work, not on the composer's base or HEAD.
      const sibling = autopilotBase ? undefined : await this.siblingBase.resolve(taskId, envelope.repository.path);
      if (sibling && (sibling.baseCommit || sibling.missing.length)) this.scheduler?.recordSiblingBase(taskId, sibling);
      if (sibling?.missing.length) this.notice(taskId, "warn", `Started without the work of ${sibling.missing.join(", ")}, which did not complete.`);
      const fixBase = fixBaseCommit(this.db, taskId);
      const planned = review?.reviewedSha ?? fixBase ?? autopilotBase ?? sibling?.baseCommit;
      const composedAt = options.composition?.baseCommit;
      const continued = await this.parallelContinuationWorktree(taskId, envelope.repository.path);
      // The revision's evidence names the commit it was composed from, so the run must start there.
      if (!continued && planned && composedAt && planned !== composedAt) {
        throw new SiblingBaseError(`the profile was composed at ${composedAt}, but the work now starts at ${planned}; start the task again`);
      }
      const start = continued || planned ? undefined : await this.startOf(taskId, envelope.repository.path);
      const baseCommit = planned ?? composedAt ?? start?.commit;
      const worktree = continued ?? await createTaskWorktree(
        envelope.repository.path,
        envelope.taskId,
        worktreesRoot(this.config, row.run_as),
        // A review and its fix start at a commit that already exists, so the owner's uncommitted files don't matter to them.
        ...(baseCommit !== undefined ? [{ baseCommit, ...(review || fixBase ? { allowDirty: true } : {}) }] : []),
      );
      workdir = worktree.path;
      if (runAs) shareWorktreeWithGroup(worktree.path); // the agent user edits it as a group member
      this.tasks.setWorktree(taskId, worktree.path, worktree.branch, worktree.baseRef);
      row = this.tasks.get(taskId)!;
      envelope = this.tasks.envelope(taskId);
    }

    const prompt = review ? review.prompt
      : options.continuation?.kind === "checkpoint"
        ? this.renderHandoffFor(taskId, options)
        : renderTaskPrompt(envelope, row.conversation_digest);

    let executionTarget: ExecutionTarget | undefined;
    if (this.harnessRouting(taskId, options) && envelope.repository && this.repositoryIdentities) {
      const identity = await this.repositoryIdentities.resolve(workdir);
      executionTarget = {
        kind: "worktree",
        workspaceId: identity.workspaceId,
        repositoryId: identity.repositoryId,
        worktreeId: identity.worktreeId,
      };
      if (identity.remoteConflict) {
        this.notice(taskId, "warn", "repository identity remote conflict observed; retained existing stable identity");
      }
    }

    if (options.dispatchId) {
      const dispatch = this.db.prepare("SELECT phase FROM dispatches WHERE dispatch_id = ? AND task_id = ?").get(options.dispatchId, taskId) as { phase: string } | undefined;
      if (this.tasks.get(taskId)?.state !== "ROUTING" || dispatch?.phase !== "reserved" && dispatch?.phase !== "start_attempted") throw new Error("Dispatch cancelled or no longer owns task");
    } else if (this.tasks.get(taskId)?.state === "WAITING_RESOURCE" || this.db.prepare("SELECT 1 FROM dispatches WHERE task_id = ? AND phase IN ('reserved','start_attempted')").get(taskId)) {
      throw new Error("Scheduler owns this task; use generation-aware run-now");
    }
    // No await separates this check from the task's move to RUNNING and the session's insert.
    if (options.reservedAttemptId && (new AttemptStore(this.db).get(options.reservedAttemptId)?.state !== "held" || this.tasks.get(taskId)?.state !== "ROUTING")) {
      throw new DirectStartLostError(taskId);
    }

    if (!options.dispatchId && this.tasks.get(taskId)!.state !== "RUNNING") {
      envelope = this.tasks.transition(taskId, "RUNNING");
    }
    this.publishState(taskId, envelope, assistantId);

    if (options.dispatchId) {
      const taskRow = this.tasks.get(taskId)!;
      const attempt = ((this.db.prepare('SELECT MAX(attempt) m FROM execution_requests WHERE task_id = ?').get(taskId) as { m: number | null }).m ?? 0) + 1;
      const project = envelope.repository && !review && this.projectVerification ? this.projectVerification(workdir) : undefined;
      // M2 S6: a dispatch recomposed at the grant persists its revision here, after the worktree
      // identity exists, and the request takes its policy from it, exactly as an operator start does.
      const composed = this.bindComposition(taskId, assistantId, options.composition, executionTarget, taskRow.branch);
      const policy = composed
        ? composedExecutionPolicy(composed.policy, { approvalMode: this.approvalBaseline(taskId), maxRuntimeMs: this.maxRuntimeMs },
          this.registry.manifest(assistantId)?.harness)
        : undefined;
      const launchModel = this.requestedModel(taskId, assistantId, options.routingDecisionRef, composed?.compositionRevisionId);
      const request = buildExecutionRequest({ taskId, dispatchId: options.dispatchId, assistantId, attempt, prompt, workdir, model: launchModel?.id,
        worktree: envelope.repository ? { repoPath: envelope.repository.path, branch: taskRow.branch ?? envelope.repository.branch, worktreePath: workdir, baseRef: taskRow.base_ref ?? 'HEAD' } : undefined,
        scratchPath, target: executionTarget, approvalMode: this.effectiveApproval(taskId, policy?.approvalMode),
        // P0-2: an autopilot request is never materialised with more runtime than its attempt and
        // window had left at the early check. The final check recomputes the deadline it runs under.
        maxRuntimeMs: Math.min(policy?.maxRuntimeMs ?? this.maxRuntimeMs, autopilotLaunch?.remainingMs ?? Number.POSITIVE_INFINITY),
        // A4: an autopilot launch's end is absolute (attempt budget, window close): no approval allowance, and no time apart for the checks.
        approvalWaitMs: autopilotLaunch ? 0 : approvalWaitMsFor(this.config),
        ...(autopilotLaunch ? {} : { verificationMs: VERIFICATION_LIMIT_MS }),
        routingDecisionRef: options.routingDecisionRef!, verificationPlan: project?.plan, ...(runAs ? { runAs } : {}), ...isolation,
        ...(composed && policy ? { compositionRevisionId: composed.compositionRevisionId, budget: policy.budget } : {}) });
      this.db.transaction(() => {
        const d = this.db.prepare('SELECT phase, origin FROM dispatches WHERE dispatch_id = ?').get(options.dispatchId) as { phase: string; origin: string };
        if (d.phase !== 'reserved' || this.tasks.get(taskId)?.state !== 'ROUTING') throw new Error('Dispatch no longer owns materialization');
        const store = new SessionStore(this.db);
        const insert = () => {
          store.recordRequest(request);
          this.db.prepare('UPDATE execution_requests SET request_json = ? WHERE id = ?').run(JSON.stringify({ ...request, runSpec: { ...request.runSpec, prompt: undefined, secretEnv: undefined } }), request.executionRequestId);
        };
        if (options.continuation?.kind === 'checkpoint' && this.harnessRouting(taskId, options)) {
          // The checkpoint snapshot is the same immutable source the envelope is derived from.
          new HandoffService(this.db).bindSuccessor(options.continuation.checkpointId, request,
            { reason: d.origin === 'context-yield' ? 'context continuation' : this.clearMoveUpReason(taskId, options.routingDecisionRef) ?? openFix(this.db, taskId)?.reason ?? 'quota wake',
              fromAssistantId: this.lastAssistant(taskId) ?? assistantId, insertRequest: insert });
        } else { request.runSpec.prompt = this.dispatchPrompt(request, options); insert(); }
      })();
      const started = await this.executeDispatch(request, options);
      this.recordModelSource(taskId, started.runId, launchModel);
      // `runs.composition_revision_id` is written once, here (M1 attachRun).
      if (composed) options.composition!.attachRun(started.runId, composed.compositionRevisionId);
      return started;
    }

    // Flag-ON single mode: route execution through SessionRunner via the bridge.
    // Skips the legacy runs INSERT / ActiveRun map / adapter.start / consume() —
    // SessionStore owns the runs row for this session (PLAN.md 8c.3).
    if (this.harnessRouting(taskId, options)) {
      const attempt =
        ((
          this.db
            .prepare("SELECT MAX(attempt) AS m FROM execution_requests WHERE task_id = ?")
            .get(taskId) as { m: number | null }
        ).m ?? 0) + 1;
      const routingDecisionRef = String(
        options.routingDecisionRef ??
          persistRoutingDecision(this.db, taskId, {
            candidates: [],
            ruleFired: "harness-single-mode start (routing decision supplied by caller)",
            chosen: assistantId,
          }),
      );
      const taskRow = this.tasks.get(taskId)!;
      const projectVerification = envelope.repository && !review && this.projectVerification
        ? this.projectVerification(workdir)
        : { warnings: [] };
      for (const warning of projectVerification.warnings) this.notice(taskId, "warn", warning);
      // M2 S5: the revision is persisted only now, after the worktree identity exists, and the
      // request's approval mode, runtime and caps come from its policy (tighten only).
      const composed = this.bindComposition(taskId, assistantId, options.composition, executionTarget, taskRow.branch);
      const policy = composed
        ? composedExecutionPolicy(composed.policy, { approvalMode: this.approvalBaseline(taskId), maxRuntimeMs: this.maxRuntimeMs },
          this.registry.manifest(assistantId)?.harness)
        : undefined;
      const launchModel = this.requestedModel(taskId, assistantId, routingDecisionRef, composed?.compositionRevisionId);
      const { runId } = this.harnessBridge!.start(
        {
          taskId,
          assistantId,
          model: launchModel?.id,
          dispatchId: options.dispatchId,
          checkpointId: options.continuation?.kind === "checkpoint" ? options.continuation.checkpointId : undefined,
          attempt,
          prompt,
          workdir,
          worktree: envelope.repository
            ? {
                repoPath: envelope.repository.path,
                branch: taskRow.branch ?? envelope.repository.branch,
                worktreePath: workdir,
                baseRef: taskRow.base_ref ?? "HEAD",
              }
            : undefined,
          scratchPath,
          target: executionTarget,
          approvalMode: this.effectiveApproval(taskId, policy?.approvalMode),
          maxRuntimeMs: policy?.maxRuntimeMs ?? this.maxRuntimeMs,
          approvalWaitMs: approvalWaitMsFor(this.config),
          verificationMs: VERIFICATION_LIMIT_MS,
          routingDecisionRef,
          verification: agentVerification(projectVerification.plan?.checks ?? [], runAs),
          verificationPlan: projectVerification.plan,
          ...(runAs ? { runAs } : {}),
          ...isolation,
          ...(composed && policy ? { compositionRevisionId: composed.compositionRevisionId, budget: policy.budget } : {}),
        },
        (result, sid) => this.settleFromResult(taskId, assistantId, sid, result),
      );
      // A direct start without an enforced account has no reservation on which to save its confirmation.
      if (options.directPlan && !options.reservedAttemptId) {
        this.db.prepare("UPDATE execution_attempts SET launch_plan_json = ? WHERE session_id = ?")
          .run(JSON.stringify(options.directPlan), runId);
      }
      this.recordModelSource(taskId, runId, launchModel);
      // `runs.composition_revision_id` is written once, here (M1 attachRun).
      if (composed) options.composition!.attachRun(runId, composed.compositionRevisionId);
      if (options.dispatchId && this.tasks.get(taskId)?.state === "ROUTING") this.tasks.transition(taskId, "RUNNING");
      // A continuation that deferred for a pool slot recorded its handoff row
      // before parking; this start is the one that closes it.
      if (options.handoffTrigger) this.closeHandoffRecord(taskId, runId, options.handoffTrigger, options.continuation);
      this.recordEstimate(runId, taskId, assistantId);
      return { runId };
    }

    // The legacy path never carries a revision (plan Q4); the attempt row says so.
    if (options.composition) this.bindComposition(taskId, assistantId, options.composition, undefined, undefined);

    // Same-provider continuation resumes the provider session; cross-provider
    // handoff always starts fresh from the rendered package (arch §7).
    const priorRef = options.continuation?.kind === "checkpoint" ? this.resumableRef(taskId, assistantId) : undefined;
    // The legacy path never carries a revision, so only the override and K13 can choose here.
    const launchModel = this.requestedModel(taskId, assistantId, options.routingDecisionRef);
    const requestedModel = launchModel?.id;
    const runSpec = {
      taskId: envelope.taskId,
      prompt,
      workdir,
      // Same requested selector the harness path carries; the legacy path has no
      // ExecutionRequest, so this projection is its equivalent of CR-33.
      ...(requestedModel ? { model: { id: requestedModel } } : {}),
      // Instance policy, not a hardcoded default: a work workspace can demand
      // approval on escalation while a personal one runs broadly auto-approved.
      permissionPolicy: { mode: this.approvalBaseline(taskId) },
      ...isolation,
      env: { redactionRules: DEFAULT_REDACTION_RULES, maxRuntimeMs: this.maxRuntimeMs },
    };
    if (options.directPlan && legacy.attemptId) {
      this.db.prepare("UPDATE execution_attempts SET launch_plan_json = ? WHERE attempt_id = ?")
        .run(JSON.stringify(options.directPlan), legacy.attemptId);
    }
    // qcq-04a (packet 2.4.1): commit provider entry immediately before calling the adapter.
    const entry = enterProvider(this.db, { attemptId: legacy.attemptId, path: "legacy" });
    if (!entry.ok) throw entryError(entry);
    const handle = await this.legacyCall(entry.attempt.attempt_id, () => priorRef ? adapter.resume(priorRef, runSpec) : adapter.start(runSpec));
    legacy.started = { adapter, handle, attemptId: entry.attempt.attempt_id };

    // A legacy provider start may resolve after cancellation committed.
    if (options.dispatchId && this.tasks.get(taskId)?.state === "CANCELLED") {
      await adapter.cancel(handle);
    }
    const startedAt = new Date().toISOString();
    this.db
      .prepare(
        // `harness_major` is the K13 cohort key: telemetry from two execution
        // majors is not comparable, so it is stamped at insert, never inferred.
        `INSERT INTO runs (id, task_id, assistant_id, provider_session_ref, state, started_at, worktree_path, branch, dispatch_id, model_requested, model_requested_source, harness_major)
         VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        handle.runId,
        taskId,
        assistantId,
        handle.providerSessionRef ?? null,
        startedAt,
        options.worktree?.worktreePath ?? null,
        options.worktree?.branch ?? null,
        options.dispatchId ?? null,
        requestedModel ?? null,
        launchModel?.source ?? null,
        HARNESS_MAJOR,
      );
    new AttemptStore(this.db).bindSession(entry.attempt.attempt_id, handle.runId, true);
    if (handle.providerSessionRef) runSessionRefStored(this.db, handle.runId);

    // qcq-04c part 2 (packet 2.7): a candidate that lost its race while its provider call was unresolved.
    // The winner could not cancel what had no handle; it asked the attempt to stop. This is the one read of
    // that stop, before the run becomes active. The loser is never registered as active: its own events are
    // read (the drain) before the cancel is issued, and the cancel is not awaited.
    if (options.parallel && new AttemptStore(this.db).get(entry.attempt.attempt_id)?.stop_requested_at) {
      this.db.prepare("UPDATE runs SET outcome = 'rejected' WHERE id = ?").run(handle.runId);
      const loser: ActiveRun = {
        runId: handle.runId, taskId, assistantId, adapter, handle, handingOff: true, loser: true,
        // A drain that never ends must not hold the process up (#317 review N3).
        timeout: new PausableRunTimer({ limitMs: this.maxRuntimeMs, onLimit: () => { this.cancelWithoutWaiting(adapter, handle); }, unref: true }),
      };
      legacy.started = undefined; // `consume` owns the provider from here, as the drain
      void this.consume(loser); // reads the stream first: `events()` is called before the cancel below
      this.cancelWithoutWaiting(adapter, handle);
      return { runId: handle.runId };
    }

    if (options.dispatchId && this.tasks.get(taskId)?.state === "ROUTING") this.tasks.transition(taskId, "RUNNING");
    const run: ActiveRun = {
      runId: handle.runId,
      taskId,
      assistantId,
      adapter,
      handle,
      timeout: this.legacyRunTimer(taskId, adapter, handle, this.maxRuntimeMs),
    };
    this.closeHandoffRecord(taskId, handle.runId, options.handoffTrigger ?? 'wake', options.continuation);
    this.active.set(handle.runId, run);
    legacy.started = undefined; // `consume` owns the provider from here
    void this.consume(run);
    this.recordEstimate(handle.runId, taskId, assistantId);
    return { runId: handle.runId };
  }

  /**
   * qcq-04d: R for a start the scheduler did not reserve: the account claim when enforcement is on and the
   * assistant has one, otherwise the account-free held attempt of a legacy direct start (slot 0) or candidate (the next slot). A slot-0 predecessor whose run already ended is settled first, by the same
   * ownership test K4b releases by. The scheduler's own check runs first, so a task it owns fails
   * with its usual reason rather than on the slot index.
   */
  private reserveStartAttempt(taskId: string, assistantId: string, options: StartOptions, harness = false): string | undefined {
    if (!options.parallel && (this.tasks.get(taskId)?.state === "WAITING_RESOURCE" || this.db.prepare("SELECT 1 FROM dispatches WHERE task_id = ? AND phase IN ('reserved','start_attempted')").get(taskId))) {
      throw new Error("Scheduler owns this task; use generation-aware run-now");
    }
    const attempts = new AttemptStore(this.db);
    const runAs = this.tasks.get(taskId)?.run_as === "agent" ? "agent" as const : "plane" as const;
    // R (packet 2.4): with enforcement on, a single start that has an account claims it now or is refused;
    // it never starts on an account it does not hold. A start with no account takes the account-free held attempt.
    if (!options.parallel && this.scheduler?.enforcesAccounts()) {
      const r = this.db.transaction(() => this.scheduler!.reserveStartNow(taskId, assistantId, harness ? "harness" : "legacy"))();
      if (r.outcome === "held") return r.attemptId;
      if (r.outcome !== "none") throw new Error(r.reason);
    }
    if (harness) return undefined; // no account: the session's insert reserves its account-free attempt
    let released: ReturnType<AttemptStore["settleIdle"]> = [];
    const attempt = this.db.transaction(() => {
      const started = attempts.reserveStart({ taskId, kind: options.parallel ? "candidate" : "direct", path: "legacy", runAs, assistantId, settleReason: "legacy start: no execution owner" });
      if (!options.parallel) attempts.bindDirectRoute(started.attempt.attempt_id, taskId, assistantId, options.routingDecisionRef);
      released = started.released;
      return started.attempt;
    })();
    announceReleased(this.db, released);
    return attempt.attempt_id;
  }

  /** Where new work in this repository starts, with a word to the owner when origin could not be asked. */
  private async startOf(taskId: string, repoPath: string): Promise<RepositoryStart> {
    const start = await this.repositoryBase.resolve(repoPath);
    if (start.stale) this.notice(taskId, "warn", "Could not reach the repository's origin, so this starts from the code of its last fetch.");
    return start;
  }

  /** Where work that builds on nobody starts in this repository: a comparison, or a mission not created yet. Undefined ⇒ HEAD. */
  async newWorkBase(repoPath: string): Promise<string | undefined> {
    return (await this.repositoryBase.resolve(repoPath)).commit;
  }

  /**
   * The commit a task's first worktree starts at when it is not the repository's HEAD, in `startTask`'s
   * order, so the Composer reads the same tree the run will see. Undefined ⇒ HEAD.
   */
  async plannedBase(taskId: string): Promise<string | undefined> {
    const fixed = reviewRules(this.db, taskId)?.reviewedSha ?? fixBaseCommit(this.db, taskId) ?? this.autopilot?.baseCommitOf(taskId);
    if (fixed) return fixed;
    const repository = this.tasks.envelope(taskId).repository;
    if (!repository) return undefined;
    return (await this.siblingBase.resolve(taskId, repository.path)).baseCommit ?? await this.newWorkBase(repository.path);
  }

  requiresProfile(taskId: string, assistantId?: string): boolean {
    return needsProfile(this.config, JSON.parse(this.tasks.get(taskId)!.intent_json) as TaskIntent, assistantId);
  }

  /**
   * The last gate of `composer.requireRevision`: callers compose first, and a path that forgot to is
   * refused here, before a worktree, a run or a provider exists. A review's fixed isolation profile
   * stands in for a revision (#628).
   */
  private assertRevision(taskId: string, composed: boolean): void {
    if (this.config.composer.requireRevision && !composed && !reviewRules(this.db, taskId)) throw new RevisionRequiredError(taskId);
  }

  /**
   * Persists a confirmed composition with the worktree identity, or records why it could not be.
   * Undefined ⇒ the start runs route-only; with `required` it throws instead.
   */
  private bindComposition(taskId: string, assistantId: AssistantId, composition: StartComposition | undefined, target: ExecutionTarget | undefined, branch: string | null | undefined) {
    const required = this.requiresProfile(taskId, assistantId);
    if (!composition) {
      if (required) throw new Error("This assistant or app requires a composed execution profile");
      return undefined;
    }
    const workspace = target?.kind === "worktree" && branch
      ? { repositoryId: String(target.repositoryId), branch, worktreeId: String(target.worktreeId) }
      : undefined;
    const bound = composition.bind(workspace);
    if (bound.ok) return bound;
    if (required || composition.required) throw new Error(`the start requires a composition revision and none was persisted (${bound.reason})`);
    return undefined;
  }

  /**
   * M2 S6: recomposes a non-interactive start (scheduler wake, run-now, failover, manual handoff,
   * K11 continuation) over the route it already made (plans/m2-composer.md §2 stage 6, I-S1).
   * Undefined without a composer, and for a dispatch whose request is already materialized: its
   * replay re-executes the committed request, revision included, and must not compose again.
   */
  async recompose(taskId: string, assistantId: string, origin: RecomposeOrigin, routingDecisionRef: string | number, dispatchId?: string, plan?: DirectPlan): Promise<DispatchComposition | undefined> {
    if (!this.dispatchComposer || reviewRules(this.db, taskId)) return undefined; // a review runs without a composed profile
    if (dispatchId && this.db.prepare('SELECT 1 FROM execution_requests WHERE id = ? AND superseded = 0 AND request_json IS NOT NULL').get(dispatchId)) return undefined;
    const unbindable = this.compositionUnbindable(taskId);
    try {
      return await this.dispatchComposer.composeForDispatch({
        taskId, assistantId, origin, plan, routingDecisionId: Number(routingDecisionRef), ...(unbindable ? { unbindable } : {}),
      });
    } catch (err) {
      // A composer defect must not strand a dispatch; with requireRevision it must not run without one either.
      this.notice(taskId, "warn", `Recomposition at ${origin} failed: ${message(err)}`);
      return plan?.limits || this.config.composer.requireRevision || this.requiresProfile(taskId, assistantId) ? { kind: 'blocked', reason: 'composer_error', pauseKind: 'intervention_required' } : { kind: 'route_only' };
    }
  }

  /**
   * Whether a start of this task can carry a revision (plan Q4: the Harness path only, and a
   * revision's workspace needs a worktree identity). Undefined when it can; otherwise the reason.
   */
  compositionUnbindable(taskId: string): UnbindableReason | undefined {
    if (!this.harnessRouting(taskId, {})) return "legacy_execution_path";
    if (!this.tasks.envelope(taskId).repository) return "no_repository";
    if (!this.repositoryIdentities) return "no_worktree_identity";
    return undefined;
  }

  private dispatchPrompt(request: ExecutionRequest, options: StartOptions): string {
    const review = reviewRules(this.db, request.taskId);
    if (review) return review.prompt;
    if (request.origin.kind === 'handoff') {
      const env = new HandoffService(this.db).get(request.origin.envelopeId);
      if (!env || env.taskId !== request.taskId) throw new Error('Missing immutable continuation envelope');
      return renderCommittedHandoff(env.envelope);
    }
    if (options.continuation?.kind === 'checkpoint') return this.renderHandoffFor(request.taskId, { continuation: options.continuation, dispatchId: request.executionRequestId });
    const intent = JSON.parse(this.tasks.get(request.taskId)!.intent_json) as TaskIntent;
    const envelope = this.tasks.envelope(request.taskId);
    return renderTaskPrompt({ ...envelope, goal: intent.goal, constraints: intent.constraints,
      repository: intent.repository ? { path: intent.repository.path, branch: request.context.worktree?.branch ?? intent.repository.branch ?? '' } : undefined },
      this.tasks.get(request.taskId)!.conversation_digest);
  }

  private async executeDispatch(request: ExecutionRequest, options: StartOptions, legacy: LegacyStart = {}): Promise<{ runId: string }> {
    await options.beforeStart?.();
    const taskId = request.taskId;
    const d = this.db.prepare('SELECT phase, execution_path, origin FROM dispatches WHERE dispatch_id = ?').get(request.executionRequestId) as { phase: string; execution_path: string; origin: string };
    if (d.phase !== 'start_attempted' || this.tasks.get(taskId)?.state !== 'ROUTING') throw new Error('Dispatch cancelled before provider start');
    // CR-31: `trigger` is an audit label only. A context continuation is recorded
    // as `context` so reliability aggregates can tell it apart from a rescue
    // handoff — the predecessor did not fail (I-M4).
    const trigger = d.origin === 'context-yield' ? 'context' : options.handoffTrigger ?? 'wake';
    if (options.continuation?.kind === 'checkpoint') {
      this.db.prepare("UPDATE handoffs SET trigger = ? WHERE task_id = ? AND checkpoint_id = ? AND trigger = 'harness' AND to_run_id IS NULL").run(trigger, taskId, options.continuation.checkpointId);
      this.db.prepare(`INSERT INTO handoffs(id,task_id,from_run_id,checkpoint_id,trigger,at)
        SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM handoffs WHERE task_id = ? AND checkpoint_id = ? AND trigger = ?)`)
        .run(newHandoffId(), taskId, this.checkpoints.latest(taskId, options.continuation.checkpointId)?.runId ?? null, options.continuation.checkpointId, trigger, new Date().toISOString(), taskId, options.continuation.checkpointId, trigger);
    }
    if (d.execution_path === 'harness') {
      const result = this.harnessBridge!.startRequest(request, (result, sid) => this.settleFromResult(taskId, request.assistantId, sid, result));
      if (this.tasks.get(taskId)?.state === 'ROUTING') this.tasks.transition(taskId, 'RUNNING');
      this.closeHandoffRecord(taskId, result.runId, trigger, options.continuation);
      this.recordEstimate(result.runId, taskId, request.assistantId);
      return result;
    }
    const adapter = this.registry.adapter(request.assistantId);
    // qcq-04a (packet 2.4.1): the provider-entry commit; `beforeStart` already marked the dispatch
    // `start_attempted`. The adapter call is the next statement.
    const entry = enterProvider(this.db, { dispatchId: request.executionRequestId, path: 'legacy' });
    if (!entry.ok) throw entryError(entry);
    const handle = await this.legacyCall(entry.attempt.attempt_id, () => adapter.start(request.runSpec));
    legacy.started = { adapter, handle, attemptId: entry.attempt.attempt_id, dispatch: true };
    if (this.tasks.get(taskId)?.state === 'CANCELLED') await adapter.cancel(handle);
    this.db.prepare(`INSERT INTO runs(id,task_id,assistant_id,provider_session_ref,state,started_at,dispatch_id,model_requested)
      VALUES(?,?,?,?,'ACTIVE',?,?,?)`).run(handle.runId, taskId, request.assistantId, handle.providerSessionRef ?? null, new Date().toISOString(), request.executionRequestId, request.model?.id ?? null);
    new AttemptStore(this.db).bindSession(entry.attempt.attempt_id, handle.runId, true);
    if (handle.providerSessionRef) runSessionRefStored(this.db, handle.runId);
    if (this.tasks.get(taskId)?.state === 'ROUTING') this.tasks.transition(taskId, 'RUNNING');
    const run: ActiveRun = { runId: handle.runId, taskId, assistantId: request.assistantId, adapter, handle,
      timeout: this.legacyRunTimer(taskId, adapter, handle, request.runSpec.env?.maxRuntimeMs ?? this.maxRuntimeMs, request.policy.timeout.approvalWaitMs) };
    this.closeHandoffRecord(taskId, handle.runId, trigger, options.continuation);
    this.active.set(handle.runId, run);
    legacy.started = undefined; // `consume` owns the provider from here
    void this.consume(run);
    this.recordEstimate(handle.runId, taskId, request.assistantId);
    return { runId: handle.runId };
  }

  /**
   * #268 review finding 5: a legacy provider call. One that rejected returned no stream, so its
   * attempt's stream is closed (and it meets its proof test: a dispatch's stays with the
   * dispatch's ambiguity). One that resolved has its stream closed by `settleRun` or the abandon drain.
   * The call is made here, so an adapter that throws synchronously is a rejected call too (#272 review).
   */
  private async legacyCall(attemptId: string, call: () => Promise<RunHandle>): Promise<RunHandle> {
    try {
      return await call();
    } catch (error) {
      try { providerStreamClosed(this.db, attemptId); } catch { /* the start's own error is the one to report */ }
      throw error;
    }
  }

  /**
   * Closes the open `handoffs` record this start continues: the one with its trigger and, for a
   * checkpoint continuation, its anchor. A record a refused continuation left open (or one of
   * another continuation) is never filled with this run's id (#209 M5).
   */
  /**
   * qcq-02: record-only. Runs after the start committed its run row; whatever happens here, the
   * start's result is already decided, so a defect is swallowed instead of surfacing.
   */
  private recordEstimate(runId: string, taskId: string, assistantId: string): void {
    try { this.estimateSnapshots?.recordAtStart(runId, taskId, assistantId); } catch { /* advisory record only */ }
  }

  private closeHandoffRecord(taskId: string, runId: string, trigger: string, continuation: Continuation | undefined): void {
    const checkpointId = continuation?.kind === "checkpoint" ? continuation.checkpointId : undefined;
    this.db.prepare(`UPDATE handoffs SET to_run_id = ? WHERE task_id = ? AND trigger = ? AND to_run_id IS NULL${checkpointId ? " AND checkpoint_id = ?" : ""}`)
      .run(runId, taskId, trigger, ...(checkpointId ? [checkpointId] : []));
  }

  private renderHandoffFor(taskId: string, options: StartOptions): string {
    const checkpoint = options.continuation?.kind === "checkpoint"
      ? this.checkpoints.latest(taskId, options.continuation.checkpointId) : undefined;
    if (!checkpoint) throw new Error("Continuation checkpoint does not belong to this task");
    return renderHandoffPrompt(checkpoint.envelope, {
      reason: options.reason ?? openFix(this.db, taskId)?.reason ?? "The previous assistant could not continue.",
      fromAssistantId: options.fromAssistantId,
      gitRef: checkpoint?.gitRef,
      diffStat: checkpoint?.diffStat,
      activitySummary: checkpoint?.activitySummary,
      personMessages: messagesToCarry(this.db, taskId, options.dispatchId),
    }, DEFAULT_REDACTION_RULES);
  }

  /** A prior session on the SAME assistant that this adapter can resume. */
  private resumableRef(taskId: string, assistantId: string): ProviderSessionRef | undefined {
    if (this.registry.manifest(assistantId)?.core.canResume !== true) return undefined;
    const row = this.db
      .prepare(
        "SELECT provider_session_ref FROM runs WHERE task_id = ? AND assistant_id = ? AND provider_session_ref IS NOT NULL ORDER BY started_at DESC LIMIT 1",
      )
      .get(taskId, assistantId) as { provider_session_ref: string } | undefined;
    return row?.provider_session_ref as ProviderSessionRef | undefined;
  }

  private async consume(run: ActiveRun): Promise<void> {
    const insertEvent = this.db.prepare(
      "INSERT INTO events (run_id, seq, ts, type, phase, summary, payload, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    let seq = 0;
    let endedOk: boolean | undefined;
    let awaitingApproval = false;
    // #272 review: only the stream's own end or failure closes it. A failure while recording an
    // event leaves the provider's stream open: it is cancelled and drained before the attempt's
    // stream is reported closed (`drainUnconsumed`). An `events()` that throws before it hands out
    // an iterator (an adapter whose run already finished) hands out no stream: nothing is open.
    let iter: AsyncIterator<NormalizedEvent> | undefined;
    let streamEnded = false;
    try {
      try { iter = run.adapter.events(run.handle)[Symbol.asyncIterator](); } catch (err) { streamEnded = true; throw err; }
      for (;;) {
        let step: IteratorResult<NormalizedEvent>;
        try { step = await iter.next(); } catch (err) { streamEnded = true; throw err; }
        if (step.done) { streamEnded = true; break; }
        const event = step.value;
        const safeEvent = redactEvent(event, DEFAULT_REDACTION_RULES);
        seq += 1;
        insertEvent.run(
          run.runId,
          seq,
          event.ts,
          event.type,
          event.phase ?? null,
          safeEvent.summary,
          safeEvent.payload ? JSON.stringify(safeEvent.payload) : null,
          safeEvent.raw !== undefined ? JSON.stringify(safeEvent.raw) : null,
        );
        await this.applyEvent(run, safeEvent);
        this.bus.publish(run.taskId, { kind: "event", event: { ...safeEvent, seq } });
        // Task stage v1: a legacy run asking for approval, or moving on once answered, changes
        // the stage (needs-you/awaiting-approval) with no task-state change to announce it.
        if (event.type === "approval.requested" || awaitingApproval) {
          awaitingApproval = event.type === "approval.requested";
          this.publishStageIfChanged(run);
          // A4: the run clock stops while the run waits on its answer, and starts again when it moves on.
          if (awaitingApproval) run.timeout.pause();
          else run.timeout.resume();
        }
        if (quotaOf(safeEvent)) this.scheduler?.quotaObserved();
        if (event.type === "error") run.sawError = true;
        if (event.type === "run.ended") {
          endedOk = (event.payload as { ok?: boolean } | undefined)?.ok !== false;
        }
      }
    } catch (err) {
      endedOk = false;
      run.sawError = true;
      seq += 1;
      try {
        insertEvent.run(
          run.runId,
          seq,
          new Date().toISOString(),
          "error",
          null,
          redactText(err instanceof Error ? err.message : String(err), DEFAULT_REDACTION_RULES),
          null,
          null,
        );
      } catch { /* the run still settles below */ }
    } finally {
      run.timeout.clear();
      this.active.delete(run.runId);
      const ok = endedOk ?? false;
      if (!streamEnded && iter) this.drainUnconsumed(run, iter);
      const settling = this.settleRun(run, ok, streamEnded).catch(() => {
        // Settling is best-effort: a shutting-down process must not raise here.
      }).finally(() => { if (this.settling.get(run.taskId) === settling) this.settling.delete(run.taskId); });
      this.settling.set(run.taskId, settling);
    }
  }

  /**
   * #272 review: the consumer stopped with the provider's stream still open. Cancel the provider,
   * read its stream to the end (discarding it), and only then report the attempt's stream closed.
   * Unbounded on purpose: a stream that never ends leaves the attempt `ambiguous` past its deadline.
   */
  private drainUnconsumed(run: ActiveRun, iter: AsyncIterator<NormalizedEvent>): void {
    const attemptId = new AttemptStore(this.db).forSession(run.runId)?.attempt_id;
    void (async () => {
      try { await run.adapter.cancel(run.handle); } catch { /* still drained below */ }
      try { for (;;) { if ((await iter.next()).done) break; } } catch { /* a failed stream is closed */ }
      if (attemptId) { try { providerStreamClosed(this.db, attemptId); } catch { /* the sweep re-reads it */ } }
    })();
  }

  /** Envelope derivation from the event stream (review §3.6: agent reports enrich, events carry). */
  private async applyEvent(run: ActiveRun, event: NormalizedEvent): Promise<void> {
    const envelope = this.tasks.envelope(run.taskId);
    // Envelope-shaping cases (phase / file.changed / test.result / message) —
    // shared with the flag-ON single-mode path (PLAN.md 8b).
    const changed = run.loser ? false : deriveEnvelopeUpdate(envelope, event);

    // Run / adapter / DB side effects stay here for the legacy path.
    switch (event.type) {
      case "run.started": {
        const payload = event.payload as { providerSessionRef?: string; model?: string; version?: unknown } | undefined;
        if (payload?.providerSessionRef) {
          this.db.prepare("UPDATE runs SET provider_session_ref = ? WHERE id = ?").run(payload.providerSessionRef, run.runId);
          runSessionRefStored(this.db, run.runId);
        }
        // Resolved identity is provider evidence only: no model in the payload
        // stays unknown (NULL), it is never inferred from the request (I-M5).
        if (payload?.model) {
          this.db.prepare("UPDATE runs SET model_resolved = ?, model_resolved_source = 'run.started' WHERE id = ? AND model_resolved IS NULL")
            .run(payload.model, run.runId);
        }
        // The CLI build that served the run (K13 A2), same write-once evidence rule as the
        // Harness path (SessionStore.recordHarnessCliVersion): a blank or non-string version
        // leaves the column NULL rather than holding a guess.
        if (typeof payload?.version === "string" && payload.version.trim() !== "") {
          this.db.prepare("UPDATE runs SET harness_cli_version = ? WHERE id = ? AND harness_cli_version IS NULL")
            .run(payload.version.trim(), run.runId);
        }
        break;
      }
      case "usage.updated": {
        this.db.prepare("UPDATE runs SET usage = ? WHERE id = ?").run(JSON.stringify(event.payload ?? {}), run.runId);
        snapshotQuota(this.db, run.assistantId, event);
        if (!run.loser) await this.checkSoftThreshold(run, event);
        break;
      }
      case "limit.approaching": {
        snapshotQuota(this.db, run.assistantId, event);
        if (!run.loser) await this.checkSoftThreshold(run, event, true);
        break;
      }
      case "limit.hit": {
        snapshotQuota(this.db, run.assistantId, event);
        run.limit = { reason: event.summary, resetsAt: firstResetsAt(event) };
        break;
      }
      default:
        break;
    }
    if (changed) this.tasks.saveEnvelope(envelope);
  }

  /**
   * Eager checkpoint once quota crosses the soft threshold, so a hard limit
   * never catches the task with nothing saved (arch §8).
   */
  private async checkSoftThreshold(
    run: ActiveRun,
    event: NormalizedEvent,
    force = false,
  ): Promise<void> {
    if (run.softCheckpointed) return;
    const quota = quotaOf(event);
    const worst = quota?.reduce((a, b) => (a.usedPercent >= b.usedPercent ? a : b));
    if (!force && (!worst || worst.usedPercent < this.config.failover.softThresholdPct)) return;
    run.softCheckpointed = true;
    await this.checkpoints.create(run.taskId, run.runId, "limit");
    this.notice(
      run.taskId,
      "warn",
      worst
        ? `${run.assistantId} is at ${worst.usedPercent}% of its ${worst.window} quota — checkpointed early.`
        : `${run.assistantId} reported an approaching limit — checkpointed early.`,
    );
  }


  /** Decides what happens after a run's stream drains: finish, or fail over. */
  private async settleRun(run: ActiveRun, ok: boolean, streamEnded = true): Promise<void> {
    // qcq-04b (packet 2.13 item 4): the stream has drained, so a legacy run (never a unit) is released
    // here, in the transaction that writes its end, not at the task's terminal transition.
    const released = this.db.transaction(() => {
      this.db
        .prepare("UPDATE runs SET state = ?, ended_at = ? WHERE id = ?")
        .run(ok ? "ENDED_OK" : "ENDED_ERROR", new Date().toISOString(), run.runId);
      return new AttemptStore(this.db).streamClosed(run.runId, streamEnded);
    })();
    announceReleased(this.db, released);

    if (run.handingOff) return; // a handoff owns this task's next transition
    const row = this.tasks.get(run.taskId);
    if (!this.canSettle(run.taskId)) return;
    if (!row || row.state !== "RUNNING") return; // cancelled, or already settled

    if (row.mode !== "single") {
      await this.settleParallelRun(row.mode, run, ok);
      return;
    }

    const catalogDenied = !ok && hadCatalogDenial(this.db, run.runId);
    const limited = !catalogDenied && run.limit !== undefined;
    const shouldFailover =
      (limited && this.triggerEnabled("quota")) ||
      // Only a real provider error justifies rerouting; a user-denied approval
      // or a clean early stop is an intentional end, not a provider fault.
      (!ok && !limited && run.sawError === true && this.triggerEnabled("provider_unavailable"));

    if (shouldFailover && this.config.failover.auto) {
      const trigger = limited ? "quota" : "failure";
      const reasonText = limited
        ? (run.limit?.reason ?? `${run.assistantId} hit a usage limit`)
        : catalogDenied ? `${run.assistantId} rejected the requested model (model_not_in_accessible_catalog)` : `${run.assistantId} ended with an error`;
      await this.failoverTask(run.taskId, run.assistantId, trigger, reasonText, run.runId, run.limit?.resetsAt);
      return;
    }

    if (catalogDenied) {
      await this.checkpoints.create(run.taskId, run.runId, "handoff");
      const envelope = this.tasks.transition(run.taskId, "WAITING_INPUT", "provider_unavailable");
      this.publishState(run.taskId, envelope, run.assistantId);
      this.notice(run.taskId, "warn", `${run.assistantId} rejected the requested model (model_not_in_accessible_catalog); automatic failover is off.`);
      return;
    }

    if (limited) {
      // Failover disabled by policy: park the task rather than calling it failed.
      this.cooldowns.penalize(run.assistantId, "limit", run.limit!.reason, run.limit!.resetsAt);
      await this.checkpoints.create(run.taskId, run.runId, "limit");
      const envelope = this.tasks.transition(run.taskId, "WAITING_INPUT", "limit");
      this.publishState(run.taskId, envelope, run.assistantId);
      this.notice(run.taskId, "warn", `${run.assistantId} hit a limit; automatic failover is off.`);
      return;
    }

    if (ok) {
      const checkpoint = await this.checkpoints.create(run.taskId, run.runId, "completion").catch(() => null);
      const saved = checkpoint?.gitRef || await this.savedWithoutCheckpoint(row);
      if (this.tasks.get(row.id)?.state !== "RUNNING" || this.latestRunId(row.id) !== run.runId) return;
      if (!saved) {
        this.publishState(row.id, this.tasks.transition(row.id, "WAITING_INPUT", "verification_failed"), run.assistantId);
        this.notice(row.id, "warn", UNSAVED_WORK);
        return;
      }
    }
    this.publishState(row.id, this.tasks.transition(row.id, ok ? "COMPLETED" : "FAILED"), run.assistantId);
  }

  private async savedWithoutCheckpoint(row: TaskRow): Promise<boolean> {
    if (!row.repo_path || reviewRules(this.db, row.id)) return true;
    if (!row.worktree_path || !row.base_ref) return false;
    return worktreeSaved(row.worktree_path, row.base_ref, row.run_as === "agent" ? { confined: row.repo_path } : undefined);
  }

  private triggerEnabled(trigger: string): boolean {
    const triggers = this.config.failover.triggers;
    if (trigger === "quota") return triggers.includes("quota") || triggers.includes("rate_limit");
    return triggers.includes(trigger);
  }

  /**
   * checkpoint → cooldown the source → re-route among what's left →
   * resume the task on the next best assistant, or park it (arch §8).
   */
  private async failoverTask(
    taskId: string,
    assistantId: string,
    trigger: "quota" | "failure",
    reasonText: string,
    fromRunOrSessionId: string,
    resetsAt?: string,
  ): Promise<void> {
    const claimed = this.db.transaction(() => {
      if (!this.canSettle(taskId) || this.tasks.get(taskId)?.state !== "RUNNING") return false;
      // The session row can commit before Scheduler records its final phase.
      // Settlement proves that predecessor dispatch started; close that reservation
      // in this transaction before a quota wait can take ownership.
      this.db.prepare(`UPDATE dispatches SET phase = 'started', session_id = ?, updated_at = ?
        WHERE dispatch_id = (SELECT dispatch_id FROM runs WHERE id = ?) AND task_id = ? AND phase = 'start_attempted'`)
        .run(fromRunOrSessionId, new Date().toISOString(), fromRunOrSessionId, taskId);
      this.tasks.transition(taskId, "LIMIT_PAUSED");
      return true;
    })();
    if (!claimed) return;
    this.publishState(taskId, this.tasks.envelope(taskId), assistantId);
    // C2b-2: the failover belongs to the request the failed run entered under, however long that run took.
    const ticket = this.scheduler?.ticketOf(fromRunOrSessionId);

    const settled = this.harnessBridge?.result(fromRunOrSessionId);
    const anchor = settled?.checkpoint.checkpointId
      ? this.checkpoints.latest(taskId, settled.checkpoint.checkpointId) : undefined;
    const checkpoint = anchor ?? await this.checkpoints.create(taskId, fromRunOrSessionId, 'handoff');
    if (!this.canSettle(taskId) || this.tasks.get(taskId)?.state !== "LIMIT_PAUSED") return;
    const wait = this.scheduler?.condition(taskId);
    const attempt = wait?.state === 'consumed' ? wait.autoWakes + 1 : 0;
    // Account denials are task-local exclusions, not evidence of a provider outage or quota reset.
    if (!hadCatalogDenial(this.db, fromRunOrSessionId)) {
      this.cooldowns.penalize(assistantId, trigger === "quota" ? "limit" : "failure", reasonText, resetsAt, attempt);
    }

    // An unattended autopilot task can only run on an agent-user-capable assistant, and a quota
    // yield must not fail over (the source is excluded and nothing else can launch): it waits for
    // the source's own cooldown and relaunches from the checkpoint inside the window.
    if (trigger === "quota" && this.unattended(taskId)) {
      const until = this.cooldowns.list().find((c) => c.assistantId === assistantId)?.until ?? this.quotaPlan(taskId).notBefore;
      if (until && this.scheduler?.parkSameAssistant(taskId, checkpoint.id, until, `${reasonText}; resuming on ${assistantId} after its cooldown`)) {
        this.notice(taskId, "warn", `${reasonText}. Waiting for ${assistantId}'s cooldown (until ${until}), then resuming from the checkpoint.`);
        return;
      }
    }

    // K4b, before any routing: a task that still owes the pool a slot re-enters
    // the scheduler here, and routing is re-decided AT THE GRANT. A decision made
    // now would belong to a successor that does not exist yet, and the dispatch
    // that eventually gets the slot routes again — leaving two routing decisions
    // (and two K13 shadow recommendations) for one continuation. Confined to
    // resource-bearing tasks: every other failover keeps the order it had.
    if (this.scheduler?.continuesThroughWait(taskId)) {
      // Quota first, exactly as the no-candidate branch below would: every
      // candidate blocked is not a pool problem, and the quota park carries the
      // requirement forward rather than parking a task on a pool queue it would
      // only refuse. This is the same K2 park, reached without a routing decision.
      if (this.quotaPlan(taskId).quotaBlocked && this.scheduler.parkQuota(taskId, checkpoint.id)) return;
      if (await this.deferResourceContinuation(taskId, { trigger, reason: reasonText, from: assistantId as AssistantId, checkpointId: checkpoint.id, ticket })) return;
    }
    // Its admission generation is over: nobody is started, and only a quota wait (demand, not a start) may still be written.
    const holdBlocked = (): void => {
      if (this.quotaPlan(taskId).quotaBlocked && this.scheduler?.parkQuota(taskId, checkpoint.id)) return;
      this.publishState(taskId, this.tasks.transition(taskId, "WAITING_INPUT", "harness_error"));
      this.notice(taskId, "warn", `${reasonText}. Not handed to another assistant: ${ADMISSION_BLOCKED}. Work is checkpointed and waiting for an operator.`);
    };
    if (this.scheduler?.blocked(ticket)) { holdBlocked(); return; }

    const { explanation, routingDecisionId } = this.routeTask(taskId, "failover", { exclude: assistantId });

    if (!explanation.chosen) {
      const budgetBlocked = explanation.candidates.some(candidate => candidate.cost?.budgetRefusal);
      const quotaMayHelp = explanation.candidates.some(candidate => candidate.filterFailures.length > 0 &&
        candidate.filterFailures.every(failure => /^(quota |cooldown:)/.test(failure)));
      if ((!budgetBlocked || quotaMayHelp) && this.scheduler?.parkQuota(taskId, checkpoint.id)) return;
      const pause = budgetBlocked ? "budget_exhausted" : this.quotaPlan(taskId).interventionRequired ? "intervention_required" : "no_candidate";
      const envelope = this.tasks.transition(taskId, "WAITING_INPUT", pause);
      this.publishState(taskId, envelope);
      this.notice(
        taskId,
        "warn",
        `${reasonText}. No other assistant is eligible right now — work is checkpointed and waiting. ${describeWaits(explanation)}`,
      );
      return;
    }

    const target = explanation.chosen;
    // M2 S6: a failover is a changed assistant, so it gets a new revision with the task's remainder.
    const recomposed = await this.recompose(taskId, target, "failover", routingDecisionId);
    if (!this.canSettle(taskId) || this.tasks.get(taskId)?.state !== "LIMIT_PAUSED") return;
    if (recomposed?.kind === "blocked") {
      const envelope = this.tasks.transition(taskId, "WAITING_INPUT", recomposed.pauseKind);
      this.publishState(taskId, envelope);
      this.notice(taskId, "warn", `${reasonText}. Failover to ${target} was not started: ${recomposed.reason}. Work is checkpointed and waiting for an operator.`);
      return;
    }
    try {
      this.admittedStart(taskId, ticket, () => { this.tasks.transition(taskId, "HANDING_OFF"); });
    } catch (err) {
      if (!(err instanceof AdmissionBlocked)) throw err;
      holdBlocked();
      return;
    }
    this.publishState(taskId, this.tasks.envelope(taskId), target);
    this.notice(
      taskId,
      "warn",
      `${reasonText} — handing off to ${target}, continuing from the checkpoint.`,
    );

    const at = new Date().toISOString();
    const pending = this.db.prepare("UPDATE handoffs SET trigger = ?, at = ? WHERE task_id = ? AND checkpoint_id = ? AND trigger = 'harness' AND to_run_id IS NULL")
      .run(trigger, at, taskId, checkpoint.id);
    if (!pending.changes) this.db.prepare('INSERT INTO handoffs(id,task_id,from_run_id,checkpoint_id,trigger,at) VALUES(?,?,?,?,?,?)')
      .run(newHandoffId(), taskId, fromRunOrSessionId, checkpoint.id, trigger, at);

    try {
      const { runId } = await this.startTask(taskId, target, {
        trigger: "handoff",
        continuation: { kind: "checkpoint", checkpointId: checkpoint.id },
        reason: reasonText,
        fromAssistantId: assistantId,
        routingDecisionRef: String(routingDecisionId),
        ...(recomposed?.kind === "compose" ? { composition: recomposed.composition } : {}),
      });
      this.db
        .prepare("UPDATE handoffs SET to_run_id = ? WHERE task_id = ? AND checkpoint_id = ? AND to_run_id IS NULL")
        .run(runId, taskId, checkpoint.id);
    } catch (err) {
      if (err instanceof EntryQuotaBlocked && this.scheduler) {
        this.scheduler.parkEntryRefused(taskId, "quota_exhausted");
        return;
      }
      const envelope = this.tasks.transition(taskId, "WAITING_INPUT", "harness_error");
      this.publishState(taskId, envelope);
      this.notice(taskId, "warn", `Handoff to ${target} failed to start: ${message(err)}`);
    }
  }

  /** A session has a terminal result: settle its usage against its revision (M2 S6), project its assets (M6) and extract its memory proposals (O6 S5). */
  private sessionSettled(sessionId: string): void {
    this.dispatchComposer?.settled(sessionId);
    this.assetTelemetry?.project(sessionId);
    this.memoryProposals?.propose(sessionId);
  }

  /**
   * Settle a task from a terminal Harness `ExecutionResult` (or `null` when the
   * runner promise rejected with no persisted result). Mirrors `settleRun` +
   * the runner's `observe()` normalizations (PLAN.md 8c.4).
   */
  private async settleFromResult(
    taskId: string,
    assistantId: string,
    sessionId: string,
    result: ExecutionResult | null,
  ): Promise<void> {
    try {
      await this.settleSession(taskId, assistantId, sessionId, result);
    } finally {
      // P0-2 (§C.2.1): whatever settled the task, the session's runtime row is written and a
      // `running` attempt follows its task. A no-op for every task that is not the autopilot's.
      try { this.autopilot?.afterSettle(taskId); } catch (err) { this.notice(taskId, "warn", `autopilot settlement failed: ${message(err)}`); }
    }
  }

  private async settleSession(
    taskId: string,
    assistantId: string,
    sessionId: string,
    result: ExecutionResult | null,
  ): Promise<void> {
    // M2 S6: whatever settles the task, the run's usage is settled against its revision's caps.
    if (result) this.sessionSettled(sessionId);
    if (this.harnessBridge!.consumePlaneOwnsTerminal(sessionId)) return; // cancel / manual handoff owns it
    const row = this.tasks.get(taskId);
    if (!this.canSettle(taskId)) return;
    if (!row || isTerminal(row.state)) return; // cancelled, or already settled
    if (sessionId !== this.harnessBridge!.latestSessionId(taskId)) return; // stale / superseded

    const tx = (to: TaskState, note?: string, pauseKind?: PauseKind): void => {
      try {
        const envelope = this.tasks.transition(taskId, to, pauseKind);
        this.publishState(taskId, envelope, assistantId);
      } catch {
        // legacy pattern: settling is best-effort, never raises here
      }
      if (note) this.notice(taskId, "warn", note);
    };

    if (result === null) {
      tx("WAITING_INPUT", `execution harness error on session ${sessionId} — recovery required`, "harness_error");
      return;
    }

    if (this.autopilot && this.scheduler) {
      // P0-2 (§C.2.3): the runner refused this session at the final check. No provider process
      // existed; the task parks by the refusal's reason exactly as an early refusal does.
      const refusal = this.autopilot.takeFinalRefusal(sessionId);
      if (refusal) { this.autopilotPark(taskId, refusal, "refused at the final launch check"); return; }
      // §C.2.5: the window closed on a running session. The attempt is suspended, not failed.
      if (this.autopilot.cutByWindow(taskId, sessionId, result)) { this.autopilotPark(taskId, "window_closed", "session cut at the window deadline"); return; }
    }

    // 2c: the provider-entry commit refused this session's attempt for a reason the plane parks by
    // (a changed account re-routes, an expired launch holds). No provider ran.
    const entryRefusal = this.entryRefusalOf(sessionId);
    if (entryRefusal) {
      try { this.scheduler?.parkEntryRefused(taskId, entryRefusal.reason, entryRefusal.confirmed); }
      catch (err) {
        this.notice(taskId, "warn", `entry refusal park (${entryRefusal.reason}) failed: ${message(err)}`);
        if (this.tasks.get(taskId)?.state === "RUNNING") this.tasks.transition(taskId, "WAITING_INPUT", "harness_error");
      }
      this.publishState(taskId, this.tasks.envelope(taskId));
      return;
    }

    const detailReason = (result.yield?.detail as { reason?: string } | undefined)?.reason;

    switch (result.outcome) {
      case "completed": {
        if (result.verification && !result.verification.passed) {
          // An unattended agent task has nobody to answer a verification pause.
          if (row.run_as === "agent") {
            tx("FAILED", verificationNotice(result.verification.checks));
          } else if (!await this.moveUpFromClear(taskId, sessionId, result)) {
            tx("WAITING_INPUT", verificationNotice(result.verification.checks), "verification_failed");
          }
          return;
        }
        if (!result.checkpoint.committed && row.repo_path) {
          const saved = await this.savedWithoutCheckpoint(row);
          // A cancel or handoff during Git inspection still owns the task.
          if (this.tasks.get(taskId)?.state !== row.state || sessionId !== this.harnessBridge!.latestSessionId(taskId)) return;
          if (!saved) {
            if (row.run_as === "agent") tx("FAILED", UNSAVED_WORK);
            else tx("WAITING_INPUT", UNSAVED_WORK, "verification_failed");
            return;
          }
        }
        tx("COMPLETED");
        return;
      }
      case "yielded": {
        const kind = result.yield?.kind;
        if (kind === "limit") {
          const reasonText = detailReason ?? `${assistantId} hit a usage limit`;
          const resetsAt = (result.yield?.detail as { quota?: { resetsAt?: string }[] })?.quota?.find(q => q.resetsAt)?.resetsAt;
          if (this.triggerEnabled("quota") && this.config.failover.auto) {
            await this.failoverTask(taskId, assistantId, "quota", reasonText, sessionId, resetsAt);
          } else {
            this.cooldowns.penalize(assistantId, "limit", reasonText, resetsAt);
            tx("WAITING_INPUT", `${assistantId} hit a limit; automatic failover is off.`, "limit");
          }
        } else if (kind === "reroute") {
          const reasonText = hadCatalogDenial(this.db, sessionId)
            ? `${assistantId} rejected the requested model (model_not_in_accessible_catalog)`
            : detailReason ?? `${assistantId} reported the route is unsuitable`;
          if (this.triggerEnabled("provider_unavailable") && this.config.failover.auto) {
            await this.failoverTask(taskId, assistantId, "failure", reasonText, sessionId);
          } else {
            tx("WAITING_INPUT", `${reasonText}; automatic failover is off.`, "provider_unavailable");
          }
        } else if (kind === "context") {
          await this.continueFromContextYield(taskId, assistantId, result, tx, this.scheduler?.ticketOf(sessionId));
        } else {
          // handoff yield — no automatic Harness-side target (§8)
          tx("WAITING_INPUT", `${assistantId} requested a handoff — waiting for your call.`, "handoff_requested");
        }
        return;
      }
      case "failed":
      case "timed_out": {
        const f = result.failure;
        if (
          f?.kind === "provider_fault" &&
          f.retryable &&
          this.triggerEnabled("provider_unavailable") &&
          this.config.failover.auto
        ) {
          await this.failoverTask(
            taskId,
            assistantId,
            "failure",
            f.message || `${assistantId} ended with an error`,
            sessionId,
          );
        } else {
          tx("FAILED");
        }
        return;
      }
      case "cancelled": {
        if (!isTerminal(this.tasks.get(taskId)?.state ?? "")) tx("CANCELLED");
        return;
      }
    }
  }

  /**
   * A clear task's first try on the lighter model was refused by the plane's own checks: the next one starts by
   * itself, once, in a new session on the model that takes over. It goes through the scheduler's ordinary dispatch,
   * so routing, admission, accounts and a cancel apply as for any start. Without a scheduler to take it, false:
   * the task waits for a person, as with the rule off.
   */
  private async moveUpFromClear(taskId: string, sessionId: string, result: ExecutionResult): Promise<boolean> {
    if (!this.scheduler) return false;
    const failed = clearMoveUp(this.db, this.config, taskId, JSON.parse(this.tasks.get(taskId)!.intent_json) as TaskIntent);
    if (failed?.runId !== sessionId) return false;
    const ticket = this.scheduler.ticketOf(sessionId);
    const checkpointId = result.checkpoint.checkpointId ?? (await this.checkpoints.create(taskId, sessionId, "handoff")).id;
    if (this.tasks.get(taskId)?.state !== "RUNNING") return true; // a cancel won while the checkpoint was written
    if (!this.scheduler.parkClearMoveUp(taskId, checkpointId, `${failed.basis ? "" : "Clear task: "}${failed.basis ? "T" : "t"}he checks failed on ${failed.model}, so a stronger model takes over`)) return false;
    this.notice(taskId, "info", `The checks failed on ${failed.model} (${failed.checks.map((c) => c.name).join(", ")}). A stronger model takes over in a new session.`);
    // An event, not a person's run-now: the wait keeps its place behind others, and ends with the rule.
    await this.scheduler.wake(taskId, this.scheduler.condition(taskId)!.generation, "event", ticket).catch(() => undefined);
    return true;
  }

  /** What the new session reads as the reason it starts: which model tried, and what failed. Undefined for any other start. */
  private clearMoveUpReason(taskId: string, routingDecisionRef?: string): string | undefined {
    const row = this.db.prepare("SELECT json_extract(explanation, '$.taskClear.choice.step') AS step FROM routing_decisions WHERE id = ? AND task_id = ?")
      .get(Number(routingDecisionRef), taskId) as { step: string | null } | undefined;
    const failed = row?.step === "after-failed-checks" ? failedFirstTry(this.db, taskId) : undefined;
    return failed && [`The first try ran on ${failed.model}, and the project's checks failed on its work:`,
      ...failed.checks.map((c) => `- ${c.name}: ${c.summary.trim().slice(0, 1_000)}`),
      "Its changes are in this worktree. Find out why the checks fail, correct the work and finish the goal."].join("\n");
  }

  /** Only the most recent unentered direct attempt can authorize a retry. Never expose overrides to the client. */
  retryPlan(taskId: string): DirectPlan | undefined {
    const task = this.tasks.get(taskId);
    if (task?.state !== "WAITING_INPUT" || task.pause_kind !== "intervention_required" || task.mode !== "single") return;
    const last = this.db.prepare(`SELECT a.kind, a.exit_proof, a.reason, a.launch_plan_json, d.reason AS refusal
      FROM execution_attempts a LEFT JOIN dispatches d ON d.dispatch_id = a.dispatch_id
      WHERE a.task_id = ? ORDER BY a.rowid DESC LIMIT 1`).get(taskId) as
      { kind: string; exit_proof: string; reason: string; launch_plan_json: string | null; refusal: string | null } | undefined;
    if (last?.kind !== "direct" || last.exit_proof !== "never_entered" ||
        (last.reason !== "provider entry refused: quota_exhausted" && !["quota_exhausted", "composition_changed"].includes(last.refusal ?? ""))) return;
    const plan = directPlan(last.launch_plan_json);
    return plan?.confirm ? plan : undefined;
  }

  /** The reason this session's attempt was refused at provider entry, when it is one the plane parks by. */
  private entryRefusalOf(sessionId: string) {
    const a = new AttemptStore(this.db).forSession(sessionId);
    if (a?.state !== "dropped") return undefined;
    const reason = PARKED_ENTRY_REFUSALS.find((r) => a.reason === `provider entry refused: ${r}`);
    return reason && { reason, confirmed: !!directPlan(a.launch_plan_json)?.confirm };
  }

  /** A settled session's typed park. If the wait cannot be written, the task holds for an operator rather than staying RUNNING with nothing behind it. */
  private autopilotPark(taskId: string, reason: AutopilotRefusalReason, detail: string): void {
    try {
      this.scheduler!.autopilotParkSettled(taskId, reason, detail);
    } catch (err) {
      this.notice(taskId, "warn", `autopilot park (${reason}) failed: ${message(err)}`);
      if (this.tasks.get(taskId)?.state === "RUNNING") this.tasks.transition(taskId, "WAITING_INPUT", "harness_error");
    }
    this.publishState(taskId, this.tasks.envelope(taskId));
  }

  private canSettle(taskId: string): boolean {
    const state = this.tasks.get(taskId)?.state;
    const open = this.db.prepare(`SELECT 1 FROM dispatches d WHERE d.task_id = ? AND d.phase IN ('reserved','start_attempted')
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.dispatch_id = d.dispatch_id)`).get(taskId);
    if (state === "WAITING_RESOURCE" || open) {
      this.notice(taskId, "warn", "stale settlement ignored: scheduler owns task");
      return false;
    }
    return state === "RUNNING" || state === "LIMIT_PAUSED" || state === "ROUTING" || state === "HANDING_OFF" || state === "WAITING_INPUT";
  }

  /** Poll until the session is terminal (or gone). Returns false on timeout. */
  private async waitUntilSessionTerminal(sessionId: string, timeoutMs = 10_000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const state = this.harnessBridge?.sessionState(sessionId) as ExecutionSessionState | undefined;
      if (!state || isSessionTerminal(state)) return true;
      await new Promise((r) => setTimeout(r, 10));
    }
    return false;
  }

  /**
   * K11 — the Control Plane half of a context yield (kernel-services §4.3.3).
   *
   * The Harness has already settled the predecessor `YIELDED(context)` with its
   * `ExecutionResult` persisted, so there is no live owner. This decides whether
   * a successor may start at all and, when it may, parks the task on the normal
   * scheduler dispatch path — which owns routing (`routeTask(taskId,
   * "context-yield")`), materialization and every crash boundary. Nothing here
   * starts a provider session directly and nothing here penalizes the
   * predecessor: a healthy context yield is not a reliability failure.
   */
  private async continueFromContextYield(
    taskId: string,
    assistantId: string,
    result: ExecutionResult,
    tx: (to: TaskState, note?: string, pauseKind?: PauseKind) => void,
    ticket?: TaskTicket,
  ): Promise<void> {
    const detail = result.yield!.detail as ContextYieldRequest;
    const decision = decideContextContinuation(this.db, detail, result, this.contextPolicy);

    if (!decision.allowed) {
      tx(
        "WAITING_INPUT",
        `${assistantId} yielded on context pressure; no automatic continuation — ${decision.reason}.`,
        decision.block,
      );
      return;
    }

    // A cancellation committed while the yield was settling wins outright (CR-32
    // territory: human decisions are never bypassed). The scheduler re-checks
    // ownership and terminal state inside its own transaction too.
    if (isTerminal(this.tasks.get(taskId)?.state ?? "")) return;

    const parked = this.scheduler?.parkContextContinuation(
      taskId,
      decision.checkpointId!,
      `Context continuation ${decision.continuationNumber} of ${(this.contextPolicy ?? DEFAULT_CONTEXT_POLICY).maxContinuationsPerTask}: critical context pressure`,
    );
    if (!parked) {
      // No scheduler, or it refused (disabled, already owned, or the task moved
      // under us). The evidence was fine — say so, and leave the task in a state
      // an operator can defer once the scheduler can take it again (CR-32).
      tx(
        "WAITING_INPUT",
        `${assistantId} checkpointed at critical context pressure, but no scheduler could take the continuation.`,
        "no_candidate",
      );
      return;
    }
    this.notice(
      taskId,
      "info",
      `Context continuation ${decision.continuationNumber}: ${assistantId} checkpointed at critical context pressure; a clean session will continue from ${decision.checkpointId}.`,
    );
    // Under a hold the wake grants nothing and the continuation stays the wait it was just parked as.
    await (ticket === undefined ? this.scheduler!.runNow(taskId) : this.scheduler!.runNow(taskId, undefined, false, ticket)).catch(() => undefined);
  }

  /**
   * K4b: a continuation (manual handoff, automatic quota/failure failover) of a
   * task that still carries a pool requirement.
   *
   * Root cause this closes: `startTask` is a launch path, not an acquisition
   * path. A task that entered execution through a resource requirement and then
   * settled — to a pause, to a limit, to a cancelled handoff source — is still a
   * task that needs a slot, and the claim it was running on belonged to the
   * dispatch that has now ended. Rather than bolting a second reservation
   * protocol into the orchestrator, the continuation re-enters the only funnel
   * that can grant one:
   *
   *   release the predecessor's claim → WAITING_RESOURCE
   *     → wake(taskId, generation, actor) → capacity check
   *     → claim + dispatch reservation (one transaction) → route → start
   *
   * The wake's authority is the caller's, and it is the difference between the
   * two triggers: a manual handoff is an operator decision and may skip the
   * FIFO (never the capacity); an automatic failover is ordinary scheduler work
   * and takes its turn. Both are recorded as what they are.
   *
   * The checkpoint anchor, the requirement, its `resource_queued_at` seniority
   * and the caller's intent all survive the deferral; the routing decision is
   * deliberately left to the grant, where it is made from current evidence.
   *
   * Returns `undefined` when the task owes the pool nothing and the caller
   * should start normally. Call it only once the predecessor has settled — a
   * live execution owner makes the deferral throw rather than strand the task.
   */
  private async deferResourceContinuation(
    taskId: string,
    options: { trigger: 'manual' | 'quota' | 'failure'; reason: string; to?: AssistantId; from?: AssistantId; checkpointId?: string; records?: string[]; ticket?: TaskTicket; redirect?: number; onPark?: () => void },
  ): Promise<HandoffResult | RefusedContinuation | 'expired' | undefined> {
    // qcq-04d part 2: with account enforcement on the continuation goes through W, R and G even when the task owes
    // no pool, because its account is decided only once the successor is routed (`continuesThroughWait`).
    if (!this.scheduler || (options.redirect === undefined && !this.scheduler.continuesThroughWait(taskId))) return undefined;
    const from = options.from ?? (this.lastAssistant(taskId) as AssistantId | undefined);
    // The predecessor has settled by the time a continuation defers, so the run
    // this continues from is the last one recorded.
    const fromRunId = this.latestRunId(taskId) ?? null;
    const checkpointId = options.checkpointId ?? (await this.checkpoints.create(taskId, fromRunId, 'handoff')).id;
    const wake = await this.scheduler.deferForResource(taskId, {
      reason: (() => { const need = this.scheduler!.poolRequirement(taskId); return need ? `Continuation waiting for ${need.units} unit(s) of ${need.resource}` : "Continuation recorded; its account is decided at the grant"; })(),
      intent: { trigger: options.trigger, to: options.to, from, reason: options.reason },
      // Manual is an operator decision; quota/failure is the scheduler's own work.
      actor: options.trigger === 'manual' ? 'operator' : 'event',
      checkpointId,
      ticket: options.ticket,
      ...(options.redirect !== undefined ? { redirect: options.redirect } : {}),
      // The pending handoff record commits with the continuation intent that
      // justifies it, so a continuation that loses the race writes neither.
      onPark: () => {
        const id = newHandoffId();
        this.db
          .prepare('INSERT INTO handoffs (id, task_id, from_run_id, to_run_id, checkpoint_id, trigger, at) VALUES (?, ?, ?, NULL, ?, ?, ?)')
          .run(id, taskId, fromRunId, checkpointId, options.trigger, new Date().toISOString());
        options.records?.push(id);
        options.onPark?.();
      },
    });
    if (wake?.outcome === 'dispatched') {
      const run = this.db.prepare('SELECT id, assistant_id FROM runs WHERE dispatch_id = ?').get(wake.dispatchId) as { id: string; assistant_id: string } | undefined;
      if (run) return { runId: run.id, assistantId: run.assistant_id };
      // The grant reserved a dispatch that started nothing, and the scheduler has already settled
      // it. The latest wait alone cannot say why, so the dispatch row does: `aborted` is a
      // recomposition the grant blocked (`Scheduler.block`), `reparked` into a pause is routing
      // that ran out of retries. Neither is pool capacity, and neither leaves anything to wake.
      const row = this.tasks.get(taskId);
      if (row?.state === 'WAITING_INPUT') {
        const dispatch = this.scheduler.dispatch(wake.dispatchId);
        const pauseKind = (row.pause_kind ?? 'intervention_required') as PauseKind;
        return dispatch.phase === 'aborted'
          ? { refused: `the continuation was granted its slot but not started: ${dispatch.reason ?? 'composition blocked'}`, pauseKind }
          : { refused: `No eligible assistant for handoff: routing at the pool grant ran out of retries (${dispatch.reason ?? 'no candidate'}).`, pauseKind };
      }
    }
    // The pool can no longer grant the request: the wake expired it and parked the task for an operator.
    if (this.scheduler.condition(taskId)?.state === 'expired') return 'expired';
    // The wake may have re-parked the continuation on the account its successor's route resolved to.
    const waiting = this.scheduler.requirement(taskId);
    if (!waiting) {
      this.notice(taskId, 'info', `${options.reason} It is recorded and starts as soon as its predecessor has exited and its account can be granted.`);
      return { deferred: 'continuation', reason: 'waiting for the predecessor to exit or for the grant' };
    }
    this.notice(taskId, 'info', `${options.reason} It needs ${waiting.units} unit(s) of ${waiting.resource} first, and starts as soon as the pool can grant them.`);
    return { deferred: 'resource', resource: waiting.resource, units: waiting.units };
  }

  /**
   * Where a single run continues a compare/race task whose candidates have settled. With a
   * recorded pick (a run marked `winner`) it continues on the picked candidate's branch, in that
   * candidate's worktree. Without one it continues on the shared task branch `task/<id>`, which
   * the comparison created but never checked out: the worktree git has registered for it, or a
   * new one attached to the existing branch at `worktrees/<id>/_task` (`worktrees/<id>` already
   * holds the candidates' trees). No candidate branch is ever deleted or reset. Undefined for a
   * task that never ran candidates, which keeps creating its tree as before.
   */
  private async parallelContinuationWorktree(taskId: string, repoPath: string): Promise<TaskWorktree | undefined> {
    const row = this.tasks.get(taskId)!;
    const candidates = this.db
      .prepare("SELECT branch, outcome FROM runs WHERE task_id = ? AND branch IS NOT NULL AND branch != ? ORDER BY started_at DESC")
      .all(taskId, row.branch ?? "") as Array<{ branch: string; outcome: string | null }>;
    if (candidates.length === 0 || !row.branch || !row.base_ref) return undefined;
    const branch = candidates.find((c) => c.outcome === "winner")?.branch ?? row.branch;
    const path = await attachWorktree(repoPath, branch, join(this.config.dir, "worktrees", taskId, "_task"));
    return { path, branch, baseRef: row.base_ref };
  }

  /**
   * Starts a manual handoff's successor. A start that throws leaves a notice carrying the error;
   * `handoff` then parks the task (`intervention_required`), so it is never left in HANDING_OFF (or
   * ROUTING) with nothing running.
   */
  private async startHandoffSuccessor(taskId: string, assistantId: AssistantId, options: StartOptions): Promise<{ runId: string }> {
    try {
      return await this.startTask(taskId, assistantId, options);
    } catch (err) {
      if (!this.isActive(taskId)) this.notice(taskId, "warn", `Handoff to ${assistantId} did not start; task parked: ${message(err)}`);
      throw err;
    }
  }

  /**
   * Operator restart after a crash (phase 7 resume). Boot recovery parks a Harness task whose
   * session it offered for resume (`resume_offered`) in WAITING_INPUT `harness_error`, and no
   * runner is left to continue it. This ends that session through recovery's fenced cancel and
   * leaves the task's newest checkpoint bound to it, so a scheduler wait can continue the task
   * on the same assistant. The continuation provisions under its own session id (M3 S3).
   */
  async releaseResumeOffered(taskId: string): Promise<{ sessionId: string; checkpointId: string }> {
    const row = this.tasks.get(taskId);
    if (!row) throw new Error(`Unknown task ${taskId}`);
    this.assertNoMixedOwnership(taskId);
    if (row.state !== "WAITING_INPUT" || row.pause_kind !== "harness_error") {
      throw new Error(`Task ${taskId} is ${row.state}${row.pause_kind ? ` (${row.pause_kind})` : ""}; only a task parked by crash recovery can be restarted`);
    }
    const sid = this.harnessBridge?.liveSessionId(taskId);
    if (!sid || !this.harnessRecovery?.releaseResumeOffered) {
      throw new Error(`Task ${taskId} has no live Harness session offered for resume`);
    }
    await this.harnessRecovery.releaseResumeOffered(sid);
    // Released by recovery, not a runner, so no settle path sees it: CANCELLED, a neutral outcome.
    this.assetTelemetry?.project(sid);
    const latest = this.db
      .prepare("SELECT id, run_id FROM checkpoints WHERE task_id = ? ORDER BY at DESC, rowid DESC LIMIT 1")
      .get(taskId) as { id: string; run_id: string | null } | undefined;
    const checkpointId = latest?.run_id === sid ? latest.id : (await this.checkpoints.create(taskId, sid, "cancel")).id;
    this.notice(taskId, "info", `Session ${sid} was offered for resume after a crash; released for restart from checkpoint ${checkpointId}.`);
    return { sessionId: sid, checkpointId };
  }

  /** The live session of a task crash recovery parked with a resume offer, i.e. one `/restart` takes. */
  private resumeOfferedSession(taskId: string): string | undefined {
    const row = this.tasks.get(taskId);
    if (row?.state !== "WAITING_INPUT" || row.pause_kind !== "harness_error") return undefined;
    const sid = this.harnessBridge?.liveSessionId(taskId);
    return sid && this.harnessRecovery?.isResumeOffered?.(sid) ? sid : undefined;
  }

  /** Routing excludes a handoff's source; a crash-parked task continues on it through `/restart`. */
  private restartHint(taskId: string, source: string): string {
    return this.resumeOfferedSession(taskId)
      ? ` Task ${taskId} was parked by crash recovery; to continue on ${source}, use POST /api/tasks/${taskId}/restart.`
      : "";
  }

  /**
   * Manual handoff: drain the source, route, checkpoint, then move the task to another assistant.
   *
   * One handoff per task at a time: a second one would read the first's transitional state (a
   * successor whose start is still pending looks like a drained source) and park a live task.
   *
   * From the moment the handoff owns the task's next transition (its source is cancelled, it is
   * retrying a handoff park, or it has moved the task to HANDING_OFF/ROUTING) any throw parks the
   * task in WAITING_INPUT with a handoff park (`Scheduler.parkHandoff`) anchored to the source's
   * checkpoint, which a later `/handoff` or `/run-now` consumes. The legacy source's `handingOff`
   * flag is always cleared on the way out; a Harness source's `planeOwnsTerminal` mark is consumed
   * by its own settle, so a settle that arrives after the handoff gave up still publishes nothing.
   */
  async handoff(taskId: string, to?: AssistantId, ticket?: TaskTicket): Promise<HandoffResult> {
    const row = this.tasks.get(taskId);
    if (!row) throw new Error(`Unknown task ${taskId}`);
    if (this.retryPlan(taskId)) throw new Error("This start has saved choices. Try again on the original agent to keep its permissions.");
    if (this.handoffsInFlight.has(taskId)) throw new Error(`Task ${taskId} already has a pending manual continuation: another handoff is in progress`);
    this.assertNoMixedOwnership(taskId);
    const moveUpWait = this.moveUpWait(taskId);
    if ((row.state === "WAITING_RESOURCE" && !moveUpWait) || this.db.prepare("SELECT 1 FROM dispatches WHERE task_id = ? AND phase IN ('reserved','start_attempted')").get(taskId)) throw new Error("Scheduler owns task; use run-now");
    if (isTerminal(row.state)) {
      throw new Error(
        `Task ${taskId} is ${row.state}. A finished task cannot be handed off — create a follow-up task instead.`,
      );
    }
    // Refuse before anything is cancelled or written.
    const source = this.lastAssistant(taskId);
    if (to && to === source) {
      throw new Error(`Handoff to ${to} refused: ${to} is the source assistant, and a handoff excludes its source.${this.restartHint(taskId, to)}`);
    }

    // The wait stays as it is when nobody can take the task now. This only reads; the dispatch decides again.
    if (moveUpWait) {
      const { request, candidates } = routeInputs(this.routeDeps(taskId), taskId, "failover", { exclude: source, handedOff: true, override: to });
      const would = route(request, candidates);
      if (!would.chosen) throw new Error(`No eligible assistant for handoff. ${this.describeHandoffWaits(taskId, would, source)}`);
    }

    // A retry of a parked handoff continues from the checkpoint the park holds, so the successor
    // keeps the original source's provenance rather than a run-less checkpoint of its own. A
    // no_candidate pause with no tagged park (one parked before #207) is repaired the same way:
    // the retry owns the task's next transition, so a refusal re-pauses it with a park (M4).
    const park = this.scheduler?.handoffPark(taskId);
    const repair = !park && row.state === "WAITING_INPUT" && row.pause_kind === "no_candidate";
    const attempt: HandoffAttempt = {
      owns: park !== undefined || repair,
      records: [],
      ...(to ? { to } : {}),
      ...((park ?? moveUpWait)?.checkpointId ? { checkpoint: this.checkpoints.latest(taskId, (park ?? moveUpWait)!.checkpointId) } : {}),
    };
    const harness = this.harnessOwns(taskId);
    const current = harness ? undefined : this.soleRun(taskId);
    // Last look before the source is cancelled: a request whose admission generation is over leaves it running.
    if (this.scheduler?.blocked(ticket)) throw new AdmissionBlocked();
    this.handoffsInFlight.add(taskId);
    try {
      let fromAssistantId = this.lastAssistant(taskId);
      attempt.deadline = Date.now() + this.handoffDrainMs;
      if (harness) {
        await this.drainHarnessSource(taskId, attempt);
      } else if (current) {
        // Claim the task's next transition before cancelling, so the draining
        // run does not race us into a terminal state.
        current.handingOff = true;
        attempt.owns = true;
        attempt.sourceRunId = current.runId;
        fromAssistantId = current.assistantId;
        // One deadline bounds the cancel acknowledgment and the drain together (M1): an
        // acknowledgment that never settles must not hold the per-task handoff lock forever.
        await this.cancelWithin(current, attempt.deadline);
        await this.waitUntilInactive(taskId, Math.max(0, attempt.deadline - Date.now()));
      }
      attempt.from = fromAssistantId as AssistantId | undefined;
      // A retry with nothing left to drain and no anchor of its own (both handoff-checkpoint writes
      // failed, or an older park) continues from the drained source's last run, never from a
      // run-less checkpoint that loses its provenance (M2).
      if (attempt.owns && !attempt.sourceRunId && !attempt.checkpoint) attempt.sourceRunId = this.latestRunId(taskId);
      return await this.continueHandoff(taskId, to, fromAssistantId, attempt, park?.generation, ticket, moveUpWait?.generation);
    } catch (err) {
      if (err instanceof AdmissionBlocked) attempt.pause = "harness_error"; // an operator may defer it again, or repeat the handoff
      if (attempt.owns) await this.parkStoppedHandoff(taskId, attempt, err);
      throw err;
    } finally {
      this.handoffsInFlight.delete(taskId);
      if (current) current.handingOff = false;
    }
  }

  /**
   * The wait of a clear task's automatic next try, which stays on its own assistant. It is the one scheduler wait that
   * a person can hand to another assistant: run-now would route it to the same one again. Undefined for any other
   * wait, and once a person has already redirected it.
   */
  moveUpWait(taskId: string): WaitCondition | undefined {
    const row = this.tasks.get(taskId);
    const wait = row?.state === "WAITING_RESOURCE" ? this.scheduler?.condition(taskId) : undefined;
    return wait?.state === "active" && !wait.continuation && clearMoveUp(this.db, this.config, taskId, JSON.parse(row!.intent_json) as TaskIntent) ? wait : undefined;
  }

  /**
   * Durable-cancels a Harness-owned task's source session under `planeOwnsTerminal` (PLAN.md
   * 8c.3), so its detached `settleFromResult` does NOT transition the task. A session that already
   * ended while its task is still RUNNING has a settle yet to arrive; marking it makes the handoff
   * that settle's single owner rather than a second publisher.
   */
  private async drainHarnessSource(taskId: string, attempt: HandoffAttempt): Promise<void> {
    const sid = this.harnessBridge!.liveSessionId(taskId)
      ?? (this.tasks.get(taskId)?.state === "RUNNING" ? this.harnessBridge!.latestSessionId(taskId) : undefined);
    if (!sid) return;
    this.harnessBridge!.markPlaneOwnsTerminal(sid);
    try {
      this.harnessBridge!.requestCancel(sid);
    } catch (err) {
      // No cancel was requested, so the source still owns its settlement; a mark left set would
      // make that settle publish nothing and strand the task RUNNING.
      this.harnessBridge!.consumePlaneOwnsTerminal(sid);
      throw err;
    }
    attempt.owns = true;
    attempt.sourceRunId = sid;
    if (!(await this.waitUntilSessionTerminal(sid, Math.max(0, (attempt.deadline ?? Date.now() + this.handoffDrainMs) - Date.now())))) {
      // Drain stalled. planeOwnsTerminal stays SET, so the source session's eventual settlement
      // no-ops the task (never stranded in HANDING_OFF, Codex 8c review). The handoff therefore
      // parks it here, through the same handoff park as every other stop, anchored to the source
      // session: a retry or run-now keeps that session's provenance (M2).
      attempt.stranded = true;
      attempt.pause = "harness_error";
      this.notice(taskId, "warn", `Handoff aborted — session ${sid} did not settle in time; task parked.`);
      throw new Error(`harness session ${sid} did not settle for handoff`);
    }
  }

  /** The shared tail of both paths, once the source (if any) has settled. */
  private async continueHandoff(
    taskId: string, to: AssistantId | undefined, fromAssistantId: string | undefined,
    attempt: HandoffAttempt, parkGeneration: number | undefined, ticket: TaskTicket | undefined, redirect?: number,
  ): Promise<HandoffResult> {
    // The drained source's checkpoint is its continuation anchor even if routing (or the pool)
    // refuses, and a pool deferral parks on that same anchor. A run-less one is written only once
    // the handoff will happen: left behind, it would block `/wait`.
    if (attempt.sourceRunId) attempt.checkpoint = await this.checkpoints.create(taskId, attempt.sourceRunId, "handoff");

    // The source has settled, so its claim is the predecessor's to give back: a
    // task that still owes the pool a slot re-enters the wake funnel here and
    // acquires a NEW dispatch-backed claim, rather than a successor being
    // launched on capacity a routine sweep is entitled to take away.
    const deferred = await this.deferResourceContinuation(taskId, {
      trigger: 'manual', to, reason: 'A manual handoff was requested by the user.',
      from: fromAssistantId as AssistantId | undefined,
      records: attempt.records,
      ticket,
      ...(attempt.checkpoint ? { checkpointId: attempt.checkpoint.id } : {}),
      // From the commit that replaces the wait, the task's next transition is this handoff's; before it nothing changed.
      ...(redirect !== undefined ? { redirect, onPark: () => { attempt.owns = true; } } : {}),
    });
    if (deferred === 'expired') {
      // The scheduler expired the request and parked the task for intervention; that park stands,
      // and the continuation it refused leaves no open handoff record behind.
      attempt.owns = false;
      this.dropHandoffRecords(attempt);
      throw new Error(`Handoff not started: the pool can no longer grant this task's resource request; task ${taskId} needs an operator decision.`);
    }
    if (deferred && "refused" in deferred) {
      // The grant's own dispatch already paused the task; the park below anchors that pause (M3).
      attempt.pause = deferred.pauseKind;
      throw new Error(`Handoff not started: ${deferred.refused}`);
    }
    if (deferred) return deferred;

    if (this.scheduler?.blocked(ticket)) throw new AdmissionBlocked();
    // A settled compare/race continues as ONE run (see `parallelContinuationWorktree`), so it is a
    // single task from here: it routes and composes on the single path and settles as one run.
    if (this.tasks.get(taskId)!.mode !== "single") this.tasks.setMode(taskId, "single");
    // A manual handoff away from an assistant shouldn't immediately re-pick it.
    const { explanation, routingDecisionId } = this.routeTask(taskId, "failover", { exclude: fromAssistantId, handedOff: true, override: to });
    if (!explanation.chosen) {
      attempt.pause = "no_candidate";
      throw new Error(`No eligible assistant for handoff. ${this.describeHandoffWaits(taskId, explanation, fromAssistantId)}`);
    }
    // M2 S6: the handoff target is a changed assistant and gets a new revision with the remainder.
    const recomposed = await this.recompose(taskId, explanation.chosen, "failover", routingDecisionId);
    // A retry owns only the park generation it read; `/run-now` may have consumed it (and started
    // a successor) while this awaited. Then the task is no longer this handoff's to move.
    const assertOwnsPark = () => {
      if (parkGeneration === undefined || this.scheduler?.handoffPark(taskId)?.generation === parkGeneration) return;
      attempt.owns = false;
      throw new Error(`Handoff not started: task ${taskId} was continued by another request while this handoff was routing.`);
    };
    assertOwnsPark();
    if (recomposed?.kind === "blocked") {
      attempt.pause = recomposed.pauseKind;
      throw new Error(`Handoff to ${explanation.chosen} was not started: ${recomposed.reason}`);
    }
    const checkpoint = attempt.checkpoint ??= await this.checkpoints.create(taskId, null, "handoff");

    const record = newHandoffId();
    this.admittedStart(taskId, ticket, () => {
      assertOwnsPark();
      const state = this.tasks.get(taskId)!.state;
      if (state === "RUNNING" || state === "WAITING_INPUT" || state === "LIMIT_PAUSED") {
        if (state === "RUNNING") this.tasks.transition(taskId, "LIMIT_PAUSED");
        this.tasks.transition(taskId, "HANDING_OFF");
      } else if (state === "CREATED") {
        this.tasks.transition(taskId, "ROUTING");
      }
      if (parkGeneration !== undefined) this.scheduler?.retireHandoffPark(taskId, parkGeneration);
      this.db
        .prepare(
          "INSERT INTO handoffs (id, task_id, from_run_id, to_run_id, checkpoint_id, trigger, at) VALUES (?, ?, ?, NULL, ?, 'manual', ?)",
        )
        .run(record, taskId, checkpoint.runId ?? null, checkpoint.id, new Date().toISOString());
      attempt.records.push(record);
    });
    attempt.owns = true;

    this.notice(taskId, "info", `Manual handoff to ${explanation.chosen}.`);
    const { runId } = await this.startHandoffSuccessor(taskId, explanation.chosen, {
      trigger: "handoff",
      continuation: { kind: "checkpoint", checkpointId: checkpoint.id },
      reason: "A manual handoff was requested by the user.",
      fromAssistantId,
      routingDecisionRef: String(routingDecisionId),
      ...(recomposed?.kind === "compose" ? { composition: recomposed.composition } : {}),
    });
    // Only this attempt's own record names the successor (M5).
    this.db.prepare("UPDATE handoffs SET to_run_id = ? WHERE id = ? AND to_run_id IS NULL").run(runId, record);
    return { runId, assistantId: explanation.chosen };
  }

  /**
   * Parks a task whose handoff stopped after owning its next transition. A legacy source whose
   * cancel threw may still be draining, so this waits for it first; from the `isActive` check to
   * the caller's `finally` nothing awaits, so a source still running keeps its own settle (the
   * cleared `handingOff` hands it back) and one that drained is parked here, never both.
   */
  private async parkStoppedHandoff(taskId: string, attempt: HandoffAttempt, err: unknown): Promise<void> {
    // Within the handoff's own deadline: a source that did not drain by then keeps its settlement.
    if (!attempt.stranded) {
      await this.waitUntilInactive(taskId, Math.max(0, (attempt.deadline ?? Date.now() + this.handoffDrainMs) - Date.now())).catch(() => undefined);
    }
    // A source drained before its checkpoint was taken (a cancel or deferral that threw) still
    // anchors the park; a checkpoint store that is itself failing leaves the park without one.
    if (attempt.sourceRunId && attempt.checkpoint?.runId !== attempt.sourceRunId) {
      attempt.checkpoint = await this.checkpoints.create(taskId, attempt.sourceRunId, "handoff").catch(() => attempt.checkpoint);
    }
    const row = this.tasks.get(taskId);
    if (!row || isTerminal(row.state) || row.state === "WAITING_RESOURCE" || (this.isActive(taskId) && !attempt.stranded)) return;
    const pauseKind = attempt.pause ?? "intervention_required";
    const moved = row.state !== "WAITING_INPUT" || row.pause_kind !== pauseKind;
    const envelope = this.db.transaction(() => {
      // A dispatch this handoff's own pool wake reserved goes back with the park, in one commit,
      // so nothing starts the successor after the operator was told 409. One a start was attempted
      // for (or a tick is driving) is the scheduler's to settle, and the task is left to it.
      if (this.scheduler?.rollbackRefusedDispatch(taskId, `handoff refused: ${message(err)}`) === false) return undefined;
      // A retry that stops for a different reason re-pauses through HANDING_OFF, the one legal way
      // from one WAITING_INPUT pause to another.
      if (row.state === "WAITING_INPUT" && moved) this.tasks.transition(taskId, "HANDING_OFF");
      const parked = moved ? this.tasks.transition(taskId, "WAITING_INPUT", pauseKind) : undefined;
      // The refused continuation never happened, so its open records go with it (M5); the park
      // keeps its intent, so a run-now excludes the same source and honours the same target (D2).
      this.dropHandoffRecords(attempt);
      this.scheduler?.parkHandoff(taskId, attempt.checkpoint?.id, `Handoff stopped: ${message(err)}`,
        { trigger: "manual", ...(attempt.from ? { from: attempt.from } : {}), ...(attempt.to ? { to: attempt.to } : {}), reason: "A manual handoff was requested by the user." });
      return parked;
    })();
    if (envelope) this.publishState(taskId, envelope);
  }

  /**
   * The transaction that moves a task on to its successor. With the admission gate it proves the ticket and
   * records it as the one the successor's provider entry will need, in place of the task's earlier start.
   */
  private admittedStart(taskId: string, ticket: TaskTicket | undefined, work: () => void): void {
    if (!this.scheduler) { this.db.transaction(work)(); return; }
    this.scheduler.admitted(ticket, () => { work(); this.scheduler!.admitStart(taskId, ticket); });
  }

  /** Deletes the still-open `handoffs` rows a refused attempt wrote (M5). */
  private dropHandoffRecords(attempt: HandoffAttempt): void {
    for (const id of attempt.records.splice(0)) this.db.prepare("DELETE FROM handoffs WHERE id = ? AND to_run_id IS NULL").run(id);
  }

  /**
   * Requests the legacy source's cancel and waits for its acknowledgment until `deadline`. A
   * rejected acknowledgment throws its own error; one that never settles throws at the deadline,
   * and its late outcome is ignored (M1).
   */
  private async cancelWithin(run: ActiveRun, deadline: number): Promise<void> {
    const ack = run.adapter.cancel(run.handle);
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<"expired">((resolve) => { timer = setTimeout(() => resolve("expired"), Math.max(0, deadline - Date.now())); });
    try {
      if ((await Promise.race([ack, expired])) === "expired") {
        ack.catch(() => undefined);
        throw new Error(`Handoff stopped: ${run.assistantId} did not acknowledge the cancel within ${this.handoffDrainMs}ms.`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** The task's most recent run or Harness session (both are `runs` rows). */
  private latestRunId(taskId: string): string | undefined {
    return (this.db.prepare("SELECT id FROM runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(taskId) as { id: string } | undefined)?.id;
  }

  /** `describeWaits`, with the excluded source reported as excluded rather than "disabled". */
  private describeHandoffWaits(taskId: string, explanation: { candidates: Array<{ assistantId: string; filterFailures: string[] }> }, source: string | undefined): string {
    const sourceEnabled = !!source && this.registry.list().some((a) => a.id === source && a.enabled === 1);
    return describeWaits({
      candidates: explanation.candidates.map((c) => c.assistantId === source && sourceEnabled
        ? { ...c, filterFailures: c.filterFailures.map((f) => f === "disabled in workspace config" ? "excluded as the handoff source" : f) }
        : c),
    }) + (source ? this.restartHint(taskId, source) : "");
  }

  /** Re-evaluate a queued automatic route. Repeated sweeps without an alternative write nothing. */
  quotaAlternative(taskId: string, origin: RouteOrigin, exhausted: string, from?: AssistantId) {
    const deps = this.routeDeps(taskId);
    const inputs = routeInputs(deps, taskId, origin, { exclude: exhausted });
    // A queued failover still excludes its source, even if that cooldown has since expired.
    if (from) inputs.candidates = inputs.candidates.filter(c => c.id !== from);
    const base = route(inputs.request, inputs.candidates);
    if (!base.chosen) return undefined;
    const explanation = explainRoute(deps, inputs, base, origin);
    return { assistantId: base.chosen, routingDecisionId: persistRoutingDecision(this.db, taskId, explanation) };
  }

  routeTask(taskId: string, origin: 'intake' | 'wake' | 'run-now' | 'failover' | 'context-yield', options: { exclude?: string; handedOff?: boolean; override?: AssistantId; heldOn?: string; dispatchId?: string } = {}) {
    return routeTask(this.routeDeps(taskId), taskId, origin, options);
  }

  private routeDeps(taskId: string) {
    return { db: this.db, config: this.config, tasks: this.tasks, registry: this.registry, cooldowns: this.cooldowns, now: this.now, approvalMode: this.approvalBaseline(taskId), ...(this.modelCatalog ? { catalog: this.modelCatalog } : {}) };
  }

  private lastAssistant(taskId: string): string | undefined {
    return (
      this.db
        .prepare("SELECT assistant_id FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1")
        .get(taskId) as { assistant_id: string } | undefined
    )?.assistant_id;
  }

  async createCheckpoint(taskId: string, reason: CheckpointReason = "manual") {
    this.assertNoMixedOwnership(taskId);
    const sessionId = this.harnessOwns(taskId)
      ? (this.harnessBridge!.latestSessionId(taskId) ?? null)
      : (this.soleRun(taskId)?.runId ?? null);
    return this.checkpoints.create(taskId, sessionId, reason);
  }

  /**
   * Approvals carry a request id that is unique across a task's runs, so a
   * parallel comparison can have several assistants waiting at once.
   */
  /**
   * The workspace approval mode a launch starts from. An autopilot task that runs as the agent user has
   * nobody to answer a prompt, so it takes `autopilot.approvalMode` (default auto-approve; the aos-agent
   * sandbox is the boundary). `read-only` is never loosened, and no other task is affected.
   */
  private tightenedApproval(saved: ApprovalMode, taskId: string): ApprovalMode {
    if (this.unattended(taskId)) return saved === "read-only" ? saved : this.approvalBaseline(taskId);
    return stricterApproval(saved, this.approvalBaseline(taskId));
  }

  /** An autopilot task in the agent sandbox has no human to answer a prompt. */
  private unattended(taskId: string): boolean {
    return this.tasks.get(taskId)?.run_as === "agent" && !!this.autopilot?.owns(taskId);
  }

  /**
   * The mode a launch runs under. Normally the stricter of the composition and the baseline. For an unattended
   * autopilot task a composition's `prompt-on-escalation` would park the run on an approval nobody can answer
   * (G15: 30 minutes lost), so only `read-only` may tighten it.
   */
  private effectiveApproval(taskId: string, composed: ApprovalMode | undefined): ApprovalMode {
    const baseline = this.approvalBaseline(taskId);
    if (!composed) return baseline;
    if (this.unattended(taskId)) return composed === "read-only" ? composed : baseline;
    return composed;
  }

  /** qcq-05: the approval mode a launch of this task would run under before any composition tightens it (recorded on a window bound). */
  approvalModeFor(taskId: string): ApprovalMode { return this.approvalBaseline(taskId); }

  private approvalBaseline(taskId: string): ApprovalMode {
    const workspace = this.config.policy.approvalMode;
    if (workspace === "read-only" || reviewRules(this.db, taskId)) return "read-only";
    const row = this.tasks.get(taskId);
    if (!row) return this.unattended(taskId) ? this.config.autopilot.approvalMode : workspace;
    const unattended = this.unattended(taskId);
    const baseline = unattended ? this.config.autopilot.approvalMode : workspace;
    const source = repairSource(this.db, taskId);
    if (!this.config.composer.enabled && !source) return baseline;
    const floor = approvalFloor(this.config, JSON.parse(row.intent_json) as TaskIntent, source?.task_kind ?? taskKindOf(row), baseline, source);
    return unattended && !source && floor !== "read-only" ? baseline : floor;
  }

  async respondApproval(taskId: string, requestId: string, approved: boolean, ticket?: TaskTicket, reply: ApprovalReply = {}): Promise<void> {
    this.assertNoMixedOwnership(taskId);
    if (reply.answers) this.checkAnswers(taskId, requestId, reply.answers);
    // Under an admission hold a denial is always delivered; a grant lets the provider do more, so it needs the
    // ticket of the request that gives it (itay, 2026-12-22).
    const granted = <T>(work: () => T): T => approved && this.scheduler ? this.scheduler.admitted(ticket, work) : work();
    if (this.harnessOwns(taskId)) {
      const live = this.liveHarnessSessions(taskId);
      if (live.length === 0) throw new Error(`No live harness session for task ${taskId}`);
      // A session offered for resume after a crash has no runner: an answer would be stored and
      // never delivered. Refuse before writing; the restart's new session asks again.
      const offered = live.find((sid) => this.harnessRecovery?.isResumeOffered?.(sid) &&
        this.db.prepare("SELECT 1 FROM approvals WHERE session_id = ? AND provider_request_id = ?").get(sid, requestId));
      if (offered) {
        throw new Error(`Approval ${requestId} cannot be delivered: session ${offered} was offered for resume after a crash and no runner is attached. ` +
          `Restart the task with POST /api/tasks/${taskId}/restart; the new session asks for approval again.`);
      }
      // ApprovalService.answer validates the (session, provider_request_id) row
      // exists and is answerable — loud on a mismatch. The runner's
      // AWAITING_APPROVAL poll delivers it via adapter.send. A composed
      // comparison has several live sessions; the request id names one of them.
      if (live.length === 1) return granted(() => this.harnessBridge!.answerApproval(live[0]!, requestId, approved, reply));
      for (const sid of live) {
        try {
          return granted(() => this.harnessBridge!.answerApproval(sid, requestId, approved, reply));
        } catch (err) {
          if (err instanceof AdmissionBlocked) throw err;
          // Not this candidate's pending approval; try the next one.
        }
      }
      throw new Error(`No session of task ${taskId} is waiting on approval ${requestId}`);
    }
    if (reply.remember) throw new Error("This run keeps no approval record, so an approval cannot be remembered for it");
    // Legacy runs keep no approval row, so the same answer sent twice (a double tap, a second
    // tab, a retry after a dropped response) reached the adapter twice and the second got a 409.
    // Remember each answer the moment it is claimed, before the first await, so the repeat is an
    // idempotent no-op and a different decision is a conflict, as on the Harness path.
    const key = `${taskId}\u0000${requestId}`;
    const answers = JSON.stringify(reply.answers ?? null);
    const prior = this.legacyAnswers.get(key);
    if (prior) {
      if (prior.approved !== approved) {
        throw new Error(`approval ${requestId} already ${prior.approved ? "approved" : "denied"}; a ${approved ? "approved" : "denied"} answer conflicts`);
      }
      if (prior.answers !== answers) throw new Error(`approval ${requestId} already answered with a different reply; the first one stands`);
      return prior.delivery; // the same answer: wait on the one delivery, never send a second
    }
    const runs = this.runsOfTask(taskId);
    if (runs.length === 0) {
      for (const k of this.legacyAnswers.keys()) if (k.startsWith(`${taskId}\u0000`)) this.legacyAnswers.delete(k);
      throw new Error(`No active run for task ${taskId}`);
    }
    const delivery = (async () => {
      for (const run of runs) {
        if (!run.adapter.send) continue;
        if (approved && this.scheduler?.blocked(ticket)) throw new AdmissionBlocked(); // no row to commit with: the last look before the call
        try {
          await run.adapter.send(run.handle, { kind: "approval", requestId, approved, ...(reply.answers ? { answers: reply.answers } : {}) });
          run.timeout.resume(); // A4: answered, so the run clock runs again
          return;
        } catch {
          // Not this run's pending approval; try the next competitor.
        }
      }
      throw new Error(`No run of task ${taskId} is waiting on approval ${requestId}`);
    })();
    this.legacyAnswers.set(key, { approved, answers, delivery });
    // A failed delivery is forgotten, so the owner can answer again once the run asks again.
    delivery.catch(() => this.legacyAnswers.delete(key));
    return delivery;
  }

  /** Take "always" back. Only narrows, so no admission ticket is asked for. */
  forgetApproval(taskId: string, requestId: string): void {
    if (!this.liveHarnessSessions(taskId).some((sid) => this.harnessBridge!.forgetApproval(sid, requestId))) {
      throw new Error(`No running session of task ${taskId} always allows what approval ${requestId} asked for`);
    }
  }

  /** Before anything is stored: the request is a question, every part of it is answered, and no answer holds a secret. */
  private checkAnswers(taskId: string, requestId: string, answers: string[]): void {
    const row = this.db.prepare(
      `SELECT e.payload FROM events e JOIN runs r ON r.id = e.run_id
        WHERE r.task_id = ? AND e.type = 'approval.requested' AND json_extract(e.payload, '$.requestId') = ?`,
    ).get(taskId, requestId) as { payload: string } | undefined;
    const payload = row && (JSON.parse(row.payload) as { tool?: unknown; input?: { questions?: unknown } });
    const questions = payload?.tool === "AskUserQuestion" && Array.isArray(payload.input?.questions) ? payload.input.questions : undefined;
    if (!questions) throw new Error(`Approval ${requestId} is not a question of task ${taskId}, so it takes no answers`);
    if (questions.length !== answers.length) throw new Error(`Approval ${requestId} asks ${questions.length} question(s); ${answers.length} answer(s) came`);
    // The agent must get the words the person wrote, so an answer that would be redacted is refused, not changed.
    if (answers.some((a) => redactText(a) !== a)) throw new ApprovalAnswerRefused();
  }

  /** Answers delivered to legacy runs, by task and request id (see respondApproval). In memory, like the runs. */
  private readonly legacyAnswers = new Map<string, { approved: boolean; answers: string; delivery: Promise<void> }>();

  async cancelTask(taskId: string): Promise<void> {
    this.recordCancel(taskId);
    await this.finishCancel(taskId);
  }

  /** The durable half of a cancel. It may join a caller's transaction; `finishCancel` follows once that committed. */
  recordCancel(taskId: string): void {
    this.assertNoMixedOwnership(taskId);
    this.db.transaction(() => {
      if (this.tasks.get(taskId)?.state === "CANCELLED") return;
      this.db.prepare("UPDATE wait_conditions SET state = 'cancelled' WHERE task_id = ? AND state = 'active'").run(taskId);
      this.db.prepare("UPDATE dispatches SET phase = 'cancelled', updated_at = ? WHERE task_id = ? AND phase IN ('reserved','start_attempted')").run(new Date().toISOString(), taskId);
      const claims = this.db.prepare(`SELECT h.id, h.claimed_by_request_id FROM handoff_envelopes h JOIN dispatches d ON d.dispatch_id = h.claimed_by_request_id
        WHERE d.task_id = ? AND d.phase = 'cancelled' AND h.state = 'claimed'
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.execution_request_id = d.dispatch_id)` ).all(taskId) as { id: string; claimed_by_request_id: string }[];
      for (const claim of claims) new HandoffService(this.db).release(claim.id, claim.claimed_by_request_id);
      this.db.prepare(`UPDATE execution_requests SET superseded = 1 WHERE id IN (SELECT dispatch_id FROM dispatches WHERE task_id = ? AND phase = 'cancelled')
        AND NOT EXISTS (SELECT 1 FROM runs WHERE execution_request_id = execution_requests.id)`).run(taskId);
      // A composed comparison has a live session per candidate; every one is cancelled.
      for (const sid of this.sessionsToCancel(taskId)) this.harnessBridge!.requestCancel(sid);
      // qcq-04b (packet 2.6.1): every entered attempt goes `stopping`, claims held until its proof.
      new AttemptStore(this.db).stopTask(taskId, "task cancelled");
      this.tasks.transition(taskId, "CANCELLED");
      const condition = this.db.prepare('SELECT generation FROM wait_conditions WHERE task_id = ? ORDER BY generation DESC LIMIT 1').get(taskId) as { generation: number } | undefined;
      if (condition) this.db.prepare("INSERT INTO scheduler_events(task_id,generation,type,at,payload) VALUES(?,?,'wait.cancelled',?,'{}')").run(taskId, condition.generation, new Date().toISOString());
    })();
  }

  /** The half that reaches live providers and readers. */
  async finishCancel(taskId: string): Promise<void> {
    if (this.harnessOwns(taskId)) {
      // Durable cancel intent FIRST, then the task transition. The runner
      // observes the intent, settles the session terminal CANCELLED (+ a
      // checkpoint attempt), and its settleFromResult callback finds the task
      // already terminal and no-ops it (PLAN.md 8c.3, R1 #3).
      for (const sid of this.sessionsToCancel(taskId)) this.harnessBridge!.requestCancel(sid);
      const envelope = this.tasks.envelope(taskId);
      this.publishState(taskId, envelope);
      return;
    }
    const runs = this.runsOfTask(taskId);
    const envelope = this.tasks.envelope(taskId);
    this.publishState(taskId, envelope, runs[0]?.assistantId);
    for (const run of runs) {
      run.handingOff = true; // the task is already terminal; do not re-settle it
      await run.adapter.cancel(run.handle);
    }
    if (runs.length > 0) await this.checkpoints.create(taskId, runs[0]!.runId, "cancel");
  }

  /**
   * A4: a legacy run's limit. Time awaiting an approval answer is not counted, up to the workspace's
   * approval-wait allowance per run; past it the run is cancelled, never approved.
   */
  private legacyRunTimer(taskId: string, adapter: AgentAdapter, handle: RunHandle, limitMs: number, approvalWaitMs = approvalWaitMsFor(this.config)): PausableRunTimer {
    return new PausableRunTimer({
      limitMs,
      approvalWaitMs,
      onLimit: () => { void adapter.cancel(handle); },
      onApprovalExpired: () => {
        this.notice(taskId, "warn", `An approval was not answered within the approval wait limit (${Math.round(approvalWaitMs / 60_000)} min per run). The run is cancelled; nothing was approved.`);
        void adapter.cancel(handle);
      },
    });
  }

  private notice(taskId: string, level: "info" | "warn", text: string): void {
    this.bus.publish(taskId, { kind: "notice", notice: { level, text } });
  }

  private publishStageIfChanged(run: ActiveRun): void {
    this.bus.publishIfStageChanged(run.taskId, () => {
      const status = this.tasks.envelope(run.taskId).status;
      return { state: status.state, phase: status.phase, assistantId: run.assistantId };
    });
  }

  private publishState(taskId: string, envelope: TaskEnvelope, assistantId?: string): void {
    this.bus.publish(taskId, {
      kind: "state",
      state: { state: envelope.status.state, phase: envelope.status.phase, assistantId },
    });
  }

  /** Cancels every active run and waits for the streams to drain (shutdown, teardown). */
  async shutdown(timeoutMs = 5_000): Promise<void> {
    const runs = [...this.active.values()];
    for (const run of runs) {
      run.handingOff = true; // suppress settling; we are tearing down, not finishing
      try {
        await run.adapter.cancel(run.handle);
      } catch {
        // Best effort — a stuck adapter must not block shutdown.
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (this.active.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Flag-ON: durable-cancel every live Harness session of this process and
    // wait for them to drain — SAME deadline as the legacy drain above
    // (PLAN.md 8c.3, R1 #10).
    if (this.harnessBridge) {
      const liveHarness = () =>
        this.db
          .prepare(
            "SELECT id FROM runs WHERE execution_request_id IS NOT NULL AND ended_at IS NULL",
          )
          .all() as Array<{ id: string }>;
      for (const { id } of liveHarness()) this.harnessBridge.requestCancel(id);
      while (liveHarness().length > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
  }

  private async waitUntilInactive(taskId: string, timeoutMs = 10_000): Promise<void> {
    const start = Date.now();
    while (this.isActive(taskId)) {
      if (Date.now() - start > timeoutMs) throw new Error(`Task ${taskId} still active after ${timeoutMs}ms`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /**
   * Starts one run per assistant, each in its own worktree (arch §11 — never
   * two assistants in one working tree).
   *
   * compare: every competitor finishes, then the user picks a winner.
   * race:    the first competitor to succeed wins and the rest are cancelled.
   *
   * Parallel execution multiplies quota and token spend, so it is never a
   * default — the caller asks for it explicitly.
   */
  async startParallel(
    taskId: string,
    assistantIds: AssistantId[],
    mode: "compare" | "race",
    /** Agentic OS C2a: the request's admission ticket; required by the guarded composition, ignored without it. */
    ticket?: TaskTicket,
  ): Promise<{ runs: Array<{ runId: string; assistantId: string }> }> {
    if (assistantIds.length < 2) throw new Error("Parallel execution needs at least two assistants");
    // P0-2 (§C.2.3): compare and race, legacy or composed, refuse autopilot tasks outright.
    if (this.autopilot?.owns(taskId)) throw new Error(`Task ${taskId} is an autopilot task and never runs in parallel`);
    if (this.isActive(taskId)) throw new Error(`Task ${taskId} already has an active run`);
    const row = this.tasks.get(taskId);
    if (!row) throw new Error(`Unknown task ${taskId}`);
    if (row.state !== "CREATED" && row.state !== "ROUTING") {
      throw new Error(`Task ${taskId} is ${row.state}; only a fresh task can start a parallel comparison`);
    }

    if (this.db.prepare("SELECT 1 FROM dispatches WHERE task_id = ? AND phase IN ('reserved','start_attempted')").get(taskId)) throw new Error("Scheduler owns task; parallel starts are not allowed");
    // The operator picked these candidates, so route()'s hard filters never ran on them. The two
    // disable sources it enforces are enforced here, before the task's mode, a routing decision, a
    // worktree, a revision or a provider exists. Read live: a later disable never stops a running run.
    const disabled = this.disabledForNewStart(assistantIds);
    if (disabled) throw new Error(`Cannot start a ${mode} with ${assistantIds.join(", ")}: ${disabled}`);

    // With the composer on, every candidate composes its own revision before anything starts, so
    // a blocked candidate (no budget left, requireRevision) starts none and leaves the task fresh.
    const pin = (JSON.parse(row.intent_json) as TaskIntent).overrides?.model;
    if (pin) this.assertPinOwners(pin, assistantIds, row.run_as === "agent" ? "agent" : "plane");
    const unbindable = this.parallelUnbindable(taskId);
    if (!this.dispatchComposer) this.assertRevision(taskId, false);
    if ((!this.dispatchComposer || unbindable) && assistantIds.some(id => this.requiresProfile(taskId, id))) {
      throw new Error("This comparison needs a composed profile for every required app and native assistant");
    }
    if (unbindable && this.config.composer.requireRevision) {
      throw new Error(`composer.requireRevision is on and a ${mode} start cannot carry a revision (${unbindable})`);
    }
    const plans = new Map<string, { routingDecisionRef: string; composition?: StartComposition }>();
    if (this.dispatchComposer && !unbindable) {
      for (const assistantId of assistantIds) {
        const routingDecisionId = persistRoutingDecision(this.db, taskId, {
          candidates: [],
          ruleFired: `${mode} candidate (chosen by the operator)`,
          chosen: assistantId,
        });
        // `run-now`: an operator start over a route already made, with no preview to confirm. The
        // routing decision's rule names the comparison; a distinct origin would be a core contract change.
        // Candidates share the task's remainder equally, so together they cannot spend past its cap.
        const composed = await this.dispatchComposer.composeForDispatch({ taskId, assistantId, origin: "run-now", routingDecisionId, budgetShare: assistantIds.length });
        if (composed.kind === "blocked") throw new Error(`${assistantId} cannot start: ${composed.reason}`);
        plans.set(assistantId, {
          routingDecisionRef: String(routingDecisionId),
          ...(composed.kind === "compose" ? { composition: composed.composition } : {}),
        });
      }
    }

    // The composition above awaited, so the ticket is proved with the task's first move.
    const take = () => {
      this.tasks.setMode(taskId, mode);
      if (row.state === "CREATED") this.tasks.transition(taskId, "ROUTING");
      this.scheduler?.admitStart(taskId, ticket);
    };
    if (this.scheduler) this.scheduler.admitted(ticket, take); else take();
    const envelope = this.tasks.envelope(taskId);

    // A shared base branch, then one branch + worktree per competitor off it,
    // so the diffs are directly comparable and the winner merges cleanly.
    const worktrees = new Map<string, { worktreePath: string; branch: string; baseRef: string }>();
    if (envelope.repository) {
      const { branch: base, baseRef } = await createTaskBranch(envelope.repository.path, taskId, (await this.startOf(taskId, envelope.repository.path)).commit);
      this.tasks.setWorktree(taskId, row.worktree_path ?? "", base, baseRef);
      for (const assistantId of assistantIds) {
        const wt = await createAssistantWorktree(
          envelope.repository.path,
          taskId,
          assistantId,
          join(this.config.dir, "worktrees"),
          base,
        );
        worktrees.set(assistantId, { worktreePath: wt.path, branch: wt.branch, baseRef: wt.baseRef });
      }
    }

    const started: Array<{ runId: string; assistantId: string }> = [];
    // qcq-04c (packet 2.7 step 1): with account enforcement on, one transaction creates every candidate
    // attempt (queued, with its bound plan), routes it, grants what is free and moves the task to RUNNING.
    // With it off nothing is written here and the candidates start as before.
    const opened = this.openGroup(taskId, mode, assistantIds, plans, worktrees, ticket);
    try {
      if (opened && !opened.some((c) => c.state === "held")) {
        // Nothing launches now (every candidate queued or refused): the group settles on what the drops decide.
        await this.settleGroupIfDone(taskId, mode);
      }
      if (plans.size > 0) {
        started.push(...(await this.startComposedCandidates(taskId, mode, assistantIds, plans, worktrees, opened)));
      } else {
        for (const assistantId of assistantIds) {
          const slot = opened?.find((c) => c.assistantId === assistantId);
          if (slot && slot.state !== "held") continue; // queued (the grant pass launches it) or refused
          // A race decided while the earlier candidates were starting drops this one (`race_decided`).
          if (slot && new AttemptStore(this.db).get(slot.attemptId)?.state !== "held") continue;
          // Without enforcement there is no slot to read: a race that already has its winner starts nothing more
          // (#317 review N2). A compare keeps starting its candidates whatever the others did.
          if (mode === "race" && isTerminal(this.tasks.get(taskId)?.state ?? "CREATED")) continue;
          try {
            const { runId } = await this.startTask(taskId, assistantId, {
              parallel: true,
              worktree: worktrees.get(assistantId),
              ...(slot ? { candidateAttemptId: slot.attemptId } : {}),
            });
            started.push({ runId, assistantId });
          } catch (error) {
            if (!(error instanceof EntryQuotaBlocked)) throw error;
            this.notice(taskId, "warn", `${assistantId} was unavailable at entry and did not start.`);
          }
        }
        if (!started.length) {
          // Queued candidates still own their places. Only an empty group settles.
          await this.settleGroupIfDone(taskId, mode);
          if (!opened) throw new EntryQuotaBlocked("No candidate could start because of quota or cooldown.");
        }
      }
    } catch (err) {
      // Group open committed claims and RUNNING: a start that throws now must not leave them behind
      // (#315 review B2). Candidates no session carries are dropped; one that started keeps its own path.
      if (opened) {
        announceReleased(this.db, this.db.transaction(() => new AttemptStore(this.db).dropUnenteredCandidates(taskId, `launch_failed: ${message(err)}`, { withoutSession: true }))());
        await this.settleGroupIfDone(taskId, mode).catch(() => undefined);
      } else if (err instanceof AdmissionBlocked && !this.isActive(taskId)) {
        this.scheduler?.parkEntryRefused(taskId, ADMISSION_REFUSAL); // no candidate runs: nothing else would settle it
      }
      throw err;
    }
    this.notice(
      taskId,
      "info",
      `${mode === "race" ? "Racing" : "Comparing"} ${assistantIds.join(" vs ")} in separate worktrees.`,
    );
    return { runs: started };
  }

  /**
   * Why some of these explicitly chosen assistants cannot take a NEW start, or undefined when every
   * one can: unknown, config `enabled: false`, or the operator disable overlay (migration 051) —
   * the same disable sources as route()'s hard filters, named by cause in the given order.
   */
  disabledForNewStart(assistantIds: readonly AssistantId[]): string | undefined {
    const rows = new Map(this.registry.list().map((a) => [a.id, a]));
    const reasons: string[] = [];
    for (const id of new Set(assistantIds)) {
      const row = rows.get(id);
      if (!row) { reasons.push(`${id} is not a configured assistant`); continue; }
      const config = row.enabled !== 1;
      const operator = row.operator_state === "disabled";
      if (config && operator) reasons.push(`${id} is disabled in workspace config (assistants.${id}.enabled is false) and by operator (POST /api/assistants/${id}/enable clears only the operator disable)`);
      else if (config) reasons.push(`${id} is disabled in workspace config (assistants.${id}.enabled is false)`);
      else if (operator) reasons.push(`${id} is disabled by operator (POST /api/assistants/${id}/enable clears it)`);
      // A runtime that requires conformance evidence fails closed here exactly as in route().
      const conformance = conformanceBlock(this.db, this.config, row);
      if (conformance) reasons.push(`${id}: ${conformance} (POST /api/assistants/${id}/test records it)`);
    }
    return reasons.length > 0 ? reasons.join("; ") : undefined;
  }

  /**
   * Why compare/race candidates of this task cannot run composed, or undefined when they can: the
   * Harness path (single mode on, bridge wired), a repository and its worktree identity. Read
   * before the task's mode is set, since `compositionUnbindable` treats compare/race as legacy.
   */
  private parallelUnbindable(taskId: string): UnbindableReason | undefined {
    return this.newTaskUnbindable(!!this.tasks.envelope(taskId).repository);
  }

  /** `compositionUnbindable` for a task that has no stored row yet: a preview's draft, or a new parallel group. */
  newTaskUnbindable(hasRepository: boolean): UnbindableReason | undefined {
    if (!this.config.execution?.harnessModes?.single || !this.harnessBridge) return "legacy_execution_path";
    if (!hasRepository) return "no_repository";
    if (!this.repositoryIdentities) return "no_worktree_identity";
    return undefined;
  }

  /** The newest Harness session (it may be settling) and every live one. */
  private sessionsToCancel(taskId: string): string[] {
    const latest = this.harnessBridge?.latestSessionId(taskId);
    return [...new Set([...(latest ? [latest] : []), ...(this.harnessBridge ? this.liveHarnessSessions(taskId) : [])])];
  }

  /** Live Harness sessions of the task; a composed comparison has one per candidate. */
  private liveHarnessSessions(taskId: string): string[] {
    return (this.db
      .prepare("SELECT id FROM runs WHERE task_id = ? AND execution_request_id IS NOT NULL AND ended_at IS NULL")
      .all(taskId) as Array<{ id: string }>).map((r) => r.id);
  }

  /**
   * Composed compare/race: each candidate is its own Harness session in its own worktree, bound to
   * its own revision, so the runner provisions, verifies and disposes that harness's profile for
   * it alone (M3). Every revision is persisted before any session starts.
   */
  private async startComposedCandidates(
    taskId: string,
    mode: "compare" | "race",
    assistantIds: AssistantId[],
    plans: Map<string, { routingDecisionRef: string; composition?: StartComposition }>,
    worktrees: Map<string, { worktreePath: string; branch: string; baseRef: string }>,
    opened?: OpenedCandidate[],
  ): Promise<Array<{ runId: string; assistantId: string }>> {
    // A queued candidate binds again at its grant (it recomposes then), so only the granted ones bind now.
    const bound = [];
    for (const assistantId of assistantIds) {
      if (opened && opened.find((c) => c.assistantId === assistantId)?.state !== "held") continue;
      bound.push(await this.bindComposedCandidate(taskId, assistantId, plans.get(assistantId)!, worktrees.get(assistantId)!));
    }

    if (this.tasks.get(taskId)?.state !== "RUNNING") this.publishState(taskId, this.tasks.transition(taskId, "RUNNING"));
    const started: Array<{ runId: string; assistantId: string }> = [];
    for (const b of bound) {
      started.push(this.launchComposedCandidate(taskId, mode, b));
    }
    return started;
  }

  /** One composed candidate bound to its worktree identity and revision (M3), before anything starts. */
  private async bindComposedCandidate(
    taskId: string,
    assistantId: AssistantId,
    plan: { routingDecisionRef: string; composition?: StartComposition },
    wt: { worktreePath: string; branch: string; baseRef: string },
  ) {
    const identity = await this.repositoryIdentities!.resolve(wt.worktreePath);
    const target: ExecutionTarget = {
      kind: "worktree",
      workspaceId: identity.workspaceId,
      repositoryId: identity.repositoryId,
      worktreeId: identity.worktreeId,
    };
    const composed = this.bindComposition(taskId, assistantId, plan.composition, target, wt.branch);
    const policy = composed
      ? composedExecutionPolicy(composed.policy, { approvalMode: this.approvalBaseline(taskId), maxRuntimeMs: this.maxRuntimeMs },
        this.registry.manifest(assistantId)?.harness)
      : undefined;
    return { assistantId, plan, wt, target, composed, policy };
  }

  /** The Harness start of one bound composed candidate; the session binds to the candidate's held attempt. */
  private launchComposedCandidate(
    taskId: string,
    mode: "compare" | "race",
    b: Awaited<ReturnType<Orchestrator["bindComposedCandidate"]>>,
  ): { runId: string; assistantId: string } {
    const { assistantId, plan, wt, target, composed, policy } = b;
    const envelope = this.tasks.envelope(taskId);
    const repository = envelope.repository!;
    const prompt = renderTaskPrompt(envelope, this.tasks.get(taskId)?.conversation_digest);
    const attempt = ((this.db.prepare("SELECT MAX(attempt) AS m FROM execution_requests WHERE task_id = ?").get(taskId) as { m: number | null }).m ?? 0) + 1;
    const project = this.projectVerification ? this.projectVerification(wt.worktreePath) : { warnings: [] };
    for (const warning of project.warnings) this.notice(taskId, "warn", warning);
    const launchModel = this.requestedModel(taskId, assistantId, plan.routingDecisionRef, composed?.compositionRevisionId);
    const { runId } = this.harnessBridge!.start(
      {
        taskId,
        assistantId,
        model: launchModel?.id,
        attempt,
        prompt,
        workdir: wt.worktreePath,
        worktree: { repoPath: repository.path, branch: wt.branch, worktreePath: wt.worktreePath, baseRef: wt.baseRef },
        target,
        approvalMode: this.effectiveApproval(taskId, policy?.approvalMode),
        maxRuntimeMs: policy?.maxRuntimeMs ?? this.maxRuntimeMs,
        approvalWaitMs: approvalWaitMsFor(this.config),
        verificationMs: VERIFICATION_LIMIT_MS,
        routingDecisionRef: plan.routingDecisionRef,
        verification: project.plan?.checks ?? [],
        verificationPlan: project.plan,
        ...(composed && policy ? { compositionRevisionId: composed.compositionRevisionId, budget: policy.budget } : {}),
      },
      (result, sid) => this.settleParallelSession(mode, taskId, assistantId, sid, result),
    );
    // The comparison diffs and merges by the run's own worktree and branch.
    this.db.prepare("UPDATE runs SET worktree_path = ?, branch = ? WHERE id = ?").run(wt.worktreePath, wt.branch, runId);
    this.recordModelSource(taskId, runId, launchModel);
    if (composed) plan.composition!.attachRun(runId, composed.compositionRevisionId);
    return { runId, assistantId };
  }

  /**
   * qcq-04c part 1 (packet 2.7 step 1): group open, in one transaction. Undefined with enforcement
   * off (nothing is written and the candidates start as before). Otherwise every candidate has an
   * attempt: `held` (granted, to launch now), `queued` (the grant pass launches it from its plan) or
   * `dropped` (a legacy candidate that needs an account).
   */
  private openGroup(
    taskId: string,
    mode: "compare" | "race",
    assistantIds: AssistantId[],
    plans: Map<string, { routingDecisionRef: string; composition?: StartComposition }>,
    worktrees: Map<string, { worktreePath: string; branch: string; baseRef: string }>,
    ticket?: TaskTicket,
  ): OpenedCandidate[] | undefined {
    if (!this.scheduler) return undefined;
    const path = plans.size > 0 ? "harness" as const : "legacy" as const;
    const opened = this.scheduler.admitted(ticket, () => this.scheduler!.openGroup(taskId, assistantIds.map((assistantId) => ({
      assistantId, path,
      plan: { mode, share: assistantIds.length, worktree: worktrees.get(assistantId) ?? null, routingDecisionRef: plans.get(assistantId)?.routingDecisionRef ?? null },
    }))));
    if (opened.outcome === "none") return undefined;
    this.scheduler.groupOpened(taskId);
    return opened.slots;
  }

  /**
   * G for a candidate (packet 2.5.2 `grantCandidate`): the grant pass moved it to `held` with its
   * claims; it launches from the plan bound at group open. A composed candidate recomposes first, as
   * a dispatch does at its grant (the budget and policy may have moved while it waited); a candidate
   * that cannot launch is dropped `never_entered` and the group settles on what is left.
   */
  async launchGrantedCandidate(attemptId: string): Promise<void> {
    const store = new AttemptStore(this.db);
    const a = store.get(attemptId);
    if (!a || a.kind !== "candidate" || a.state !== "held" || a.session_id) return;
    const taskId = a.task_id;
    const mode = this.tasks.get(taskId)?.mode;
    const plan = JSON.parse(a.launch_plan_json ?? "{}") as { share?: number; worktree?: { worktreePath: string; branch: string; baseRef: string } | null; routingDecisionRef?: string | null };
    const drop = async (reason: string) => {
      announceReleased(this.db, this.db.transaction(() => store.dropIfHeld(attemptId, reason))());
      this.notice(taskId, "warn", `${a.assistant_id} did not start: ${reason}`);
      if (mode === "compare" || mode === "race") await this.settleGroupIfDone(taskId, mode);
    };
    if ((mode !== "compare" && mode !== "race") || !store.groupAlive(taskId)) return void await drop("group_closed: the group was decided or cancelled before this candidate launched");
    if (a.execution_path === "harness" && !plan.worktree) return void await drop("launch_failed: the bound plan has no worktree");
    try {
      if (a.execution_path === "harness") {
        const assistantId = a.assistant_id as AssistantId;
        let composition: StartComposition | undefined;
        if (this.dispatchComposer && plan.routingDecisionRef) {
          const composed = await this.dispatchComposer.composeForDispatch({ taskId, assistantId, origin: "run-now", routingDecisionId: Number(plan.routingDecisionRef), budgetShare: plan.share ?? 1 });
          if (composed.kind === "blocked") return void await drop(`composition_blocked: ${composed.reason}`);
          if (composed.kind === "compose") composition = composed.composition;
        }
        this.assertRevision(taskId, composition !== undefined);
        const bound = await this.bindComposedCandidate(taskId, assistantId, { routingDecisionRef: plan.routingDecisionRef ?? "", ...(composition ? { composition } : {}) }, plan.worktree!);
        // Awaited work above: the attempt may have been dropped meanwhile (a decided race, a cancel).
        if (store.get(attemptId)?.state !== "held") return;
        this.launchComposedCandidate(taskId, mode, bound);
      } else {
        await this.startTask(taskId, a.assistant_id as AssistantId, { parallel: true, ...(plan.worktree ? { worktree: plan.worktree } : {}), candidateAttemptId: attemptId });
      }
    } catch (err) {
      await drop(`launch_failed: ${message(err)}`);
    }
  }

  /** The sweep dropped a candidate that never launched (its launch deadline passed): the group settles on what is left. */
  async settleGroupAfterDrop(taskId: string): Promise<void> {
    const mode = this.tasks.get(taskId)?.mode;
    if (mode === "compare" || mode === "race") await this.settleGroupIfDone(taskId, mode);
  }

  /**
   * Group settlement (packet 2.7 step 3) for a drop that has no session to settle: when no candidate
   * is unfinished and the task is still `RUNNING`, a race fails (every candidate failed or was
   * refused) and a compare waits for the operator, naming each refused slot.
   */
  private async settleGroupIfDone(taskId: string, mode: "compare" | "race"): Promise<void> {
    const store = new AttemptStore(this.db);
    if (this.tasks.get(taskId)?.state !== "RUNNING" || store.unfinishedCandidates(taskId).length > 0) return;
    // A candidate that is running settles through its own session: only a group with nothing left to run is done here.
    if (this.runsOfTask(taskId).length > 0 || this.liveHarnessSessions(taskId).length > 0) return;
    if (this.db.prepare("SELECT 1 FROM comparisons WHERE task_id = ?").get(taskId)) return;
    const ran = this.db.prepare("SELECT id FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1").get(taskId) as { id: string } | undefined;
    const refused = (this.db.prepare("SELECT candidate_slot, assistant_id, reason FROM execution_attempts WHERE task_id = ? AND kind = 'candidate' AND state = 'dropped' ORDER BY candidate_slot").all(taskId) as Array<{ candidate_slot: number; assistant_id: string | null; reason: string | null }>)
      .map((r) => `${r.assistant_id ?? `slot ${r.candidate_slot}`}: ${r.reason ?? "refused"}`);
    if (mode === "race") {
      this.publishState(taskId, this.tasks.transition(taskId, "FAILED"));
      this.notice(taskId, "warn", `Every racing assistant failed or was refused${refused.length ? ` (${refused.join("; ")})` : ""}.`);
      return;
    }
    if (ran) {
      await this.checkpoints.create(taskId, ran.id, "completion");
      this.publishState(taskId, this.tasks.transition(taskId, "WAITING_INPUT", "comparison_pending"));
      this.notice(taskId, "info", `All competitors finished — review the comparison and pick a winner.${refused.length ? ` Not run: ${refused.join("; ")}.` : ""}`);
    } else {
      this.publishState(taskId, this.tasks.transition(taskId, "WAITING_INPUT", "intervention_required"));
      this.notice(taskId, "warn", `No competitor could start: ${refused.join("; ")}.`);
    }
  }

  /** A composed candidate's session settled. Its profile is already disposed by the runner. */
  private async settleParallelSession(
    mode: "compare" | "race",
    taskId: string,
    assistantId: string,
    sessionId: string,
    result: ExecutionResult | null,
  ): Promise<void> {
    if (result) this.sessionSettled(sessionId);
    // The result is persisted: a race candidate's slot, held back while its outcome was unknown, is decided now.
    this.scheduler?.groupChanged();
    if (this.harnessBridge!.consumePlaneOwnsTerminal(sessionId)) return; // race loser or task cancel
    if (!this.canSettle(taskId) || this.tasks.get(taskId)?.state !== "RUNNING") return;
    const ok = result?.outcome === "completed" && result.verification?.passed !== false;
    if (!ok) {
      const why = result?.failure?.message ?? (result ? result.outcome : "execution harness error");
      this.notice(taskId, "warn", `${assistantId} did not finish: ${why}`);
    }
    await this.settleParallelRun(mode, { taskId, runId: sessionId, assistantId }, ok);
  }

  /** A cancel the caller does not wait for: a throw or a rejection is logged by the stream that follows, never raised here. */
  private cancelWithoutWaiting(adapter: AgentAdapter, handle: RunHandle): void {
    try { void Promise.resolve(adapter.cancel(handle)).catch(() => undefined); } catch { /* the drain still closes the stream */ }
  }

  /** A competitor finished. Decide whether the task itself is done. */
  private async settleParallelRun(mode: string, run: Pick<ActiveRun, "taskId" | "runId" | "assistantId">, ok: boolean): Promise<void> {
    const liveSiblings = this.liveHarnessSessions(run.taskId).filter((id) => id !== run.runId);
    const attempts = new AttemptStore(this.db);
    // qcq-04c (packet 2.7 step 3): a candidate that has not run yet is unfinished too.
    const unrun = attempts.unfinishedCandidates(run.taskId, attempts.forSession(run.runId)?.attempt_id).length > 0;
    const siblingsRunning = this.runsOfTask(run.taskId).length > 0 || liveSiblings.length > 0 || unrun;

    if (mode === "race" && ok) {
      // The race is decided, in one transaction (packet 2.7): a candidate that has not entered is dropped, so
      // nothing grants or launches it later, and one that has entered goes `stopping` with its stop requested.
      // A loser that is still `starting` reads that stop when its provider call resolves.
      announceReleased(this.db, this.db.transaction(() => {
        const released = attempts.dropUnenteredCandidates(run.taskId, "race_decided");
        attempts.stopLosers(run.taskId, run.runId, "race_decided");
        return released;
      })());
      // First success takes it; the rest are cancelled to stop burning quota.
      this.db.prepare("UPDATE runs SET outcome = 'winner' WHERE id = ?").run(run.runId);
      for (const other of this.runsOfTask(run.taskId)) {
        other.handingOff = true;
        other.loser = true;
        this.db.prepare("UPDATE runs SET outcome = 'rejected' WHERE id = ?").run(other.runId);
        // Never awaited: the loser's own consume loop is its drain, and a cancel that completes only once its
        // events are read must not hold the winner (packet 2.7).
        this.cancelWithoutWaiting(other.adapter, other.handle);
      }
      for (const sid of liveSiblings) {
        this.harnessBridge!.markPlaneOwnsTerminal(sid);
        this.db.prepare("UPDATE runs SET outcome = 'rejected' WHERE id = ?").run(sid);
        this.harnessBridge!.requestCancel(sid);
      }
      await this.finishComparison(run.taskId, run.runId, "race", `${run.assistantId} finished first`);
      return;
    }

    if (siblingsRunning) return; // others still working; nothing to decide yet

    if (mode === "race") {
      // Everyone failed or was refused: treat it as a normal failed task rather than a stall.
      const envelope = this.tasks.transition(run.taskId, "FAILED");
      this.publishState(run.taskId, envelope, run.assistantId);
      this.notice(run.taskId, "warn", "Every racing assistant failed.");
      return;
    }

    // compare: all competitors are done — the user decides.
    await this.checkpoints.create(run.taskId, run.runId, "completion");
    const envelope = this.tasks.transition(run.taskId, "WAITING_INPUT", "comparison_pending");
    this.publishState(run.taskId, envelope);
    this.notice(run.taskId, "info", "All competitors finished — review the comparison and pick a winner.");
  }

  /** Side-by-side view of a comparison: diff size, tests, duration, tokens. */
  async comparison(taskId: string): Promise<{
    mode: string;
    decided: { winnerRunId: string | null; decidedBy: string; mergedRef: string | null; at: string } | null;
    competitors: Array<Record<string, unknown>>;
  }> {
    const row = this.tasks.get(taskId);
    if (!row) throw new Error(`Unknown task ${taskId}`);
    const runs = this.db
      .prepare(
        // Effective state + usage derived at read time (PLAN.md 8e) — unified
        // vocab regardless of legacy vs harness row; see state-vocab.ts.
        `SELECT r.id, r.assistant_id,
           ${effectiveStateSql("r")} AS state,
           ${effectiveUsageSql("r")} AS usage,
           r.started_at, r.ended_at, r.worktree_path, r.branch, r.outcome
         FROM runs r ${effectiveUsageJoin("r")}
         WHERE r.task_id = ? ORDER BY r.started_at`,
      )
      .all(taskId) as Array<{
      id: string;
      assistant_id: string;
      state: string;
      usage: string | null;
      started_at: string;
      ended_at: string | null;
      worktree_path: string | null;
      branch: string | null;
      outcome: string | null;
    }>;

    const competitors = await Promise.all(
      runs.map(async (r) => {
        const tests = this.db
          .prepare("SELECT payload FROM events WHERE run_id = ? AND type = 'test.result' ORDER BY seq DESC LIMIT 1")
          .get(r.id) as { payload: string | null } | undefined;
        let diff: { diffStat: string; changedFiles: string[]; insertions: number; deletions: number } | null = null;
        if (r.worktree_path && row.base_ref) {
          diff = await runDiffSummary(r.worktree_path, row.base_ref).catch(() => null);
        }
        return {
          runId: r.id,
          assistantId: r.assistant_id,
          state: r.state,
          outcome: r.outcome,
          branch: r.branch,
          durationMs: r.ended_at ? Date.parse(r.ended_at) - Date.parse(r.started_at) : null,
          usage: r.usage ? (JSON.parse(r.usage) as unknown) : null,
          tests: tests?.payload ? (JSON.parse(tests.payload) as unknown) : null,
          diff,
        };
      }),
    );

    const decision = this.db
      .prepare("SELECT winner_run_id, decided_by, merged_ref, at FROM comparisons WHERE task_id = ? ORDER BY id DESC LIMIT 1")
      .get(taskId) as
      | { winner_run_id: string | null; decided_by: string; merged_ref: string | null; at: string }
      | undefined;

    return {
      mode: row.mode,
      decided: decision
        ? {
            winnerRunId: decision.winner_run_id,
            decidedBy: decision.decided_by,
            mergedRef: decision.merged_ref,
            at: decision.at,
          }
        : null,
      competitors,
    };
  }

  /** The user picks a winner; its branch merges into the shared task branch. */
  async resolveComparison(taskId: string, winnerRunId: string, reason?: string): Promise<{ mergedRef: string | null }> {
    const row = this.tasks.get(taskId);
    if (!row) throw new Error(`Unknown task ${taskId}`);
    if (row.state !== "WAITING_INPUT") {
      throw new Error(`Task ${taskId} is ${row.state}; only a finished comparison can be resolved`);
    }
    const winner = this.db.prepare("SELECT id, branch FROM runs WHERE id = ? AND task_id = ?").get(winnerRunId, taskId) as
      | { id: string; branch: string | null }
      | undefined;
    if (!winner) throw new Error(`Run ${winnerRunId} is not part of task ${taskId}`);
    return this.finishComparison(taskId, winnerRunId, "user", reason);
  }

  private async finishComparison(
    taskId: string,
    winnerRunId: string,
    decidedBy: "user" | "race",
    reason?: string,
  ): Promise<{ mergedRef: string | null }> {
    this.db.prepare("UPDATE runs SET outcome = 'winner' WHERE id = ?").run(winnerRunId);
    this.db
      .prepare("UPDATE runs SET outcome = 'rejected' WHERE task_id = ? AND id != ? AND outcome IS NULL")
      .run(taskId, winnerRunId);

    const envelope = this.tasks.envelope(taskId);
    const winner = this.db.prepare("SELECT branch, assistant_id FROM runs WHERE id = ?").get(winnerRunId) as
      | { branch: string | null; assistant_id: string }
      | undefined;

    let mergedRef: string | null = null;
    if (envelope.repository && winner?.branch) {
      // Losing branches are left intact so a rejected attempt stays inspectable.
      mergedRef = (await mergeWinner(envelope.repository.path, envelope.repository.branch, winner.branch).catch(
        () => null,
      ))?.mergedRef ?? null;
    }

    this.db
      .prepare("INSERT INTO comparisons (task_id, winner_run_id, decided_by, reason, merged_ref, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(taskId, winnerRunId, decidedBy, reason ?? null, mergedRef, new Date().toISOString());

    const updated = this.tasks.transition(taskId, "COMPLETED");
    this.publishState(taskId, updated, winner?.assistant_id);
    this.notice(
      taskId,
      "info",
      `${winner?.assistant_id ?? "winner"} selected${mergedRef ? ` and merged into ${envelope.repository?.branch}` : ""}.`,
    );
    return { mergedRef };
  }

  /** API 2.81: the owner took a finished result as it is. `record` writes their decision in the same commit. */
  acceptResult(taskId: string, record: () => void): void {
    const envelope = this.db.transaction(() => { record(); return this.tasks.transition(taskId, "COMPLETED"); })();
    this.publishState(taskId, envelope, this.lastAssistant(taskId));
  }

  /**
   * Waits until the task reaches a resting state — terminal, or parked waiting
   * for the user. Spans failover, where one run ends and another begins.
   * Include any outstanding legacy settlement.
   */
  async waitForSettled(taskId: string, timeoutMs = 15_000): Promise<string> {
    const resting = new Set(["COMPLETED", "FAILED", "CANCELLED", "WAITING_INPUT"]);
    const start = Date.now();
    for (;;) {
      const row = this.tasks.get(taskId);
      if (row && resting.has(row.state) && !this.isActive(taskId) && !this.settling.has(taskId)) return row.state;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Task ${taskId} did not settle in ${timeoutMs}ms (state ${row?.state})`);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

function firstResetsAt(event: NormalizedEvent): string | undefined {
  return quotaOf(event)?.find((q) => q.resetsAt)?.resetsAt;
}

/**
 * A required check that ran and failed is a failure. Otherwise a blocked one (missing dependencies)
 * is reported as blocked, with the install command its summary carries.
 */
/**
 * An agent-user task never runs repository commands in the plane's session (G21): the verifier reports
 * them `skipped`, and a required skip fails the run before acceptance, the real gate, can look at the
 * work. So those checks are reported without being required there. Artifact checks still count.
 */
export function agentVerification<T extends { kind: string; required: boolean }>(checks: readonly T[], runAs: "agent" | undefined): T[] {
  if (runAs !== "agent") return [...checks];
  return checks.map((check) => (check.kind === "artifact_exists" ? check : { ...check, required: false }));
}

function verificationNotice(checks: VerificationCheckResult[]): string {
  const unmet = checks.filter((c) => c.required && c.status !== "passed" && !(c.status === undefined && c.passed));
  const blocked = unmet.filter((c) => c.status === "blocked");
  if (blocked.length === 0 || blocked.length < unmet.length) return "verification failed — awaiting your call";
  const install = blocked.map((c) => /run `([^`]+)`/.exec(c.summary)?.[1]).find(Boolean);
  return install
    ? `verification blocked — run \`${install}\` in the worktree to install dependencies — awaiting your call`
    : `verification blocked — ${blocked[0]!.summary} — awaiting your call`;
}

function describeWaits(explanation: { candidates: Array<{ assistantId: string; filterFailures: string[] }> }): string {
  const blocked = explanation.candidates
    .filter((c) => c.filterFailures.length > 0)
    .map((c) => `${c.assistantId}: ${c.filterFailures.join(", ")}`);
  return blocked.length > 0 ? `Blocked — ${blocked.join("; ")}.` : "";
}

function isTerminal(state: string): boolean {
  return isTaskState(state) && isTerminalState(state);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
