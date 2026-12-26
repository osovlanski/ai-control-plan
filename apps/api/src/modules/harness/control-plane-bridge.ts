import { HandoffService } from './handoff.js';
/**
 * HarnessBridge — the flag-ON seam between the legacy `Orchestrator` control
 * plane and the `SessionRunner` execution harness (PLAN.md 8c.2).
 *
 * The Orchestrator keeps every decision (routing, failover, retry, verdict,
 * parallel); the runner owns execution and is the ONLY writer of the session
 * `runs` row. This bridge is a thin translator: it builds the `ExecutionRequest`,
 * hands it to `SessionRunner.start()`, and relays the detached result back to
 * `Orchestrator.settleFromResult`. It never writes `runs`.
 */
import type {
  AgentSpec,
  BudgetPolicy,
  CapabilityManifest,
  ExecutionRequest,
  ExecutionResult,
  ExecutionTarget,
  VerificationPlan,
  VerificationSpec,
} from "@agent-plane/core";
import { DEFAULT_REDACTION_RULES } from "@agent-plane/core";
import type { ApprovalMode } from "../../config.js";
import type { Db } from "../../db/index.js";
import type { ApprovalReply, ApprovalService } from "./approval-service.js";
import type { SessionRunner } from "./session-runner.js";
import type { SessionStore } from "./session-store.js";

export interface BridgeStartInput {
  taskId: string;
  dispatchId?: string;
  checkpointId?: string;
  assistantId: string;
  /**
   * The REQUESTED model selector (CR-33). `ExecutionRequest.model` is the sole
   * authority for it; this bridge is the only place it becomes `RunSpec.model`.
   * Absent = the operator named no model — never a fabricated provider default.
   */
  model?: string;
  /** Harness attempt number — `MAX(execution_requests.attempt)+1` for this task. */
  attempt: number;
  prompt: string;
  workdir: string;
  worktree?: { repoPath: string; branch: string; worktreePath: string; baseRef: string };
  /** K19k: the kernel-owned scratch directory of a task with no repository. */
  scratchPath?: string;
  /** Stable Control Plane identity; paths remain authoritative for placement. */
  target?: ExecutionTarget;
  approvalMode: ApprovalMode;
  maxRuntimeMs: number;
  /**
   * A4: the run's approval-wait allowance (`policy.approvalWaitMs`). Becomes
   * `policy.timeout.approvalWaitMs` and `runSpec.env.approvalWaitMs`; 0 or absent = approval waits
   * count against `maxRuntimeMs`. On the agent lane it is cut so the scope bound fits the wrapper.
   */
  approvalWaitMs?: number;
  /**
   * The checks' own time (`policy.timeout.verificationMs`); absent = they count against
   * `maxRuntimeMs`. Dropped on the agent lane, where the acceptance runner runs them under its own limit.
   */
  verificationMs?: number;
  routingDecisionRef: string;
  /** Trusted Control Plane plan; absent during the compatibility window. */
  verification?: VerificationSpec[];
  verificationPlan?: VerificationPlan;
  /** M2: the AgentSpec revision this request executes. Absent without a persisted revision. */
  compositionRevisionId?: string;
  /** M2: token/cost caps from the revision. Absent ⇒ today's `{ enforcement: "advisory" }`, no caps. */
  budget?: BudgetPolicy;
  /** P0-A2: the task's `run_as`. Becomes `policy.runAs`; absent for every other task. */
  runAs?: "agent";
  /** API 2.48: a review task. Becomes `runSpec.isolation`; absent for every other task. */
  isolation?: "review";
}

const APPROVAL_STRICTNESS: Readonly<Record<ApprovalMode, number>> = { "auto-approve": 0, "prompt-on-escalation": 1, "read-only": 2 };

/** The stricter of two modes: a saved request replayed under a tightened baseline never runs looser. */
export function stricterApproval(saved: ApprovalMode, current: ApprovalMode): ApprovalMode {
  return APPROVAL_STRICTNESS[current] > APPROVAL_STRICTNESS[saved] ? current : saved;
}
const SPEC_APPROVAL: Readonly<Record<AgentSpec["policy"]["permission"], ApprovalMode>> = {
  auto: "auto-approve", "prompt-on-escalation": "prompt-on-escalation", "read-only": "read-only",
};

/** How long the plane's own checks of one run may take: a whole project suite on a small machine, and an end for a hung one. */
export const VERIFICATION_LIMIT_MS = 60 * 60 * 1000;

/** The agent wrapper's own bound on a scope's `RuntimeMaxSec` (`setup/run-as-agent`), in ms. */
export const AGENT_SCOPE_MAX_MS = 14_400_000;

/**
 * A4: the approval-wait allowance a request carries. The agent lane's scope cannot pause, so its
 * `RuntimeMaxSec` is `maxRuntimeMs + approvalWaitMs`; the allowance is cut to what the wrapper's
 * four-hour bound leaves. 0 = no allowance (approval waits count).
 */
