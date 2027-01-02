/**
 * SessionRunner — the named pipeline coordinator (execution-harness §4).
 *
 * One instance per session, the ONLY writer of that session's row (lease + CAS,
 * §9). It owns sequencing, cancellation, rollback and terminal arbitration; the
 * stage collaborators (store, recorder, guards, approvals, authority) receive
 * explicit inputs and never write session state themselves.
 *
 *   Prepare → Context → [Guarded Execute + Observe] → Checkpoint → Verify → Finalize
 *
 * H-I1: the runner never selects or substitutes an assistant/model. When
 * execution evidence says the route is unsuitable it ends the session YIELDED
 * with a structured RerouteRequest — only the Control Plane's router acts on it.
 *
 * Phase 3 scope: additive. The orchestrator is not yet delegated to this runner;
 * that cutover (and the legacy runs.state vocabulary rewrite) is deferred. The
 * verification stage here is the minimal command runner; Phase 5 hardens it.
 */
import { ADMISSION_REFUSAL, WINDOW_HOLD_REFUSALS, WINDOW_REPARK_REFUSALS } from "../attempts.js";
import { StartSlots } from "./start-slots.js";
import { join } from "node:path";
import type {
  AdapterContextSample,
  AgentAdapter,
  AgentSpec,
  BundleResponse,
  CapabilityManifest,
  ContextObservation,
  ContextPolicy,
  ContextYieldRequest,
  EvaluationResult,
  ExecutionFailure,
  ExecutionRequest,
  ExecutionResult,
  ExecutionSessionState,
  HandoffRequest,
  NormalizedEvent,
  ProviderSessionRef,
  ProvisionedProfile,
  ProvisioningFidelity,
  ProvisioningMcpServer,
  ProvisioningVerifiedPayload,
  RerouteRequest,
  RunHandle,
  ProviderProcess,
  RunSpec,
  ProfileRuntimeEvidence,
  VerifiedProfile,
  TerminalSessionState,
  ToolGateVerdict,
  UsagePayload,
  VerificationCheckResult,
} from "@agent-plane/core";
import { DEFAULT_CONTEXT_POLICY, ProvisioningError, buildContextObservation, evaluationResult, newExecutionSessionId, outcomeOf, redactValue, toolActionFromEvent } from "@agent-plane/core";
import { verifiedProfile } from "@agent-plane/adapters";
import { evaluateContextGuard } from "./context-guard.js";
import type { SessionStore } from "./session-store.js";
import type { ProviderProcessTracker } from "./provider-processes.js";
import type { EventRecorder } from "./event-recorder.js";
import type { ApprovalService } from "./approval-service.js";
import { approvalGrantKey } from "./approval-memory.js";
import { CommandChanges } from "../../repo/command-changes.js";
import type { HandoffService } from "./handoff.js";
import type { Db } from "../../db/index.js";
import type { WorkspaceAuthority } from "./workspace-authority.js";
import { WorkspaceError } from "./workspace-authority.js";
import { SecretBroker, SecretResolutionError, type SecretResolver } from "./secret-broker.js";
import {
  accumulateTokens,
  evaluateGuards,
  type GuardDirective,
  type GuardSnapshot,
} from "./guards.js";
import {
  DEFAULT_VERIFICATION_PROVIDERS,
  type VerificationProviderRegistry,
  type VerificationRunResult,
} from "./verification-providers.js";
import { CHECK_QUEUE_TIMEOUT, checkTimeout } from "../project-verification.js";
import { INSTALL_TIMEOUT } from "../install-for-checks.js";
import {
  isProjectCheck,
  PROJECT_CHECK_WAIT_MS,
  ProjectCheckQueue,
  preflightEvaluation,
  type PreparedVerification,
  type VerificationCoordinatorPort,
} from "../verification-coordinator.js";

export interface RunnerRegistry {
  adapter(id: string): AgentAdapter;
  manifest(id: string): CapabilityManifest | null;
}

export interface RunnerCheckpoints {
  create(
    taskId: string,
    sessionId: string,
    reason: "limit" | "handoff" | "cancel" | "completion" | "periodic" | "manual" | "pre_verification" | "context",
  ): Promise<{ id: string; gitRef: string | null }>;
}

export interface RunnerDeps {
  store: SessionStore;
  recorder: EventRecorder;
  approvals: ApprovalService;
  checkpoints: RunnerCheckpoints;
  registry: RunnerRegistry;
  authority?: WorkspaceAuthority;
  /** Defaults to native command/artifact providers; injectable for provider contract tests. */
  verificationProviders?: VerificationProviderRegistry;
  /** Flag-on Control Plane seam for durable post-change verification planning. */
  verificationCoordinator?: VerificationCoordinatorPort;
  /** When present, a YIELD assembles + commits a handoff envelope in the terminal tx (§7). */
  handoff?: HandoffService;
  softThresholdPct?: number;
  /** K11 context thresholds and task-level bounds. Defaults to the canonical policy. */
  contextPolicy?: ContextPolicy;
  now?: () => Date;
  runnerId?: string;
  /** Poll interval while a session is AWAITING_APPROVAL. */
  approvalPollMs?: number;
  /**
   * After the provider's `run.ended`, how long the runner keeps reading for trailing events before it stops
   * waiting for the stream to close. A background child the agent left running keeps the provider process, and so
   * the stream, open until the hard timeout (G15, 2026-11-18: 19 idle minutes, then a failed attempt). Default 10 s.
   */
  endedGraceMs?: number;
  /** `execution.maxConcurrentProviderStarts`; unset = unlimited (no queue, no trace event). */
  maxConcurrentProviderStarts?: number;
  /** Resolves the request's secret REFERENCES at the launch boundary (§3). */
  secretResolver?: SecretResolver;
  /**
   * P0-2 (auto-copilot plan §C.2.3): the FINAL launch check. Called after provisioning and after
   * the start queue was acquired, immediately before `adapter.start` / `adapter.resume`: the last
   * point before a provider process exists. `refuse` ends the session with no provider started
   * (the profile is disposed by the usual path). `remainingMs` replaces the request's runtime
   * bound for this launch, for the Harness deadline and for the agent scope's `RuntimeMaxSec`.
   * It is a duration, not an instant, so it is applied on the runner's own clock.
   * Undefined = not a gated request. A hook that throws fails the session before any provider.
   */
  beforeProviderStart?: (request: ExecutionRequest, sessionId: string, phase?: "precheck" | "final") => { remainingMs: number } | { refuse: string; detail: string } | undefined;
  /**
   * P0-2 (§C.2.8): an approval was denied by a person or expired. True = this is an unattended
   * run, so the session is cancelled instead of handing the denial to the provider to continue.
   */
  onApprovalRefused?: (request: ExecutionRequest, sessionId: string, kind: "denied" | "expired") => boolean;
  /**
   * True while the workspace admits no new permission for this session (an admission hold). A
   * remembered approval then asks again, exactly as a person's yes is refused then.
   */
  approvalsHeld?: (sessionId: string) => boolean;
  /**
   * A standing yes the owner gave (`install-rule.ts`). Asked once the approval is recorded and waiting, so a person can
   * answer first and a cancel is seen. Undefined = the rule says nothing about this call. Never for a gate prompt.
   */
  standingApproval?: (request: ExecutionRequest, payload: unknown) => Promise<{ approve: boolean; by: string; summary: string } | undefined>;
  /**
   * Per-session provider-process containment probe (§3) — the "equivalent
   * adapter probe" §3 allows in place of a provisioning `verify()` call. Given
   * the exact launch config (spec + provider ref), returns true when the
   * declared OS/provider sandbox is verified active for THIS session. Absent ⇒
   * a `full` requirement fails the session before RUNNING.
   */
  verifyIsolation?: (probe: {
    sessionId: string;
    runSpec: RunSpec;
    providerSessionRef?: ProviderSessionRef;
  }) => Promise<boolean> | boolean;
  /**
   * M16 tool gate (K18 shadow plumbing, K19c wiring). Evaluated at two hooks:
   *
   * - `pre-exec` — the adapter's `approval.requested` round-trip, when the
   *   adapter can relay the answer. The tool has not run. PREVENTIVE tier.
   * - `post-start` — `tool.started`. The tool is already running. AUDIT tier:
   *   the gate records; the only enforcement is `toolPolicyGuard`'s existing
   *   rules-deny cancel.
   *
   * `mode` is the EFFECTIVE mode (I-D8 already applied at composition). Only
   * `applied` + `pre-exec` is awaited and fed to the guards; everything else is
   * fire-and-forget and MUST NOT influence, delay or gate the directive.
   * Absent by default, so every existing test is unaffected.
   */
  toolGate?: {
    mode: "shadow" | "applied";
    evaluate(input: ToolGateInput): Promise<ToolGateVerdict>;
  };
  /**
   * F1/F2. Kernel-side ownership of the provider process: the tick renews the
   * lease on its liveness (not on the first provider event), and a fenced
   * session's process tree is terminated. Absent ⇒ the runner itself is the
   * liveness signal and nothing is signalled.
   */
  processes?: ProviderProcessTracker;
  /** Spawn → first-event timing and silence reports, per session. */
  log?: (message: string, fields: Record<string, unknown>) => void;
  /**
   * P0-A2 (auto-copilot plan §C.0): the host can run providers as the agent Unix user. Absent ⇒
   * a request with `policy.runAs: "agent"` is rejected at Prepare.
   */
  agentUser?: { /** Plane-owned, setgid, agent-readable; one directory per session. */ profilesRoot: string };
  /**
   * P0-A2 backstop: what the TASK says, whoever built the request. A request for an agent task
   * that does not carry `policy.runAs` is rejected, so no request builder can launch such a task
   * as the plane user by leaving the flag out.
   */
  taskRunAs?: (taskId: string) => "agent" | undefined;
  /** API 2.48 backstop, as `taskRunAs`: a review task's request that does not carry the review isolation is rejected. */
  taskIsReview?: (taskId: string) => boolean;
  /**
   * P1-5 follow-up (`models.selection.applyEffort`): the effort to hand the adapter at launch, from
   * the request's routing decision. Absent, or returning undefined ⇒ `RunSpec.effort` is never set
   * and the launch is exactly as before. Applied at provider entry, never part of the request.
   */
  plannedEffort?: (request: ExecutionRequest) => string | undefined;
  /**
   * M3 provisioning (plan §3.4). For a request bound to a composition revision, the runner asks
   * the adapter to prepare, provision and verify a per-run profile under `root/<sessionId>` before
   * `start`, launches with it, and disposes it when the session ends. Absent ⇒ no lifecycle runs.
   */
  provisioning?: {
    /** Plane-owned directory; never the worktree or a machine-global assistant config dir. */
    root: string;
    /**
     * The revision's AgentSpec, the BundleResponse it was composed with and, for each MCP server it
     * attaches, the registry launch shape at that server's digest (M3 S4).
     */
    load(compositionRevisionId: string): { spec: AgentSpec; bundle: BundleResponse; mcpServers?: ProvisioningMcpServer[] } | undefined;
    /**
     * Resolves the secret references a verified profile's MCP servers name (M3 S4), and only
     * those: the profile's `secretRefs` are the broker's allowed set. Absent ⇒ a profile that
     * names any fails before start.
     */
    resolveSecret?: SecretResolver;
  };
}

/** How often a session still waiting for its first provider event is reported. */
const SILENCE_REPORT_MS = 30_000;

/**
 * The runner lost its fencing lease: another owner (recovery) holds the session
 * now and will write its result. The provider tree has already been terminated.
 */
export class SessionFencedError extends Error {
  constructor(sessionId: string, reason: string) {
    super(`session ${sessionId} fenced (${reason}); its provider was terminated and recovery owns the result`);
    this.name = "SessionFencedError";
  }
}

/**
 * qcq-04a: the provider-entry commit did not move the attempt to `starting`, so no provider was
 * called. `not_owner`: this runner is not the attempt's owner (a stale lease or a duplicate caller);
 * nothing changed. `refused`: the owner was refused; the attempt is `dropped` `never_entered`.
 */
/** Entry refusals that park the task by their reason rather than failing it (2c). `deadline_expired` cannot occur on the Harness: a session is bound before its commit, and the autopilot's term below `MIN_LAUNCH_MS` is already refused as `window_closed`. */
export const PARKED_ENTRY_REFUSALS = ["account_changed", "boot_barrier", ADMISSION_REFUSAL, ...WINDOW_REPARK_REFUSALS, ...WINDOW_HOLD_REFUSALS] as const;
export type ParkedEntryRefusal = (typeof PARKED_ENTRY_REFUSALS)[number];

export class ProviderEntryRefused extends Error {
  /** `autopilot`: the typed refusal and its detail, when the autopilot's own check refused inside the commit. */
  constructor(readonly kind: "not_owner" | "refused", readonly reason: string, readonly autopilot?: { refuse: string; detail: string }) {
    super(`provider entry ${kind === "not_owner" ? "not owned" : "refused"}: ${reason}`);
    this.name = "ProviderEntryRefused";
  }
}

export interface ToolGateInput {
  hook: "pre-exec" | "post-start";
  toolName: string;
  commandText?: string;
  paths?: string[];
  /** K19i: `commandText` is shell (it came from a `command` field), not the JSON of the tool input. */
  shell?: boolean;
  toolsAllow?: readonly string[];
  toolsDeny?: readonly string[];
  approvalMode: ExecutionRequest["policy"]["approval"]["mode"];
  worktreePath?: string;
  repoPath?: string;
  sessionId: string;
  /** Pre-exec only: the provider's approval request id, so a read-only pass record can name the call. */
  providerRequestId?: string;
}

const POLICY_UNENFORCEABLE = "policy_unenforceable" as const;

export class SessionRunner {
  private readonly now: () => Date;
  private readonly softThresholdPct: number;
  private readonly runnerId: string;
  private readonly approvalPollMs: number;
  private readonly endedGrace: number;

  readonly starts: StartSlots;
  readonly projectChecks = new ProjectCheckQueue();