export function effectiveApprovalWaitMs(input: { approvalWaitMs?: number; maxRuntimeMs: number; runAs?: "agent" }): number {
  const wanted = Math.max(0, Math.floor(input.approvalWaitMs ?? 0));
  if (input.runAs !== "agent") return wanted;
  return Math.max(0, Math.min(wanted, AGENT_SCOPE_MAX_MS - input.maxRuntimeMs));
}

export function effectiveMaxRuntimeMs(planeLimitMs: number, runtimeCapMs?: number): number {
  return Math.min(planeLimitMs, runtimeCapMs ?? planeLimitMs);
}

/**
 * M2 S5 (plans/m2-composer.md §5 "Wiring"): the parts of the ExecutionRequest a persisted
 * revision's `policy` decides. Pure.
 *
 * - Approval only tightens: the stricter of the workspace mode and the revision's permission, so
 *   a revision can never loosen the workspace approval boundary.
 * - Runtime: the stricter of config and `max_runtime_ms`; `timeout.hardMs` stays the only authority.
 * - Tokens are `bounded` only where Prepare would accept it (a token cap, a manifest declaring
 *   usage accounting and a proven `usageReporting`, and no cost cap, since bounded cost caps stay
 *   refused until deferral #3 closes); otherwise `advisory`. The caps are the revision's remainder.
 */
export function composedExecutionPolicy(
  policy: AgentSpec["policy"],
  workspace: { approvalMode: ApprovalMode; maxRuntimeMs: number },
  harness: CapabilityManifest["harness"] | undefined,
): { approvalMode: ApprovalMode; maxRuntimeMs: number; budget: BudgetPolicy } {
  const revisionMode = SPEC_APPROVAL[policy.permission];
  const approvalMode = APPROVAL_STRICTNESS[revisionMode] > APPROVAL_STRICTNESS[workspace.approvalMode] ? revisionMode : workspace.approvalMode;
  const maxRuntimeMs = effectiveMaxRuntimeMs(workspace.maxRuntimeMs, policy.budget.max_runtime_ms);
  const { max_tokens: maxTokens, max_cost_usd: maxCostUsd } = policy.budget;
  const bounded = maxTokens !== undefined && maxCostUsd === undefined
    && harness !== undefined && harness.usageAccounting !== "none" && harness.usageReporting !== undefined;
  return {
    approvalMode,
    maxRuntimeMs,
    budget: {
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      enforcement: bounded ? "bounded" : "advisory",
    },
  };
}

/**
 * Pure — the flag-ON equivalent of the legacy `startTask` runSpec build. No
 * assistant in the id (it lives in the request fingerprint). This builder
 * creates a fresh request; checkpoint callers bind the committed envelope and
 * render its prompt before accepting the immutable request through claim().
 */
export function buildExecutionRequest(input: BridgeStartInput): ExecutionRequest {
  // CR-33: one derivation, copied into the RunSpec the adapter launches with.
  const model = input.model ? { id: input.model } : undefined;
  const approvalWaitMs = effectiveApprovalWaitMs(input);
  return {
    schemaVersion: 1,
    executionRequestId: input.dispatchId ?? `erq_${input.taskId}_${input.attempt}`,
    taskId: input.taskId as ExecutionRequest["taskId"],
    attempt: input.attempt,
    assistantId: input.assistantId as ExecutionRequest["assistantId"],
    routingDecisionRef: input.routingDecisionRef,
    ...(model ? { model } : {}),
    ...(input.compositionRevisionId ? { compositionRevisionId: input.compositionRevisionId } : {}),
    runSpec: {
      taskId: input.taskId as ExecutionRequest["taskId"],
      prompt: input.prompt,
      workdir: input.workdir,
      ...(model ? { model } : {}),
      permissionPolicy: { mode: input.approvalMode },
      ...(input.isolation ? { isolation: input.isolation } : {}),
      env: { redactionRules: DEFAULT_REDACTION_RULES, maxRuntimeMs: input.maxRuntimeMs, ...(approvalWaitMs > 0 ? { approvalWaitMs } : {}) },
    },
    policy: {
      budget: input.budget ?? { enforcement: "advisory" },
      timeout: {
        hardMs: input.maxRuntimeMs,
        ...(approvalWaitMs > 0 ? { approvalWaitMs } : {}),
        ...(input.verificationMs && input.runAs !== "agent" ? { verificationMs: input.verificationMs } : {}),
      },
      approval: { mode: input.approvalMode },
      tools: { mode: "audit" },
      checkpoint: { onSoftLimit: true },
      isolation: { required: "ambient" },
      ...(input.runAs ? { runAs: input.runAs } : {}),
    },
    context: {
      ...(input.target ? { target: input.target } : {}),
      ...(input.worktree ? { worktree: input.worktree } : {}),
      ...(input.scratchPath ? { scratchPath: input.scratchPath } : {}),
    },
    // A persisted Control Plane plan is canonical; callers cannot supply a
    // different executable check list alongside it.
    verification: input.verificationPlan?.checks ?? input.verification ?? [],
    ...(input.verificationPlan ? { verificationPlan: input.verificationPlan } : {}),
    origin: { kind: "fresh" },
  };
}

export interface HarnessBridgeDeps {
  runner: SessionRunner;
  store: SessionStore;
  approvals: ApprovalService;
  db: Db;
  /** Detached-execution failures are logged, never thrown into the caller. */
  onError?: (err: unknown) => void;
}

export class HarnessBridge {
  private readonly runner: SessionRunner;
  private readonly store: SessionStore;
  private readonly approvals: ApprovalService;
  private readonly db: Db;
  private readonly onError: (err: unknown) => void;

  /**
   * In-memory durable-parity of legacy's `run.handingOff` flag (single-process,
   * §9): a session whose task transition is owned by a cancel / manual-handoff
   * in flight, so the detached `settleFromResult` must not touch the task.
   */
  private readonly planeOwnsTerminal = new Set<string>();

  constructor(deps: HarnessBridgeDeps) {
    this.runner = deps.runner;
    this.store = deps.store;
    this.approvals = deps.approvals;
    this.db = deps.db;
    this.onError = deps.onError ?? (() => {});
  }

  /**
   * Build the request, start the runner (synchronous setup, detached execution),
   * and wire the settle callback. On a rejected `done` promise with no persisted
   * result, `onSettled` is called with `null` — the Orchestrator parks the task
   * for boot recovery. Nothing is ever fabricated outside `SessionStore`.
   */
  start(
    input: BridgeStartInput,
    onSettled: (result: ExecutionResult | null, sessionId: string) => void | Promise<void>,
  ): { runId: string } {
    const request = buildExecutionRequest(input);
    if (input.checkpointId) {
      const cp = this.db.prepare('SELECT r.assistant_id FROM checkpoints c JOIN runs r ON r.id = c.run_id WHERE c.id = ?').get(input.checkpointId) as { assistant_id: string } | undefined;
      new HandoffService(this.db).bindSuccessor(input.checkpointId, request, {
        reason: 'handoff', fromAssistantId: cp?.assistant_id ?? input.assistantId,
        insertRequest: () => this.store.recordRequest(request),
      });
    }
    return this.startRequest(request, onSettled);
  }

  startRequest(request: ExecutionRequest, onSettled: (result: ExecutionResult | null, sessionId: string) => void | Promise<void>): { runId: string } {
    const { sessionId, done } = this.runner.start(request);
    const settle = async (): Promise<void> => {
      let result: ExecutionResult | null;
      try {
        result = await done;
      } catch (err) {
        // Rejected before a result was persisted (lease race, pre-finalize
        // throw). Reload the durable row; null ⇒ the plane parks the task for
        // boot recovery. Nothing is fabricated.
        this.onError(err);
        result = this.store.result(sessionId) ?? null;
      }
      await onSettled(result, sessionId);
    };
    // Detached — a single non-throwing final sink so no branch (a rejected
    // settle callback: checkpoint / failover / routing throw) becomes an
    // unobserved rejection.
    void settle().catch((err) => this.onError(err));
    return { runId: sessionId };
  }

  markPlaneOwnsTerminal(sessionId: string): void {
    this.planeOwnsTerminal.add(sessionId);
  }

  /** Test-and-clear. */
  consumePlaneOwnsTerminal(sessionId: string): boolean {
    return this.planeOwnsTerminal.delete(sessionId);
  }

  /** Durable cancel intent — the runner's loop + heartbeat observe it (§9). */
  requestCancel(sessionId: string): boolean {
    return this.store.requestCancel(sessionId);
  }

  /** The persisted terminal result for a session, if one has been written. */
  result(sessionId: string): ExecutionResult | undefined {
    return this.store.result(sessionId);
  }

  /** Current session state, for `waitUntilSessionTerminal` polling. */
  sessionState(sessionId: string): string | undefined {
    return this.store.get(sessionId)?.state;
  }

  answerApproval(sessionId: string, providerRequestId: string, approved: boolean, reply?: ApprovalReply): void {
    this.approvals.answer(sessionId, providerRequestId, approved ? "approved" : "denied", "user", reply);
  }

  /** Take "always" back for this session; false when it was never given. */
  forgetApproval(sessionId: string, providerRequestId: string): boolean {
    return this.approvals.forget(sessionId, providerRequestId);
  }

  /** Newest harness session for the task that is still live (no `ended_at`). */
  liveSessionId(taskId: string): string | undefined {
    return (
      this.db
        .prepare(
          "SELECT id FROM runs WHERE task_id = ? AND execution_request_id IS NOT NULL AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1",
        )
        .get(taskId) as { id: string } | undefined
    )?.id;
  }

  /**
   * Newest harness session for the task regardless of `ended_at` — for control
   * ops that must win the race against `settleFromResult` (PLAN.md R1 #12).
   */
  latestSessionId(taskId: string): string | undefined {
    return (
      this.db
        .prepare(
          "SELECT id FROM runs WHERE task_id = ? AND execution_request_id IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1",
        )
        .get(taskId) as { id: string } | undefined
    )?.id;
  }
}