  constructor(private deps: RunnerDeps) {
    this.starts = new StartSlots(deps.maxConcurrentProviderStarts ?? Infinity);
    this.now = deps.now ?? (() => new Date());
    this.softThresholdPct = deps.softThresholdPct ?? 80;
    this.runnerId = deps.runnerId ?? `runner_${newExecutionSessionId()}`;
    this.approvalPollMs = deps.approvalPollMs ?? 20;
    this.endedGrace = deps.endedGraceMs ?? 10_000;
  }

  /** Execute one request end to end. Always returns a persisted ExecutionResult (H-I3). */
  async run(request: ExecutionRequest): Promise<ExecutionResult> {
    return this.start(request).done;
  }

  /**
   * Synchronous setup, detached execution — the runner stays the ONLY writer of
   * the session row (PLAN.md 8c.1). Returns the session id (available before any
   * work runs) plus the `done` promise the caller awaits or wires a callback to.
   * `run()` is `start().done`, so the idempotency / stored-result behavior below
   * is shared by both entry points.
   */
  start(request: ExecutionRequest): { sessionId: string; done: Promise<ExecutionResult> } {
    const { store } = this.deps;
    // Snapshot before any detached/asynchronous work. The accepted request is
    // immutable even if its caller later mutates the original object graph.
    const acceptedRequest = deepFreeze(structuredClone(request));
    store.recordRequest(acceptedRequest);
    const session = store.createSession(acceptedRequest.executionRequestId);
    const sessionId = session.sessionId;

    // Idempotent resubmission of a finished request → its stored result (H-I8).
    if (session.state !== "PREPARED") {
      const existing = store.result(sessionId);
      if (existing) return { sessionId, done: Promise.resolve(existing) };
      // A live session from a crashed process. Resuming its provider / unsettled
      // approvals is boot-reconcile work (Phase 7) — fail loudly rather than
      // re-run PREPARED→STARTING and corrupt it.
      return {
        sessionId,
        done: Promise.reject(
          new Error(
            `session ${sessionId} is ${session.state} with no result — restart recovery (Phase 7) is required`,
          ),
        ),
      };
    }

    const lease = store.acquireLease(sessionId);
    if (!lease) {
      return {
        sessionId,
        done: Promise.reject(new Error(`session ${sessionId} is already leased by another runner`)),
      };
    }
    const ctx = new RunContext(sessionId, acceptedRequest, lease, this);
    const done = (async () => {
      try {
        return await ctx.execute();
      } finally {
        // F2: no provider tree outlives the run that spawned it — however the
        // run ended (terminal, fenced, CAS refused, thrown). Idempotent: an
        // already-exited provider reports "gone".
        ctx.releaseStartSlot();
        await this.deps.processes?.terminate(sessionId, "run ended");
        // #268 review finding 5: an early return never read the stream; the provider is
        // terminated now, so a stream that closes promptly is reported before `done` resolves.
        await Promise.race([ctx.closeProviderStream(), new Promise<void>((r) => setImmediate(r))]);
        await ctx.disposeProfile(); // M3: after the provider is gone, never before
        store.releaseLease(sessionId, lease);
      }
    })();
    return { sessionId, done };
  }

  // exposed to RunContext
  get d(): RunnerDeps {
    return this.deps;
  }
  clock(): number {
    return this.now().getTime();
  }
  get soft(): number {
    return this.softThresholdPct;
  }
  get owner(): string {
    return this.runnerId;
  }
  get pollMs(): number {
    return this.approvalPollMs;
  }
  get endedGraceMs(): number {
    return this.endedGrace;
  }
  static readonly UNENFORCEABLE = POLICY_UNENFORCEABLE;
}

/** Per-run mutable state, so the SessionRunner instance itself stays stateless. */
class RunContext {
  private version = 0;
  private tokens = { input: 0, output: 0 };
  private sawError = false;
  private endedOk: boolean | undefined;
  private rerouteReason: RerouteRequest["reason"] | undefined;
  /** The provider's own limit-event summary (e.g. "quota exhausted"), captured for a "limit"-kind yield — increment 3 parity with the legacy path's `run.limit.reason = event.summary`. */
  private limitSummary: string | undefined;
  private limitQuota: HandoffRequest['quota'];
  private snapshot: GuardSnapshot;
  private lastEvidenceSeq = 0;
  /** Monotonic per session (K9). Recovery never fabricates one that did not occur. */
  private observationSeq = 0;
  /** Wall-clock ms of the last witnessed provider auto-compaction (CR-34). */
  private lastCompactionAtMs: number | undefined;
  /** The worktree between commands; undefined without one, or once it could not be read. */
  private commandChanges: Promise<CommandChanges | undefined> | undefined;
  private readonly openCommands = new Set<string>();
  /** Set by the ContextGuard when a fresh critical observation authorizes a yield (K11). */
  private contextYield: { observation: ContextObservation; reason: string } | undefined;
  private evidence: RerouteRequest["evidence"] = [];
  private cancelBy: "user" | "plane" = "plane";
  private tickPlan: TerminalPlan | undefined;
  private ticking = false;
  private embeddedFailure: ExecutionFailure | undefined;
  /** Resolved by a tick that wants the event loop to stop racing a hung iterator. */
  private readonly abort = deferred();
  private isolationVerified = false;
  /** The effective spec adapter.start received (secretEnv stripped) — for the isolation probe. */
  private effectiveSpec: RunSpec | undefined;
  /** F1: the provider process, once the adapter reports one. */
  private proc: ProviderProcess | undefined;
  private launchAtMs = 0;
  private releaseStart: (() => void) | null = null;
  /**
   * #268 review finding 5: the provider stream of this session's entered attempt. Its close is
   * reported to the attempt only once it really closed: the call rejected, an `iter.next()`
   * finished or failed, or `iter.return()` settled. A session can end (the `run.ended` grace, a
   * cancel, an early failure) while it is still open, and its attempt must not settle on that.
   */
  private stream: {
    attemptId: string;
    adapter: AgentAdapter;
    handle?: RunHandle;
    /** The provider call, so a close that races it waits for its handle (or its rejection). */
    call?: Promise<RunHandle>;
    iter?: AsyncIterator<NormalizedEvent>;
    inFlight?: Promise<IteratorResult<NormalizedEvent>>;
    ended?: boolean;
    closing?: Promise<void>;
  } | undefined;
  private lastSilenceReportMs = 0;
  private procExitReported = false;
  /** F2: set once the lease is refused; the run unwinds and recovery owns the result. */
  private fencedReason: string | undefined;
  /** M3: the profile this session provisioned (disposed when the session ends) and what it launched with. */
  private profile: { adapter: AgentAdapter; provisioned: ProvisionedProfile } | undefined;
  private verifiedProfile: VerifiedProfile | undefined;
  private provisioningOutcome: { fidelity: ProvisioningFidelity; profileDigest?: string } | undefined;

  constructor(
    private sessionId: string,
    private request: ExecutionRequest,
    private lease: string,
    private runner: SessionRunner,
  ) {
    const startedAtMs = runner.clock();
    this.snapshot = {
      policy: request.policy,
      startedAtMs,
      lastEventAtMs: startedAtMs,
      tokensSoFar: 0,
      softCheckpointed: false,
      accountingMode: this.accountingMode(),
      softThresholdPct: runner.soft,
    };
  }

  private get d(): RunnerDeps {
    return this.runner.d;
  }

  /** When the assistant was done and the plane's own checks took over, on the runner's clock. */
  private checksSinceMs: number | undefined;
  /** The checks that ended so far. */
  private readonly endedChecks: VerificationCheckResult[] = [];

  /**
   * A4: the hard deadline on the runner's clock, moved by the approval waits `hardMs` does not count.
   * Once the checks run, it is theirs, when the request gives them time of their own.
   */
  private hardDeadlineMs(): number {
    const checksMs = this.request.policy.timeout.verificationMs;
    if (checksMs !== undefined && this.checksSinceMs !== undefined) return this.checksSinceMs + checksMs;
    return this.snapshot.startedAtMs + this.request.policy.timeout.hardMs + (this.snapshot.pausedMs ?? 0);
  }

  /** A4: running time so far, the time `hardMs` counts (approval waits under an allowance excluded). */
  private runningMs(): number {
    return Math.max(0, this.runner.clock() - this.snapshot.startedAtMs - (this.snapshot.pausedMs ?? 0));
  }

  async execute(): Promise<ExecutionResult> {
    if (this.d.store.get(this.sessionId)?.cancelRequested) return this.finalize('PREPARED', 'CANCELLED', { cancellation: { requestedBy: 'plane', at: this.iso() }, checkpoint: await this.attemptCheckpoint('cancel') });
    // --- Prepare ---------------------------------------------------------
    const manifest = this.d.registry.manifest(this.request.assistantId);
    const unenforceable = this.checkEnforceability(manifest);
    if (unenforceable) return this.finalizeFailure("FAILED", { kind: SessionRunner.UNENFORCEABLE, retryable: false, message: unenforceable }, "PREPARED");

    if (this.request.context.worktree && this.d.authority) {
      try {
        this.d.authority.validateRoots({
          repoPath: this.request.context.worktree.repoPath,
          worktreePath: this.request.context.worktree.worktreePath,
        });
      } catch (err) {
        const message = err instanceof WorkspaceError ? err.message : String(err);
        return this.finalizeFailure("FAILED", { kind: "workspace", retryable: false, message }, "PREPARED");
      }
    }

    this.d.verificationCoordinator?.beforeProvider?.(this.request);

    // --- Execute + Observe ---------------------------------------------
    this.transition("PREPARED", "STARTING"); // durable start intent (§9)
    const adapter = this.d.registry.adapter(this.request.assistantId);

    // M3: a revision-bound request launches against a verified per-run profile, or records that it
    // has none. A profile that cannot be proven fails the session here, before any provider process.
    const provisioningFailure = await this.provisionProfile(adapter);
    if (provisioningFailure) return this.finalizeFailure("FAILED", provisioningFailure, "STARTING");

    // Heartbeat from session start (F1): hard/idle timeouts and the durable
    // cancel intent must be observed even while `adapter.events()` is stalled,
    // and the fencing lease is renewed on the provider process's liveness —
    // including in STARTING, before the provider's first event. A trip aborts
    // the provider stream, which ends the loop below with `this.tickPlan` set.
    let handle: RunHandle | undefined;
    this.launchAtMs = this.runner.clock();
    const heartbeat = setInterval(() => {
      void this.onTick(adapter, handle);
    }, this.runner.pollMs * 5);
    if (this.runner.starts.limited) {
      const queuedAtMs = this.runner.clock();
      this.releaseStart = await this.runner.starts.acquire(this.abort.promise);
      if (!this.releaseStart) {
        // Cancelled, timed out or fenced while waiting: nothing was spawned.
        clearInterval(heartbeat);
        if (this.fencedReason) throw new SessionFencedError(this.sessionId, this.fencedReason);
        return this.finalizeBeforeStream(adapter, undefined, this.tickPlan!);
      }
      const waitMs = this.runner.clock() - queuedAtMs;
      this.recordEvents([{
        runId: this.sessionId as never, ts: this.iso(), type: "phase",
        summary: `provider start slot after ${waitMs} ms in queue (maxConcurrentProviderStarts ${this.runner.starts.cap})`,
        payload: { note: "provider_start_queue", waitMs, cap: this.runner.starts.cap },
      }]);
      this.launchAtMs = this.runner.clock(); // silence is measured from the spawn, not the queue
    }
    const refusal = this.finalLaunchCheck();
    if (refusal) {
      // Nothing was spawned. The session ends CANCELLED by the plane; the caller parks the task.
      clearInterval(heartbeat);
      this.releaseStartSlot();
      if (refusal.failure) return this.finalizeFailure("FAILED", refusal.failure, "STARTING");
      return this.finalize("STARTING", "CANCELLED", { cancellation: { requestedBy: "plane", at: this.iso() }, checkpoint: await this.attemptCheckpoint("cancel") });
    }
    try {
      handle = await this.startProvider(adapter);
    } catch (err) {
      clearInterval(heartbeat);
      if (err instanceof ProviderEntryRefused) {
        this.releaseStartSlot();
        if (err.autopilot) this.recordLaunchRefused(err.autopilot.refuse, err.autopilot.detail);
        // A stale lease: recovery owns this session now and its `terminalize` drops the attempt.
        if (err.kind === "not_owner") throw new SessionFencedError(this.sessionId, err.reason);
        // A refusal the plane parks by its reason (2c): no provider ran, the session ends as the plane's own
        // cancel, and the orchestrator reads the dropped attempt's reason to re-route or hold the task.
        // An autopilot refusal at the commit is typed (`autopilot:<reason>`): the orchestrator reads it from
        // the autopilot's own record and parks by the reason, as for a refusal at the early check.
        if (["cancel_requested", "task_cancelled", "stop_requested", ...PARKED_ENTRY_REFUSALS].includes(err.reason) || err.reason.startsWith("autopilot:")) {
          return this.finalize("STARTING", "CANCELLED", { cancellation: { requestedBy: "plane", at: this.iso() }, checkpoint: await this.attemptCheckpoint("cancel") });
        }
        return this.finalizeFailure("FAILED", { kind: "internal", retryable: false, message: err.message }, "STARTING");
      }
      return this.finalizeFailure(
        "FAILED",
        normalizeStartError(err),
        "STARTING",
      );
    }
    // Cancellation can commit while adapter.start is unresolved and bumps the
    // session version. Deliver it to the eventual handle before ackHandle CAS.
    this.observeProcess(adapter, handle);
    const afterStart = this.d.store.get(this.sessionId)!;
    if (afterStart.cancelRequested || this.d.store.attemptStopRequested(this.sessionId)) {
      clearInterval(heartbeat);
      await safeCancel(adapter, handle);
      this.version = this.d.store.get(this.sessionId)!.version;
      const checkpoint = await this.attemptCheckpoint("cancel");
      this.version = this.d.store.get(this.sessionId)!.version;
      return this.finalize("STARTING", "CANCELLED", {
        cancellation: { requestedBy: "plane", at: this.iso() }, checkpoint,
      });
    }
    if (handle.providerSessionRef) {
      this.version = this.d.store.ackHandle(this.sessionId, handle.providerSessionRef, {
        expectedVersion: this.version,
        leaseToken: this.lease,
      }).version;
    }

    // Per-session provider-process containment verification (§3): a `full`
    // requirement that passed Prepare's manifest check must still be PROVEN for
    // THIS launch — a declaration is never a proof. Run it after start() so the
    // probe sees the exact launch config (spec + provider ref) it is verifying,
    // and before RUNNING so a below-`required` result fails the session first.
    if (this.request.policy.isolation.required === "full") {
      let verified = false;
      let probeError: string | undefined;
      if (this.d.verifyIsolation) {
        try {
          verified = await this.d.verifyIsolation({
            sessionId: this.sessionId,
            // the EFFECTIVE spec adapter.start received (toolPolicy + runControl
            // folded in), with the transient secretEnv already stripped (§3).
            runSpec: this.effectiveSpec ?? this.request.runSpec,
            providerSessionRef: handle.providerSessionRef,
          });
        } catch (err) {
          probeError = redactMessage(err);
        }
      }
      if (!verified) {
        clearInterval(heartbeat);
        await safeCancel(adapter, handle);
        const cp = await this.attemptCheckpoint("cancel");
        return this.finalize("STARTING", "FAILED", {
          failure: {
            kind: SessionRunner.UNENFORCEABLE,
            retryable: false,
            message: probeError
              ? `per-session provider-process containment verification failed: ${probeError}`
              : "per-session provider-process containment verification did not confirm a full sandbox",
          },
          checkpoint: cp,
        });
      }
      this.isolationVerified = true;
    }

    let firstEvent = true;
    let terminalPlan: TerminalPlan | undefined;
    const iter = adapter.events(handle)[Symbol.asyncIterator]();
    if (this.stream) this.stream.iter = iter;
    // Once the provider says the run ended, the stream gets `endedGraceMs` to close on its own; a leftover
    // background child must not hold a finished session open until the hard timeout. The provider tree is
    // terminated when the run settles ("run ended" below), which also ends that child.
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let graceUp: Promise<IteratorResult<NormalizedEvent>> | undefined;
    try {
      for (;;) {
        // Race the next event against the abort signal so a truly hung iterator
        // (a stalled provider) still yields to a tick-driven timeout/cancel.
        const next = this.trackNext(iter.next());
        const step = await Promise.race([
          next,
          this.abort.promise.then(() => ({ done: true, value: undefined }) as IteratorResult<NormalizedEvent>),
          ...(graceUp ? [graceUp] : []),
        ]);
        if (step.done || this.tickPlan) break;
        const event = step.value;
        if (firstEvent) {
          const unproven = this.profileRuntimeProblem(event);
          if (unproven) {
            // M3 S5: the provider's own startup inventory contradicts (or never stated) the
            // verified profile. Recorded for the operator, then failed before RUNNING.
            this.recordEvents([event]);
            clearInterval(heartbeat);
            await safeCancel(adapter, handle);
            const cp = await this.attemptCheckpoint("cancel");
            return this.finalize("STARTING", "FAILED", {
              failure: { kind: SessionRunner.UNENFORCEABLE, retryable: false, message: unproven },
              checkpoint: cp,
            });
          }
          this.transition("STARTING", "RUNNING", { providerStartAcked: true });
          this.releaseStartSlot();
          firstEvent = false;
          this.reportFirstEvent(adapter, handle);
          const { worktree } = this.request.context;
          if (worktree) this.commandChanges = CommandChanges.watch(worktree.repoPath, worktree.worktreePath).catch(() => undefined);
        }
        this.observe(event);
        if (event.type === "run.ended" && !graceUp) {
          graceUp = new Promise((resolve) => {
            graceTimer = setTimeout(() => resolve({ done: true, value: undefined }), this.runner.endedGraceMs);
          });
        }
        const gate = await this.evaluateToolGate(event, adapter);
        const directive = evaluateGuards(this.snapshot, { kind: "event", event, atMs: this.runner.clock(), gate });
        const nontrivial = directive.action !== "continue";

        // Co-commit the triggering event, the guard.decision audit event and the
        // pending directive in ONE transaction (§4). The directive flips to
        // `applied` only after its action succeeds; a crash between leaves a
        // `pending` row for the Phase 7 replay worker.
        let directiveId: number | undefined;
        this.recordEvents(
          nontrivial ? [event, this.guardDecisionEvent(directive)] : [event],
          nontrivial
            ? (durable) => {
                directiveId = this.d.store.recordPendingDirective(
                  this.sessionId,
                  durable[0]!.seq,
                  directive.guard,
                  directive.action,
                  directive,
                );
              }
            : undefined,
        );
        this.d.store.renewLease(this.sessionId, this.lease);

        if (nontrivial) {
          const planned = await this.applyDirective(directive, adapter, handle);
          if (directiveId !== undefined) this.d.store.markDirectiveApplied(directiveId);
          if (planned) {
            terminalPlan = planned;
            break;
          }
        }
        // After the directive: nothing may wait between an event and what the guard decided about it.
        await this.recordCommandChanges(event);
        // K9 observation only — a turn boundary (or a provider auto-compaction we
        // just witnessed) is the cue to sample live context. No intervention.
        // ponytail: samples on every assistant message; add a min-interval
        // throttle if event volume ever matters.
        if (event.type === "context.compaction.observed") this.lastCompactionAtMs = this.runner.clock();
        if (event.type === "message" || event.type === "context.compaction.observed") {
          const contextPlan = await this.sampleContext(adapter, handle);
          if (contextPlan) {
            terminalPlan = contextPlan;
            break;
          }
        }
        if (this.d.store.get(this.sessionId)?.cancelRequested) {
          this.cancelBy = "plane";
          terminalPlan = { kind: "cancel", by: this.cancelBy };
          break;
        }
      }
    } catch (err) {
      this.sawError = true;
      this.endedOk = false;
      this.recordEvents([
        { runId: this.sessionId as never, ts: this.iso(), type: "error", summary: redactMessage(err) },
      ]);
    } finally {
      clearInterval(heartbeat);
      if (graceTimer) clearTimeout(graceTimer);
      void this.commandChanges?.then((watch) => watch?.close());
      // Release a still-open iterator, and report the stream closed once it is (finding 5).
      void this.closeProviderStream();
    }
    if (this.fencedReason) throw new SessionFencedError(this.sessionId, this.fencedReason);
    terminalPlan ??= this.tickPlan;
    if (firstEvent && !terminalPlan) {
      // Stream never produced an event — treat provider start as unknown/failed.
      return this.finalizeFailure(
        "FAILED",
        { kind: "provider_fault", retryable: true, message: "provider stream never began" },
        "STARTING",
      );
    }
    if (firstEvent && terminalPlan) return this.finalizeBeforeStream(adapter, handle, terminalPlan);

    // --- decide the terminal state ---------------------------------
    if (!terminalPlan) {
      if (this.endedOk === true) {
        terminalPlan = { kind: "verify" };
      } else if (this.rerouteReason) {
        // Execution evidence says the selected assistant/model is unsuitable —
        // yield a structured RerouteRequest; only the plane's router acts (H-I1).
        terminalPlan = { kind: "yield", yieldKind: "reroute" };
      } else if (this.sawError) {
        terminalPlan = {
          kind: "fail",
          failure:
            this.embeddedFailure ?? {
              kind: "provider_fault",
              retryable: true,
              message: "provider session ended with an error",
            },
        };
      } else {
        terminalPlan = {
          kind: "fail",
          failure: { kind: "provider_fault", retryable: false, message: "provider session ended without completing" },
        };
      }
    }

    return this.carryOut(terminalPlan, adapter, handle);
  }

  // --- terminal execution ------------------------------------------------

  private async carryOut(plan: TerminalPlan, adapter: AgentAdapter, handle: RunHandle): Promise<ExecutionResult> {
    if (plan.kind === "verify") return this.verifyThenComplete();

    // cancel / fail / yield: stop the provider, attempt a checkpoint, terminalize.
    await safeCancel(adapter, handle);
    const checkpoint = await this.attemptCheckpoint(
      plan.kind === "cancel" ? "cancel" : plan.kind === "yield" && plan.yieldKind === "context" ? "context" : "handoff",
    );

    if (plan.kind === "cancel") {
      const from = this.d.store.get(this.sessionId)!.state;
      return this.finalize(from, "CANCELLED", {
        cancellation: { requestedBy: plan.by, at: this.iso() },
        checkpoint,
      });
    }
    if (plan.kind === "fail") {
      const to: TerminalSessionState = plan.failure.kind === "timeout" ? "TIMED_OUT" : "FAILED";
      const from = this.d.store.get(this.sessionId)!.state;
      return this.finalize(from, to, { failure: plan.failure, checkpoint });
    }
    // yield: assemble the handoff/reroute envelope from the immutable checkpoint
    // snapshot and commit it INSIDE the terminal transaction (§7, §8).
    const from = this.d.store.get(this.sessionId)!.state;
    let extra: ((db: Db) => void) | undefined;
    let envelopeId: string | undefined;
    if (checkpoint.checkpointId && this.d.handoff) {
      const { envelope, sourceSessionId } = this.d.handoff.deriveEnvelope(checkpoint.checkpointId, {
        reason:
          plan.yieldKind === "context"
            ? "the previous session reached its context limit and checkpointed"
            : (this.rerouteReason ?? "session yielded"),
        fromAssistantId: this.request.assistantId,
        deriveNextAction: plan.yieldKind === "context",
      });
      envelopeId = envelope.envelopeId;
      extra = (db) => this.d.handoff!.insertEnvelope(db, envelope, { sourceSessionId });
    }
    // `contextYield` is set by the only producer of this plan (the guard). A
    // missing one would mean a context yield with no observation behind it — fall
    // back to the ordinary handoff yield rather than assert a truth we lack.
    if (plan.yieldKind === "context" && this.contextYield) {
      // K11: a healthy, checkpoint-anchored continuation point. The Harness
      // proposes no successor (H-I1) and the Control Plane owns what happens
      // next; `context.yield` is the append-only witness that it happened.
      const detail: ContextYieldRequest = {
        sessionId: this.sessionId as ContextYieldRequest["sessionId"],
        taskId: this.request.taskId,
        reason: "critical_context_pressure",
        checkpointId: checkpoint.checkpointId,
        envelopeId,
        observation: this.contextYield.observation,
      };
      this.recordEvents([
        {
          runId: this.sessionId as never,
          ts: this.iso(),
          type: "context.yield",
          summary: `Context yield: ${this.contextYield.reason}`,
          payload: {
            reason: detail.reason,
            checkpointId: checkpoint.checkpointId,
            envelopeId,
            gitRef: checkpoint.gitRef,
            observation: { ...detail.observation },
          } as unknown as Record<string, unknown>,
        },
      ]);
      return this.finalize(from, "YIELDED", { yield: { kind: "context", detail }, checkpoint, extra });
    }
    const kind = plan.yieldKind === "context" ? "handoff" : plan.yieldKind;
    const detail =
      kind === "reroute" ? this.buildReroute(checkpoint.checkpointId) : this.buildHandoff(envelopeId);
    return this.finalize(from, "YIELDED", {
      yield: { kind, detail: kind === "limit" ? { ...detail, quota: this.limitQuota } : detail },
      checkpoint,
      extra,
    });
  }

  /**
   * Heartbeat tick (only meaningful while RUNNING, not during AWAITING_APPROVAL
   * where the clocks are paused, §5). Renews the lease and evaluates the
   * time-based guards; a trip records `tickPlan` and aborts the provider stream.
   */
  private async onTick(adapter: AgentAdapter, handle: RunHandle | undefined): Promise<void> {
    if (this.ticking || this.tickPlan || this.fencedReason) return;
    // The heartbeat is detached from execute()'s own lifecycle (§9's fencing
    // requires it to keep firing even while a provider stream is stalled), so
    // a tick can still be in flight after whoever owns the store has closed
    // it (production never does; the eval harness closes per-scenario). Once
    // closed there is no session left to guard — treat it like one that no
    // longer exists, the same tolerance `!session` already gets below.
    if (!this.d.store.open) return;
    this.ticking = true;
    try {
      const session = this.d.store.get(this.sessionId);
      if (!session) return;
      // F2: someone else (recovery) owns the session now. Checked before the
      // liveness gate below, so a runner whose provider died and whose adapter
      // never ends the stream still unwinds instead of hanging.
      if (session.leaseToken !== this.lease) {
        await this.fence(adapter, handle, "lease taken over");
        return;
      }
      if (session.state !== "RUNNING" && session.state !== "STARTING") return;
      if (handle) this.observeProcess(adapter, handle);
      // F1: the lease rides the provider process's liveness. A process the
      // kernel sees exit stops renewing; the stream's end settles the session,
      // and if the adapter never ends it, the sweeper does.
      if (this.proc && !this.proc.alive()) {
        if (!this.procExitReported) {
          this.procExitReported = true;
          this.d.log?.("provider process exited; lease renewal stopped", { sessionId: this.sessionId, providerPid: this.proc.pid, state: session.state });
        }
        return;
      }
      if (!this.d.store.renewLease(this.sessionId, this.lease)) {
        await this.fence(adapter, handle, "lease renewal refused");
        return;
      }
      if (session.state === "STARTING") this.reportSilence();

      if (session.cancelRequested) {
        this.cancelBy = "plane";
        this.tickPlan = { kind: "cancel", by: "plane" };
      } else {
        const d = evaluateGuards(this.snapshot, { kind: "tick", atMs: this.runner.clock() });
        if (d.action === "cancel" && d.failure) {
          this.tickPlan = {
            kind: "fail",
            failure: { kind: d.failure.kind, retryable: d.failure.retryable, message: d.reason },
          };
        }
      }
      if (this.tickPlan) {
        this.abort.resolve();
        if (handle) await safeCancel(adapter, handle);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** F2: stop driving a session this runner no longer owns, and take its provider tree down. */
  private async fence(adapter: AgentAdapter, handle: RunHandle | undefined, reason: string): Promise<void> {
    if (this.fencedReason) return;
    this.fencedReason = reason;
    this.d.log?.("session fenced", { sessionId: this.sessionId, reason, providerPid: this.proc?.pid });
    this.abort.resolve();
    if (handle) await safeCancel(adapter, handle);
    await this.d.processes?.terminate(this.sessionId, `fenced: ${reason}`);
  }

  /** Pick up the adapter's process once it exists; register it with the kernel tracker. */
  private observeProcess(adapter: AgentAdapter, handle: RunHandle): void {
    if (this.proc) return;
    const proc = adapter.providerProcess?.(handle);
    if (!proc) return;
    this.proc = proc;
    this.d.processes?.track(this.sessionId, proc);
    this.d.log?.("provider spawned", { sessionId: this.sessionId, providerPid: proc.pid, spawnedAt: proc.spawnedAt,
      launchToSpawnMs: Date.parse(proc.spawnedAt) - this.launchAtMs });
  }

  private reportFirstEvent(adapter: AgentAdapter, handle: RunHandle): void {
    this.observeProcess(adapter, handle);
    const now = this.runner.clock();
    this.d.log?.("provider first event", {
      sessionId: this.sessionId,
      providerPid: this.proc?.pid,
      spawnedAt: this.proc?.spawnedAt,
      firstEventAt: new Date(now).toISOString(),
      spawnToFirstEventMs: this.proc ? now - Date.parse(this.proc.spawnedAt) : undefined,
      launchToFirstEventMs: now - this.launchAtMs,
    });
  }

  /** A tick tripped before the stream began — the session is still STARTING. */
  private async finalizeBeforeStream(
    adapter: AgentAdapter,
    handle: RunHandle | undefined,
    terminalPlan: TerminalPlan,
  ): Promise<ExecutionResult> {
    if (handle) await safeCancel(adapter, handle);
    const to: TerminalSessionState =
      terminalPlan.kind === "cancel"
        ? "CANCELLED"
        : terminalPlan.kind === "fail" && terminalPlan.failure.kind === "timeout"
          ? "TIMED_OUT"
          : "FAILED";
    const cp = await this.attemptCheckpoint("cancel");
    return this.finalize("STARTING", to, {
      failure: terminalPlan.kind === "fail" ? terminalPlan.failure : undefined,
      cancellation: terminalPlan.kind === "cancel" ? { requestedBy: terminalPlan.by, at: this.iso() } : undefined,
      checkpoint: cp,
    });
  }

  /** Records the in-flight `next()` and whether it finished the stream. */
  private trackNext(next: Promise<IteratorResult<NormalizedEvent>>): Promise<IteratorResult<NormalizedEvent>> {
    const s = this.stream;
    if (!s) return next;
    s.inFlight = next;
    next.then((r) => { if (s.inFlight === next) s.inFlight = undefined; if (r.done) s.ended = true; },
      () => { if (s.inFlight === next) s.inFlight = undefined; s.ended = true; });
    return next;
  }

  /**
   * #268 review finding 5: reports this session's provider stream closed to its attempt once it
   * really is. A stream that already finished reports at once (before the session's terminal
   * transition, so that settles the attempt as before). Otherwise (#272 review) `iter.return()` is
   * asked at once, beside any `next()` still in flight, since a `return()` may be what unblocks it.
   * The stream is closed when that `next()` finishes the stream or fails, or `return()` settles
   * with `done: true` (a result that omits `done`, or yields, is not a close) or fails. If neither closed it (a `return()` that yields a
   * cleanup event), the stream is read to its end. Never awaited by a caller for longer than a
   * tick: a hung provider stays unproven, and its attempt goes `ambiguous` past `stopEvidenceMs`.
   * Idempotent.
   */
  closeProviderStream(): Promise<void> {
    const s = this.stream;
    if (!s) return Promise.resolve();
    if (s.closing) return s.closing;
    s.closing = (async () => {
      try {
        if (s.ended) return;
        if (!s.handle) {
          if (!s.call) return;
          s.handle = await s.call; // a rejected call holds no stream (the catch below)
        }
        if (s.ended) return;
        const iter = s.iter ?? s.adapter.events(s.handle)[Symbol.asyncIterator]();
        const signals: Promise<boolean>[] = [];
        if (s.inFlight) signals.push(s.inFlight.then((r) => r.done === true, () => true));
        if (iter.return) signals.push(Promise.resolve(iter.return(undefined)).then((r) => r?.done === true, () => true));
        const closed = await new Promise<boolean>((resolve) => {
          let left = signals.length;
          if (!left) return resolve(false);
          for (const sig of signals) void sig.then((c) => { if (c) resolve(true); else if (--left === 0) resolve(false); });
        });
        if (closed) return;
        for (;;) { if ((await iter.next()).done) return; }
      } catch {
        // A stream that failed, or an adapter that no longer knows the run, is closed.
      } finally {
        try { this.d.store.providerStreamClosed(s.attemptId); } catch { /* the sweep re-reads the attempt */ }
      }
    })();
    return s.closing;
  }

  releaseStartSlot(): void {
    this.releaseStart?.();
    this.releaseStart = null;
  }

  private reportSilence(): void {
    const now = this.runner.clock();
    if (now - this.lastSilenceReportMs < SILENCE_REPORT_MS || now - this.launchAtMs < SILENCE_REPORT_MS) return;
    this.lastSilenceReportMs = now;
    this.d.log?.("provider silent: no first event yet", {
      sessionId: this.sessionId, providerPid: this.proc?.pid, alive: this.proc?.alive(), silentMs: now - this.launchAtMs,
    });
  }

  private async verifyThenComplete(): Promise<ExecutionResult> {
    // An assistant that ran out its own time gets no more of it by finishing late.
    if (this.runner.clock() < this.hardDeadlineMs()) this.checksSinceMs = this.runner.clock();
    let prepared: PreparedVerification | undefined;
    let specs = this.request.verification;
    if (this.d.verificationCoordinator) {
      try {
        const supervised = await this.supervise((signal) =>
          this.d.verificationCoordinator!.prepare(this.sessionId, this.request, signal));
        if (supervised.kind !== "result") {
          return this.completeInterruptedVerification(supervised.kind, "RUNNING");
        }
        prepared = supervised.result;
        this.validatePrepared(prepared);
        specs = prepared.checks;
      } catch (error) {
        if (error instanceof SessionFencedError) throw error;
        const check = {
          checkId: "preflight:coordinator",
          name: "verification coordination",
          kind: "review" as const,
          required: true,
          status: "blocked" as const,
          passed: false as const,
          summary: `verification coordination blocked: ${redactMessage(error)}`,
        };
        const interrupted = this.enterVerifying();
        if (interrupted) return this.completeInterruptedVerification(interrupted, this.d.store.get(this.sessionId)!.state as "RUNNING" | "VERIFYING");
        return this.completeVerification({ evaluation: preflightEvaluation(check), artifacts: [] });
      }
    }
    const interrupted = this.enterVerifying();
    if (interrupted) return this.completeInterruptedVerification(interrupted, this.d.store.get(this.sessionId)!.state as "RUNNING" | "VERIFYING");
    let verificationRun: VerificationRunResult | undefined;
    if (prepared) {
      const claimToken = `${this.runner.owner}:${this.sessionId}`;
      let claimed = false;
      try {
        this.d.verificationCoordinator!.claim(prepared, claimToken);
        claimed = true;
        if (prepared.preflightFailure) {
          verificationRun = { evaluation: preflightEvaluation(prepared.preflightFailure), artifacts: [] };
        } else {
          const supervised = await this.superviseVerification(specs, prepared);
          if (supervised.kind !== "result") {
            this.interruptVerification(prepared, claimToken, supervised.kind);
            return this.completeInterruptedVerification(supervised.kind, "VERIFYING");
          }
          verificationRun = supervised.result;
        }
        verificationRun ??= { evaluation: evaluationResult([]), artifacts: [] };
        const stored = this.d.verificationCoordinator!.complete(
          prepared,
          claimToken,
          verificationRun.evaluation,
          verificationRun.artifacts,
        );
        verificationRun = { evaluation: stored.evaluation!, artifacts: stored.artifacts };
      } catch (error) {
        if (error instanceof SessionFencedError) throw error; // whoever took the session settles its verification too
        if (claimed) this.interruptVerification(prepared, claimToken, "verification lifecycle failure");
        verificationRun = { evaluation: preflightEvaluation({
          checkId: "preflight:lifecycle",
          name: "verification lifecycle",
          kind: "review",
          required: true,
          status: "blocked",
          passed: false,
          summary: `verification lifecycle blocked: ${redactMessage(error)}`,
        }), artifacts: [] };
      }
    } else {
      const supervised = await this.superviseVerification(specs);
      if (supervised.kind !== "result") {
        return this.completeInterruptedVerification(supervised.kind, "VERIFYING");
      }
      verificationRun = supervised.result;
    }
    return this.completeVerification(verificationRun, prepared?.install);
  }

  private async completeVerification(verificationRun: VerificationRunResult | undefined, saved?: PreparedVerification["install"]): Promise<ExecutionResult> {
    const verification = verificationRun?.evaluation;
    if (verification) {
      this.recordEvents([
        {
          runId: this.sessionId as never,
          ts: this.iso(),
          type: "verification.result",
          summary: verification.passed ? "verification passed" : "verification failed",
          payload: { passed: verification.passed, checks: verification.checks },
        },
      ]);
    }
    // The saved tree is the one we tested. Never stage output from the install or a project script.
    if (saved) {
      const checkpoint = { attempted: true, committed: true, checkpointId: saved.checkpointId, gitRef: saved.gitRef };
      const interrupted = this.currentVerificationInterruption();
      if (interrupted) return this.completeInterruptedVerification(interrupted, "VERIFYING", checkpoint, verificationRun);
      return this.finalize("VERIFYING", "COMPLETED", { verification, verificationArtifacts: verificationRun?.artifacts, checkpoint });
    }
    const checkpointResult = await this.supervise(() => this.attemptCheckpoint("completion"));
    if (checkpointResult.kind !== "result") {
      return this.completeInterruptedVerification(checkpointResult.kind, "VERIFYING", {
        attempted: true,
        committed: false,
      }, verificationRun);
    }
    const interrupted = this.currentVerificationInterruption();
    if (interrupted) {
      return this.completeInterruptedVerification(interrupted, "VERIFYING", checkpointResult.result, verificationRun);
    }
    const checkpoint = checkpointResult.result;
    // outcome is "completed" even when verification.passed === false (H-I6):
    // the Control Plane, not the Harness, decides the task verdict.
    return this.finalize("VERIFYING", "COMPLETED", {
      verification,
      verificationArtifacts: verificationRun?.artifacts,
      checkpoint,
    });
  }

  private async completeInterruptedVerification(
    kind: "cancelled" | "deadline",
    from: "RUNNING" | "VERIFYING",
    checkpoint: ExecutionResult["checkpoint"] = { attempted: false, committed: false },
    completedVerification?: VerificationRunResult,
  ): Promise<ExecutionResult> {
    // With a separate checks budget the agent finished in time. Even if preparation
    // or the completion checkpoint ran out of time, preserve that result for the plane.
    const checksExpired = kind === "deadline" && this.ownChecksMs() !== undefined;
    if (checksExpired && from === "RUNNING") {
      this.transition("RUNNING", "VERIFYING");
      from = "VERIFYING";
    }
    const verificationRun = completedVerification ?? (checksExpired
      ? this.blockedChecks(this.request.verification, this.checksTimeoutReason())
      : interruptedVerification(kind, this.endedChecks));
    // requestCancel is deliberately an out-of-band durable write and bumps the
    // session version so the active owner wakes up. Rebase before recording the
    // terminal verification evidence under our still-live lease.
    this.version = this.d.store.get(this.sessionId)!.version;
    // A completed coordinator run has already emitted and durably stored its
    // canonical evidence. Preserve it when only settlement/checkpointing is
    // interrupted; do not replace it with contradictory synthetic evidence.
    if (!completedVerification) {
      this.recordEvents([{
        runId: this.sessionId as never,
        ts: this.iso(),
        type: "verification.result",
        summary: kind === "deadline" ? "verification timed out" : "verification cancelled",
        payload: { passed: false, checks: verificationRun.evaluation.checks },
      }]);
    }
    this.version = this.d.store.get(this.sessionId)!.version;
    if (checksExpired) return this.finalize(from, "COMPLETED", {
      verification: verificationRun.evaluation, verificationArtifacts: verificationRun.artifacts, checkpoint,
    });
    return this.finalize(from, kind === "deadline" ? "TIMED_OUT" : "CANCELLED", {
      ...(kind === "deadline"
        ? { failure: { kind: "timeout" as const, retryable: true, message: "session hard deadline reached during verification" } }
        : { cancellation: { requestedBy: "plane" as const, at: this.iso() } }),
      verification: verificationRun.evaluation,
      verificationArtifacts: verificationRun.artifacts,
      checkpoint,
    });
  }

  private currentVerificationInterruption(): "cancelled" | "deadline" | undefined {
    const live = this.d.store.get(this.sessionId)!;
    this.version = live.version;
    if (live.cancelRequested) return "cancelled";
    if (this.runner.clock() >= this.hardDeadlineMs()) return "deadline";
    return undefined;
  }

  private enterVerifying(): "cancelled" | "deadline" | undefined {
    const before = this.currentVerificationInterruption();
    if (before) return before;
    try {
      this.transition("RUNNING", "VERIFYING");
    } catch (error) {
      // A durable cancel can win the tiny window between the read above and
      // the transition CAS. Treat that wakeup as arbitration, not failure.
      const raced = this.currentVerificationInterruption();
      if (raced) return raced;
      throw error;
    }
    return this.currentVerificationInterruption();
  }

  private validatePrepared(prepared: PreparedVerification): void {
    if (prepared.sessionId !== this.sessionId ||
        prepared.executionRequestId !== this.request.executionRequestId ||
        !prepared.planRevisionId || !prepared.verificationRunId ||
        prepared.checks.some((check) => !check.checkId)) {
      throw new Error("verification coordinator returned a mismatched session/request/revision binding");
    }
  }

  private interruptVerification(prepared: PreparedVerification, claimToken: string, reason: string): void {
    try { this.d.verificationCoordinator!.interrupt(prepared, claimToken, reason); }
    catch { /* best effort: terminal H-I3 result must still be written */ }
  }

  private checkPhase(note: "checks_waiting" | "checks_running"): void {
    this.recordEvents([{ runId: this.sessionId as never, ts: this.iso(), type: "phase",
      summary: note === "checks_waiting" ? "Checks wait for another mission's checks" : "Checking", payload: { note } }]);
  }

  private async superviseVerification(specs: ExecutionRequest["verification"], prepared?: PreparedVerification): Promise<
    | { kind: "result"; result: VerificationRunResult | undefined }
    | { kind: "cancelled" }
    | { kind: "deadline" }
  > {
    const allowance = this.ownChecksMs();
    let release: (() => void) | undefined;
    const install = prepared?.install;
    let authority = this.d.authority;
    try {
      // Preparation has already removed unchanged and dependency-blocked checks.
      if (specs.some(isProjectCheck) && this.request.policy.runAs !== "agent" && this.request.runSpec.isolation !== "review") {
        const wait = allowance === undefined ? Math.min(PROJECT_CHECK_WAIT_MS, this.hardDeadlineMs() - this.runner.clock()) : PROJECT_CHECK_WAIT_MS;
        const waiting = this.runner.projectChecks.busy;
        if (waiting) this.checkPhase("checks_waiting");
        const turn = await this.supervise(signal => this.runner.projectChecks.acquire(signal), wait);
        if (turn.kind === "cancelled") return turn;
        if (turn.kind === "deadline") return wait === PROJECT_CHECK_WAIT_MS
          ? { kind: "result", result: this.blockedChecks(specs, CHECK_QUEUE_TIMEOUT) } : turn;
        release = turn.result;
        // A stop or lease transfer can precede the next supervision poll.
        if (!this.d.store.renewLease(this.sessionId, this.lease)) throw new SessionFencedError(this.sessionId, "lease lost during verification");
        if (allowance !== undefined) this.checksSinceMs = this.runner.clock();
        const interruption = this.currentVerificationInterruption();
        if (interruption) return { kind: interruption };
        if (waiting || install) this.checkPhase("checks_running");
        if (install) {
          const setup = await this.supervise(signal => install.turn.start(this.request.context.worktree!, install.gitRef, signal,
            () => this.hardDeadlineMs() - this.runner.clock(), event => {
              if (signal.aborted || this.currentVerificationInterruption()) return;
              this.recordEvents([{ runId: this.sessionId as never, ts: this.iso(), type: "phase",
                summary: `Package install ${event.ok ? "completed" : "failed"} for main ${event.commit} in ${event.durationMs} ms`,
                payload: { note: "checks_install", ...event } }]);
            }).catch(() => "The package install could not run"));
          if (setup.kind === "cancelled") return setup;
          if (setup.kind === "deadline") return { kind: "result", result: this.blockedChecks(specs, INSTALL_TIMEOUT) };
          if (this.currentVerificationInterruption() === "cancelled") return { kind: "cancelled" };
          if (typeof setup.result === "string") {
            const reason = setup.result;
            prepared!.outcomes = [...(prepared!.outcomes ?? []), ...specs.filter(isProjectCheck).map(check => ({
              checkId: check.checkId, name: check.name, kind: check.kind, required: check.required,
              passed: false as const, status: "blocked" as const, summary: reason,
            }))];
            specs = specs.filter(check => !isProjectCheck(check));
          } else authority = setup.result;
        }
      }
      const run = await this.supervise((signal) => this.runVerification(specs, signal, authority));
      // Complete the durable verification run with the checks that actually ended.
      if (run.kind === "deadline" && allowance !== undefined) {
        return { kind: "result", result: this.blockedChecks(specs, this.checksTimeoutReason()) };
      }
      return run;
    } finally {
      try { install?.turn.close(); } finally { release?.(); }
    }
  }

  private ownChecksMs(): number | undefined {
    return this.checksSinceMs === undefined ? undefined : this.request.policy.timeout.verificationMs;
  }

  private checksTimeoutReason(): string {
    return checkTimeout(this.ownChecksMs()!);
  }

  private blockedChecks(specs: ExecutionRequest["verification"], summary: string): VerificationRunResult {
    const checks = [...this.endedChecks];
    for (const spec of specs.slice(checks.length)) {
      checks.push({ checkId: spec.checkId, name: spec.name, kind: spec.kind, required: spec.required,
        status: "blocked", passed: false, summary });
    }
    if (!checks.some(c => c.required && c.status === "blocked")) {
      checks.push({ checkId: "verification:deadline", name: "verification supervision", kind: "review",
        required: true, status: "blocked", passed: false, summary });
    }
    return { evaluation: evaluationResult(checks), artifacts: [] };
  }

  private async supervise<T>(operation: (signal: AbortSignal) => Promise<T>, remaining = this.hardDeadlineMs() - this.runner.clock()): Promise<
    | { kind: "result"; result: T }
    | { kind: "cancelled" }
    | { kind: "deadline" }
  > {
    const controller = new AbortController();
    if (remaining <= 0) return { kind: "deadline" };
    const run = operation(controller.signal)
      .then((result) => ({ kind: "result" as const, result }));
    // Consume a provider that ignores AbortSignal and settles after the race.
    void run.catch(() => {});
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (result: { kind: "result"; result: T } | { kind: "cancelled" } | { kind: "deadline" }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearInterval(cancelPoll);
        if (result.kind !== "result") controller.abort(result.kind);
        resolve(result);
      };
      const deadline = setTimeout(() => finish({ kind: "deadline" }), remaining);
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearInterval(cancelPoll);
        controller.abort("failed");
        reject(error);
      };
      const cancelPoll = setInterval(() => {
        if (!this.d.store.open) return;
        // The heartbeat ended with the provider's stream, and checks can run for many minutes: without a renewal
        // the sweeper takes the session after one lease, throws the result away and leaves the checks running.
        if (!this.d.store.renewLease(this.sessionId, this.lease)) {
          this.fencedReason ??= "lease lost during verification";
          return fail(new SessionFencedError(this.sessionId, this.fencedReason));
        }
        if (this.d.store.get(this.sessionId)?.cancelRequested) finish({ kind: "cancelled" });
      }, this.runner.pollMs);
      // Provider registry normally contains provider errors; infrastructure
      // failures are converted by the lifecycle catch above.
      void run.then(finish, fail);
    });
  }

  // --- pipeline helpers -----------------------------------------------

  private checkEnforceability(manifest: CapabilityManifest | null): string | undefined {
    const p = this.request.policy;
    const h = manifest?.harness;
    const adapter = this.d.registry.adapter(this.request.assistantId);
    const canRelay = h?.approvalRelay ?? typeof adapter.send === "function";

    if (p.approval.mode === "prompt-on-escalation" && !canRelay) {
      return "approval mode prompt-on-escalation requires an adapter that can relay answers";
    }
    if (p.tools.mode === "preventive" && h?.toolGating !== "preventive") {
      return "tools.mode preventive requires a manifest toolGating: preventive";
    }
    if (p.budget.enforcement === "bounded") {
      if (!h || h.usageAccounting === "none" || !h.usageReporting) {
        return "budget.enforcement bounded requires a proven quantitative usage-reporting contract";
      }
      if (p.budget.maxCostUsd !== undefined) {
        // H-I10 / standing deferral #3. K7 adds price EVIDENCE, not an
        // enforcement tariff, so this rejection stands. Closing it needs all
        // five gates (kernel-services §4.4.5): (1) an applicable tariff whose
        // `appliesTo` matches the serving provider and account kind, (2) a
        // KNOWN resolved model identity, (3) proven `usageReporting`
        // conformance (deferral #4), (4) declared reporting latency and
        // overshoot bounds, (5) non-model call costs priced or scoped out.
        // A catalog price, a model family or an estimate authorizes none of it.
        return "bounded cost caps are not enforceable yet (catalog price evidence is not an enforcement tariff) — use a token cap or advisory mode";
      }
    }
    const declaresSandbox = h?.processIsolation === "os-sandbox" || h?.processIsolation === "provider-sandbox";
    if (p.isolation.required === "full" && !declaresSandbox) {
      return "isolation.required full requires an OS/provider process sandbox that this adapter does not declare";
    }
    // `partial` = the Harness's own worktree + profile discipline is in force:
    // it needs BOTH the workspace authority AND a request worktree for it to
    // bind to. Without that (and without a declared sandbox) the achievable tier
    // is only `ambient` — reject rather than report a tier we cannot back (H-I10).
    const worktreeDiscipline = !!this.d.authority && !!this.request.context.worktree;
    if (p.isolation.required === "partial" && !worktreeDiscipline && !declaresSandbox) {
      return "isolation.required partial requires the workspace authority bound to a request worktree, or a declared sandbox";
    }
    if ((this.request.context.secretRefs?.length ?? 0) > 0 && !this.d.secretResolver) {
      return "request names secretRefs but no secret resolver is configured to resolve them at launch";
    }
    const isolated = this.request.runSpec.isolation === "review";
    if (this.d.taskIsReview?.(this.request.taskId) && !isolated) return "the task is a review but this request does not carry the review isolation";
    if (isolated && h?.reviewIsolation !== true) return "a review requires an adapter that can run without connectors, plugins and hooks";
    if (isolated && p.approval.mode !== "read-only") return "a review runs read-only";
    if (this.d.taskRunAs?.(this.request.taskId) === "agent" && p.runAs !== "agent") {
      return "the task runs as the agent user but this request does not carry policy.runAs agent";
    }
    if (p.runAs === "agent") {
      if (!this.d.agentUser) return "policy.runAs agent requires execution.agentUser, which this workspace does not configure";
      if (h?.agentUser !== true) return "policy.runAs agent requires an adapter that can launch as the agent user";
      if (!this.request.context.worktree) return "policy.runAs agent requires a request worktree: the agent user cannot reach the workspace directory";
      if ((this.request.context.secretRefs?.length ?? 0) > 0) return "policy.runAs agent carries no secrets: the request names secretRefs";
    }
    return undefined;
  }

  /** The runSpec the adapter actually receives — policy-derived gate + idempotency key (§6). */
  private effectiveRunSpec(attemptId?: string) {
    const p = this.request.policy;
    return {
      ...this.request.runSpec,
      toolPolicy:
        p.tools.allow || p.tools.deny || p.tools.mode === "preventive"
          ? { allow: p.tools.allow, deny: p.tools.deny, mode: p.tools.mode }
          : undefined,
      runControl: { executionRequestId: this.request.executionRequestId, sessionId: this.sessionId },
      ...(this.verifiedProfile ? { profile: this.verifiedProfile } : {}),
      // The scope is named after the attempt (qcq-04b, packet 2.6.1), so a stop, a crash reap and the
      // exit proof can address it; a session with no attempt keeps the session's name.
      ...(p.runAs === "agent" ? { runAs: { kind: "agent" as const, unit: attemptId ?? this.sessionId } } : {}),
      ...this.plannedEffortSpec(),
    };
  }

  /** `{ effort }` when the workspace applies planned effort and this request's decision planned one. */
  private plannedEffortSpec(): { effort?: string } {
    const effort = this.d.plannedEffort?.(this.request);
    return effort !== undefined ? { effort } : {};
  }

  /**
   * M3 (plan §3.4): prepare → provision → verify for a revision-bound request. Returns the failure
   * to settle with, or undefined to continue. Fidelity `none` is never silent: an adapter with no
   * lifecycle, or one that cannot deliver this revision, records `provisioning.ambient`, and a
   * revision that requested `isolated` fails instead.
   */
  private async provisionProfile(adapter: AgentAdapter): Promise<ExecutionFailure | undefined> {
    const revisionId = this.request.compositionRevisionId;
    const deps = this.d.provisioning;
    if (!revisionId || !deps) return undefined;
    const unenforceable = (message: string): ExecutionFailure => ({ kind: SessionRunner.UNENFORCEABLE, retryable: false, message });
    const loaded = deps.load(revisionId);
    if (!loaded) return unenforceable(`composition revision ${revisionId} is not persisted; nothing to provision from`);
    const { spec, bundle, mcpServers } = loaded;
    const ambient = (reason: string): ExecutionFailure | undefined => {
      if (spec.provisioning.requested === "isolated") return unenforceable(`isolated provisioning was requested but ${reason}`);
      this.provisioningOutcome = { fidelity: "none" };
      this.recordEvents([{
        runId: this.sessionId as never, ts: this.iso(), type: "provisioning.ambient",
        summary: `no per-run profile: ${reason}; the run sees ambient config`,
        payload: { compositionRevisionId: revisionId, fidelity: "none", reason },
      }]);
      return undefined;
    };
    if (!adapter.prepare || !adapter.provision || !adapter.verify || !adapter.dispose) return ambient("the adapter has no provisioning lifecycle");

    let plan;
    try {
      // P0-A2: an agent run's profile lives where the agent user can read it and cannot write it.
      const agent = this.request.policy.runAs === "agent";
      if (agent && !this.d.agentUser) return unenforceable("policy.runAs agent has no agent profile root");
      const root = agent ? this.d.agentUser!.profilesRoot : deps.root;
      plan = await adapter.prepare({ spec, bundle, root: join(root, this.sessionId), sessionId: this.sessionId, ...(mcpServers ? { mcpServers } : {}), ...(agent ? { access: "group" as const } : {}) });
    } catch (err) {
      if (err instanceof ProvisioningError && (err.reason === "unsupported_asset" || err.reason === "unsupported_transport")) return ambient(err.message);
      return unenforceable(`provisioning refused: ${redactMessage(err)}`);
    }
    try {
      this.profile = { adapter, provisioned: await adapter.provision(plan) };
    } catch (err) {
      return unenforceable(`provisioning failed: ${redactMessage(err)}`);
    }
    let verification;
    try {
      verification = await adapter.verify(this.profile.provisioned);
    } catch (err) {
      return unenforceable(`profile verification threw: ${redactMessage(err)}`);
    }
    if (!verification.ok) {
      const failed = verification.checks.filter((c) => !c.ok).map((c) => `${c.name} (${c.detail})`);
      return unenforceable(`profile verification failed: ${failed.join("; ")}`);
    }
    // Forward-compatible with M3 S2: a revision that names its profile binds it.
    const wanted = spec.provisioning;
    if (wanted.profile_digest !== undefined && wanted.profile_digest !== verification.profileDigest) {
      return unenforceable(`verified profile ${verification.profileDigest} is not the revision's ${wanted.profile_digest}`);
    }
    const rank = { none: 0, ambient: 0, "select-only": 0, partial: 1, high: 1, full: 2 } as const;
    if (wanted.achieved !== undefined && rank[verification.fidelity] < rank[wanted.achieved]) {
      return unenforceable(`verified fidelity ${verification.fidelity} is below the revision's ${wanted.achieved}`);
    }
    if (this.profile.provisioned.plan.secretRefs.length > 0 && !deps.resolveSecret) {
      return unenforceable(`the profile's MCP servers name secret references (${this.profile.provisioned.plan.secretRefs.join(", ")}) but no secret resolver is configured to resolve them at launch`);
    }
    this.verifiedProfile = verifiedProfile(this.profile.provisioned, verification);
    this.provisioningOutcome = { fidelity: verification.fidelity, profileDigest: verification.profileDigest };
    const vp = this.verifiedProfile;
    const payload: ProvisioningVerifiedPayload = {
      compositionRevisionId: revisionId, harness: vp.harness, fidelity: vp.fidelity, profileDigest: vp.profileDigest,
      files: vp.files.map((f) => ({ ...f })), visible: [...vp.visible], excluded: [...vp.excluded], checks: vp.checks.map((c) => ({ ...c })),
    };
    this.recordEvents([{
      runId: this.sessionId as never, ts: this.iso(), type: "provisioning.verified",
      summary: `profile ${vp.profileDigest} verified (${vp.fidelity}, ${vp.harness}): ${vp.files.length} file(s)`,
      payload: { ...payload },
    }]);
    return undefined;
  }

  /**
   * M3: remove this session's profile once it has ended, however it ended. Never throws: a failed
   * dispose is logged and left to the crash sweep (M3 S3), and the session's result stands.
   */
  async disposeProfile(): Promise<void> {
    const owned = this.profile;
    if (!owned) return;
    this.profile = undefined;
    const { plan } = owned.provisioned;
    try {
      const { removed } = await owned.adapter.dispose!(owned.provisioned);
      this.d.recorder.appendSettled(this.sessionId, [{
        runId: this.sessionId as never, ts: this.iso(), type: "provisioning.disposed",
        summary: removed ? `profile ${plan.profileDigest} removed` : `profile ${plan.profileDigest} was already gone`,
        payload: { compositionRevisionId: plan.compositionRevisionId, profileDigest: plan.profileDigest, removed },
      }]);
    } catch (err) {
      this.d.log?.("provisioning dispose failed", { sessionId: this.sessionId, error: redactMessage(err) });
    }
  }

  /**
   * P0-2 (§C.2.3): the final launch check. Undefined = start the provider. A refusal is recorded
   * as a session event and returned; an admitted launch has its deadline recomputed here, so a
   * replayed request never runs under the timeout it was stored with.
   */
  private finalLaunchCheck(): { failure?: ExecutionFailure } | undefined {
    const hook = this.d.beforeProviderStart;
    if (!hook) return undefined;
    let verdict: ReturnType<NonNullable<RunnerDeps["beforeProviderStart"]>>;
    try {
      // The read half: a refusal here saves the preparation below. The authoritative pass runs inside
      // the provider-entry commit (qcq-04b, packet 2.4.1 step 3), which also charges the window.
      verdict = hook(this.request, this.sessionId, "precheck");
    } catch (err) {
      return { failure: { kind: "internal", retryable: false, message: `final launch check failed: ${redactMessage(err)}` } };
    }
    if (verdict && "refuse" in verdict) {
      this.recordLaunchRefused(verdict.refuse, verdict.detail);
      return {};
    }
    return undefined;
  }

  private recordLaunchRefused(reason: string, detail: string): void {
    this.recordEvents([{
      runId: this.sessionId as never, ts: this.iso(), type: "phase",
      summary: `launch refused at the final check: ${reason}`,
      payload: { note: "launch_refused", reason, detail },
    }]);
  }

  /**
   * The launch deadline `D` admitted by the commit (packet 2.4.1): this launch's own bound, a
   * duration on the runner's clock, replaces the request's for the runner's timer and the adapter's
   * `maxRuntimeMs`, so both end at `D`. Tighten only; a replayed request never keeps a stored bound.
   * Applied in the statements between the commit and the adapter call: no await, no I/O.
   */
  private applyLaunchDeadline(remainingMs: number, admittedMs: number, spec: RunSpec): void {
    const elapsedMs = this.runningMs();
    // A4: `D` is an absolute end (the window's close or the attempt budget), so no approval wait may
    // move it. The allowance is dropped: an approval wait counts against `D`, as before A4.
    // The checks count against `D` too, for the same reason.
    const { approvalWaitMs: _droppedPolicyWait, verificationMs: _droppedChecks, ...timeout } = this.request.policy.timeout;
    const { approvalWaitMs: _droppedEnvWait, ...env } = this.request.runSpec.env;
    const { approvalWaitMs: _droppedSpecWait, ...specEnv } = spec.env;
    this.request = {
      ...this.request,
      policy: { ...this.request.policy, timeout: { ...timeout, hardMs: Math.min(timeout.hardMs, elapsedMs + remainingMs) } },
      runSpec: { ...this.request.runSpec, env: { ...env, maxRuntimeMs: Math.min(env.maxRuntimeMs, remainingMs) } },
    };
    this.snapshot.policy = this.request.policy;
    spec.env = { ...specEnv, maxRuntimeMs: Math.min(specEnv.maxRuntimeMs, remainingMs) };
    this.recordEvents([{
      runId: this.sessionId as never, ts: this.iso(), type: "phase",
      summary: `launch admitted at the provider-entry commit; deadline in ${remainingMs} ms`,
      payload: { note: "launch_admitted", remainingMs, admittedMs },
    }]);
  }

  private async startProvider(adapter: AgentAdapter): Promise<RunHandle> {
    // qcq-04b (packet 2.6.1): the attempt's cgroup unit, when the adapter spawns into one and the
    // host can read it. Plane lane: the adapter wraps the spawn in `aos-att-<attempt>.scope`. Agent
    // lane: the wrapper's `aos-run-<attempt>.scope`. No unit: release at the end of the stream.
    const attempt = this.d.store.attemptOf(this.sessionId);
    const unit = attempt ? this.d.store.unitFor(attempt.attempt_id, adapter.scopedSpawn === true) : undefined;
    const spec = this.effectiveRunSpec(attempt?.attempt_id) as RunSpec;
    if (unit && this.request.policy.runAs !== "agent") spec.scope = { unit: unit.replace(/\.scope$/, "") };
    this.effectiveSpec = spec as RunSpec; // secretEnv is deleted in the finally below

    // Resolve secret REFERENCES at the launch boundary; values are transient,
    // injected by the adapter, dropped straight after (§3). Construction +
    // resolution happen INSIDE the try so a mid-resolution failure still runs
    // `broker.dispose()` (the broker also clears partial state on a failed
    // resolve). `secretRefs` with no resolver is rejected at Prepare.
    const refs = this.request.context.secretRefs ?? [];
    // M3 S4: a verified profile's MCP servers name their own references, resolved by their own
    // broker, which may resolve nothing else.
    const profileRefs = [...(this.verifiedProfile?.secretRefs ?? [])];
    let broker: SecretBroker | undefined;
    let profileBroker: SecretBroker | undefined;
    try {
      if (refs.length > 0 && this.d.secretResolver) {
        broker = new SecretBroker(this.d.secretResolver, refs);
        spec.secretEnv = broker.resolve(refs);
      }
      if (profileRefs.length > 0 && this.d.provisioning?.resolveSecret) {
        profileBroker = new SecretBroker(this.d.provisioning.resolveSecret, profileRefs);
        spec.secretEnv = { ...spec.secretEnv, ...profileBroker.resolve(profileRefs) };
      }
      let ref: ProviderSessionRef | undefined;
      if (this.request.origin.kind === "resume") {
        const prior = this.d.store.get(this.request.origin.sessionId as string);
        if (prior?.providerSessionRef && typeof adapter.resume === "function") ref = prior.providerSessionRef as ProviderSessionRef;
      }
      // qcq-04a (packet 2.4.1): the provider-entry commit, after every fallible preparation step
      // (the spec, both secret resolutions, the resume reference). The adapter call is the next
      // statement: no await, I/O or transaction between them.
      const hook = this.d.beforeProviderStart;
      let last: { refuse: string; detail: string } | undefined;
      let gated: number | undefined; // the autopilot's own bound: only then is this launch's deadline tightened
      const elapsedMs = this.runningMs();
      const entry = this.d.store.enterProvider(this.sessionId, this.lease, unit, {
        // The request's own runtime bound, as a duration read in the same synchronous stretch as the commit.
        runtimeBoundMs: Math.floor(Math.min(this.request.policy.timeout.hardMs - elapsedMs, this.request.runSpec.env.maxRuntimeMs)),
        ...(hook ? { autopilot: {
          check: () => {
            const v = hook(this.request, this.sessionId, "precheck");
            if (v && "refuse" in v) last = v;
            else if (v) gated = Math.floor(v.remainingMs);
            return v;
          },
          // Inside the commit's transaction, after every refusal: the window charge, then this launch's bound
          // applied to the spec the adapter call reads next. The commit has no statement after it but the call.
          // A refusal here (the final pass reruns every check) is returned, and the commit refuses the entry.
          admit: (remainingMs: number | undefined) => {
            const v = hook(this.request, this.sessionId, "final");
            if (v && "refuse" in v) { last = v; return v; }
            if (remainingMs !== undefined && gated !== undefined) this.applyLaunchDeadline(remainingMs, gated, spec);
            return undefined;
          },
        } } : {}),
      });
      if (!entry.ok) throw new ProviderEntryRefused(entry.kind, entry.reason, entry.kind === "refused" ? last : undefined);
      // An adapter that throws synchronously is a rejected call (#272 review), never an open stream.
      const call = callOf(() => ref && adapter.resume ? adapter.resume(ref, spec) : adapter.start(spec));
      const stream: NonNullable<RunContext["stream"]> = { attemptId: entry.attempt.attempt_id, adapter, call };
      call.catch(() => undefined); // observed below; a close that races it must not leave it unhandled
      this.stream = stream;
      // qcq-04b: the spawn-closed report the `unscoped_exit` proof reads. Open while the call is
      // unsettled; a call that rejected spawned nothing this process still holds.
      if (unit) {
        let settled: { handle?: RunHandle } | undefined;
        void call.then((h) => { settled = { handle: h }; }, () => { settled = {}; });
        this.d.store.registerSpawn(entry.attempt.attempt_id, () => !!settled && (settled.handle ? adapter.spawnClosed?.(settled.handle) ?? false : true));
      }
      try {
        stream.handle = await call;
        // The adapter accepted the launch with this effort: record it as applied (P1-5 follow-up).
        if (spec.effort !== undefined) this.d.store.recordAppliedEffort(this.sessionId, spec.effort);
      } catch (err) {
        // A call that rejected returned no stream: closed.
        stream.ended = true;
        void this.closeProviderStream();
        throw err;
      }
      return stream.handle;
    } finally {
      broker?.dispose();
      profileBroker?.dispose();
      delete spec.secretEnv;
    }
  }

  /**
   * M3 S5: a `full` profile must be confirmed by the provider's first event — `run.started`
   * carrying `profileEvidence` for this profile digest with every check passing. `partial` and
   * `none` profiles promise no runtime proof, so they are not judged here.
   */
  private profileRuntimeProblem(event: NormalizedEvent): string | undefined {
    const profile = this.verifiedProfile;
    if (!profile || profile.fidelity !== "full") return undefined;
    // A provider that failed before reporting (auth, quota, spawn) ran nothing under the profile;
    // its own failure decides the outcome, so a quota hit still fails over rather than reading as policy.
    if (event.type === "error" || event.type === "limit.hit" || event.type === "run.ended") return undefined;
    const evidence = event.type === "run.started"
      ? (event.payload as { profileEvidence?: ProfileRuntimeEvidence } | undefined)?.profileEvidence
      : undefined;
    if (!evidence) return `the provider reported no startup inventory, so the full profile ${profile.profileDigest} is unproven`;
    if (evidence.profileDigest !== profile.profileDigest) {
      return `the startup inventory was judged against profile ${evidence.profileDigest}, not ${profile.profileDigest}`;
    }
    if (evidence.ok) return undefined;
    const failed = evidence.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
    return `the provider's startup inventory does not match the profile (${failed.join("; ")})`;
  }

  private observe(event: NormalizedEvent): void {
    this.snapshot.lastEventAtMs = this.runner.clock();
    if (typeof event.seq === "number") this.lastEvidenceSeq = event.seq;

    switch (event.type) {
      case "run.started": {
        // The provider's own statement of what it is serving. Absent ⇒ unknown;
        // the requested selector is never promoted into resolved identity.
        const payload = event.payload as { model?: string; providerSessionRef?: string; version?: string; effort?: string } | undefined;
        const model = payload?.model;
        if (model) this.d.store.recordResolvedModel(this.sessionId, model, "run.started");
        // The CLI build that served the run (K13 A2): the same event, the same write-once rule.
        this.d.store.recordHarnessCliVersion(this.sessionId, payload?.version);
        // The effort the provider says it is running at (P1-5): same event, same write-once rule.
        this.d.store.recordReportedEffort(this.sessionId, payload?.effort);
        // A provider that learns its session id only at startup (Claude's system/init) had no
        // ref for ackHandle. Store it now, write-once: recovery offers a resume from it and
        // imported usage binds to this run by it.
        if (payload?.providerSessionRef) {
          const next = this.d.store.recordLateSessionRef(this.sessionId, payload.providerSessionRef as ProviderSessionRef, {
            leaseToken: this.lease,
          });
          // Only our own bump is adopted; a concurrent write still fails our next CAS.
          if (next && next.version === this.version + 1) this.version = next.version;
        }
        break;
      }
      case "usage.updated": {
        const payload = event.payload as UsagePayload | undefined;
        this.tokens.input = accumulateTokens(this.tokens.input, { inputTokens: payload?.inputTokens }, this.snapshot.accountingMode);
        this.tokens.output = accumulateTokens(this.tokens.output, { outputTokens: payload?.outputTokens }, this.snapshot.accountingMode);
        this.snapshot.tokensSoFar = this.tokens.input + this.tokens.output;
        break;
      }
      case "error": {
        this.sawError = true;
        // Prefer the adapter's own normalized failure when it embeds one (§6).
        const embedded = (event.payload as { failure?: ExecutionFailure } | undefined)?.failure;
        if (embedded && typeof embedded.kind === "string") this.embeddedFailure = embedded;
        // Only "this route genuinely cannot do the task" is an immediate reroute
        // signal. Auth/quota normalize to FAILED(auth|quota) and the plane
        // decides retry vs re-route — the Harness never yields on them itself.
        const kind = (event.payload as { kind?: string } | undefined)?.kind;
        if (kind === "capability_missing" || kind === "model_unsuitable") {
          this.rerouteReason = kind;
          this.evidence.push({ eventSeq: this.lastEvidenceSeq, summary: event.summary });
        } else if (kind === "auth_failed" && !this.embeddedFailure) {
          this.embeddedFailure = { kind: "auth", retryable: false, message: event.summary };
        } else if (kind === "quota_exhausted" && !this.embeddedFailure) {
          this.embeddedFailure = { kind: "quota", retryable: true, message: event.summary };
        }
        break;
      }
      case "run.ended":
        this.endedOk = (event.payload as { ok?: boolean } | undefined)?.ok !== false;
        break;
      case "limit.hit":
      case "limit.approaching":
        this.limitSummary = event.summary;
        this.limitQuota = (event.payload as { quota?: HandoffRequest['quota'] })?.quota;
        break;
      default:
        break;
    }
  }

  /**
   * K9 observation + the K11 context decision.
   *
   * Records a truthful `context.observed` from a fresh provider sample, then
   * asks the pure {@link evaluateContextGuard} what that observation authorizes.
   * Silent no-op unless the adapter declares a real occupancy source AND exposes
   * `observeContext`; a `null`/`unavailable` sample records nothing (never a
   * fabricated number). Token/cost accounting is NOT a source here.
   *
   * The ONLY escalation this can produce is a `context` yield — it never
   * compacts, prunes or clears. Returns a terminal plan when the session must
   * settle YIELDED(context); `undefined` otherwise.
   */
  private async sampleContext(adapter: AgentAdapter, handle: RunHandle): Promise<TerminalPlan | undefined> {
    const cap = this.d.registry.manifest(this.request.assistantId)?.context;
    if (!cap || cap.occupancy === "unavailable" || typeof adapter.observeContext !== "function") return undefined;
    let sample: AdapterContextSample | null;
    try {
      sample = await adapter.observeContext(handle);
    } catch {
      return undefined; // a transient control-request failure is not an observation
    }
    if (!sample || sample.occupancySource === "unavailable") return undefined;
    const observedAtMs = this.runner.clock();
    const observation = buildContextObservation(sample, {
      sessionId: this.sessionId,
      sequence: ++this.observationSeq,
      now: this.iso(),
    });
    this.recordEvents([
      {
        runId: this.sessionId as never,
        ts: observation.observedAt,
        type: "context.observed",
        summary: contextSummary(observation),
        payload: { ...observation } as unknown as Record<string, unknown>,
      },
    ]);

    const decision = evaluateContextGuard({
      policy: this.d.contextPolicy ?? DEFAULT_CONTEXT_POLICY,
      capability: cap,
      observation,
      observedAtMs,
      lastCompactionAtMs: this.lastCompactionAtMs,
      nowMs: observedAtMs,
    });
    if (decision.action !== "yield") return undefined;
    this.contextYield = { observation, reason: decision.reason };
    return { kind: "yield", yieldKind: "context" };
  }

  private async applyDirective(
    directive: GuardDirective,
    adapter: AgentAdapter,
    handle: RunHandle,
  ): Promise<TerminalPlan | undefined> {
    switch (directive.action) {
      case "checkpoint":
        await this.attemptCheckpoint("limit");
        this.snapshot.softCheckpointed = true;
        return undefined;
      case "pause": {
        // `guard: "tool"` on a pause is the applied tool gate's prompt (K19c):
        // the operator answers even under auto-approve (see toolGateDirective).
        const outcome = await this.approvalFlow(adapter, handle, directive.guard === "tool");
        if (outcome === "cancelled") return { kind: "cancel", by: this.cancelBy };
        if (outcome === "delivery_unknown") {
          return {
            kind: "fail",
            failure: { kind: "provider_fault", retryable: true, message: "approval delivery unknown — held for recovery" },
          };
        }
        return undefined;
      }
      case "cancel":
        return {
          kind: "fail",
          failure: {
            kind: directive.failure!.kind,
            retryable: directive.failure!.retryable,
            message: directive.reason,
          },
        };
      case "yield":
        return {
          kind: "yield",
          yieldKind: this.rerouteReason ? "reroute" : (directive.yieldKind ?? "limit"),
        };
      default:
        return undefined;
    }
  }

  private async approvalFlow(
    adapter: AgentAdapter,
    handle: RunHandle,
    gatePrompt = false,
  ): Promise<"delivered" | "cancelled" | "delivery_unknown"> {
    // The provider_request_id rode on the approval.requested payload that the
    // triggering recorder batch just persisted.
    const providerRequestId = this.lastApprovalRequestId;
    if (!providerRequestId) return "delivered";

    // Only prompt-on-escalation pauses for a human. auto-approve answers yes and
    // read-only answers no, immediately — no AWAITING_APPROVAL hop (§4). The
    // one addition (K19c): an applied tool-gate prompt narrows auto-approve to
    // a human answer. It never reaches read-only (toolGateDirective).
    const mode = this.request.policy.approval.mode;
    if (mode !== "prompt-on-escalation" && !gatePrompt) {
      if (typeof adapter.send === "function") {
        await adapter.send(handle, {
          kind: "approval",
          requestId: providerRequestId,
          approved: mode === "auto-approve",
        });
      }
      return "delivered";
    }

    // "Always" (itay, 2026-12-25): a call of the same shape that a person already approved for this
    // session. Never for a gate prompt: a floor asks every time. Recorded before it is answered.
    const grantKey = gatePrompt ? undefined
      : approvalGrantKey(this.lastApprovalPayload, this.request.context.worktree?.worktreePath ?? this.request.context.scratchPath);
    if (grantKey && this.d.approvals.isRemembered(this.sessionId, grantKey) && !this.d.approvalsHeld?.(this.sessionId)) {
      this.recordEvents([{
        runId: this.sessionId as never, ts: this.iso(), type: "phase",
        summary: `approved without asking: ${grantKey === "edits" ? "file edits are" : "this exact command is"} always allowed in this run`,
        payload: { note: "approval_remembered", providerRequestId },
      }]);
      try {
        await adapter.send?.(handle, { kind: "approval", requestId: providerRequestId, approved: true });
      } catch {
        return "delivery_unknown";
      }
      return "delivered";
    }

    this.d.store.pauseForApproval(this.sessionId, {
      expectedVersion: this.version,
      leaseToken: this.lease,
      approvalId: `apr_${newExecutionSessionId()}`,
      providerRequestId,
      ...(grantKey ? { grantKey } : {}),
    });
    this.version += 1; // pauseForApproval's CAS bumped the row
    if (!gatePrompt) await this.applyStandingApproval(providerRequestId);

    // Budget/idle clocks are paused while awaiting (§5); poll for the answer,
    // renewing the lease so a long human wait does not cost us the session.
    // carryOut owns the actual CANCELLED transition — this loop only decides.
    //
    // A4 (owner decision 2026-12-12): with an approval allowance the run clock is paused too. This
    // wait ends when the allowance left runs out (the approval expires and the run is cancelled,
    // never approved), and afterwards the hard deadline moves by however long it lasted. Without
    // an allowance the wait counts against `hardMs`, as before.
    const waitStartedAtMs = this.runner.clock();
    const allowanceMs = this.request.policy.timeout.approvalWaitMs ?? 0;
    const allowanceLeftMs = Math.max(0, allowanceMs - (this.snapshot.pausedMs ?? 0));
    const deadline = allowanceMs > 0 ? waitStartedAtMs + allowanceLeftMs : this.hardDeadlineMs();
    const endWait = (): number => {
      const now = this.runner.clock();
      const waitedMs = Math.max(0, now - waitStartedAtMs);
      if (allowanceMs > 0) {
        this.snapshot.pausedMs = (this.snapshot.pausedMs ?? 0) + Math.min(waitedMs, allowanceLeftMs);
        this.snapshot.lastEventAtMs = now; // the idle clock restarts with the run
      }
      return waitedMs;
    };
    for (;;) {
      if (this.d.store.get(this.sessionId)?.cancelRequested) {
        endWait();
        this.cancelBy = "plane";
        return "cancelled";
      }
      const row = this.d.approvals.get(this.sessionId, providerRequestId);
      if (row && (row.state === "answered" || row.state === "delivering" || row.state === "delivery_unknown")) break;
      if ((row && row.state === "expired") || this.runner.clock() > deadline) {
        if (!row || row.state === "pending") this.d.approvals.expire(this.sessionId, providerRequestId);
        const waitedMs = endWait();
        if (allowanceMs > 0 && !(row && row.state === "expired")) {
          this.recordEvents([{
            runId: this.sessionId as never, ts: this.iso(), type: "phase",
            summary: `approval not answered within the approval wait limit (${allowanceMs} ms per run); the run is cancelled`,
            payload: { note: "approval_wait_expired", providerRequestId, waitedMs, approvalWaitMs: allowanceMs },
          }]);
        }
        this.d.onApprovalRefused?.(this.request, this.sessionId, "expired");
        this.cancelBy = "plane"; // policy-set expiry cancels the session cleanly (§4)
        return "cancelled";
      }
      this.d.store.renewLease(this.sessionId, this.lease);
      await sleep(this.runner.pollMs);
    }
    const waitedMs = endWait();
    if (allowanceMs > 0) {
      this.recordEvents([{
        runId: this.sessionId as never, ts: this.iso(), type: "phase",
        summary: `approval answered after ${waitedMs} ms; the run clock was paused while waiting`,
        payload: { note: "approval_wait_paused", providerRequestId, waitedMs, pausedMs: this.snapshot.pausedMs ?? 0, approvalWaitMs: allowanceMs },
      }]);
    }

    const answered = this.d.approvals.get(this.sessionId, providerRequestId)!;
    if (answered.decision === "denied" && this.d.onApprovalRefused?.(this.request, this.sessionId, "denied")) {
      // §C.2.8: an unattended run does not continue past a denial. The denial is never handed to
      // the provider to work around; the session is cancelled and its scope stopped.
      this.cancelBy = "plane";
      return "cancelled";
    }
    this.d.approvals.markDelivering(this.sessionId, providerRequestId);
    if (typeof adapter.send === "function") {
      try {
        await adapter.send(handle, {
          kind: "approval",
          requestId: providerRequestId,
          approved: answered.decision === "approved",
          ...(answered.answers ? { answers: answered.answers } : {}),
        });
      } catch (err) {
        // At-least-once with the ambiguity NAMED (§4): the send was issued but we
        // cannot confirm it landed. Hold the state, surface delivery_unknown; the
        // ack-probe / gated-redelivery recovery is Phase 7.
        this.d.approvals.markDeliveryUnknown(
          this.sessionId,
          providerRequestId,
          `send failed: ${redactMessage(err)}`,
        );
        return "delivery_unknown";
      }
    }
    this.d.approvals.markDelivered(this.sessionId, providerRequestId);
    this.transition("AWAITING_APPROVAL", "RUNNING");
    // The provider now resumes; if the answer was "denied" it will end the
    // stream itself and the normal end-of-stream path takes over.
    return "delivered";
  }

  private lastApprovalRequestId: string | undefined;
  /** The call that request is about, as the provider sent it (not redacted, never stored from here). */
  private lastApprovalPayload: unknown;

  /** Answers the waiting approval when the owner's standing rule covers it; otherwise it goes on waiting for a person. */
  private async applyStandingApproval(providerRequestId: string): Promise<void> {
    const rule = await this.d.standingApproval?.(this.request, this.lastApprovalPayload).catch(() => undefined);
    // A cancel moved the row on, so nothing may be written here; the wait below ends the run. A person who was faster
    // has answered already, and that stands.
    if (!rule || this.d.store.get(this.sessionId)?.cancelRequested) return;
    if (this.d.approvals.get(this.sessionId, providerRequestId)?.state !== "pending") return;
    if (rule.approve) {
      if (this.d.approvalsHeld?.(this.sessionId)) return;
      this.d.approvals.answer(this.sessionId, providerRequestId, "approved", rule.by);
    }
    this.recordEvents([{
      runId: this.sessionId as never, ts: this.iso(), type: "phase", summary: rule.summary,
      payload: { note: rule.approve ? "approval_by_rule" : "approval_rule_asks", providerRequestId },
    }]);
  }

  /**
   * K19c. Returns a verdict ONLY when it must gate this event: site `applied`
   * and the pre-exec hook. Otherwise the evaluation is recorded in the
   * background and `undefined` goes to the guards — shadow changes nothing.
   * An applied evaluation that throws resolves to `prompt` (I-D2).
   */
  private async evaluateToolGate(event: NormalizedEvent, adapter: AgentAdapter): Promise<ToolGateVerdict | undefined> {
    const gate = this.d.toolGate;
    if (!gate) return undefined;
    const input = this.toolGateInput(event, adapter);
    if (!input) return undefined;
    const pending = gate.evaluate(input);
    if (gate.mode !== "applied" || input.hook !== "pre-exec") {
      void pending.catch(() => {});
      return undefined;
    }
    try {
      return await pending;
    } catch (err) {
      return { outcome: "prompt", reason: `gate evaluation failed (I-D2): ${redactMessage(err)}` };
    }
  }

  private toolGateInput(event: NormalizedEvent, adapter: AgentAdapter): ToolGateInput | undefined {
    let hook: ToolGateInput["hook"];
    if (event.type === "approval.requested") {
      // Pre-exec only when the answer can actually reach the provider; an
      // adapter that cannot relay has no hook the gate could hold closed.
      const relay = this.d.registry.manifest(this.request.assistantId)?.harness?.approvalRelay ?? typeof adapter.send === "function";
      if (!relay) return undefined;
      hook = "pre-exec";
    } else if (event.type === "tool.started") {
      hook = "post-start";
    } else {
      return undefined;
    }
    // Same name extraction toolPolicyGuard uses, so `rulesDenied` matches it.
    const { toolName, commandText, paths, shell } = toolActionFromEvent(event.payload, event.summary);
    const policy = this.snapshot.policy;
    return {
      hook,
      toolName,
      commandText,
      paths,
      shell,
      toolsAllow: policy.tools.allow,
      toolsDeny: policy.tools.deny,
      approvalMode: policy.approval.mode,
      // K19k: a repo-less task's scratch directory is its worktree for the
      // floors; paths outside it still hit path-outside-worktree.
      worktreePath: this.request.context.worktree?.worktreePath ?? this.request.context.scratchPath,
      repoPath: this.request.context.worktree?.repoPath,
      sessionId: this.sessionId,
      ...(hook === "pre-exec" && typeof (event.payload as { requestId?: unknown } | undefined)?.requestId === "string"
        ? { providerRequestId: (event.payload as { requestId: string }).requestId }
        : {}),
    };
  }

  private recordEvents(
    events: NormalizedEvent[],
    inTransaction?: (durable: Array<{ seq: number; event: NormalizedEvent }>) => void,
  ): void {
    const stamped = events.map((e) => ({ ...e, runId: this.sessionId as never }));
    for (const e of stamped) {
      if (e.type === "approval.requested") {
        this.lastApprovalRequestId =
          (e.payload as { requestId?: string } | undefined)?.requestId ?? this.lastApprovalRequestId;
        this.lastApprovalPayload = e.payload;
      }
    }
    const res = this.d.recorder.recordBatch({
      sessionId: this.sessionId,
      expectedVersion: this.version,
      leaseToken: this.lease,
      events: stamped,
      inTransaction,
    });
    this.version = res.newVersion;
  }

  /**
   * After a command, one `file.changed` for each file it left different, with its diff. This only informs: a worktree
   * that cannot be read ends the looking, never the run.
   */
  private async recordCommandChanges(event: NormalizedEvent): Promise<void> {
    const { toolUseId, tool } = (event.payload ?? {}) as { toolUseId?: string; tool?: string };
    const shell = /^(bash|shell)$/i.test(tool ?? "");
    if (event.type === "tool.started" && shell && toolUseId) this.openCommands.add(toolUseId);
    const ended = (event.type === "tool.completed" || event.type === "tool.failed") && (this.openCommands.delete(toolUseId ?? "") || shell);
    if (!ended && event.type !== "file.changed") return;
    const watch = await this.commandChanges;
    if (!watch) return;
    try {
      // The provider told this change itself, so the next command must not be credited with it.
      if (!ended) return void await watch.settle();
      const root = this.request.context.worktree!.worktreePath;
      const files = await watch.take();
      if (files.length > 0) this.recordEvents(files.map(({ path, ...file }) => ({
        runId: this.sessionId as never, ts: this.iso(), type: "file.changed" as const, summary: `${file.kind} ${path}`, payload: { path: join(root, path), ...file },
      })));
    } catch (error) {
      if (error instanceof SessionFencedError) throw error;
      watch.close();
      this.commandChanges = undefined;
    }
  }

  private guardDecisionEvent(directive: GuardDirective): NormalizedEvent {
    return {
      runId: this.sessionId as never,
      ts: this.iso(),
      type: "guard.decision",
      summary: `${directive.guard}: ${directive.action} — ${directive.reason}`,
      payload: {
        guard: directive.guard,
        directive: directive.action,
        reason: directive.reason,
        failureKind: directive.failure?.kind,
        yieldKind: directive.yieldKind,
      },
    };
  }

  private transition(
    from: ExecutionSessionState,
    to: ExecutionSessionState,
    patch?: { providerSessionRef?: ProviderSessionRef; providerStartAcked?: boolean },
  ): void {
    const next = this.d.store.transition(this.sessionId, {
      expectedVersion: this.version,
      from,
      to,
      leaseToken: this.lease,
      patch,
    });
    this.version = next.version;
  }

  private async attemptCheckpoint(
    reason: "limit" | "handoff" | "cancel" | "completion" | "context",
  ): Promise<ExecutionResult["checkpoint"]> {
    try {
      const c = await this.d.checkpoints.create(this.request.taskId, this.sessionId, reason);
      return { attempted: true, committed: c.gitRef !== null, checkpointId: c.id, gitRef: c.gitRef ?? undefined };
    } catch {
      return { attempted: true, committed: false };
    }
  }

  private async runVerification(
    specs: ExecutionRequest["verification"],
    signal?: AbortSignal,
    authority = this.d.authority,
  ): Promise<VerificationRunResult | undefined> {
    return (this.d.verificationProviders ?? DEFAULT_VERIFICATION_PROVIDERS).run(specs, {
      authority,
      worktreePath: this.request.context.worktree?.worktreePath,
      signal,
      ...(this.request.policy.runAs === "agent" ? { repositoryCommands: "refused" as const } : {}),
      remainingMs: () => Math.max(0, this.hardDeadlineMs() - this.runner.clock()),
      onCheck: (check) => this.endedChecks.push(check),
    });
  }

  // --- finalizers -----------------------------------------------------

  private finalizeFailure(
    to: "FAILED",
    failure: ExecutionFailure,
    from: ExecutionSessionState,
  ): ExecutionResult {
    return this.finalize(from, to, { failure, checkpoint: { attempted: false, committed: false } });
  }

  private finalize(
    _from: ExecutionSessionState,
    to: TerminalSessionState,
    parts: {
      failure?: ExecutionFailure;
      cancellation?: { requestedBy: "user" | "plane"; at: string };
      verification?: EvaluationResult;
      verificationArtifacts?: ExecutionResult["artifacts"];
      yield?: ExecutionResult["yield"];
      checkpoint: ExecutionResult["checkpoint"];
      /** Runs inside the terminal transaction (handoff envelope insert, §7). */
      extra?: (db: Db) => void;
    },
  ): ExecutionResult {
    const result: ExecutionResult = {
      schemaVersion: 1,
      sessionId: this.sessionId as ExecutionResult["sessionId"],
      terminalState: to,
      outcome: outcomeOf(to),
      // `failure.message` can carry a provider error string lifted from an
      // `error` event summary — redact it before it lands in the durable result
      // (H-I13: nothing persisted comes from the unredacted policy view).
      failure: parts.failure
        ? {
            ...parts.failure,
            message: redactValue(parts.failure.message).slice(0, 2000),
            providerDetail: parts.failure.providerDetail ? redactValue(parts.failure.providerDetail) : undefined,
          }
        : undefined,
      cancellation: parts.cancellation,
      verification: parts.verification,
      yield: parts.yield,
      artifacts: this.artifacts(parts),
      usage: {
        inputTokens: this.tokens.input,
        outputTokens: this.tokens.output,
        accounting: this.snapshot.accountingMode,
      },
      checkpoint: parts.checkpoint,
      enforcement: this.enforcement(),
    };
    // Re-read state + version at terminalization: a durable cancel intent (or a
    // lease-expiry sweep) may have bumped the row out from under our local
    // counter — that is the wakeup mechanism, not a conflict (§4, §9).
    const live = this.d.store.get(this.sessionId)!;
    this.d.store.terminalize(this.sessionId, {
      expectedVersion: live.version,
      from: live.state,
      to,
      leaseToken: this.lease,
      settlementOwner: this.runner.owner,
      result,
      extra: parts.extra,
    });
    return result;
  }

  private artifacts(parts: {
    checkpoint: ExecutionResult["checkpoint"];
    verificationArtifacts?: ExecutionResult["artifacts"];
  }): ExecutionResult["artifacts"] {
    const out: ExecutionResult["artifacts"] = [...(parts.verificationArtifacts ?? [])];
    if (parts.checkpoint.checkpointId) {
      out.push({
        kind: "checkpoint",
        ref: parts.checkpoint.checkpointId,
        summary: parts.checkpoint.committed ? `checkpoint ${parts.checkpoint.gitRef ?? ""}`.trim() : "checkpoint (envelope only)",
      });
    }
    return out;
  }

  private enforcement(): ExecutionResult["enforcement"] {
    const p = this.request.policy;
    const h = this.d.registry.manifest(this.request.assistantId)?.harness;
    const tools =
      p.tools.mode === "preventive"
        ? "preventive"
        : p.tools.allow || p.tools.deny
          ? "audit"
          : "none";
    const budget =
      p.budget.enforcement === "bounded"
        ? "bounded"
        : p.budget.maxTokens !== undefined || p.budget.maxCostUsd !== undefined
          ? "advisory"
          : "none";
    // ACHIEVED tier, not requested (H-I10):
    //  - `full` only when the per-session containment probe confirmed it (§3);
    //  - `partial` when the Harness's own worktree/profile discipline is in
    //    force (the workspace authority) or the manifest declares a sandbox we
    //    could not per-session prove — a declaration caps at `partial`;
    //  - `ambient` otherwise.
    const declaresSandbox =
      h?.processIsolation === "os-sandbox" || h?.processIsolation === "provider-sandbox";
    const worktreeDiscipline = !!this.d.authority && !!this.request.context.worktree;
    const isolation = this.isolationVerified
      ? "full"
      : declaresSandbox || worktreeDiscipline
        ? "partial"
        : "ambient";
    return { tools, budget, isolation, ...(this.provisioningOutcome ? { provisioning: this.provisioningOutcome } : {}) };
  }

  /**
   * §8 RerouteRequest carries a `checkpointId`, never an envelope id — the plane
   * locates the reroute envelope with `HandoffService.byCheckpoint` /
   * `bySourceSession`. `suggestion` is a typed `never` (H-I1).
   */
  private buildReroute(checkpointId?: string): RerouteRequest {
    return {
      sessionId: this.sessionId as RerouteRequest["sessionId"],
      taskId: this.request.taskId,
      reason: this.rerouteReason ?? "repeated_provider_fault",
      evidence: this.evidence.length > 0 ? this.evidence : [{ eventSeq: this.lastEvidenceSeq, summary: "provider evidence" }],
      checkpointId,
    };
  }

  /**
   * `envelopeId` is omitted when no checkpoint committed and thus no envelope was
   * assembled — the plane parks the task instead of chasing a fabricated id
   * (Phase 4 Codex finding). It is optional in the core contract.
   */
  private buildHandoff(envelopeId?: string): HandoffRequest {
    return {
      sessionId: this.sessionId as HandoffRequest["sessionId"],
      taskId: this.request.taskId,
      ...(envelopeId ? { envelopeId } : {}),
      reason: this.rerouteReason ?? this.limitSummary ?? "session yielded",
    };
  }

  private accountingMode(): "delta" | "cumulative" | "none" {
    return this.d.registry.manifest(this.request.assistantId)?.harness?.usageAccounting ?? "none";
  }

  private iso(): string {
    return new Date(this.runner.clock()).toISOString();
  }
}

type TerminalPlan =
  | { kind: "verify" }
  | { kind: "fail"; failure: ExecutionFailure }
  | { kind: "cancel"; by: "user" | "plane" }
  | { kind: "yield"; yieldKind: "reroute" | "handoff" | "limit" | "context" };

/** One-line timeline summary for a `context.observed` event. */
function contextSummary(o: ContextObservation): string {
  if (o.occupancyTokens === undefined) return "Context: occupancy unavailable";
  const used = `${Math.round(o.occupancyTokens / 1000)}k tokens`;
  if (o.pressure === undefined) return `Context: ${used} (effective window unknown)`;
  const win = o.effectiveWindowTokens ? `${Math.round(o.effectiveWindowTokens / 1000)}k` : "?";
  return `Context: ${used} / ${win} (${Math.round(o.pressure * 100)}%)`;
}

function normalizeStartError(err: unknown): ExecutionFailure {
  const message = redactMessage(err);
  // A secret the launch could not resolve, or a profile the adapter refused at launch, will not
  // resolve itself on a retry: the run cannot be launched as composed (M3 S4).
  if (err instanceof SecretResolutionError || err instanceof ProvisioningError) {
    return { kind: SessionRunner.UNENFORCEABLE, retryable: false, message };
  }
  if (/auth|unauthor|credential|token expired/i.test(message)) {
    return { kind: "auth", retryable: false, message };
  }
  if (/quota|rate limit|429/i.test(message)) return { kind: "quota", retryable: true, message };
  return { kind: "provider_fault", retryable: true, message };
}

function redactMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]").slice(0, 2000);
}

async function safeCancel(adapter: AgentAdapter, handle: RunHandle): Promise<void> {
  try {
    await adapter.cancel(handle);
  } catch {
    // best effort — the session is terminalizing regardless
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function interruptedVerification(kind: "cancelled" | "deadline", ended: readonly VerificationCheckResult[]): VerificationRunResult {
  const deadline = kind === "deadline";
  return {
    evaluation: evaluationResult([{
      checkId: `verification:${kind}`,
      name: "verification supervision",
      kind: "review",
      required: true,
      status: "blocked",
      passed: false,
      summary: deadline
        ? "verification interrupted at the session hard deadline"
        : "verification interrupted by a durable cancellation request",
    }, ...ended]),
    artifacts: [],
  };
}

/** A provider call as a promise: a synchronous throw is a rejection (#272 review). */
function callOf<T>(call: () => Promise<T>): Promise<T> {
  try { return Promise.resolve(call()); } catch (err) { return Promise.reject(err); }
}
