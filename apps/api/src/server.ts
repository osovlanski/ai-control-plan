import { registerAdmissionRoutes } from "./modules/admission-routes.js";
import { ADMISSION_BLOCKED, AdmissionBlocked, TaskAdmission, admitted, type TaskTicket } from "./modules/task-admission.js";
import { gzipJson } from "./compress-reply.js";
import { installMaintenanceGate } from "./maintenance.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { OPERATOR_PREVIEW_MAX_GOAL, operatorPreview, type AssistantEffort } from "./modules/operator-preview.js";
import { APP_SPLIT_REASON, createParts, planFor, type PlanParent, type TaskPlan } from "./modules/operator-plan.js";
import { previewRecommender, standingCandidates, standingDefault } from "./modules/operator-preview-models.js";
import { ownEffort } from "./modules/model-selection.js";
import { READ_ONLY_PASS_KILL_FILE, readOnlyPassReview, readOnlyPassSummary } from "./modules/read-only-pass.js";
import { fileURLToPath } from "node:url";
import {
  AUTOPILOT_OPERATE_CAPABILITY,
  COMMAND_CAPABILITIES,
  TASK_COMMAND_CAPABILITIES,
  TASK_CANCEL_CAPABILITIES,
  TASK_ROUTE_CAPABILITIES,
  APPROVAL_COMMAND_CAPABILITIES,
  INGEST_CAPABILITIES,
  CONTROL_PLANE_API_VERSION,
  capabilityGranted,
  NORMALIZED_EVENT_VERSION,
  OBSERVABILITY_CAPABILITIES,
  redactSecrets,
  registerSecret,
  redactValue,
  installedIntentMatches,
  type AgentSpec,
  type AssistantId,
  type ComposerOverrides,
  type DecisionProvider,
  type DecisionSite,
  type MissionIdeaSource,
  type ScheduleInput,
  type TaskIntent,
  type TaskEnvelope,
  type WaitInput,
  type WindowBound,
  type MissionFollowView,
} from "@agent-plane/core";
import { DEFAULT_WINDOWING, defaultSchedulingPolicy, type ResolvedConfig } from "./config.js";
import { appliedMigrations, type Db } from "./db/index.js";
import { CheckpointService } from "./modules/checkpoint.js";
import { CooldownStore } from "./modules/cooldown.js";
import { listDecisions, toolGatePromptRates } from "./modules/decision.js";
import type { HarnessBridge } from "./modules/harness/control-plane-bridge.js";
import { grantKind } from "./modules/harness/approval-memory.js";
import { buildHarnessComposition } from "./modules/harness/composition.js";
import { effectiveStateSql, effectiveUsageJoin, effectiveUsageSql } from "./modules/harness/state-vocab.js";
import { ApprovalAnswerRefused, DirectStartLostError, EntryQuotaBlocked, Orchestrator, type DirectPlan, type StartComposition } from "./modules/orchestrator.js";
import type { planProjectVerification } from "./modules/project-verification.js";
import { Registry } from "./modules/registry.js";
import { sessionInputResolver } from "./modules/runtime-catalog.js";
import { AGENT_RUNTIME_SCHEMA_VERSION, RuntimeLifecycleReader, runtimeCatalogProjection } from "./modules/runtime-lifecycle.js";
import { ConformanceBusyError, RuntimeConformance, type RuntimeConformanceOptions } from "./modules/runtime-conformance.js";
import { taskProvenance } from "./modules/provenance.js";
import { ParentEstimates } from "./modules/parent-estimates.js";
import { RunEstimates } from "./modules/run-estimate.js";
import { TaskLinkError, TaskLinkService } from "./modules/task-links.js";
import { DiffAuditService } from "./modules/diff-audit.js";
import { reviewRules } from "./modules/review-rules.js";
import { ResultDecisionError, ResultDecisions, fixNote } from "./modules/result-decisions.js";
import { ReviewLoops } from "./modules/review-loop.js";
import { ReviewError, ReviewService } from "./modules/reviews.js";
import { WorkspaceAuthority, WorkspaceError } from "./modules/harness/workspace-authority.js";
import { TaskDiffReader } from "./modules/task-diff.js";
import { routingHistory, selectorOffers } from "./modules/router.js";
import { clearTaskStatus } from "./modules/clear-trial.js";
import { sizeTableRechecks } from "./modules/size-table-recheck.js";
import { TaskEventBus } from "./modules/sse.js";
import { TaskStageReader } from "./modules/task-stage.js";
import { TaskStatusReader, type TaskStatusInput } from "./modules/task-status.js";
import { registerAcceptanceCriteriaRoute } from "./modules/acceptance-criteria.js";
import { registerAutopilotRetroRoute } from "./modules/autopilot-retro.js";
import { approvalAnswers, latestVerification, pendingApprovalCount } from "./modules/task-outcome.js";
import { DirectQueueUnavailableError, Scheduler } from "./modules/scheduler.js";
import { AttemptNotFound, AutopilotService, AutopilotStartRefused, ExternalInvalid, ExternalNotFound, type AutopilotDeps } from "./modules/autopilot.js";
import { GitHubRestClient, PublicationRefused, PublicationService, readGitHubTokenFile, type PublicationGit, type PublicationGitHub, type ReadyGitHub, type ReconcileGitHub, type ReservationGitHub } from "./modules/publications.js";
import { agentIdleFromConfig, hostGateFromConfig, syncCloseSchedule } from "./modules/host-admission.js";
import { AcceptanceRunner, agentAcceptanceExecutor, pnpmStorePrefetch, type AcceptanceExecutor } from "./modules/acceptance-run.js";
import { renderScope } from "./modules/autopilot-scope.js";
import { AbandonRefused, AutopilotDispatcher, type DispatchGit } from "./modules/autopilot-dispatcher.js";
import { QuotaProbeService, type QuotaProbeFn } from "./modules/quota-probe.js";
import { ModelCatalogService, CATALOG_REVISION, type CatalogSource } from "./modules/model-catalog.js";
import { harnessOf } from "./modules/composer/ports.js";
import { AppApprovals } from "./modules/app-approvals.js";
import { availableApps, installedAppCards, installedPairs, reconcileAgentSchedules } from "./modules/installed-agents.js";
import { readBounded, RegistryFederation } from "./modules/registry-federation.js";
import { isFindId, readCockpitFind, readCockpitFinds } from "./modules/cockpit-finds.js";
import { KeptRead, readCockpitHealth } from "./modules/cockpit-health.js";
import { readCockpitInstructions } from "./modules/cockpit-instructions.js";
import { CockpitManager, isLookId, isToolAction, isToolId, type ManageResult } from "./modules/cockpit-manage.js";
import { readCockpitMemory } from "./modules/cockpit-memory.js";
import { readCockpitUsage, usageDays } from "./modules/cockpit-usage.js";
import { BundledComposition, CockpitBundleClient } from "./modules/bundle-request.js";
import { morningReport, renderMorningReport, UnknownWindow } from "./modules/autopilot-report.js";
import { AutopilotHeartbeat, type HeartbeatFetch } from "./modules/autopilot-heartbeat.js";
import { InstalledVersionReader, type InstalledVersionDeps } from "./modules/installed-version.js";
import { WaitingPullRequestsReader, type WaitingDeps } from "./modules/waiting-pull-requests.js";
import { AutopilotRestore, detectRestore, RestoreRefused } from "./modules/autopilot-restore.js";
import { registerAutopilotStateRoute } from "./modules/autopilot-state.js";
import { ComposerService, needsBoundOverride, parseOverrides, type StartAttempt, type StartBinding } from "./modules/composer/service.js";
import { createValsSource } from "./modules/vals-benchmarks.js";
import { createArtificialAnalysisSource } from "./modules/artificial-analysis.js";
import { QuotaProjection } from "./modules/quota.js";
import { ADMISSION_REFUSAL, configureWindowRechecks } from "./modules/attempts.js";
import { readTaskContext } from "./modules/context.js";
import { SubtaskError, SubtaskService } from "./modules/subtasks.js";
import { ConversationError, ConversationService } from "./modules/conversations.js";
import { assertMissionFields, IntakeError, readIntake, type CreateBody } from "./modules/task-intake.js";
import { previewMission } from "./modules/task-preview.js";
import { createGeminiTaskShadow, type GeminiShadowOptions } from "./modules/gemini-task-shadow.js";
import { createJevTaskShadow } from "./modules/jev-task-shadow.js";
import { createTaskSizeJudge } from "./modules/task-size-judge.js";
import { createOllamaTaskShadow } from "./modules/ollama-task-shadow.js";
import { createSmallTaskShadow } from "./modules/small-task-shadow.js";
import { TaskStore, type TaskRow } from "./modules/tasks.js";
import {
  SessionInputCommandRejectedError,
  SessionInputConflictError,
  SessionInputInvalidError,
  SessionInputService,
  SessionInputUnknownSessionError,
  messagesToCarry,
  type SessionInputAdapterResolver,
  type SessionInputRow,
} from "./modules/session-input.js";
import { TelemetryService } from "./modules/telemetry.js";
import { EventRetention } from "./modules/retention.js";
import { RepositoryIdentityRegistry } from "./repo/identity-registry.js";
import { renderHandoffMd } from "./render/handoff.js";
import { renderProgressMd } from "./render/progress.js";
import { isApiRequest } from "./auth/request-target.js";
import { registerAuth, type SessionMap } from "./auth/index.js";
import { publicMissions } from "./auth/remote/public-missions.js";
import { remoteAuthFor } from "./auth/remote/index.js";
import { CodexAdapter } from "@agent-plane/adapters";
import { CredentialStore, credentialPath } from "./auth/credential-file.js";
import { onRunSessionRef, UsageLedger, validateUsageRecord } from "./modules/usage.js";
import { AssetTelemetry } from "./modules/asset-telemetry.js";
import { registerMissionIdeas } from "./modules/mission-ideas.js";
import { MissionPlaces, PullRequestsLater, registerMissionPlaces, registerPullRequestsLater } from "./modules/mission-places.js";
import { TaskAccounting } from "./modules/composer/accounting.js";
import type { LogFetch } from "./modules/mission-fix.js";
import { FollowRefused, MissionFollows } from "./modules/mission-follow.js";
import { registerLostAnswers } from "./modules/lost-answer.js";
import { IDEMPOTENCY_KEY, IdempotencyStore, fingerprint } from "./modules/idempotency.js";
import { AssetShadow, parseScoresQuery, parseShadowQuery, type ShadowScorer } from "./modules/asset-shadow.js";
import { MemoryProposals, parseMemoryFeedQuery, readMemoryProposalPage } from "./modules/memory-proposals.js";
import { MemoryFederation, MemoryShadowLog, memoryShadowResponse, parseMemoryShadowQuery, type MemorySnapshotSource, type MemoryShadowScorer } from "./modules/memory-federation.js";
import { validateMemoryProposalPage } from "./memory-contract.js";
import { parseFeedQuery, readAssetUsagePage, validateAssetUsagePage } from "./asset-usage-contract.js";
import { defaultProviderLabStateDir, registerProviderLabStatusRoute } from "./modules/provider-lab-status.js";

export interface ServerDeps {
  maintenance?: boolean;
  /** Test seam: the transport of the task-size judge. */
  taskSizeFetch?: typeof globalThis.fetch;
  /** Provider lab only. The normal API entry point uses the pilot environment and default timeout. */
  geminiShadowLab?: GeminiShadowOptions & { key: string };
  config: ResolvedConfig;
  db: Db;
  /**
   * Test/drive seam: the Harness session runner's clock (run limit, approval-wait allowance, idle).
   * Absent = the wall clock, as in production. Kept apart from `now` so a frozen demo clock does not
   * freeze every running session's deadline.
   */
  harnessClock?: () => Date;
  /** Injectable for tests; defaults are built from config. */
  registry?: Registry;
  orchestrator?: Orchestrator;
  bus?: TaskEventBus;
  tasks?: TaskStore;
  now?: () => Date;
  /** P0-2: the autopilot's host gate (§C.2.6). P0-3 supplies the real probes; tests inject one. */
  autopilotHostGate?: AutopilotDeps["hostGate"];
  /** P0-5: GitHub and git for publications (§C.2.4). Without GitHub, nothing is published or swept. */
  autopilotGitHub?: PublicationGitHub & Partial<ReadyGitHub>;
  autopilotGit?: PublicationGit;
  /** P0-5: injectable backoff sleep for publication reads (tests). */
  publicationSleep?: (ms: number) => Promise<void>;
  /**
   * P0-6: GitHub for reservations. Defaults to `autopilotGitHub` when that also implements the
   * reservation calls, else to a REST client on `autopilot.github.tokenFile`.
   */
  autopilotReservationGitHub?: ReservationGitHub;
  /** P0-6: the dispatcher's local git (fetch, rev-parse, show, commit-tree). */
  autopilotDispatchGit?: DispatchGit;
  /** P0-7a: the heartbeat's HTTP call (tests). Defaults to global fetch with `redirect: "error"`. */
  autopilotHeartbeatFetch?: HeartbeatFetch;
  /** 2.85: where a failed check's log comes from (tests). */
  jobLogs?: LogFetch;
  /** 2.78: GitHub, the git remote and the repositories of the waiting pull requests (tests). */
  waitingPullRequests?: Pick<WaitingDeps, "fetch" | "remote" | "repos">;
  /** 2.80: another checkout and other files of the deploy tool than this machine's (tests). */
  installedVersion?: Pick<InstalledVersionDeps, "checkout" | "cache" | "freeze">;
  /** P0-7b: GitHub reads for the restore reconciliation. Defaults like `autopilotReservationGitHub`. */
  autopilotReconcileGitHub?: ReconcileGitHub;
  /** P0-7b: the agent slice census the restore report shows. Defaults to the real slice when an agent user is configured. */
  autopilotRestoreAgentSlice?: () => { ok: true } | { ok: false; detail: string };
  /** PR 4: bounds and the `--version` seam of `POST /api/assistants/:id/test` (tests). */
  conformance?: RuntimeConformanceOptions;
  /** P0-6: the acceptance executor. Defaults to `setup/accept-as-agent` when an agent user is configured. TEST-ONLY when not offline. */
  acceptanceExecutor?: AcceptanceExecutor;
  /** P0-6: where acceptance snapshots go. Defaults to `<agent worktreesRoot>/acceptance`. */
  acceptanceSnapshotsRoot?: string;
  /** P0-6: the acceptance "scope is empty" probe. Defaults to the agent slice census. */
  acceptanceAgentIdle?: () => { ok: true } | { ok: false; detail: string };
  quotaProbes?: QuotaProbeService;
  /** Overrides the idle quota probe transport (K3) when `quotaProbes` is not supplied. Test/demo only. */
  quotaProbeFn?: QuotaProbeFn;
  modelCatalog?: ModelCatalogService;
  /** Overrides the read-only Provider Lab summary directory. Test/demo only. */
  providerLabStateDir?: string;
  /** M4 registry federation; defaults to the Cockpit client built from `config.registry.cockpit`. */
  registryFederation?: RegistryFederation;
  /** External catalog sources (K7 seam for K8). Empty in production. */
  modelCatalogSources?: CatalogSource[];
  /** Transport handed to those sources. Test/demo only. */
  modelCatalogFetch?: typeof globalThis.fetch;
  /** The provider's own price page. Only the real entry installs it, so nothing else reaches the network on a refresh. */
  priceSource?: CatalogSource;
  /**
   * Overrides the session-input delivery adapters. Test/demo only — the default
   * resolver hands the deterministic fake adapter to `provider: fake`
   * assistants and NOTHING to every real provider (docs/contracts/session-input.md).
   */
  sessionInputAdapters?: SessionInputAdapterResolver;
  registerExtraRoutes?: (app: FastifyInstance) => void;
  /** M16 decision providers beyond rules. Test/scratch only — production registers `decisionProviders()` (K19d: the model judge). */
  decisionProviders?: DecisionProvider[];
  /** M2 Composer: the hostname its text guard refuses. Test only; defaults to `os.hostname()`. */
  composerHostname?: string;
  /** M6 S4: the shadow scorer. Test only (a throwing scorer must not fail a compose); defaults to core's. */
  assetShadowScorer?: ShadowScorer;
  /** O6 S3: where the memory bundle snapshot comes from. Test only; defaults to Cockpit's memory v1 route. */
  memorySnapshotSource?: MemorySnapshotSource;
  /** O6 S3: the memory shadow rule. Test only (a throwing one must not fail a compose); defaults to core's. */
  memoryShadowScorer?: MemoryShadowScorer;
}

export interface BuiltServer {
  /** Entry only: called right after `buildServer`, before anything reconciles. Background sweeps and event-driven starts wait until `releaseBoot`. */
  holdBoot(): void;
  /** Entry only: once every boot reconciliation has run (the scheduler lifts its own hold in its `reconcileOnBoot`). */
  releaseBoot(): void;
  app: FastifyInstance;
  registry: Registry;
  orchestrator: Orchestrator;
  reviews: ReviewService;
  reviewLoops: ReviewLoops;
  follows: MissionFollows;
  tasks: TaskStore;
  bus: TaskEventBus;
  checkpoints: CheckpointService;
  cooldowns: CooldownStore;
  telemetry: TelemetryService;
  scheduler: Scheduler;
  autopilot: AutopilotService;
  publications: PublicationService;
  /** P0-6: absent when the instance has no acceptance executor (no agent user). */
  acceptance?: AcceptanceRunner;
  dispatcher: AutopilotDispatcher;
  /** P0-7a: absent when `autopilot.heartbeat` is not configured. */
  heartbeat?: AutopilotHeartbeat;
  /** P0-7b: restore detection, reconciliation and the start gate (§C.5). */
  restore: AutopilotRestore;
  /** Agentic OS: the guarded composition's own gate. It alone knows the calls that have no row. */
  admission?: TaskAdmission;
  quotaProbes: QuotaProbeService;
  modelCatalog: ModelCatalogService;
  registryFederation: RegistryFederation;
  /** API 2.71: which version of each installed app missions may use. */
  appApprovals: AppApprovals;
  /** O6 S3: Cockpit's memory bundle snapshot, synced beside the registry at boot and daily. */
  memoryFederation: MemoryFederation;
  /** Present only when `sessionInput.enabled` is true. */
  sessionInputs?: SessionInputService;
  /**
   * Resolves once the scheduler-owned redelivery pump has drained everything the
   * kernel has announced so far. Present only when `sessionInput.enabled` is
   * true; it exists so a caller can await the pump instead of racing it.
   */
  sessionInputRedelivery?: () => Promise<unknown>;
  /** qcq-02: stored run estimates (record-only). */
  runEstimates: RunEstimates;
}

const MAX_ASSISTANT_ID_LENGTH = 128;
/** An agent asks at most four questions at once (`AskUserQuestion`). */
const MAX_ANSWERS = 4;
const MAX_ANSWER_CHARS = 4_000;

/**
 * Agentic OS C2a: the requests that create, wake, reserve or schedule work. In the guarded composition each takes its
 * admission ticket as it arrives, before authentication, and is refused in any other generation. Stopping work (cancel,
 * autopilot stop, confirm-stopped, stop-unit) is never here. Handoff and candidate choice are provider paths (C2b).
 * A publication's `resolve` is here for its `retry`; its `abandon` ignores the ticket.
 */
const TICKETED = new Set([
  "POST /api/tasks", "POST /api/tasks/:id/subtasks", "POST /api/tasks/:id/plan", "POST /api/tasks/:id/reviews", "POST /api/tasks/:id/reviews/:reviewId/fix", "POST /api/tasks/:id/review-loop", "POST /api/tasks/:id/follow", "POST /api/tasks/:id/start", "POST /api/tasks/:id/restart", "POST /api/tasks/:id/parallel",
  "POST /api/tasks/:id/handoff", "POST /api/tasks/:id/result/fix", "POST /api/tasks/:id/input",
  "POST /api/sessions/:sessionId/inputs", "POST /api/sessions/:sessionId/input-enablement", "POST /api/inputs/:id/retry",
  "POST /api/tasks/:id/wait", "POST /api/tasks/:id/wait/window", "POST /api/tasks/:id/run-now",
  "POST /api/schedules", "PATCH /api/schedules/:id", "DELETE /api/schedules/:id",
  "POST /api/installed-agents/:id/install", "POST /api/installed-agents/:id/approve",
  "POST /api/autopilot/start", "POST /api/autopilot/release", "POST /api/autopilot/dispatch", "POST /api/autopilot/windows",
  "POST /api/autopilot/attempts/:id/requeue", "POST /api/autopilot/attempts/:id/continue", "POST /api/autopilot/externals/:id/resolve",
  "POST /api/autopilot/publications/:id/resolve",
  "POST /api/assistants/:id/test", "POST /api/assistants/:id/sync", "POST /api/installed-agents/:id/:action", "POST /api/cockpit/tools/:id/:action", "POST /api/cockpit/trash/:id/restore",
  "POST /api/cockpit/looks/:id/install", "POST /api/cockpit/finds/:id/dismiss", "POST /api/models/refresh",
]);

export function buildServer(deps: ServerDeps): BuiltServer {
  return assembleServer(deps);
}

// Staged composition for isolated qualification. Wire the entry point only
// with held bootstrap and worker fencing. Never fall back on a failed read.
export function buildGuardedServer(deps: Omit<ServerDeps, "tasks">): BuiltServer {
  return assembleServer(deps, new TaskAdmission(deps.db, deps.config.workspace));
}

function assembleServer(deps: ServerDeps, admission?: TaskAdmission): BuiltServer {
  const { config, db } = deps;
  const now = deps.now ?? (() => new Date());
  const bus = deps.bus ?? new TaskEventBus();
  // Task stage v1 (API 2.9): every state frame on the bus is stamped from this one reader.
  const stages = new TaskStageReader(db);
  const statuses = new TaskStatusReader(db);
  bus.setStageSource((taskId) => stages.of(taskId));
  const tasks = admission ? new TaskStore(db, admission) : deps.tasks ?? new TaskStore(db);
  const registry = deps.registry ?? new Registry(db, config);
  const checkpoints = new CheckpointService(db, tasks);
  const cooldowns = new CooldownStore(db, now);
  const telemetry = new TelemetryService(db);
  const retention = new EventRetention(db);
  const repositoryIdentities = new RepositoryIdentityRegistry(db);
  // find-my-way counts decoded UTF-16 units. Let even the first invalid code-point length
  // reach the assistant schema (400), including IDs made entirely of surrogate pairs.
  const routerOptions = { maxParamLength: 2 * (MAX_ASSISTANT_ID_LENGTH + 1) };
  // pino's default `base` adds the machine's hostname to every line; the plane never logs hostnames.
  const app = Fastify({ routerOptions, logger: { base: { pid: process.pid }, stream: { write: (line) => process.stdout.write(redactSecrets(line)) }, serializers: { req: (r) => ({ method: r.method, url: String(r.url).split("?")[0] }), res: (r) => ({ statusCode: r.statusCode }) }, redact: ["req.headers.authorization", "req.headers.cookie", "res.headers[\"set-cookie\"]"] } });
  if (deps.maintenance) installMaintenanceGate(app);
  const taskShadows: ReturnType<typeof createGeminiTaskShadow>[] = [];
  if (!deps.maintenance && (deps.geminiShadowLab || process.env.AOS_GEMINI_TASK_SHADOW === "1")) {
    let key = deps.geminiShadowLab?.key;
    const keyFile = process.env.AOS_GEMINI_TASK_SHADOW_KEY_FILE;
    try {
      if (!deps.geminiShadowLab && keyFile) key = readFileSync(keyFile, "utf8").trim();
    } catch {
      // Leave the pilot inactive when its credential is unavailable.
    }
    if (key) {
      registerSecret(key);
      taskShadows.push(createGeminiTaskShadow(key, app.log, deps.geminiShadowLab));
    } else {
      app.log.warn({ event: "gemini_task_shadow", outcome: "disabled", reason: "missing_key" });
    }
  }

  if (!deps.maintenance && process.env.AOS_OLLAMA_TASK_SHADOW === "1") taskShadows.push(createOllamaTaskShadow(app.log));
  const taskJudge = config.decisions.sites["task-classifier"];
  if (!deps.maintenance && taskJudge.mode === "shadow" && config.decisions.typesafeApiKeyRef) {
    taskShadows.push(createJevTaskShadow({ db, log: app.log, now, keyRef: config.decisions.typesafeApiKeyRef, route: config.decisions.typesafeRoute, dailyCapUsd: taskJudge.dailyCapUsd }));
  }
  // `applied`: asked before a preview or a create answers, so both route by the same stored answer.
  const sizeJudge = !deps.maintenance && taskJudge.mode === "applied" && config.decisions.typesafeApiKeyRef
    ? createTaskSizeJudge({ db, log: app.log, now, keyRef: config.decisions.typesafeApiKeyRef, route: config.decisions.typesafeRoute, dailyCapUsd: taskJudge.dailyCapUsd, ...(deps.taskSizeFetch ? { fetch: deps.taskSizeFetch } : {}) })
    : undefined;
  if (sizeJudge) app.addHook("onClose", () => { sizeJudge.close(); });
  /** Never throws and never waits longer than the judge's own limit. A held workspace sends nothing. */
  const readSize = async (goal: string) => {
    if (!sizeJudge || (admission && !admission.holds(admission.capture()))) return;
    await (admission ? admission.track("task size", () => sizeJudge.ask(goal)) : sizeJudge.ask(goal));
  };
  const titleKeyRef = config.smallTaskShadow?.openrouterApiKeyRef;
  if (!deps.maintenance && process.env.AOS_SMALL_TASK_SHADOW === "1") {
    if (titleKeyRef) taskShadows.push(createSmallTaskShadow({ db, log: app.log, now, keyRef: titleKeyRef }));
    else app.log.warn({ event: "small_task_shadow", outcome: "disabled", reason: "missing_key" });
  }
  const localShadow = !deps.maintenance && process.env.AOS_LOCAL_TASK_SHADOW === "1";
  if (localShadow) {
    app.addHook("onReady", async () => {
      try {
        const { createLocalTaskShadow } = await import("./modules/local-task-shadow.js");
        taskShadows.push(createLocalTaskShadow(app.log));
      } catch {
        app.log.warn({ event: "local_task_shadow", outcome: "disabled", reason: "initialization_failed" });
      }
    });
  }
  if (localShadow || taskShadows.length > 0) {
    const observe = (taskId: string) => {
      const ticket = admission?.capture();
      // Read the row after the synchronous creation transaction settles.
      setImmediate(() => {
        if (admission && !admission.holds(ticket)) return; // a shadow may send the goal to its provider
        if (tasks.onCreated !== observe) return;
        const task = tasks.get(taskId);
        if (!task || reviewRules(db, taskId)) return; // a review's goal is the plane's own text: nothing to classify
        for (const shadow of taskShadows) {
          const ask = () => shadow.observe(taskId, task.goal, task.task_kind);
          void (admission ? admission.track("task shadow", ask) : ask());
        }
      });
    };
    tasks.onCreated = observe;
    app.addHook("onClose", () => {
      if (tasks.onCreated === observe) tasks.onCreated = undefined;
      for (const shadow of taskShadows) shadow.close();
    });
  }

  const credentials = new CredentialStore(credentialPath(config.dir), now, config.dir);
  const authSessions: SessionMap = new Map();
  const tickets = new WeakMap<FastifyRequest, TaskTicket>();
  /** The 409 every refused request gets. Not retryable: a request made in one generation never becomes valid in another. */
  const admissionRefused = (reply: FastifyReply, extra: Record<string, unknown> = {}) =>
    reply.status(409).send({ error: ADMISSION_BLOCKED, reason: "admission_blocked", retryable: false, ...extra });
  /** Before a call no transaction can cover: the request's generation is over. Never in the unguarded composition. */
  const held = (req: FastifyRequest): boolean => !!admission && !admission.holds(tickets.get(req));
  if (admission) {
    app.addHook("onRequest", async req => {
      if (TICKETED.has(`${req.method} ${req.routeOptions.url}`)) tickets.set(req, admission.capture());
    });
    // D-1: a close waits for each of these requests until its handler is done, also when the client has gone.
    app.addHook("onRoute", route => {
      const name = `${String(route.method)} ${route.url}`;
      if (!TICKETED.has(name)) return;
      const handler = route.handler;
      route.handler = function (req, reply) { return admission.track(name, () => handler.call(this, req, reply)); };
    });
  }
  registerAuth(app, { config, credentials, sessions: authSessions, db, now });
  registerLostAnswers(app);
  const missionIdeas = registerMissionIdeas(app, db, now);
  const places = new MissionPlaces(db, stages, now);
  registerMissionPlaces(app, places);
  for (const warning of config.warnings ?? []) app.log.warn(warning);
  const read = {
    tasks: { config: { auth: { require: "tasks.read" } } }, events: { config: { auth: { require: "events.read" } } },
    stream: { config: { auth: { require: "events.stream" } } }, routing: { config: { auth: { require: "routing.read" } } },
    sessions: { config: { auth: { require: "sessions.read" } } }, verification: { config: { auth: { require: "verification.read" } } },
  } as const;
  const schedulerRead = { config: { auth: { require: "schedules.read" } } } as const;
  const modelsRead = { config: { auth: { require: "models.read" } } } as const;
  const decisionsRead = { config: { auth: { require: "decisions.read" } } } as const;
  const contextRead = { config: { auth: { require: "context.read" } } } as const;
  const registryRead = { config: { auth: { require: "registry.read" } } } as const;
  const write = { config: { auth: { require: "commands.write" } } } as const;
  const approvalRespond = { config: { auth: { require: APPROVAL_COMMAND_CAPABILITIES[0] } } } as const;
  const taskCancel = { config: { auth: { require: TASK_CANCEL_CAPABILITIES[0] } } } as const;
  const taskRoute = { config: { auth: { require: TASK_ROUTE_CAPABILITIES[0] } } } as const;
  // P0-A2: only the operator secret carries this (auth/operate-secret.ts); no stored credential or browser session can.
  const operate = { config: { auth: { require: AUTOPILOT_OPERATE_CAPABILITY } } } as const;
  const usageWrite = { config: { auth: { require: "usage.write" } } } as const;
  const telemetryRead = { config: { auth: { require: "telemetry.read" } } } as const;
  const memoryRead = { config: { auth: { require: "memory.read" } } } as const;
  // M6 S4: the shadow scorer. The composer logs through it; the two telemetry.read routes read it.
  const assetShadow = new AssetShadow(db, registry, app.log, { now, ...(deps.assetShadowScorer ? { scorer: deps.assetShadowScorer } : {}) });
  // O6 S3: the last good memory bundle snapshot, and the shadow the composer logs through.
  const memoryFederation = new MemoryFederation(db, config.registry.cockpit, deps.memorySnapshotSource, now, app.log);
  const memoryShadow = new MemoryShadowLog(db, memoryFederation, app.log, { now, ...(deps.memoryShadowScorer ? { scorer: deps.memoryShadowScorer } : {}) });

  // The internal bridge + recovery are wired for every real composition root
  // (extracted to modules/harness/composition.ts so a test factory can build a
  // production-equivalent Harness-wired Orchestrator without duplicating this
  // wiring — increment 3, D5), NOT gated on any harnessModes value (D6):
  // rollback safety needs an already-started Harness session to stay
  // Harness-owned and settle under HarnessRecovery after a mode is disabled.
  // `harnessRouting()` is the only flag-gated decision (new starts). A test
  // that injects its own orchestrator owns the harness wiring itself.
  // harnessRecovery is always built (the lease sweep below runs regardless of
  // whether a test injects its own orchestrator); harnessBridge/projectVerification
  // are only wired into the internal composition root.
  // P0-2: the autopilot core. Built before the Harness so the runner's final launch check and
  // approval rule are the service's own; it gets the scheduler below, once that exists.
  // P0-3: the real host gate (§C.2.6) unless a test injects one. It is fail-closed: without
  // `scheduler.admission.<pool>` every autopilot launch is refused `host_busy`.
  const autopilot: AutopilotService = new AutopilotService({ db, config, tasks, now, ...(admission ? { admission } : {}), hostGate: deps.autopilotHostGate ?? hostGateFromConfig(config, { windows: () => autopilot.windows(), openWindow: () => autopilot.openWindow(), now }) });
  // P0-7b (§C.5): a restored database is detected here, before any boot reconciliation, timer or
  // route: one transaction records it and stops the autopilot, so nothing can start from it.
  const restored = detectRestore(db, config.dir, now, (msg) => app.log.warn(msg));
  if (restored) app.log.warn(`autopilot: restored database detected (restore ${restored.restoreId}${restored.recorded ? "" : ", seen before"}); the autopilot is stopped until its reconciliation report is read back`);
  // P0-6: the production GitHub client, on the plane user's token file (read per request).
  const restGitHub = config.autopilot.github
    ? new GitHubRestClient({ token: () => readGitHubTokenFile(config.autopilot.github!.tokenFile), ...(config.autopilot.github.apiBase ? { apiBase: config.autopilot.github.apiBase } : {}) })
    : undefined;
  const publicationGitHub = deps.autopilotGitHub ?? restGitHub;
  const reservationGitHub = deps.autopilotReservationGitHub
    ?? (deps.autopilotGitHub && "createRef" in deps.autopilotGitHub ? deps.autopilotGitHub as unknown as ReservationGitHub : undefined)
    ?? (deps.autopilotGitHub ? undefined : restGitHub);
  const publications = new PublicationService({
    db, autopilot, now,
    ...(publicationGitHub ? { github: publicationGitHub } : {}),
    ...(deps.autopilotGit ? { git: deps.autopilotGit } : {}),
    ...(deps.publicationSleep ? { sleep: deps.publicationSleep } : {}),
    ...(admission ? { admission } : {}),
  });
  // API 2.82: the same GitHub client, git and token as the publications above.
  const follows = new MissionFollows({
    db, tasks,
    fixes: {
      assistants: () => registry.list().map((a) => a.id),
      route: (taskId, assistantId) => orchestrator.routeTask(taskId, "intake", assistantId ? { override: assistantId } : {}),
      launch: (taskId, created, ticket) => launchStep(taskId, created, ticket),
      cancel: (taskId) => scheduler.cancel(taskId),
      conversation: (task) => {
        if (task.parent_task_id) return undefined; // a part of a split mission belongs to its parent, not to a chat
        const id = task.conversation_id ?? task.id;
        return { id, digest: conversations.digest(id) };
      },
      waits: (taskId) => ["waiting-approval", "waiting-input"].includes(statusOf(taskId)?.verb ?? ""),
      caps: (taskId) => accounting.latestTaskCaps(taskId),
      spent: (taskId) => accounting.consumption(taskId),
    },
    repos: config.autopilot.repos, now, log: app.log, refused: () => autopilot.halt("github-auth"),
    ...(config.pullRequests ? { reader: { tokenFile: config.pullRequests.tokenFile, ...(deps.waitingPullRequests?.fetch ? { fetch: deps.waitingPullRequests.fetch } : {}), ...(deps.jobLogs ? { logs: deps.jobLogs } : {}) } } : {}),
    ...(publicationGitHub ? { github: publicationGitHub } : {}), ...(deps.autopilotGit ? { git: deps.autopilotGit } : {}), ...(admission ? { admission } : {}),
  });
  // P0-3: the close timer's schedule, from the windows this database holds (the gate rewrites it at every launch check).
  const syncSchedule = () => {
    try { const why = syncCloseSchedule(config, autopilot.windows(), now()); if (why && config.execution.agentUser) app.log.warn(`close schedule not written: ${why}`); }
    catch (err) { app.log.error({ err }, "close schedule not written"); }
  };
  syncSchedule();
  // P0-6: acceptance (P0-4) on the agent wrapper, only where an agent user exists (or a test injects an executor).
  const agentUser = config.execution.agentUser;
  const backlogRepo = config.autopilot.repos[config.autopilot.backlogRepo];
  const acceptanceExecutor = deps.acceptanceExecutor ?? (agentUser ? agentAcceptanceExecutor(agentUser) : undefined);
  const acceptance = acceptanceExecutor && backlogRepo && (deps.acceptanceSnapshotsRoot || agentUser)
    ? new AcceptanceRunner({
      db, now, executor: acceptanceExecutor, bounds: config.autopilot,
      backlog: { repoPath: backlogRepo.path },
      snapshotsRoot: deps.acceptanceSnapshotsRoot ?? join(agentUser!.worktreesRoot, "acceptance"),
      ...(admission ? { admission: { gate: admission, ticketOf: (id: string) => autopilot.phaseTicket(id) } } : {}),
      agentIdle: deps.acceptanceAgentIdle ?? agentIdleFromConfig(config),
      // The wrapper points pnpm at this store (setup/accept-as-agent); the plane fills it before each run.
      ...(!deps.acceptanceExecutor && agentUser ? { prefetch: pnpmStorePrefetch(join(dirname(agentUser.worktreesRoot), "pnpm-store")) } : {}),
      ...(acceptanceExecutor.offline ? {} : { allowOnlineExecutor: true }),
    })
    : undefined;
  const dispatcher = new AutopilotDispatcher({
    config, autopilot, publications, now,
    ...(admission ? { admission } : {}),
    ...(acceptance ? { acceptance } : {}),
    ...(reservationGitHub ? { github: reservationGitHub } : {}),
    ...(deps.autopilotDispatchGit ? { git: deps.autopilotDispatchGit } : {}),
    log: (level, msg) => app.log[level](msg),
  });
  autopilot.onSettled = () => dispatcher.kick();
  // P0-7b: the reconciliation and the start gate. Worktree roots are every place a task, a
  // candidate or an acceptance snapshot is created.
  const reconcileGitHub = deps.autopilotReconcileGitHub
    ?? (deps.autopilotGitHub && "listBranches" in deps.autopilotGitHub ? deps.autopilotGitHub as unknown as ReconcileGitHub : undefined)
    ?? (deps.autopilotGitHub ? undefined : restGitHub);
  const snapshotsRoot = deps.acceptanceSnapshotsRoot ?? (agentUser ? join(agentUser.worktreesRoot, "acceptance") : undefined);
  const restore = new AutopilotRestore({
    db, config, autopilot, now,
    ...(reconcileGitHub ? { github: reconcileGitHub } : {}),
    worktreeRoots: [
      { root: join(config.dir, "worktrees") },
      ...(agentUser ? [{ root: agentUser.worktreesRoot, skip: snapshotsRoot && dirname(snapshotsRoot) === agentUser.worktreesRoot ? [basename(snapshotsRoot)] : [] }] : []),
      ...(snapshotsRoot ? [{ root: snapshotsRoot }] : []),
    ],
    ...(deps.autopilotRestoreAgentSlice ? { agentSlice: deps.autopilotRestoreAgentSlice } : agentUser ? { agentSlice: agentIdleFromConfig(config) } : {}),
    log: (level, msg) => app.log[level](msg),
  });
  autopilot.startGate = restore;
  // P0-7a (D-14): the external heartbeat. Absent config = no ping and no ledger rows.
  const heartbeat = config.autopilot.heartbeat
    ? new AutopilotHeartbeat({ db, now, config: config.autopilot.heartbeat, ...(deps.autopilotHeartbeatFetch ? { fetch: deps.autopilotHeartbeatFetch } : {}) })
    : undefined;
  const composed = buildHarnessComposition({
    db,
    config,
    tasks,
    beforeProviderStart: (request, sessionId, phase) => autopilot.beforeProviderStart(request, sessionId, phase),
    onApprovalRefused: (request, _sessionId, kind) => autopilot.approvalRefused(request.taskId, kind),
    autopilotTask: (taskId) => autopilot.owns(taskId),
    approvalsHeld: (sessionId) => !!orchestrator.scheduler?.blocked(orchestrator.scheduler.ticketOf(sessionId)),
    bus,
    checkpoints,
    registry,
    onError: (err) => app.log.error(err),
    onQuotaObserved: () => orchestrator.scheduler?.quotaObserved(),
    decisionProviders: deps.decisionProviders,
    ...(deps.harnessClock ? { now: deps.harnessClock } : {}),
    onWarning: (message) => app.log.warn(message),
    onInfo: (message, fields) => app.log.info(fields, message),
  });
  const harnessRecovery = composed.harnessRecovery;
  const harnessBridge: HarnessBridge | undefined = deps.orchestrator ? undefined : composed.harnessBridge;
  const projectVerification: ((worktreePath: string) => ReturnType<typeof planProjectVerification>) | undefined =
    deps.orchestrator ? undefined : composed.projectVerification;
  if (!deps.orchestrator && !harnessBridge) {
    throw new Error("execution-harness bridge is not wired for the internal composition root");
  }

  // K7 (M12). Catalog reads never sit on the routing path: routing reads the
  // registry, and a stale or failed catalog refresh only affects these routes.
  // K8: the one external benchmark source (Artificial Analysis) is registered
  // here from the `AA_API_KEY` env only. With no key it records a classified
  // `not configured` refresh attempt and the local catalog is untouched (§3).
  // K13 also reads it to build the SHADOW model recommendation on each routing
  // decision — advisory, and a catalog failure degrades to no recommendation.
  const modelCatalogSources = deps.modelCatalogSources ?? [
    createArtificialAnalysisSource({ apiKey: process.env.AA_API_KEY, now }),
    createValsSource(),
    ...(deps.priceSource ? [deps.priceSource] : []),
  ];
  const modelCatalog = deps.modelCatalog ?? new ModelCatalogService(db, registry, now, modelCatalogSources, deps.modelCatalogFetch);
  const registryFederation = deps.registryFederation ?? new RegistryFederation(db, config.registry.cockpit, undefined, now, app.log);

  const orchestrator =
    deps.orchestrator ??
    new Orchestrator(
      db,
      config,
      registry,
      tasks,
      bus,
      checkpoints,
      cooldowns,
      undefined,
      harnessRecovery,
      harnessBridge,
      projectVerification,
      repositoryIdentities,
      now,
      modelCatalog,
    );

  const repoAllowed = (repoPath: string | null | undefined): boolean =>
    !repoPath || config.repoAllowlist.some((allowed) => repoPath === allowed || repoPath.startsWith(`${allowed}/`));

  const probes = deps.quotaProbes ?? new QuotaProbeService(db, config, registry, deps.quotaProbeFn, now);
  const scheduler = new Scheduler({ db, tasks, orchestrator, bus, config, probes, now, autopilot, ...(admission ? { admission } : {}), onError: error => app.log.error(error),
    // qcq-05: a closed window re-plans against a fresh recommendation for the route the operator confirmed.
    windowing: { replan: (taskId, prior) => windowBound(taskId, prior.assistantId, prior.compositionDigest) } });
  autopilot.scheduler = scheduler;
  // qcq-05b (packet section 3): the live reads behind a bounded start's commit rechecks. Read-only, synchronous.
  configureWindowRechecks(db, {
    quota: (assistantId) => {
      const row = registry.list().find((a) => a.id === assistantId);
      const blockers = new QuotaProjection(db, now).for(assistantId, row?.manifestParsed ?? null).blockers;
      return blockers.length ? [...new Set(blockers.map((b) => `${b.reason} until ${b.retryAt}`))].join("; ") : undefined;
    },
    approvalMode: (taskId) => orchestrator.approvalModeFor(taskId),
    disabled: (assistantId) => orchestrator.disabledForNewStart([assistantId as AssistantId]),
    spendExhausted: (taskId) => {
      const exhausted = composer?.accounting.budget(taskId).exhausted ?? [];
      return exhausted.length ? `the task's Composer budget is exhausted (${exhausted.join(", ")})` : undefined;
    },
    readOnly: () => config.policy.approvalMode === "read-only",
  });
  orchestrator.autopilot = autopilot;
  const computeRoute = (taskId: string, userOverride?: AssistantId) => tasks.get(taskId)
    ? orchestrator.routeTask(taskId, 'intake', { override: userOverride }) : undefined;

  app.get("/api/meta", read.tasks, () => ({
    apiVersion: CONTROL_PLANE_API_VERSION,
    eventVersion: NORMALIZED_EVENT_VERSION,
    authRequired: true,
    capabilities: [...OBSERVABILITY_CAPABILITIES, ...COMMAND_CAPABILITIES, ...TASK_COMMAND_CAPABILITIES, ...INGEST_CAPABILITIES],
  }));

  // 2.80: which version runs here, since when, and what the automatic update does next.
  const installed = new InstalledVersionReader({ planeDir: config.dir, now, ...deps.installedVersion });
  app.get("/api/version", read.tasks, () => installed.view());

  app.get("/api/health", read.tasks, () => ({
    status: "ok",
    workspace: config.workspace,
    migrations: appliedMigrations(db).length,
    now: now().toISOString(),
  }));

  app.get("/api/workspace", read.tasks, (req) => {
    const repoAllowlist = req.cred?.kind === "remote"
      ? Object.entries(config.mcp.repos).filter(([, path]) => repoAllowed(path)).map(([alias]) => alias)
      : config.repoAllowlist;
    if (remoteAuthFor(req.raw)?.publicListener) return { workspace: config.workspace, repoAllowlist };

    return {
      workspace: config.workspace,
      assistants: Object.keys(config.assistants),
      repoAllowlist,
      failover: config.failover,
      sync: config.sync,
      scheduler: { enabled: scheduler.enabled },
      // Advertised so a client can tell "capability off" from "request failed" without probing.
      sessionInput: { enabled: config.sessionInput.enabled },
      composer: { enabled: config.composer.enabled, requireRevision: config.composer.requireRevision },
      // 2.14: the repository aliases a narrow credential may create in, and whether tasks get a Web link.
      mcp: { repos: Object.keys(config.mcp.repos), webOrigin: config.mcp.webOrigin ?? null },
      // 2.41: whether a task may ask for `runAs: "agent"`, so the Web Send can use the agent lane
      // instead of learning it from a 400. A boolean only: the agent user's paths stay private.
      execution: { agentUser: config.execution.agentUser !== undefined },
      // 2.54: without this a client cannot tell the planned effort (shadow) from the one a run gets.
      routing: { appliesEffort: config.models.selection.applyEffort === true && config.execution.harnessModes.single },
    };
  });

  // ---- Assistants / registry ----

  // Agent runtime v1 (API 2.10, docs/contracts/agent-runtime-v1.md): read-only projections and the
  // operator disable overlay. Same scopes as the routes beside them, so no credential rotation.
  const assistantIdSchema = {
    params: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string", minLength: 1, maxLength: MAX_ASSISTANT_ID_LENGTH } },
    },
  };
  const assistantRead = { ...read.tasks, schema: assistantIdSchema };
  const assistantWrite = { ...write, schema: assistantIdSchema };
  const lifecycles = new RuntimeLifecycleReader(db, config);

  app.get("/api/runtimes/catalog", read.tasks, () => runtimeCatalogProjection());

  app.get("/api/assistants", read.tasks, () =>
    Promise.all(registry.list().map(async (a) => {
      // Effective headroom, not the manifest's copy: a fresh idle probe (K3)
      // supersedes a stale run-stream snapshot and vice versa, by observedAt.
      const projection = new QuotaProjection(db, now).for(a.id, a.manifestParsed);
      return {
        id: a.id,
        provider: a.provider,
        // Config `enabled`, as it always meant. The operator overlay is `lifecycle.enablement`.
        enabled: a.enabled === 1,
        manifest: a.manifestParsed,
        manifestUpdatedAt: a.manifest_updated_at,
        quota: projection.quota,
        quotaObservations: projection.observations,
        lifecycle: await lifecycles.withInstallation(lifecycles.of(a), a.provider),
      };
    })),
  );

  app.get<{ Params: { id: string } }>("/api/assistants/:id/lifecycle", assistantRead, (req, reply) => {
    const row = registry.get(req.params.id);
    if (!row) return reply.status(404).send({ error: `Unknown assistant: ${req.params.id}` });
    return lifecycles.withInstallation(lifecycles.of(row), row.provider);
  });

  // Overlay only (design §B.3): disable removes the assistant from FUTURE routing decisions; enable
  // clears the overlay and nothing else, so a config-disabled assistant stays disabled. Neither
  // touches a session already running. Idempotent: a repeat reports `changed: false`.
  for (const [action, state] of [["disable", "disabled"], ["enable", "none"]] as const) {
    app.post<{ Params: { id: string } }>(`/api/assistants/:id/${action}`, assistantWrite, async (req, reply) => {
      const result = registry.setOperatorState(req.params.id, state, now);
      if (!result) return reply.status(404).send({ error: `Unknown assistant: ${req.params.id}` });
      // Answer from the row the write left, so the lifecycle agrees with `operatorState` even if a
      // second writer changes the overlay before this handler reads. The manifest parse is for
      // this row alone, after the commit: nothing the response needs can undo the write.
      const row = registry.parsed(result.row);
      if (result.changed) app.log.info({ assistantId: row.id, operatorState: state }, "assistant operator state changed");
      const lifecycle = await lifecycles.withInstallation(lifecycles.of(row), row.provider);
      return { schemaVersion: AGENT_RUNTIME_SCHEMA_VERSION, assistantId: row.id, operatorState: state, changed: result.changed, lifecycle };
    });
  }

  // PR 4: the credential-free, quota-free conformance probe. It never calls the registered adapter,
  // starts a generation, installs anything or writes config; it stores one version-bound row.
  const conformance = new RuntimeConformance(db, config, registry, now, deps.conformance);
  app.post<{ Params: { id: string } }>("/api/assistants/:id/test", assistantWrite, async (req, reply) => {
    if (held(req)) return admissionRefused(reply);
    try {
      const result = await conformance.test(req.params.id);
      if (!result) return reply.status(404).send({ error: `Unknown assistant: ${req.params.id}` });
      app.log.info({ assistantId: result.assistantId, status: result.status, recorded: result.recorded }, "runtime conformance tested");
      const lifecycle = await lifecycles.withInstallation(result.lifecycle, result.provider);
      return { ...result, lifecycle };
    } catch (err) {
      return reply.status(409).send({ error: err instanceof ConformanceBusyError ? err.message : message(err) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/assistants/:id/sync", assistantWrite, async (req, reply) => {
    if (held(req)) return admissionRefused(reply);
    try {
      return await registry.sync(req.params.id);
    } catch (err) {
      return reply.status(400).send({ error: message(err) });
    }
  });

  app.get("/api/assistants/changes", read.tasks, () => registry.recentChanges());

  app.get("/api/cooldowns", read.tasks, () => cooldowns.list());

  // ---- Models (K7 / M12) ----
  // Identity + evidence only. Nothing here selects a model: benchmark ingestion
  // (K8) and model scoring (K13) are not implemented.

  app.get("/api/models", modelsRead, () => ({
    catalogRevision: CATALOG_REVISION,
    models: modelCatalog.list(),
    refreshes: modelCatalog.refreshes(10),
    priceProposals: modelCatalog.priceProposals(),
    sizeTables: sizeTableRechecks({ db, config, registry, now }),
    clearTasks: clearTaskStatus(db, config, registry),
  }));

  // Provider Lab is read-only here: the UI reads the scheduled experiment summary;
  // no request can launch a provider run or apply its recommendation.
  registerProviderLabStatusRoute(app, modelsRead, deps.providerLabStateDir ?? defaultProviderLabStateDir());

  // `:id` accepts `provider:modelId`, a bare model id, or a known alias. A bare
  // id several providers claim (Codex and Cursor both call a model `default`)
  // is answered with 409 and the candidate keys — never an arbitrary provider.
  app.get<{ Params: { id: string } }>("/api/models/:id", modelsRead, (req, reply) => {
    const { entry, candidates } = modelCatalog.resolve(req.params.id);
    if (!entry) {
      if (candidates.length > 1) {
        return reply.status(409).send({
          error: `"${req.params.id}" is not a unique model identity`,
          candidates: candidates.map((c) => c.modelKey),
        });
      }
      return reply.status(404).send({ error: "not found" });
    }
    // Detail carries the unmerged evidence rows too; the list stays the merged
    // projection so the UI is not handed every source for every model.
    return { ...entry, evidence: modelCatalog.evidenceFor(entry) };
  });

  // M4: the cached Cockpit registry snapshot. Metadata only; no content, and
  // nothing here is attached to a run.
  app.get("/api/registry/assets", registryRead, () => registryFederation.read());
  app.get("/api/registry/changes", registryRead, () => ({ changes: registryFederation.recentChanges() }));

  // API 2.72: what Cockpit says about its own parts. A read of Cockpit, and nothing of its text is passed on.
  const cockpitHealth = new KeptRead(() => readCockpitHealth(config.registry.cockpit.baseUrl, now()), now);
  app.get("/api/cockpit/health", registryRead, async (_req, reply) => {
    if (!config.registry.cockpit.enabled) return reply.code(503).send({ error: "Cockpit registry federation is disabled" });
    return await cockpitHealth.read() ?? reply.code(502).send({ error: "Cockpit did not answer" });
  });

  // API 2.73: the notes Cockpit keeps and the proposals that wait there. Notes are memory content, so this takes `memory.read`.
  app.get("/api/cockpit/memory", memoryRead, async (_req, reply) => {
    if (!config.registry.cockpit.enabled) return reply.code(503).send({ error: "Cockpit registry federation is disabled" });
    return await readCockpitMemory(config.registry.cockpit.baseUrl, config.repoAllowlist, now()) ?? reply.code(502).send({ error: "Cockpit did not answer" });
  });

  // API 2.75: what Cockpit's search found and nobody decided on, and the words about one of them.
  app.get("/api/cockpit/finds", registryRead, async (_req, reply) => {
    if (!config.registry.cockpit.enabled) return reply.code(503).send({ error: "Cockpit registry federation is disabled" });
    return await readCockpitFinds(config.registry.cockpit.baseUrl, now()) ?? reply.code(502).send({ error: "Cockpit did not answer" });
  });
  app.get<{ Params: { id: string } }>("/api/cockpit/finds/:id", registryRead, async (req, reply) => {
    if (!config.registry.cockpit.enabled) return reply.code(503).send({ error: "Cockpit registry federation is disabled" });
    if (!isFindId(req.params.id)) return reply.code(404).send({ error: "find not found" });
    return await readCockpitFind(config.registry.cockpit.baseUrl, req.params.id) ?? reply.code(502).send({ error: "Cockpit did not answer" });
  });

  // API 2.76: the instructions a person wrote once, and the file each agent reads them from.
  app.get("/api/cockpit/instructions", registryRead, async (_req, reply) => {
    if (!config.registry.cockpit.enabled) return reply.code(503).send({ error: "Cockpit registry federation is disabled" });
    return await readCockpitInstructions(config.registry.cockpit.baseUrl, now()) ?? reply.code(502).send({ error: "Cockpit did not answer" });
  });

  // API 2.77: a person turns a tool off or on, removes it, or puts it back. Cockpit does it, behind a token that only this uses.
  const manager = config.registry.cockpit.enabled && config.registry.cockpit.manageTokenPath
    ? new CockpitManager(config.registry.cockpit.baseUrl, config.registry.cockpit.manageTokenPath) : null;
  const manageOff = (reply: FastifyReply) => reply.code(503).send({ error: "Changing tools is not set up on this server" });
  app.get("/api/cockpit/tools", registryRead, async (_req, reply) => {
    if (!manager) return manageOff(reply);
    return await manager.powers() ?? reply.code(502).send({ error: "Cockpit did not answer" });
  });
  const manageTool = async (req: FastifyRequest, reply: FastifyReply, what: string, work: () => Promise<ManageResult>, changed = "It changed since you read it. Nothing was done.") => {
    let result: ManageResult;
    try { result = await work(); } catch { return reply.code(502).send({ error: "Could not reach Cockpit" }); }
    req.log.info({ kid: operatorKid(req), what, result }, "tool change");
    // Also after a refusal: the page shows the plane's copy, and that copy may be why Cockpit refused.
    const synced = await registryFederation.sync();
    if (result === "changed") return reply.code(409).send({ error: changed });
    if (result === "gone") return reply.code(404).send({ error: "Cockpit no longer has it" });
    if (result === "refused") return reply.code(502).send({ error: "Cockpit refused the change" });
    return synced.ok ? { ok: true } : reply.code(502).send({ error: "Cockpit did it, but the list could not be read again" });
  };
  app.post<{ Params: { id: string; action: string }; Body: { digest?: unknown } | null }>("/api/cockpit/tools/:id/:action", write, async (req, reply) => {
    if (held(req)) return admissionRefused(reply);
    const { id, action } = req.params;
    const digest = req.body?.digest;
    if (!isToolAction(action) || !isToolId(id)) return reply.code(404).send({ error: "Unknown tool or action" });
    if (typeof digest !== "string") return reply.code(400).send({ error: "digest must name the version you were shown" });
    if (!manager) return manageOff(reply);
    return manageTool(req, reply, `${action} ${id}`, () => manager.act(id, action, digest));
  });
  app.post<{ Params: { id: string } }>("/api/cockpit/trash/:id/restore", write, async (req, reply) => {
    if (held(req)) return admissionRefused(reply);
    const { id } = req.params;
    if (!isToolId(id)) return reply.code(404).send({ error: "Not in the trash" });
    if (!manager) return manageOff(reply);
    return manageTool(req, reply, `restore ${id}`, () => manager.restore(id), "A tool with this name is installed. Remove it first, and then put this one back.");
  });

  // API 2.90: a look has Cockpit read a tool where it is published and check it. It installs nothing, and it can take minutes, so it
  // takes no ticket: a restart does not wait for it. Only the install does, and it names the look that a person was shown.
  const lookInside = async (req: FastifyRequest, reply: FastifyReply, what: string, work: () => ReturnType<CockpitManager["lookAtTool"]>) => {
    let look: Awaited<ReturnType<typeof work>>;
    try { look = await work(); } catch { return reply.code(502).send({ error: "Could not reach Cockpit" }); }
    req.log.info({ kid: operatorKid(req), what, result: typeof look === "string" ? look : look.state }, "tool look");
    if (look === "changed") return reply.code(409).send({ error: "It changed since you read it. Open the page again." });
    if (look === "gone") return reply.code(404).send({ error: "Cockpit no longer has it" });
    return look === "refused" ? reply.code(502).send({ error: "Cockpit could not look inside" }) : look;
  };
  app.post<{ Params: { id: string }; Body: { digest?: unknown } | null }>("/api/cockpit/tools/:id/look", write, async (req, reply) => {
    const { id } = req.params, digest = req.body?.digest;
    if (!isToolId(id)) return reply.code(404).send({ error: "Unknown tool" });
    if (typeof digest !== "string") return reply.code(400).send({ error: "digest must name the version you were shown" });
    if (!manager) return manageOff(reply);
    return lookInside(req, reply, `look ${id}`, () => manager.lookAtTool(id, digest));
  });
  app.post<{ Params: { id: string }; Body: { path?: unknown } | null }>("/api/cockpit/finds/:id/look", write, async (req, reply) => {
    const { id } = req.params, path = req.body?.path;
    if (!isFindId(id)) return reply.code(404).send({ error: "Unknown find" });
    if (path !== undefined && (typeof path !== "string" || path.length > 300)) return reply.code(400).send({ error: "path must be one of the folders you were shown" });
    if (!manager) return manageOff(reply);
    return lookInside(req, reply, `look ${id}`, () => manager.lookAtFind(id, path));
  });
  app.post<{ Params: { id: string } }>("/api/cockpit/looks/:id/install", write, async (req, reply) => {
    if (held(req)) return admissionRefused(reply);
    const { id } = req.params;
    if (!isLookId(id)) return reply.code(404).send({ error: "Look inside it first" });
    if (!manager) return manageOff(reply);
    return manageTool(req, reply, `install ${id}`, () => manager.install(id), "It changed since it was checked, or a tool with this name came. Nothing was installed.");
  });
  app.post<{ Params: { id: string } }>("/api/cockpit/finds/:id/dismiss", write, async (req, reply) => {
    if (held(req)) return admissionRefused(reply);
    const { id } = req.params;
    if (!isFindId(id)) return reply.code(404).send({ error: "Unknown find" });
    if (!manager) return manageOff(reply);
    return manageTool(req, reply, `dismiss ${id}`, () => manager.dismiss(id));
  });

  // API 2.74: missions beside the Claude Code sessions that ran outside the plane. Counts of what was used, so `telemetry.read`.
  const cockpitUsage = new KeptRead(() => readCockpitUsage(config.registry.cockpit.baseUrl, now()), now);
  app.get("/api/cockpit/usage", telemetryRead, async (_req, reply) => {
    if (!config.registry.cockpit.enabled) return reply.code(503).send({ error: "Cockpit registry federation is disabled" });
    const usage = await cockpitUsage.read();
    if (!usage) return reply.code(502).send({ error: "Cockpit did not answer" });
    const { sessions, ...rest } = usage;
    const { timezone } = config.scheduling ?? defaultSchedulingPolicy(config.workspace);
    return { ...rest, ...usageDays(db, sessions, { now: now(), timezone, ownDirs: [config.dir, ...(agentUser ? [agentUser.worktreesRoot] : [])] }) };
  });

  const appApprovals = new AppApprovals(db, () => config.composer.assets.allowlist, now);
  const appCards = () => {
    const harnesses = registry.list().flatMap(assistant => {
      const manifest = assistant.manifestParsed;
      if (!assistant.enabled || assistant.operator_state === "disabled" || !manifest ||
          manifest.harness?.provisioning === undefined || manifest.harness.provisioning === "none") return [];
      const harness = harnessOf(manifest);
      return harness ? [harness] : [];
    });
    return installedAppCards(registryFederation.read().assets, appApprovals.pins(), [...new Set(harnesses)].sort());
  };
  app.get("/api/installed-agents", registryRead, async (_req, reply) => {
    const view = registryFederation.read();
    if (!view.enabled) return reply.code(503).send({ error: "Cockpit registry federation is disabled" });
    if (view.stale || !view.snapshotDigest) {
      const synced = await registryFederation.sync();
      if (!synced.ok) return reply.code(503).send({ error: "Cockpit registry is unavailable" });
    }
    return appCards();
  });
  const cockpitApps = (path = "", body?: object) => fetch(new URL(`/api/installed-agents${path}`, config.registry.cockpit.baseUrl), {
    redirect: "error", signal: AbortSignal.timeout(5000),
    ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  /** What Cockpit could install. It answers 409 when it holds no app at all. */
  const readAvailable = async () => {
    const response = await cockpitApps();
    if (response.status === 409) { await response.body?.cancel(); return []; }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return availableApps(JSON.parse(await readBounded(response, 1024 * 1024)));
  };
  app.get("/api/installed-agents/available", registryRead, async (_req, reply) => {
    if (!config.registry.cockpit.enabled) return reply.code(503).send({ error: "Cockpit registry federation is disabled" });
    try { return await readAvailable(); } catch { return reply.code(502).send({ error: "Could not read the apps Cockpit holds" }); }
  });
  // API 2.71: a person approves one version of an app, by the digest they were shown. `install` has Cockpit install it first.
  // Only here does an app become usable by missions; everything else that reads the approval compares digests.
  for (const action of ["install", "approve"] as const) {
    app.post<{ Params: { id: string }; Body: { packageDigest?: unknown } | null }>(`/api/installed-agents/:id/${action}`, write, async (req, reply) => {
      if (held(req)) return admissionRefused(reply);
      const { id } = req.params;
      const packageDigest = req.body?.packageDigest;
      if (typeof packageDigest !== "string") return reply.code(400).send({ error: "packageDigest must name the version to approve" });
      if (!config.registry.cockpit.enabled) return reply.code(503).send({ error: "Cockpit registry federation is disabled" });
      const changed = () => reply.code(409).send({ error: "The app changed since you read it. Nothing was approved." });
      if (action === "install") {
        try {
          const wanted = (await readAvailable()).find(a => a.id === id && a.packageDigest === packageDigest);
          if (!wanted) return changed();
          if (held(req)) return admissionRefused(reply);
          const response = await cockpitApps(`/${encodeURIComponent(id)}/install`, { digest: packageDigest, secretRefs: wanted.secrets });
          await response.body?.cancel();
          if (!response.ok) return reply.code(response.status === 403 ? 403 : 502).send({ error: `Cockpit refused to install the app (HTTP ${response.status})` });
        } catch { return reply.code(502).send({ error: "Could not reach Cockpit" }); }
      }
      // The approval is written against what Cockpit serves now, not against a copy from before.
      if (!(await registryFederation.sync()).ok) {
        return reply.code(502).send({ error: action === "install" ? "Cockpit installed the app, but it is not approved yet: the registry could not be refreshed" : "Cockpit registry is unavailable" });
      }
      const { assets } = registryFederation.read();
      try {
        if (!guarded(req, () => appApprovals.approve(assets, id, packageDigest, operatorKid(req)))) return changed();
      } catch (err) {
        if (err instanceof AdmissionBlocked) return admissionRefused(reply);
        throw err;
      }
      // Its schedules appear now, paused, and not with the next daily sync. The approval stands without them.
      try { reconcileAgentSchedules(assets, scheduler.schedules, appApprovals.pins(), (config.scheduling ?? defaultSchedulingPolicy(config.workspace)).timezone, (create) => guarded(req, create)); }
      catch { req.log.warn("Installed agent schedule reconciliation failed"); }
      return { ok: true };
    });
  }
  app.post<{ Params: { id: string; action: string } }>("/api/installed-agents/:id/:action", write, async (req, reply) => {
    if (held(req)) return admissionRefused(reply);
    const { id, action } = req.params;
    if (action !== "enable" && action !== "disable") return reply.code(404).send({ error: "Unknown app action" });
    if (!config.registry.cockpit.enabled || !appCards().some(app => app.id === id)) {
      return reply.code(404).send({ error: "App is not installed in Cockpit" });
    }
    try {
      const response = await cockpitApps(`/${encodeURIComponent(id)}/${action}`, {});
      await response.body?.cancel();
      if (!response.ok) return reply.code(response.status === 403 ? 403 : 502).send({ error: `Cockpit refused the app change (HTTP ${response.status})` });
    } catch {
      return reply.code(502).send({ error: "Could not reach Cockpit" });
    }
    const synced = await registryFederation.sync();
    if (!synced.ok) return reply.code(502).send({ error: "Cockpit accepted the change, but the registry could not be refreshed" });
    return { ok: true };
  });

  app.post("/api/models/refresh", write, async (req, reply) => {
    if (held(req)) return admissionRefused(reply);
    return { attempts: await modelCatalog.refresh(() => held(req)) };
  });

  // A price enters the catalog only here, by the digests a person was shown.
  app.post<{ Body: { proposals?: unknown } | null }>("/api/models/prices/approve", write, (req, reply) => {
    const digests = req.body?.proposals;
    if (!Array.isArray(digests) || !digests.length || digests.length > 200 || !digests.every((digest): digest is string => typeof digest === "string")) {
      return reply.code(400).send({ error: "proposals must list the digests to approve" });
    }
    const approved = modelCatalog.approvePrices(digests);
    const priceProposals = modelCatalog.priceProposals();
    if (!approved) return reply.code(409).send({ error: "The price list changed since you read it. Nothing was approved.", priceProposals });
    return { approved, priceProposals };
  });

  // ---- Usage ingestion (M1; Cockpit M11 posts into it) ----
  // Idempotent on (provider, sessionRef, eventId): 201 on first delivery, 200 with the stored
  // row on an identical replay, 409 when the same key arrives with another body.
  const usage = new UsageLedger(db, now);
  app.post("/api/usage/records", usageWrite, (req, reply) => {
    const parsed = validateUsageRecord(req.body);
    if (!parsed.ok) return reply.status(400).send({ error: "invalid usage record", details: parsed.errors });
    const result = usage.ingest(parsed.value);
    if (result.status === "unknown_run") return reply.status(422).send({ error: `run ${parsed.value.runId} does not exist` });
    if (result.status === "conflict") return reply.status(409).send({ error: "a different usage record is stored under this provider, sessionRef and eventId", record: result.record });
    if (result.status === "run_conflict") return reply.status(409).send({ error: "run_conflict: runId is not a run of this provider session", sessionRuns: result.sessionRuns });
    // M2 S6: a record newly bound to a run may take its revision past a cap. That appends a
    // `budget.overrun` event and never changes the run; the record's own answer is unchanged.
    if ((result.status === "created" || result.linkedNow) && result.record.runId && composer) {
      try { composer.lateRecord(result.record.runId); } catch (err) { req.log.warn({ err: message(err) }, "budget overrun check failed"); }
    }
    return reply.status(result.status === "created" ? 201 : 200).send({ replayed: result.status === "replayed", record: result.record, link: result.link });
  });

  // ---- Asset usage feed (M6 S3, API 2.7; Cockpit M10 pulls it) ----
  // Append-only ledger rows after the `after` cursor, in ingest order. The page is validated
  // against asset usage v1 before it leaves: a row that does not conform is a 500, never sent.
  app.get<{ Querystring: { after?: string; limit?: string } }>("/api/composition/asset-usage", telemetryRead, (req, reply) => {
    const query = parseFeedQuery(req.query);
    if (!query.ok) return reply.status(400).send({ error: query.error });
    const page = readAssetUsagePage(db, query.after, query.limit);
    const checked = validateAssetUsagePage(page);
    if (!checked.ok) {
      // Event ids only: a detail could quote stored content.
      req.log.error({ eventIds: page.events.map((e) => e.eventId) }, "asset usage page failed its own contract");
      return reply.status(500).send({ error: "asset usage page failed the asset usage v1 contract" });
    }
    return page;
  });

  // ---- Asset shadow scores and log (M6 S4; shadow only, no activation path, Q11) ----
  // The plan §4.1 table per asset and cohort, as the plane computes it (Cockpit shows it, never
  // recomputes it), and the composition attempts whose shadow rank would have chosen differently.
  app.get<{ Querystring: { taskKind?: string; harness?: string } }>("/api/composition/asset-scores", telemetryRead, (req, reply) => {
    const query = parseScoresQuery(req.query);
    if (!query.ok) return reply.status(400).send({ error: query.error });
    return assetShadow.scores({ ...(query.taskKind ? { taskKind: query.taskKind } : {}), ...(query.harness ? { harness: query.harness } : {}) });
  });
  app.get<{ Querystring: { since?: string; limit?: string } }>("/api/composition/shadow", telemetryRead, (req, reply) => {
    const query = parseShadowQuery(req.query);
    if (!query.ok) return reply.status(400).send({ error: query.error });
    return assetShadow.shadowLog(query.since, query.limit);
  });

  // ---- Memory shadow (O6 S3; shadow only: production selection is unchanged) ----
  // Per pinned memory bundle per attempt: what stage 4 did and what memory-shadow/v1 would do
  // (keep, demote, unknown, drifted), with the last good snapshot's state. No API version bump.
  app.get<{ Querystring: { taskId?: string; limit?: string } }>("/api/composition/memory-shadow", telemetryRead, (req, reply) => {
    const query = parseMemoryShadowQuery(req.query);
    if (!query.ok) return reply.status(400).send({ error: query.error });
    if (query.taskId !== undefined && !tasks.get(query.taskId)) return reply.status(404).send({ error: "not found" });
    return memoryShadowResponse(db, memoryFederation, query);
  });

  // ---- Memory proposal feed (O6 S5, memory v1, API 2.8; Cockpit S6 pulls it) ----
  // Candidate memories in ingest order after the `after` cursor. Read-only: the plane has no route
  // that accepts, rejects or writes memory. The page is validated against memory v1 before it
  // leaves: a row that does not conform is a 500, never sent.
  app.get<{ Querystring: { after?: string; limit?: string } }>("/api/memory/proposals", memoryRead, (req, reply) => {
    const query = parseMemoryFeedQuery(req.query);
    if (!query.ok) return reply.status(400).send({ error: query.error });
    const page = readMemoryProposalPage(db, query.after, query.limit);
    const checked = validateMemoryProposalPage(page);
    if (!checked.ok) {
      // Proposal ids only: a detail could quote a proposal's text.
      req.log.error({ proposalIds: page.events.map((e) => e.proposalId) }, "memory proposal page failed its own contract");
      return reply.status(500).send({ error: "memory proposal page failed the memory v1 contract" });
    }
    return page;
  });

  // ---- Decisions (K18 / M16) ----
  // Read-only. `site` and `limit` are the only filters — the K22 shadow
  // report and this route share the same `listDecisions` query.
  app.get<{ Querystring: { site?: string; limit?: string } }>("/api/decisions", decisionsRead, (req, reply) => {
    const { site, limit } = req.query ?? {};
    const knownSites: readonly DecisionSite[] = ["tool-gate", "task-classifier", "context-breakpoint"];
    if (site !== undefined && !knownSites.includes(site as DecisionSite)) {
      return reply.status(400).send({ error: `invalid site: ${site}` });
    }
    const parsedLimit = limit !== undefined ? Number(limit) : undefined;
    if (parsedLimit !== undefined && (!Number.isFinite(parsedLimit) || parsedLimit < 1)) {
      return reply.status(400).send({ error: "limit must be a positive number" });
    }
    return { decisions: listDecisions(db, { site: site as DecisionSite | undefined, limit: parsedLimit }) };
  });

  // K19c / §8: tool-gate prompt rate per run, for the K22 chart.
  app.get<{ Querystring: { limit?: string } }>("/api/decisions/prompt-rate", decisionsRead, (req, reply) => {
    const limit = req.query?.limit !== undefined ? Number(req.query.limit) : undefined;
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
      return reply.status(400).send({ error: "limit must be a positive number" });
    }
    return { promptRates: toolGatePromptRates(db, { limit }) };
  });

  // Read-only pass S1 (docs/security/read-only-pass-proposal.md): shadow verdicts. Counts under
  // `decisions.read`; the review list carries the persisted (redacted) command, so it needs
  // `events.read`, the capability that already reads that text. API 2.39.
  const readOnlyPassSince = (since: unknown): { ok: true; since?: string } | { ok: false } => {
    if (since === undefined) return { ok: true };
    if (typeof since !== "string" || Number.isNaN(Date.parse(since))) return { ok: false };
    return { ok: true, since: new Date(since).toISOString() };
  };
  app.get<{ Querystring: { since?: string } }>("/api/decisions/read-only-pass", decisionsRead, (req, reply) => {
    const since = readOnlyPassSince(req.query?.since);
    if (!since.ok) return reply.status(400).send({ error: "since must be an ISO date" });
    const killed = existsSync(join(config.dir, READ_ONLY_PASS_KILL_FILE));
    return readOnlyPassSummary(db, { mode: config.decisions.readOnlyPass.mode, killed, ...(since.since ? { since: since.since } : {}) });
  });
  app.get<{ Querystring: { verdict?: string; limit?: string; since?: string } }>("/api/decisions/read-only-pass/review", read.events, (req, reply) => {
    const verdict = req.query?.verdict ?? "read-only";
    if (verdict !== "read-only" && verdict !== "not-read-only" && verdict !== "precondition") {
      return reply.status(400).send({ error: "verdict must be read-only | not-read-only | precondition" });
    }
    const limit = req.query?.limit !== undefined ? Number(req.query.limit) : 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return reply.status(400).send({ error: "limit must be an integer from 1 to 500" });
    const since = readOnlyPassSince(req.query?.since);
    if (!since.ok) return reply.status(400).send({ error: "since must be an ISO date" });
    return { rows: readOnlyPassReview(db, { verdict, limit, ...(since.since ? { since: since.since } : {}) }) };
  });

  // ---- Autopilot (P0-A2: who may call; P0-2: the core) ----
  //
  // docs/agentic-os-auto-copilot-plan.md §C.0: starting, releasing, resolving, and changing
  // windows or the billing attestation need `autopilot.operate`; stopping stays on
  // `commands.write`, so stopping is always allowed and starting is not. Reads are `tasks.read`.
  // P0-5: `resolve` is per publication, `/api/autopilot/publications/:id/resolve` (§C.2.4).
  /** A synchronous operator change, committed only in the generation its request arrived in. */
  const guarded = <T>(req: FastifyRequest, work: () => T): T => admission ? admitted(db, admission, tickets.get(req), work) : work();
  const operatorKid = (req: FastifyRequest): string => req.cred?.kid ?? "operator";
  const autopilotError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof AdmissionBlocked) return admissionRefused(reply);
    if (err instanceof AutopilotStartRefused) return reply.status(409).send({ error: "autopilot_start_refused", setting: err.setting, detail: err.message });
    return reply.status(400).send({ error: err instanceof Error ? err.message : String(err) });
  };
  app.get("/api/autopilot", read.tasks, () => ({ ...autopilot.status(), windows: autopilot.windows(), attempts: autopilot.attempts(20), dispatcher: dispatcher.status(), restore: restore.status() }));
  if (admission) registerAdmissionRoutes(app, { db, workspace: config.workspace, admission, autopilot, now }); // D-1, D-2
  registerAutopilotStateRoute(app, read.tasks, { autopilot, dispatcher, restore, now }); // autopilot state v1, API 2.21
  registerAcceptanceCriteriaRoute(app, read.tasks, db); // ver-02 criteria per SHA, API 2.23
  registerAutopilotRetroRoute(app, read.tasks, db, now); // G5 cited retro, API 2.27
  // P0-7b (§C.5): restore state (a summary, never the report), the reconciliation, and the
  // operator's read-back of the report, which a start after a restore requires.
  app.get("/api/autopilot/restore", read.tasks, () => restore.status());
  app.post("/api/autopilot/restore/reconcile", operate, async (_req, reply) => {
    try { return await restore.reconcile(); } catch (err) {
      if (err instanceof RestoreRefused) return reply.status(409).send({ error: err.message });
      return reply.status(502).send({ error: `reconciliation failed: ${err instanceof Error ? err.message : String(err)}`, restore: restore.status() });
    }
  });
  app.get("/api/autopilot/restore/report", operate, (req, reply) => {
    try { return restore.readReport(operatorKid(req)); } catch (err) {
      if (err instanceof RestoreRefused) return reply.status(404).send({ error: err.message });
      throw err;
    }
  });
  // P0-7c (§C.5): external records (a reservation or marker PR a restore found and this database
  // did not know). Listing is read-only; dismissing one is itay's decision and needs `autopilot.operate`.
  app.get<{ Querystring: { all?: string } }>("/api/autopilot/externals", read.tasks, (req) => ({ externals: autopilot.externals({ includeResolved: req.query.all === "1" || req.query.all === "true" }) }));
  app.post<{ Params: { id: string }; Body: { action?: unknown; note?: unknown } }>("/api/autopilot/externals/:id/resolve", operate, (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.status(400).send({ error: "external record id must be a positive integer" });
    try { const external = guarded(req, () => autopilot.resolveExternal(id, req.body?.action, req.body?.note, operatorKid(req))); dispatcher.kick(); return { external }; } catch (err) {
      if (err instanceof AdmissionBlocked) return admissionRefused(reply);
      if (err instanceof ExternalNotFound) return reply.status(404).send({ error: err.message });
      if (err instanceof ExternalInvalid) return reply.status(400).send({ error: err.message });
      return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  app.post("/api/autopilot/start", operate, (req, reply) => {
    try { const started = guarded(req, () => autopilot.start(operatorKid(req))); dispatcher.kick(); void heartbeat?.tick(); return started; } catch (err) { return autopilotError(reply, err); }
  });
  app.post("/api/autopilot/release", operate, (req, reply) => {
    if (admission && !admission.holds(tickets.get(req))) return admissionRefused(reply);
    try { const released = autopilot.release(tickets.get(req)); dispatcher.kick(); return { released, autopilot: autopilot.status() }; } catch (err) { if (err instanceof AdmissionBlocked) return admissionRefused(reply); return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) }); }
  });
  // P0-6: one dispatcher tick now, the same the timer runs (selectNext, acceptance, publication).
  app.post("/api/autopilot/dispatch", operate, async (req, reply) => {
    if (admission && !admission.holds(tickets.get(req))) return admissionRefused(reply);
    return { tick: await dispatcher.tick(tickets.get(req)), dispatcher: dispatcher.status(), autopilot: autopilot.status() };
  });
  // A blocked attempt is final and never retried; the operator may turn it into a failed one (counts toward attemptsPerItem).
  app.post<{ Params: { id: string } }>("/api/autopilot/attempts/:id/requeue", operate, (req, reply) => {
    try { const attempt = guarded(req, () => autopilot.requeue(req.params.id, operatorKid(req))); dispatcher.kick(); return { attempt }; } catch (err) { if (err instanceof AdmissionBlocked) return admissionRefused(reply); return reply.status(409).send({ error: err instanceof Error ? err.message : String(err) }); }
  });
  // C2c-1, guarded composition only: what a close stopped after the session goes on under this request.
  if (admission) app.post<{ Params: { id: string } }>("/api/autopilot/attempts/:id/continue", operate, (req, reply) => {
    try { const attempt = autopilot.continueAttempt(req.params.id, tickets.get(req)); dispatcher.kick(); return { attempt }; } catch (err) {
      if (err instanceof AdmissionBlocked) return admissionRefused(reply);
      return reply.status(err instanceof AttemptNotFound ? 404 : 409).send({ error: message(err) });
    }
  });
  // C2b-3, guarded composition only: ends a `reserving` attempt a close left behind. It stops work, so it takes no ticket.
  if (admission) app.post<{ Params: { id: string } }>("/api/autopilot/attempts/:id/abandon", operate, async (req, reply) => {
    try { return { attempt: await dispatcher.abandonReservation(req.params.id, operatorKid(req)) }; } catch (err) {
      return reply.status(err instanceof AbandonRefused ? err.status : 502).send({ error: message(err) });
    }
  });
  app.get<{ Params: { id: string } }>("/api/autopilot/attempts/:id/acceptance", read.tasks, (req) => ({ runs: acceptance?.runs(req.params.id) ?? [] }));
  // 2.78: what waits for itay's click on GitHub. The plane reads it on its own clock, so a page only gets what is kept.
  const waitingPulls = config.pullRequests
    ? new WaitingPullRequestsReader({ tokenFile: config.pullRequests.tokenFile, dir: join(config.dir, "pull-requests"), now, log: (m) => app.log.warn(m), ...deps.waitingPullRequests })
    : undefined;
  registerPullRequestsLater(app, new PullRequestsLater(db, now), () => waitingPulls?.view() ?? { configured: false, repos: [], waiting: [] });
  // The address names the commit, so a picture never changes behind it. Only a PNG that the card check accepted is kept.
  app.get<{ Params: { repo: string; number: string; head: string } }>("/api/pull-requests/:repo/:number/:head/picture.png", read.tasks, (req, reply) => {
    const png = waitingPulls?.picture(req.params.repo, Number(req.params.number), req.params.head);
    if (!png) return reply.code(404).send({ error: "no such picture" });
    return reply.header("content-type", "image/png").header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'").send(png);
  });
  app.get("/api/autopilot/publications", read.tasks, () => ({ publications: publications.list(50) }));
  app.post<{ Params: { id: string }; Body: { action?: unknown } }>("/api/autopilot/publications/:id/resolve", operate, async (req, reply) => {
    try { const resolved = await publications.resolve(req.params.id, req.body?.action, operatorKid(req), tickets.get(req)); dispatcher.kick(); return resolved; } catch (err) {
      if (err instanceof AdmissionBlocked) return admissionRefused(reply);
      if (err instanceof PublicationRefused) return reply.status(409).send({ error: err.message });
      throw err;
    }
  });
  app.post<{ Body: { opensAt?: unknown; closesAt?: unknown; maxItems?: unknown } }>("/api/autopilot/windows", operate, (req, reply) => {
    try { const window = guarded(req, () => autopilot.addWindow(req.body ?? {}, operatorKid(req))); dispatcher.kick(); return reply.status(201).send(window); } catch (err) { return autopilotError(reply, err); }
  });
  app.post<{ Body: { extraUsageOff?: unknown; autoReloadOff?: unknown } }>("/api/autopilot/attestations", operate, (req, reply) => {
    try { return reply.status(201).send(autopilot.attest({ extraUsageOff: req.body?.extraUsageOff, autoReloadOff: req.body?.autoReloadOff }, operatorKid(req))); } catch (err) { return autopilotError(reply, err); }
  });
  app.post<{ Body: { mode?: unknown } }>("/api/autopilot/stop", write, async (req, reply) => {
    const mode = req.body?.mode ?? "now";
    if (mode !== "now" && mode !== "drain") return reply.status(400).send({ error: "mode must be now or drain" });
    const stopped = autopilot.stop(mode, "operator");
    void heartbeat?.tick(); // a `paused` row now, so silence while stopped is never read as a gap
    // §C.2.9 `stop now` in `accepting`: stop the acceptance scope now (its poll would within a second).
    if (mode === "now") acceptance?.stopNow();
    // §C.2.9 `stop now` on a running attempt: cancel the session, which stops its scope.
    if (stopped.cancelTaskId) await scheduler.cancel(stopped.cancelTaskId);
    return autopilot.status();
  });

  // ---- Tasks ----

  // ---- 2.14 (mcp-api-grants): narrow grants, idempotent create/start, Web link ----
  // `commands.write` implies both capabilities (core `capabilityGranted`), so every existing caller
  // passes. A caller WITHOUT `commands.write` (the MCP credential) is "narrow": it must name a repo by
  // `mcp.repos` alias, must send an idempotency key, and may send none of the operator knobs.
  const taskCreate = { config: { auth: { require: "tasks.create" } } } as const;
  const taskStart = { config: { auth: { require: "tasks.start" } } } as const;
  const idempotency = new IdempotencyStore(db, now);
  try { idempotency.sweep(); } catch (err) { app.log.warn({ err: message(err) }, "idempotency sweep failed"); }
  const idempotencySweep = setInterval(() => { try { idempotency.sweep(); } catch { /* next hour */ } }, 3_600_000);
  idempotencySweep.unref();
  app.addHook("onClose", () => clearInterval(idempotencySweep));
  const isNarrow = (req: FastifyRequest) => !req.cred || !req.cred.capabilities.includes("commands.write");
  /** task-status v1: missions ahead of a task in its pool queue (`queuePosition` is 1-based, 0 when not queued). */
  const queueAheadOf = (w: { queuePosition: number } | undefined): { queueAhead?: number } =>
    w && w.queuePosition >= 1 ? { queueAhead: w.queuePosition - 1 } : {};
  const webLinkFor = (taskId: string) => (config.mcp.webOrigin ? { webLink: `${config.mcp.webOrigin}/#/missions/${taskId}` } : {});
  const aliasFor = (repoPath: string | null | undefined) =>
    repoPath ? Object.keys(config.mcp.repos).find((alias) => config.mcp.repos[alias] === repoPath) : undefined;
  const refuse = (reply: FastifyReply, status: number, reason: string, error: string, extra: Record<string, unknown> = {}) =>
    reply.status(status).send({ error, reason, ...extra });
  const badKey = (key: unknown) => key !== undefined && (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key));

  /** The route the plane would take if the task started now (docs/adr/mcp-connector.md, proposal). Advisory. */
  const buildProposal = async (taskId: string) => {
    const routed = computeRoute(taskId);
    const ex = routed?.explanation;
    let compositionDigest: string | null = null;
    if (composer) {
      const preview = await composer.preview(taskId, undefined, orchestrator.compositionUnbindable(taskId));
      if (preview.ok) compositionDigest = preview.preview.compositionDigest;
    }
    const chosen = ex?.chosen ?? null;
    const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
    const ruleFired = cut(ex?.ruleFired || "no_route", 200);
    const passed = ex?.candidates.filter((c) => c.passedFilters).length ?? 0;
    return {
      eligible: chosen !== null,
      assistantId: chosen,
      ruleFired,
      summary: cut(redactSecrets(chosen
        ? `Routes to ${chosen} by rule ${ruleFired}; ${passed} of ${ex!.candidates.length} assistants passed the filters.`
        : `No eligible assistant: none of ${ex?.candidates.length ?? 0} assistants passed the filters (rule ${ruleFired}).`), 500),
      candidates: (ex?.candidates ?? []).slice(0, 20).map((c) => ({
        assistantId: c.assistantId, passedFilters: c.passedFilters, filterFailures: c.filterFailures.slice(0, 20).map((f) => cut(f, 200)),
      })),
      compositionDigest,
    };
  };

  // qcq-06 S1: the same create path serves `POST /api/tasks` and `POST /api/tasks/:id/subtasks`; the
  // second names a parent, takes commands.write only, and links the new task to it.
  const subtasks = new SubtaskService(db, config.subtasks?.maxChildren);
  const conversations = new ConversationService(db);
  const resultDecisions = new ResultDecisions({ db, tasks, now });
  /** The create body as this credential may send it (`task-intake.ts`), or the refusal already sent. */
  const intakeOf = (req: FastifyRequest, reply: FastifyReply, options: { parentTaskId?: string; preview?: boolean }) => {
    try {
      return { ok: true as const, ...readIntake((req.body ?? {}) as CreateBody, {
        config, conversations, repoAllowed, narrow: isNarrow(req), remote: req.cred?.kind === "remote", ...options,
      }) };
    } catch (err) {
      if (!(err instanceof IntakeError)) throw err;
      return { ok: false as const, refused: reply.status(err.status).send({ error: err.message, ...(err.reason ? { reason: err.reason } : {}) }) };
    }
  };
  const createTask = async (req: FastifyRequest<{ Body: CreateBody }>, reply: FastifyReply) => {
    const ticket = tickets.get(req);
    const blocked = () => admissionRefused(reply);
    const parentTaskId = (req.params as { id?: string } | undefined)?.id;
    if (parentTaskId !== undefined && !tasks.get(parentTaskId)) return reply.status(404).send({ error: "not found" });
    const body = req.body ?? {};
    const { constraints, profile, wait, overrides, mode, idempotencyKey, propose } = body;
    const intake = intakeOf(req, reply, parentTaskId !== undefined ? { parentTaskId } : {});
    if (!intake.ok) return intake.refused;
    const { goal, repoPath, runAs, conversationRoot, draftId } = intake;
    const sourceIdea = body.sourceIdea as MissionIdeaSource | undefined;
    const extras = () => ({ ...(aliasFor(repoPath) ? { repo: aliasFor(repoPath) } : {}), ...(idempotencyKey !== undefined ? { replayed: false } : {}) });
    const kid = req.cred?.kid ?? "anonymous";
    const print = fingerprint({ goal, constraints, repoPath, profile, wait, overrides, ...(body.requiredAppId ? { requiredAppId: body.requiredAppId } : {}), mode, runAs, propose: propose === true, sourceIdea, ...(draftId !== undefined ? { draftId } : {}), ...(parentTaskId !== undefined ? { parentTaskId } : {}), ...(conversationRoot !== undefined ? { conversationId: conversationRoot } : {}) });
    const conversationField = conversationRoot !== undefined ? { conversationId: conversationRoot } : {};
    const parentField = parentTaskId !== undefined ? { parentTaskId } : {};
    const release = idempotencyKey !== undefined ? idempotency.claim(kid, "task.create", idempotencyKey) : () => {};
    if (!release) return refuse(reply, 409, "idempotency_in_progress", "a request with this idempotencyKey is still being handled", { retryable: true });
    try {
      if (idempotencyKey !== undefined) {
        const seen = idempotency.lookup(kid, "task.create", idempotencyKey, print);
        if (seen.kind === "conflict") return refuse(reply, 409, "idempotency_conflict", "this idempotencyKey was used with different input");
        if (seen.kind === "replay") {
          // Under a hold only return an already committed answer. Do not
          // recompute a proposal or complete a partial receipt.
          if (admission && !seen.record.response) return blocked();
          // A NULL answer means the process stopped after the task was created: rebuild it.
          const first = seen.record.response ?? {
            ...tasks.envelope(seen.record.taskId), ...extras(), ...parentField, ...conversationField, ...webLinkFor(seen.record.taskId),
            ...(propose === true ? { proposal: await buildProposal(seen.record.taskId) } : {}),
          };
          if (!seen.record.response) idempotency.complete(kid, "task.create", idempotencyKey, 201, first);
          return reply.status(seen.record.statusCode ?? 201).send({ ...first, replayed: true });
        }
      }
      if (admission && !ticket) return blocked();
      let envelope: TaskEnvelope;
      try {
        assertMissionFields(body, { repoPath, runAs }, config);
        if (wait) scheduler.validate(wait);
        await readSize(goal);
        if (draftId !== undefined && tasks.get(draftId)) return refuse(reply, 409, "draft_used", "this preview was already created as a mission; read a new preview");
        // The key record and the task row commit together: never a key without its task, or a task without its key.
        const insert = db.transaction(() => {
          if (sourceIdea) missionIdeas.assertKnownSource(sourceIdea);
          if (parentTaskId !== undefined) subtasks.assertCanAdopt(parentTaskId, { mode, wait });
          // The digest is read inside the same transaction as the insert, so it describes exactly the
          // missions that existed when this follow-up was created.
          const conversation = conversationRoot !== undefined ? { id: conversationRoot, digest: conversations.digest(conversationRoot) } : undefined;
          const task = tasks.create(redactValue({ goal, constraints, repoPath, profile, overrides, ...(body.requiredAppId ? { requirements: { appId: body.requiredAppId } } : {}), ...(runAs === 'agent' ? { runAs: 'agent' as const } : {}), ...parentField, ...(conversation ? { conversation } : {}) }), ticket, draftId);
          if (sourceIdea) missionIdeas.linkTask(task.taskId, sourceIdea);
          if (wait) scheduler.attach(task.taskId, wait, ticket);
          if (idempotencyKey !== undefined) idempotency.record(kid, "task.create", idempotencyKey, print, task.taskId);
          return tasks.envelope(task.taskId);
        });
        envelope = admission ? insert.immediate() : insert();
      } catch (err) {
        if (err instanceof AdmissionBlocked) return blocked();
        if (err instanceof SubtaskError) return refuse(reply, err.status, err.reason, err.message);
        return reply.status(400).send({ error: message(err) });
      }
      if (wait) scheduler.publish(envelope.taskId);
      const response: Record<string, unknown> = {
        ...envelope, ...extras(), ...parentField, ...conversationField, ...webLinkFor(envelope.taskId),
        ...(propose === true ? { proposal: await buildProposal(envelope.taskId) } : {}),
      };
      if (idempotencyKey !== undefined) idempotency.complete(kid, "task.create", idempotencyKey, 201, response);
      return reply.status(201).send(response);
    } finally { release(); }
  };

  // 2.40: Operator preview. Read-only and stateless: no task, reservation, approval, snapshot read or
  // provider call. `tasks.read` is held by the narrow MCP credential, so no new grant is minted.
  // 2.46: each part also carries a shadow K13 model proposal (operator-preview-models.ts).
  const recommendForPreview = previewRecommender({ db, config, registry, catalog: modelCatalog, now });
  const effortForPreview: AssistantEffort = (id, profile, task, level) => ownEffort(config, id, profile, task, level);
  app.post<{ Body: { goal?: unknown } }>("/api/operator/preview", read.tasks, (req, reply) => {
    const body = req.body;
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : null;
    const goal = keys?.length === 1 && keys[0] === "goal" ? body.goal : undefined;
    if (typeof goal !== "string" || !goal.trim() || goal.length > OPERATOR_PREVIEW_MAX_GOAL) {
      return refuse(reply, 400, "invalid_input", `goal must be a non-empty string up to ${OPERATOR_PREVIEW_MAX_GOAL} characters and the only field`);
    }
    return operatorPreview(goal, now().getTime(), recommendForPreview, effortForPreview);
  });
  app.post<{ Body: CreateBody }>("/api/tasks", taskCreate, createTask);
  app.post<{ Params: { id: string }; Body: CreateBody }>("/api/tasks/:id/subtasks", write, createTask);

  // 2.47: the same plan for one existing task, and its approval. The approval creates the parts and starts none.
  const planReviewers = () => {
    const passed = new Set(standingCandidates({ db, config, registry, now }, "auto").filter((c) => c.passedFilters).map((c) => String(c.assistantId)));
    return {
      assistants: registry.list().map((a) => ({ id: a.id, provider: a.provider, manifest: a.manifestParsed, eligible: passed.has(a.id) })),
      checksRun: config.execution.harnessModes.single,
      defaultFor: (intent: Parameters<typeof standingDefault>[1]) => standingDefault({ db, config, registry, now }, intent),
      loopOn: (taskIds: string[]) => taskIds.find((id) => (reviewLoops.read(id)?.state ?? "stopped") !== "stopped") ?? null,
    };
  };
  const readPlan = (taskId: string): { parent: PlanParent; plan: TaskPlan } | undefined => {
    const row = tasks.get(taskId);
    return row ? planOf(row) : undefined;
  };
  const planOf = (row: TaskRow): { parent: PlanParent; plan: TaskPlan } => {
    const parent: PlanParent = { ...row, requiredAppId: (JSON.parse(row.intent_json) as TaskIntent).requirements?.appId, constraints: (JSON.parse(row.envelope) as TaskEnvelope).constraints };
    // A goal longer than the preview reads is one task, like any other goal it cannot split.
    const long = row.goal.length > OPERATOR_PREVIEW_MAX_GOAL;
    const preview = operatorPreview(long ? "-" : row.goal, now().getTime(), recommendForPreview, effortForPreview);
    return { parent, plan: planFor(parent, preview, subtasks.childIds(row.id), planReviewers()) };
  };
  app.get<{ Params: { id: string } }>("/api/tasks/:id/plan", read.tasks, (req, reply) =>
    readPlan(req.params.id)?.plan ?? reply.status(404).send({ error: "not found" }));
  // 2.53: `reviewLoop: true` also approves the review loop, on the last part, whose work holds all the others'.
  app.post<{ Params: { id: string }; Body: { planDigest?: unknown; reviewLoop?: unknown } }>("/api/tasks/:id/plan", write, (req, reply) => {
    const ticket = tickets.get(req);
    const digest = req.body?.planDigest;
    const looped = req.body?.reviewLoop;
    if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest) || (looped !== undefined && typeof looped !== "boolean")
      || Object.keys(req.body).some((k) => k !== "planDigest" && k !== "reviewLoop")) {
      return refuse(reply, 400, "invalid_input", "body must be { planDigest, reviewLoop? } with the digest from GET on this path");
    }
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    if (admission && !ticket) return admissionRefused(reply);
    try {
      const apply = db.transaction(() => {
        const { parent, plan } = readPlan(req.params.id)!;
        // A repeated approval after a lost answer lands on `already_split`, which names the parts that exist.
        if (plan.blockedBy) return { refused: plan.blockedBy, plan };
        if (plan.planDigest !== digest) return { refused: "plan_changed" as const, plan };
        if (parent.repo_path && !repoAllowed(parent.repo_path)) return { refused: "repo_not_allowed" as const, plan };
        const parts = createParts(parent, plan, {
          subtasks,
          create: (input) => tasks.create(redactValue(input), ticket).taskId,
          attach: (taskId, wait) => { scheduler.attach(taskId, wait, ticket); },
        });
        return { parts, plan, loop: looped ? reviewLoops.create(parts.at(-1)!.taskId, {}, ticket) : null };
      });
      const done = admission ? apply.immediate() : apply();
      if ("refused" in done) return refuse(reply, 409, done.refused!, done.refused === "required_app" ? APP_SPLIT_REASON : "nothing was created", { plan: done.plan });
      for (const p of done.parts) if (p.dependsOn.length) scheduler.publish(p.taskId);
      return reply.status(201).send({ taskId: req.params.id, planDigest: digest, parts: done.parts, reviewLoop: done.loop });
    } catch (err) {
      if (err instanceof AdmissionBlocked) return admissionRefused(reply);
      if (err instanceof SubtaskError) return refuse(reply, err.status, err.reason, err.message);
      if (err instanceof ReviewError) return refuse(reply, err.status, err.reason, err.message);
      throw err;
    }
  });

  const missions = publicMissions(db, config);
  // `?parentTaskId=` lists one parent's subtasks; the row shape is unchanged (the task-stage contract is vendored).
  // Every open screen polls this whole list. The public mission listener keeps its own reviewed answer, untouched.
  const gzipPrivate = async (req: FastifyRequest, reply: FastifyReply, payload: unknown) =>
    remoteAuthFor(req.raw)?.publicListener ? payload : gzipJson(req, reply, payload);
  app.get<{ Querystring: { parentTaskId?: string } }>("/api/tasks", { ...read.tasks, onSend: gzipPrivate }, (req, reply) => {
    if (remoteAuthFor(req.raw)?.publicListener) return missions.list();
    const parentFilter = req.query.parentTaskId;
    if (parentFilter !== undefined && (typeof parentFilter !== "string" || !parentFilter)) return reply.status(400).send({ error: "parentTaskId must be a task id" });
    const stageOf = stages.all();
    const rows = tasks.list().filter((t) => parentFilter === undefined || t.parent_task_id === parentFilter).map((t) => {
      const wait = scheduler.condition(t.id);
      return { t, wait, stage: stageOf.get(t.id) };
    });
    // task-status v1 (API 2.45): one events query for the whole list; the pool queue position is read only for
    // tasks waiting on a resource, from the same scheduler read the detail serves as `resourceWait`.
    const statusOf = statuses.statuses(rows.map(({ t, wait, stage }): TaskStatusInput => ({
      id: t.id, state: t.state, pauseKind: t.pause_kind, stage, wait,
      ...(wait?.state === "active" && wait.kind === "resource" ? queueAheadOf(scheduler.resourceWaitStatus(t.id)) : {}),
    })));
    const placeOf = places.all((id) => stageOf.get(id)), turns = follows.turns();
    return rows.map(({ t, wait, stage }) => ({
      id: t.id,
      goal: t.goal,
      state: t.state,
      phase: t.activity_phase,
      profile: t.profile,
      repoPath: t.repo_path,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
      wait,
      schedulerEnabled: scheduler.enabled,
      stage,
      status: statusOf.get(t.id),
      ...(placeOf.has(t.id) ? { place: placeOf.get(t.id) } : {}),
      ...(turns.has(t.id) ? { follow: turns.get(t.id) } : {}),
      ...(stage?.value === "needs-you" || t.state === "FAILED" || turns.has(t.id) ? { need: places.need(t.id, t, stage) } : {}),
    }));
  });

  // conversation-v1 (API 2.42): threads of peer missions. Reads only; a follow-up is created through
  // `POST /api/tasks` with `conversationId`. The public mission listener does not expose these.
  app.get<{ Querystring: { limit?: string; before?: string } }>("/api/conversations", read.tasks, (req, reply) => {
    const { limit, before } = req.query;
    const n = limit === undefined ? undefined : Number(limit);
    if (n !== undefined && (!Number.isInteger(n) || n < 1)) return refuse(reply, 400, "invalid_input", "limit must be a positive integer");
    if (before !== undefined && (typeof before !== "string" || Number.isNaN(Date.parse(before)))) return refuse(reply, 400, "invalid_input", "before must be a timestamp from a previous page");
    return conversations.list({ ...(n !== undefined ? { limit: n } : {}), ...(before !== undefined ? { before } : {}) });
  });
  app.get<{ Params: { id: string } }>("/api/conversations/:id", read.tasks, (req, reply) => {
    try { return conversations.get(req.params.id); }
    catch (err) { if (err instanceof ConversationError) return refuse(reply, err.status, err.reason, err.message); throw err; }
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id", read.tasks, (req, reply) => {
    if (remoteAuthFor(req.raw)?.publicListener) {
      return missions.task(req.params.id, req.cred?.capabilities.includes("verification.read") === true)
        ?? reply.code(404).send({ error: "not found" });
    }
    const row = tasks.get(req.params.id);
    if (!row) return reply.status(404).send({ error: "not found" });
    const runs = db
      .prepare(
        // Effective state + usage derived at read time (execution-harness.md §5,
        // PLAN.md 8e) — session_state authoritative for harness rows, usage
        // falls back to the terminal execution_results row. See state-vocab.ts.
        `SELECT r.id, r.assistant_id, r.provider_session_ref,
           ${effectiveStateSql("r")} AS state,
           ${effectiveUsageSql("r")} AS usage,
           r.started_at, r.ended_at, r.outcome,
           -- K7: requested and served identity are separate facts; NULL resolved
           -- means the provider reported none, not that it matched the request.
           r.model_requested, r.model_requested_source, r.model_resolved, r.model_resolved_source,
           r.effort_reported, r.effort_reported_source,
           rd.id AS routingDecisionId, json_extract(rd.explanation, '$.modelSelection.source') AS route_model_source,
           CASE WHEN json_extract(rd.explanation, '$.modelRecommendation.mode') = 'shadow'
             THEN json_extract(rd.explanation, '$.modelRecommendation.recommended') END AS shadow_model,
           a.provider AS serving_provider, r.composition_revision_id
         FROM runs r ${effectiveUsageJoin("r")}
         LEFT JOIN assistants a ON a.id = r.assistant_id
         LEFT JOIN execution_requests req ON req.id = r.execution_request_id
         LEFT JOIN execution_attempts ea ON ea.session_id = r.id
         LEFT JOIN dispatches d ON d.dispatch_id = r.dispatch_id
         LEFT JOIN routing_decisions rd ON rd.id = COALESCE(NULLIF(CAST(req.routing_decision_ref AS INTEGER), 0), ea.routing_decision_id, d.routing_decision_id)
           AND rd.task_id = r.task_id AND rd.chosen_assistant_id = r.assistant_id
         WHERE r.task_id = ? ORDER BY r.started_at, r.rowid`,
      )
      .all(req.params.id) as Array<Record<string, unknown> & { usage: string | null }>;
    const { parent_task_id: parentTaskId, conversation_id: conversationId, conversation_digest: conversationDigest, ...rowFields } = row;
    const wait = scheduler.condition(req.params.id);
    const resourceWait = scheduler.resourceWaitStatus(req.params.id);
    const stage = stages.of(req.params.id);
    const revisionId = runs.at(-1)?.composition_revision_id;
    const specRow = revisionId ? db.prepare("SELECT spec_json FROM agent_specs WHERE composition_revision_id = ? AND task_id = ?")
      .get(revisionId, row.id) as { spec_json: string } | undefined : undefined;
    const spec = specRow ? JSON.parse(specRow.spec_json) as AgentSpec : undefined;
    const registryView = registryFederation.read();
    const pairs = installedPairs(registryView.assets);
    const decided = resultDecisions.list(row.id);
    const asked = req.cred && capabilityGranted(req.cred.capabilities, "approvals.read") ? approvalAnswers(db, row.id) : [];
    const attachedApps = spec?.assets.skills.flatMap(skill => {
      const id = /^installed\.skill:([a-z0-9-]+)$/.exec(skill.id)?.[1];
      if (!id || !spec.assets.mcp_servers.some(server => server.id === `installed.${id}.server`)) return [];
      return [id === "diy" ? "DIY" : pairs.get(skill.id)?.manifest.name ?? id];
    }) ?? [];
    const matchingApps = config.composer.enabled && !registryView.stale && !attachedApps.length
      ? installedAppCards(registryView.assets, appApprovals.pins(), []).filter(app =>
        app.enabled && app.pinned && installedIntentMatches(pairs.get(`installed.skill:${app.id}`)!.manifest.intentTags, row.goal).length)
        .map(app => app.name)
      : [];
    return {
      ...rowFields,
      ...(attachedApps.length ? { attachedApps } : {}),
      ...(matchingApps.length ? { matchingApps } : {}),
      // conversation-v1 (API 2.42): the thread's root mission (null on a root) and the digest stored at creation.
      conversationId: conversationId ?? null,
      conversationDigest: conversationDigest ?? null,
      // qcq-06 S1 (API 2.29): the link and the children, both read-only records.
      parentTaskId,
      subtaskIds: subtasks.childIds(row.id),
      ...(isNarrow(req) ? {} : { sourceIdea: missionIdeas.sourceFor(row.id) }),
      envelope: JSON.parse(row.envelope) as unknown,
      runs: runs.map(({ model_requested, model_requested_source, model_resolved, model_resolved_source,
        route_model_source, shadow_model, effort_reported, effort_reported_source, serving_provider, composition_revision_id, ...r }) => ({
        ...r,
        // M1: the immutable composition revision this run executed, or null (every pre-M1 run).
        compositionRevisionId: composition_revision_id ?? null,
        usage: r.usage ? (JSON.parse(r.usage as string) as unknown) : null,
        modelIdentity: {
          requestedSelector: model_requested ?? null,
          requestedSource: model_requested_source === "revision"
            ? route_model_source === "cost-routing" || route_model_source === "account-catalog" ? route_model_source : "default"
            : model_requested_source ?? (model_requested == null ? "default" : "unrecorded"),
          shadowSuggestion: shadow_model ?? undefined,
          resolvedModelId: model_resolved ?? null,
          resolvedSource: model_resolved_source ?? "unknown",
          servingProvider: serving_provider ?? null,
          // P1-5 (API 2.18): the effort the provider reported on run.started, or null (unknown).
          reportedEffort: effort_reported ?? null,
          reportedEffortSource: effort_reported_source ?? "unknown",
        },
      })),
      active: orchestrator.isActive(req.params.id),
      wait,
      /** API 2.70: this wait can be handed to another assistant (`POST /handoff`); any other scheduler wait takes run-now. */
      ...(orchestrator.moveUpWait(req.params.id) ? { handoffFromWait: true } : {}),
      /** K4b: derived pool truth for the Orbital Inspector; null unless the task waits on one. */
      resourceWait: resourceWait ?? null,
      resourceClaim: scheduler.claim(req.params.id) ?? null,
      ...(orchestrator.retryPlan(req.params.id) ? { retryStart: true } : {}),
      attempts: scheduler.attemptsOf(req.params.id),
      dispatches: scheduler.dispatches(req.params.id),
      schedulerEvents: scheduler.events(req.params.id),
      schedulerEnabled: scheduler.enabled,
      intent: JSON.parse(row.intent_json) as unknown,
      // API 2.17 (additive): what `tasks.read` alone could not reach before, so the MCP `get_task`
      // projects them instead of guessing. The stage is the same `deriveStage` answer the task list
      // serves; the approval is a count only (answering stays on the Web).
      stage: stage ?? null,
      // task-status v1 (API 2.45): what the task is doing now or waits on, worded by the plane.
      status: statuses.of({ id: row.id, state: row.state, pauseKind: row.pause_kind, stage, wait, ...queueAheadOf(resourceWait) }) ?? null,
      pendingApprovals: pendingApprovalCount(db, req.params.id),
      ...(isNarrow(req) || !decided.length ? {} : { resultDecisions: decided }),
      ...(asked.length ? { approvalAnswers: asked } : {}),
      verification: latestVerification(db, req.params.id),
      ...webLinkFor(req.params.id),
    };
  });

  // K9 (M14) — current/latest truthful context observation for the task's
  // active session. `context.read`; credentials minted before K9 lack the
  // capability and fail closed until rotated. Observation only.
  app.get<{ Params: { id: string } }>("/api/tasks/:id/context", contextRead, (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    return readTaskContext(db, req.params.id, {
      now,
      capabilityFor: (assistantId) => registry.manifest(assistantId)?.context ?? undefined,
      advertisedMaxFor: (provider, modelId) =>
        modelCatalog.resolve(`${provider}:${modelId}`).entry?.contextWindowTokens?.value,
    });
  });

  app.get('/api/scheduler/status', schedulerRead, () => scheduler.status());
  app.get<{ Params: { id: string } }>('/api/tasks/:id/wait', read.tasks, (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: 'not found' });
    return { condition: scheduler.condition(req.params.id) ?? null,
      openDispatch: scheduler.dispatches(req.params.id).find(d => ['reserved','start_attempted'].includes(d.phase)) ?? null,
      // K4b: derived pool truth (why this task waits, who holds the slot). Computed
      // per request — a stored occupancy number would be stale on arrival.
      resourceWait: scheduler.resourceWaitStatus(req.params.id) ?? null,
      resourceClaim: scheduler.claim(req.params.id) ?? null,
      attempts: scheduler.attemptsOf(req.params.id),
      schedulerEnabled: scheduler.enabled };
  });

  /**
   * qcq-05b (packet section 3): act on a `run-in-window` recommendation for a task that already waits. The window
   * bounds the active wait (never replaces it). `tasks.start` only; a narrow credential cannot send it. Body:
   * `{ assistantId?, generation? }`; without `assistantId` the router's current choice is confirmed.
   */
  app.post<{ Params: { id: string }; Body: unknown }>("/api/tasks/:id/wait/window", taskStart, (req, reply) => {
    const taskId = req.params.id;
    const row = tasks.get(taskId);
    if (!row) return reply.status(404).send({ error: "not found" });
    if (isNarrow(req)) return refuse(reply, 403, "narrow_credential", "this credential may not bound a wait");
    // Cheap state refusal before any estimate (`boundWait` repeats it in its transaction).
    if (row.state !== "WAITING_RESOURCE") return refuse(reply, 409, "invalid_state", `Task is ${row.state}; only a waiting task's wait can be bounded`, { currentState: row.state });
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => k !== "assistantId" && k !== "generation")) {
      return refuse(reply, 400, "invalid_input", "body must be { assistantId?, generation? }");
    }
    const { assistantId, generation } = body;
    if (assistantId !== undefined && (typeof assistantId !== "string" || !registry.list().some((a) => a.id === assistantId))) return refuse(reply, 400, "invalid_input", "assistantId must be a configured assistant");
    if (generation !== undefined && (typeof generation !== "number" || !Number.isInteger(generation))) return refuse(reply, 400, "invalid_input", "generation must be an integer");
    if (!(config.windowing ?? DEFAULT_WINDOWING).actOnRecommendation) return refuse(reply, 409, "act_on_recommendation_off", "scheduling.actOnRecommendation is off; nothing changed");
    if (!scheduler.enabled) return refuse(reply, 409, "scheduler_disabled", "the scheduler is disabled; nothing changed");
    if (composer) return refuse(reply, 409, "composer_not_deferrable", "with the composer on, a start cannot be bounded to a window yet; nothing changed");
    const chosen = typeof assistantId === "string" ? assistantId : runEstimates.forTask(taskId)?.routing.chosen;
    if (!chosen) return refuse(reply, 409, "no_eligible_assistant", "no assistant to confirm; nothing changed");
    const bound = windowBound(taskId, chosen, null);
    if (!("start" in bound)) {
      return reply.status(409).send({ error: `the recommendation is ${bound.action}, not run-in-window; nothing changed`, reason: "not_deferrable", recommendation: bound.action, reasons: bound.reasons });
    }
    try {
      const c = scheduler.boundWait(taskId, bound, generation as number | undefined, tickets.get(req));
      return { bounded: true, taskId, generation: c.generation, kind: c.kind, window: bound, assistantId: chosen };
    } catch (err) {
      if (err instanceof AdmissionBlocked) return admissionRefused(reply);
      return refuse(reply, 409, "invalid_state", message(err), { currentState: tasks.get(taskId)?.state });
    }
  });

  app.post<{ Params: { id: string }; Body: WaitInput }>('/api/tasks/:id/wait', write, (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: 'not found' });
    try { return scheduler.attach(req.params.id, req.body, tickets.get(req)); }
    catch (err) { if (err instanceof AdmissionBlocked) return admissionRefused(reply); return reply.status(409).send({ error: message(err) }); }
  });
  // K5 recurring schedules. Reads need `schedules.read`; every mutation is a command.
  app.get('/api/schedules', schedulerRead, () => scheduler.schedules.list());
  // Seven days of planned and recorded runs, cut at midnight in the reader's zone. Computes, stores nothing.
  app.get<{ Querystring: { timezone?: string } }>('/api/schedules/runs', schedulerRead, (req, reply) => {
    const { timezone } = req.query;
    if (timezone !== undefined && typeof timezone !== 'string') return reply.status(400).send({ error: 'timezone must be one IANA zone' });
    try { return scheduler.schedules.week(timezone || undefined); }
    catch (err) { return reply.status(400).send({ error: message(err) }); }
  });
  app.get<{ Params: { id: string } }>('/api/schedules/:id', schedulerRead, (req, reply) => {
    const schedule = scheduler.schedules.get(req.params.id);
    if (!schedule) return reply.status(404).send({ error: 'not found' });
    // `occurrences` pages recent history; `queuedOccurrences` is the FIFO
    // backlog's own head-first view, so a large backlog never hides it.
    return { ...schedule, occurrences: scheduler.schedules.occurrences(req.params.id),
      queuedOccurrences: scheduler.schedules.queuedOccurrences(req.params.id) };
  });
  app.post<{ Body: ScheduleInput }>('/api/schedules', write, (req, reply) => {
    try { return reply.status(201).send(guarded(req, () => scheduler.schedules.create(req.body))); }
    catch (err) { if (err instanceof AdmissionBlocked) return admissionRefused(reply); return reply.status(400).send({ error: message(err) }); }
  });
  app.patch<{ Params: { id: string }; Body: Partial<ScheduleInput> }>('/api/schedules/:id', write, (req, reply) => {
    if (!scheduler.schedules.get(req.params.id)) return reply.status(404).send({ error: 'not found' });
    try { return guarded(req, () => scheduler.schedules.update(req.params.id, req.body ?? {})); }
    catch (err) { if (err instanceof AdmissionBlocked) return admissionRefused(reply); return reply.status(400).send({ error: message(err) }); }
  });
  app.delete<{ Params: { id: string } }>('/api/schedules/:id', write, (req, reply) => {
    try { if (!guarded(req, () => scheduler.schedules.remove(req.params.id))) return reply.status(404).send({ error: 'not found' }); }
    catch (err) { if (err instanceof AdmissionBlocked) return admissionRefused(reply); throw err; }
    return reply.status(204).send();
  });

  app.post<{ Params: { id: string }; Body: { generation?: number; confirmNoLiveOwner?: boolean } }>('/api/tasks/:id/run-now', write, async (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: 'not found' });
    const result = await scheduler.runNow(req.params.id, req.body?.generation, req.body?.confirmNoLiveOwner === true, tickets.get(req));
    if (result.outcome === 'stale' && result.reason === ADMISSION_BLOCKED) return admissionRefused(reply);
    return reply.status(result.outcome === 'stale' ? 409 : 200).send(result);
  });

  // qcq-04b (API 2.20, packet 2.6.1): the operator's exit proof for one attempt, and the stop that precedes it.
  app.post<{ Params: { id: string } }>('/api/attempts/:id/confirm-stopped', write, (req, reply) => {
    const result = scheduler.confirmStopped(req.params.id);
    if (result.ok) return { attemptId: result.attempt.attempt_id, state: result.attempt.state, proof: result.attempt.exit_proof, released: result.released.length };
    if (result.code === 'unknown') return reply.status(404).send({ error: 'not found' });
    if (result.code === 'unit_populated') {
      return reply.status(409).send({ error: 'unit_populated', unit: result.unit,
        stop: { method: 'POST', path: `/api/attempts/${encodeURIComponent(req.params.id)}/stop-unit` } });
    }
    return reply.status(409).send({ error: result.code });
  });
  app.post<{ Params: { id: string } }>('/api/attempts/:id/stop-unit', write, async (req, reply) => {
    const result = await scheduler.stopUnit(req.params.id);
    if (result.ok) return { attemptId: req.params.id, unit: result.unit, stopRequested: true };
    return reply.status(result.code === 'unknown' ? 404 : 409).send({ error: result.code === 'unknown' ? 'not found' : result.code });
  });

  app.post<{ Params: { id: string }; Body: { assistantId?: AssistantId } }>(
    "/api/tasks/:id/route", taskRoute,
    (req, reply) => {
      const routed = computeRoute(req.params.id, req.body?.assistantId);
      if (!routed) return reply.status(404).send({ error: "not found" });
      return routed.explanation;
    },
  );

  // M2 Composer preview (API 2.6). With `composer.enabled` false nothing below is built and the
  // three routes answer 404 `composer_disabled`; every other route is unchanged.
  const composer = config.composer.enabled
    ? new ComposerService({
      assetShadow,
      memoryShadow,
      db, config, tasks, registry, cooldowns, now, ...(modelCatalog ? { catalog: modelCatalog } : {}),
      runtimeLimitMs: (capMs) => orchestrator.runtimeLimitMs(capMs),
      autopilotOwns: (taskId) => autopilot.owns(taskId),
      plannedBase: (taskId) => orchestrator.plannedBase(taskId),
      newWorkBase: (repoPath) => orchestrator.newWorkBase(repoPath),
      federation: registryFederation,
      pinnedAssets: () => appApprovals.pins(),
      bundled: new BundledComposition(db, new CockpitBundleClient(config.registry.cockpit.baseUrl, config.registry.cockpit.tokenPath), {
        enabled: config.registry.cockpit.enabled, logger: app.log,
      }),
      ...(deps.composerHostname !== undefined ? { hostname: deps.composerHostname } : {}),
    })
    : undefined;
  // M2 S6: wakes, run-now, failover and handoffs recompose at dispatch; settles record overruns.
  if (composer) orchestrator.dispatchComposer = composer;
  // P0-10: the minimum morning report over one window (default: the latest that has opened). Read-only.
  app.get<{ Querystring: { windowId?: string; format?: string } }>("/api/autopilot/report", read.tasks, (req, reply) => {
    try {
      const report = morningReport({
        db, now, ...(config.autopilot.heartbeat ? { heartbeat: config.autopilot.heartbeat } : {}), ...(composer ? { accounting: composer.accounting } : {}),
        ...(config.composer.policy.budget.maxTokens !== undefined ? { defaultMaxTokens: config.composer.policy.budget.maxTokens } : {}),
      }, req.query.windowId ? { windowId: req.query.windowId } : {});
      return req.query.format === "text" ? reply.type("text/plain; charset=utf-8").send(renderMorningReport(report)) : report;
    } catch (err) {
      if (err instanceof UnknownWindow) return reply.status(404).send({ error: "not found", windowId: err.windowId });
      throw err;
    }
  });
  // P1-2: "% of estimated scope" over the whole backlog (S=1, M=3, L=8), merged PRs counting as done. Read-only.
  app.get<{ Querystring: { day?: string; format?: string } }>("/api/autopilot/scope", read.tasks, async (req, reply) => {
    if (req.query.day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(req.query.day)) return reply.status(400).send({ error: "day must be YYYY-MM-DD" });
    const r = await dispatcher.scope(req.query.day);
    if ("problem" in r) return reply.status(503).send({ error: r.problem });
    return req.query.format === "text" ? reply.type("text/plain; charset=utf-8").send(renderScope(r.scope, r.day)) : r;
  });
  // M6 S1: settles project composed sessions into asset_usage; reconcileOnBoot backfills the rest.
  orchestrator.assetTelemetry = new AssetTelemetry(db, app.log);
  // O6 S5: settles extract memory proposals from composed sessions; reconcileOnBoot backfills.
  orchestrator.memoryProposals = new MemoryProposals(db, app.log);
  // Boot pass: bind usage records stored before their run's session was known (or before 036).
  try {
    const backfill = usage.backfillRunLinks();
    for (const runId of new Set(backfill.linked.map((l) => l.runId))) composer?.lateRecord(runId);
    if (backfill.linked.length || backfill.unmatched || backfill.ambiguous) {
      app.log.info({ linked: backfill.linked.length, unmatched: backfill.unmatched, ambiguous: backfill.ambiguous }, "usage records linked to runs");
    }
  } catch (err) { app.log.warn({ err: message(err) }, "usage run-link backfill failed"); }
  // A record that arrived before its run's session was stored binds when the run stores it.
  onRunSessionRef(db, (runId) => {
    try {
      if (usage.linkRun(runId) > 0) composer?.lateRecord(runId);
    } catch (err) { app.log.warn({ err: message(err), runId }, "usage run-link on session store failed"); }
  });
  const composerDisabled = (reply: FastifyReply) =>
    reply.status(404).send({ error: "the composer is disabled (composer.enabled is false)", reason: "composer_disabled" });

  app.post<{ Params: { id: string }; Body: { overrides?: unknown } | null }>("/api/tasks/:id/compose", write, async (req, reply) => {
    if (!composer) return composerDisabled(reply);
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => k !== "overrides")) {
      return reply.status(400).send({ error: "body must be { overrides? }" });
    }
    const parsed = parseOverrides(body.overrides, registry.list().map((a) => a.id));
    if (!parsed.ok) return reply.status(400).send({ error: parsed.error });
    const result = await composer.preview(req.params.id, parsed.overrides, orchestrator.compositionUnbindable(req.params.id));
    if (!result.ok) return reply.status(result.status).send({ error: result.error, ...(result.reason ? { reason: result.reason } : {}) });
    return result.preview;
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/composition", read.tasks, (req, reply) => {
    if (!composer) return composerDisabled(reply);
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    return composer.history(req.params.id);
  });

  // M2 S6 budget settlement (§5): the task's caps, what its runs settled (in-run and late records,
  // never summed), the remainder, the latest revision's own remainder and the overruns recorded.
  // Provisional: usage records may still arrive.
  app.get<{ Params: { id: string } }>("/api/tasks/:id/composition/budget", read.tasks, (req, reply) => {
    if (!composer) return composerDisabled(reply);
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    return composer.accounting.budget(req.params.id);
  });

  app.post<{ Params: { id: string }; Body: unknown }>("/api/tasks/:id/composition/opt-ins", write, (req, reply) => {
    if (!composer) return composerDisabled(reply);
    const result = composer.addOptIn(req.params.id, req.body);
    if (!result.ok) return reply.status(result.status).send({ error: result.error });
    return reply.status(result.created ? 201 : 200).send(result.optIn);
  });

  // ---- start (2.14: `tasks.start`, idempotencyKey, confirm, webLink) ----
  type StartOutcome = { status: number; body: Record<string, unknown> };
  type StartConfirm = NonNullable<DirectPlan["confirm"]>;
  /** What the handler threads through both start paths: the confirm check and the key record. */
  interface StartGuard { ticket?: TaskTicket; limits?: DirectPlan["limits"]; confirm?: StartConfirm; record?: () => void; recorded: boolean; startedAt?: string; deferToWindow?: boolean }
  const DIGEST = /^sha256:[0-9a-f]{64}$/;
  const ASSISTANT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  const parseConfirm = (value: unknown): { ok: true; confirm?: StartConfirm } | { ok: false; error: string } => {
    if (value === undefined) return { ok: true };
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "confirm must be { assistantId?, compositionDigest? }" };
    const v = value as Record<string, unknown>;
    const keys = Object.keys(v);
    if (keys.length === 0 || keys.some((k) => k !== "assistantId" && k !== "compositionDigest")) return { ok: false, error: "confirm must be { assistantId?, compositionDigest? } with at least one field" };
    if (v.assistantId !== undefined && (typeof v.assistantId !== "string" || !ASSISTANT_ID.test(v.assistantId))) return { ok: false, error: "confirm.assistantId must be an assistant id" };
    if (v.compositionDigest !== undefined && v.compositionDigest !== null && (typeof v.compositionDigest !== "string" || !DIGEST.test(v.compositionDigest))) {
      return { ok: false, error: "confirm.compositionDigest must be null or sha256:<64 lowercase hex>" };
    }
    return { ok: true, confirm: v as StartConfirm };
  };
  const confirmMatches = (confirm: StartConfirm | undefined, chosen: string, digest: string | null) =>
    !confirm || ((confirm.assistantId === undefined || confirm.assistantId === chosen) &&
      (!Object.hasOwn(confirm, "compositionDigest") || (confirm.compositionDigest ?? null) === digest));
  const routeChanged = async (taskId: string): Promise<StartOutcome> => ({
    status: 409, body: { error: "the route changed since it was proposed; nothing started", reason: "route_changed", proposal: await buildProposal(taskId) },
  });
  const startBlocked = (): StartOutcome => ({ status: 409, body: { error: ADMISSION_BLOCKED, reason: "admission_blocked", retryable: false } });
  /**
   * The one place a start takes effect: CREATED -> ROUTING and the idempotency record commit together,
   * then the orchestrator starts the run. A task that left CREATED meanwhile is `invalid_state`.
   */
  const launch = async (taskId: string, chosen: AssistantId, routingDecisionId: number, extra: () => Record<string, unknown>, guard: StartGuard,
    composition?: StartComposition): Promise<StartOutcome> => {
    // qcq-05: `deferToWindow` acts on the recommendation for the route just confirmed. `run-now` starts below as
    // without the flag; `run-in-window` defers (nothing routed to a provider, reserved or claimed now); any other
    // recommendation is refused and nothing changes.
    if (guard.deferToWindow) {
      const bound = windowBound(taskId, chosen, composition?.compositionDigest ?? null);
      if (!("start" in bound)) {
        if (bound.action !== "run-now") {
          return { status: 409, body: { error: `the recommendation is ${bound.action}, not run-in-window; nothing started`, reason: "not_deferrable", recommendation: bound.action, reasons: bound.reasons } };
        }
      } else {
        try {
          admitted(db, admission, guard.ticket, () => { scheduler.deferToWindow(taskId, bound, guard.ticket); guard.record?.(); });
        } catch (err) {
          if (err instanceof AdmissionBlocked) return startBlocked();
          const state = tasks.get(taskId)?.state;
          return { status: 409, body: { error: message(err), reason: "invalid_state", ...(state ? { currentState: state } : {}) } };
        }
        guard.recorded = guard.record !== undefined;
        scheduler.deferred(taskId);
        return { status: 202, body: { deferred: true, reason: "deferred_to_window", window: bound, assistantId: chosen, taskId,
          state: tasks.get(taskId)?.state ?? "WAITING_RESOURCE", ...webLinkFor(taskId) } };
      }
    }
    const directPlan = guard.confirm || guard.limits ? { confirm: guard.confirm, limits: guard.limits } : undefined;
    let reserved: ReturnType<Scheduler["reserveDirect"]> = { outcome: "none" };
    try {
      admitted(db, admission, guard.ticket, () => {
        tasks.transition(taskId, "ROUTING");
        // qcq-04b part 2b (packet 2.4): the launch reservation of a direct start, in this transaction.
        reserved = scheduler.reserveDirect(taskId, chosen, routingDecisionId, orchestrator.directPath(taskId), directPlan, guard.ticket);
        guard.record?.();
      });
      guard.recorded = guard.record !== undefined;
      guard.startedAt = now().toISOString();
    } catch (err) {
      if (err instanceof AdmissionBlocked) return startBlocked();
      const state = tasks.get(taskId)?.state;
      // The reservation rolled back with the transaction: the task is still CREATED and may be started later.
      if (err instanceof DirectQueueUnavailableError) {
        return { status: 409, body: { error: message(err), reason: "scheduler_disabled", account: err.account, detail: err.detail, ...(state ? { currentState: state } : {}) } };
      }
      return { status: 409, body: { error: message(err), reason: "invalid_state", ...(state ? { currentState: state } : {}) } };
    }
    const r = reserved as ReturnType<Scheduler["reserveDirect"]>; // assigned inside the transaction callback
    if (r.outcome === "refused") {
      scheduler.publish(taskId);
      return { status: 409, body: { error: `account ${r.account} is enforced and this start runs on the legacy execution path; nothing started`,
        reason: "account_requires_harness", account: r.account, taskId, state: tasks.get(taskId)?.state } };
    }
    if (r.outcome === "waiting") {
      // A capacity wait never reaches the catch below that marks the task FAILED (packet 2.4).
      scheduler.directQueued(taskId);
      return { status: 202, body: { queued: true, reason: "resource_wait", account: r.account, limit: r.limit, liveOwners: r.liveOwners,
        detail: r.reason, assistantId: chosen, taskId, state: tasks.get(taskId)?.state ?? "WAITING_RESOURCE", ...webLinkFor(taskId), startedAt: guard.startedAt } };
    }
    try {
      const { runId } = await orchestrator.startTask(taskId, chosen, {
        routingDecisionRef: String(routingDecisionId),
        ...(directPlan ? { directPlan } : {}),
        ...(r.outcome === "held" ? { reservedAttemptId: r.attemptId } : {}),
        ...(composition ? { composition } : {}),
      });
      // `extra` is read after the start: a composed binding records its attempt while the run starts.
      return { status: 200, body: { runId, assistantId: chosen, ...extra() } };
    } catch (err) {
      // The start hung past its launch deadline: the sweep dropped its reservation and holds the task. Leave it held.
      if (err instanceof DirectStartLostError) {
        return { status: 409, body: { error: message(err), reason: err.reason, taskId, state: tasks.get(taskId)?.state } };
      }
      if (err instanceof EntryQuotaBlocked) {
        scheduler.parkEntryRefused(taskId, "quota_exhausted", !!guard.confirm);
        return { status: 202, body: { taskId, reason: "quota_exhausted", state: tasks.get(taskId)?.state, ...extra() } };
      }
      // The hold landed while the start was prepared: no provider ran, so the task holds instead of failing.
      if (err instanceof AdmissionBlocked) {
        scheduler.parkEntryRefused(taskId, ADMISSION_REFUSAL);
        return startBlocked();
      }
      // Worktree/adapter startup failure: park the task as FAILED with the reason.
      const current = tasks.get(taskId);
      if (current && current.state !== "FAILED") {
        try { tasks.transition(taskId, "FAILED"); } catch { /* already terminal */ }
      }
      return { status: 500, body: { error: message(err) } };
    }
  };

  app.post<{ Params: { id: string }; Body: unknown }>(
    "/api/tasks/:id/start", taskStart,
    async (req, reply) => {
      const taskId = req.params.id;
      const row = tasks.get(taskId);
      if (!row) return reply.status(404).send({ error: "not found" });
      const raw = req.body ?? {};
      if (typeof raw !== "object" || Array.isArray(raw)) return refuse(reply, 400, "invalid_input", "body must be an object");
      const { idempotencyKey, confirm: rawConfirm, ...rest } = raw as Record<string, unknown>;
      if (isNarrow(req)) {
        const extra = Object.keys(rest);
        if (extra.length > 0) return refuse(reply, 403, "narrow_credential", `this credential may not send ${extra.join(", ")}`);
        if (idempotencyKey === undefined) return refuse(reply, 400, "invalid_input", "idempotencyKey is required for this credential");
        // T4/T7: the narrow credential starts only tasks in an exposed repository.
        if (!aliasFor(row.repo_path)) return refuse(reply, 403, "repo_not_allowed", "this task is not in an exposed repository");
      }
      if (badKey(idempotencyKey)) return refuse(reply, 400, "invalid_input", "idempotencyKey must match ^[A-Za-z0-9._:-]{16,128}$");
      const parsedConfirm = parseConfirm(rawConfirm);
      if (!parsedConfirm.ok) return refuse(reply, 400, "invalid_input", parsedConfirm.error);
      const key = idempotencyKey as string | undefined;
      const kid = req.cred?.kid ?? "anonymous";
      const print = fingerprint({ taskId, confirm: parsedConfirm.confirm, ...rest });
      const release = key !== undefined ? idempotency.claim(kid, "task.start", key) : () => {};
      if (!release) return refuse(reply, 409, "idempotency_in_progress", "a request with this idempotencyKey is still being handled", { retryable: true });
      try {
        if (key !== undefined) {
          const seen = idempotency.lookup(kid, "task.start", key, print);
          if (seen.kind === "conflict") return refuse(reply, 409, "idempotency_conflict", "this idempotencyKey was used with different input");
          if (seen.kind === "replay") {
            // A NULL answer means the process stopped after the transition: rebuild it from the task.
            let first = seen.record.response;
            if (!first) {
              const run = db.prepare("SELECT id, assistant_id FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1").get(taskId) as { id: string; assistant_id: string } | undefined;
              first = { runId: run?.id ?? null, assistantId: run?.assistant_id ?? null, taskId, state: tasks.get(taskId)!.state, ...webLinkFor(taskId), startedAt: seen.record.createdAt };
              idempotency.complete(kid, "task.start", key, 200, first);
            }
            return reply.status(seen.record.statusCode ?? 200).send({ ...first, replayed: true });
          }
        }
        // Before the route and the composition, which write their own records.
        if (admission && !admission.holds(tickets.get(req))) return admissionRefused(reply);
        const retry = row.state === "WAITING_INPUT" && !isNarrow(req) ? orchestrator.retryPlan(taskId) : undefined;
        if (retry && (rawConfirm !== undefined || Object.keys(rest).length)) {
          return refuse(reply, 409, "invalid_state", "Retry the saved start unchanged with its original composer.");
        }
        if (row.state !== "CREATED" && !retry) {
          return refuse(reply, 409, "invalid_state", `Task is ${row.state}; only CREATED tasks can start`, { currentState: row.state, ...webLinkFor(taskId) });
        }
        // qcq-05: `deferToWindow` (tasks.start only; a narrow credential was refused above for sending it).
        const { deferToWindow, ...startBody } = rest;
        if (deferToWindow !== undefined && typeof deferToWindow !== "boolean") return refuse(reply, 400, "invalid_input", "deferToWindow must be a boolean");
        if (deferToWindow === true) {
          if (!(config.windowing ?? DEFAULT_WINDOWING).actOnRecommendation) {
            return refuse(reply, 409, "act_on_recommendation_off", "scheduling.actOnRecommendation is off; nothing started");
          }
          if (!scheduler.enabled) return refuse(reply, 409, "scheduler_disabled", "the scheduler is disabled, so nothing could start the deferred task; nothing started");
          if (row.mode !== "single") return refuse(reply, 409, "invalid_input", "only a single task can be deferred to a window");
          // #329 review B1: with the composer on, the window-start dispatch recomposes days later, and a composition's
          // digest covers its registry snapshot time and the operator's overrides, so it can never equal the one
          // confirmed now: every deferral would be held `route_changed` at its window. Refused until a deferral can
          // replay a frozen revision; the window-start dispatch routes only the confirmed assistant.
          if (composer) {
            return refuse(reply, 409, "composer_not_deferrable", "with the composer on, a start cannot be deferred to a window yet (its composition would not be the one confirmed now); nothing started");
          }
        }
        const guard: StartGuard = {
          ticket: tickets.get(req),
          ...(deferToWindow === true ? { deferToWindow: true } : {}),
          ...(parsedConfirm.confirm ? { confirm: parsedConfirm.confirm } : {}),
          ...(key !== undefined ? { record: () => idempotency.record(kid, "task.start", key, print, taskId) } : {}),
          recorded: false,
        };
        // M2 S5: with the composer on, start confirms a composition. Off, nothing below it runs.
        const out = retry ? await resumeStart(taskId, retry, guard)
          : composer ? await startComposed(taskId, startBody, guard) : await startRouted(taskId, startBody, guard);
        if (out.status === 200) {
          out.body = { ...out.body, taskId, state: tasks.get(taskId)?.state ?? "ROUTING", ...webLinkFor(taskId),
            startedAt: guard.startedAt, ...(key !== undefined ? { replayed: false } : {}) };
        }
        if (out.status === 202 && key !== undefined) out.body = { ...out.body, replayed: false };
        // Only a start that took effect (or queued, or moved the task to WAITING_INPUT) is recorded; a refusal that changed nothing may be retried with the key.
        if (guard.recorded && key !== undefined) idempotency.complete(kid, "task.start", key, out.status, out.body);
        return reply.status(out.status).send(out.body);
      } finally { release(); }
    },
  );

  const offersModel = (taskId: string, assistantId: string, model: string) =>
    selectorOffers(config, registry.list(), tasks.get(taskId)?.run_as === "agent" ? "agent" : "plane", now(), model).owners.has(assistantId);

  // Nothing entered the provider. Retry through the normal admission and account reservation,
  // binding the actual choices again. Preview digests include changing telemetry and expire at Start.
  const resumeStart = async (taskId: string, plan: DirectPlan, guard: StartGuard, to?: AssistantId): Promise<StartOutcome> => {
    const saved = plan.confirm!;
    const assistantId = to ?? saved.assistantId;
    const model = to ? saved.overrides?.harness_model?.model : saved.model;
    const unavailable = (why: string): StartOutcome => ({ status: 409, body: { reason: "saved_choice_unavailable",
      error: `Cannot start on ${assistantId} with ${model ? `model ${model} and ` : ""}the saved permissions and budget. ${why}` } });
    if (!assistantId || typeof assistantId !== "string" || (to && to === saved.assistantId)) return unavailable("Name a different agent for a handoff.");
    if (!composer && (plan.limits || saved.compositionDigest || needsBoundOverride(saved.overrides))) return unavailable("The composer is unavailable.");
    // A selector that vanished from every manifest must not become a private alias on retry.
    if (model && !saved.privateAlias && !offersModel(taskId, assistantId, model)) return unavailable("This model is no longer offered.");
    const overrides = needsBoundOverride(saved.overrides) || model ? { ...saved.overrides, harness_model: {
      ...saved.overrides?.harness_model, assistantId, ...(model ? { model } : {}),
    } } : undefined;
    guard.confirm = { assistantId, model };
    guard.limits = plan.limits;
    const out = composer ? await startComposed(taskId, { assistantId, overrides }, guard) : await startRouted(taskId, { assistantId }, guard);
    if (!guard.startedAt && (out.status === 400 || out.status === 422 || out.body.reason === "route_changed")) {
      return unavailable(String(out.body.reason ?? out.body.error));
    }
    return out;
  };

  /** `POST /api/tasks/:id/start` with the composer off: route, confirm, launch. */
  const startRouted = async (taskId: string, body: Record<string, unknown>, guard: StartGuard): Promise<StartOutcome> => {
    if ((body.overrides as ComposerOverrides | undefined)?.policy?.budget?.max_runtime_ms !== undefined) {
      return { status: 422, body: { error: "a runtime override requires the composer", reason: "composer_disabled" } };
    }
    const routed = computeRoute(taskId, body.assistantId as AssistantId | undefined);
    const chosen = routed?.explanation.chosen;
    if (!routed || !chosen) {
      return { status: 422, body: { error: "No eligible assistant", reason: "no_eligible_assistant", explanation: routed?.explanation } };
    }
    if (!confirmMatches(guard.confirm, chosen, null)) return routeChanged(taskId);
    const { explanation, routingDecisionId } = routed;
    if (body.assistantId || guard.confirm) guard.confirm = { ...guard.confirm, assistantId: chosen };
    return launch(taskId, chosen, routingDecisionId, () => ({ explanation }), guard);
  };

  /**
   * `POST /api/tasks/:id/start` with the composer on (plans/m2-composer.md §2 stage 6, API 2.6).
   * Body `{ assistantId?, compositionDigest?, overrides? }`; `assistantId` is the stage-2 override.
   * 2.14: `confirm` and `idempotencyKey` are handled by the route and arrive here as `guard`.
   *
   * - The pipeline re-runs with the same overrides. A refused override is a 400 and writes nothing.
   * - A sent `compositionDigest` that the re-run does not reproduce (or no composition at all) is
   *   drift: 409 with the new preview. No revision and no run. With `confirm`, the same refusal is
   *   `route_changed` with a fresh proposal.
   * - Composed: the run starts on the Harness path and the revision is persisted once the
   *   worktree identity exists, then bound to the run.
   * - No revision possible: route-only with an attempt row saying why (Q3), or 422 when
   *   `composer.requireRevision` is on. A start with a digest or overrides that the execution path
   *   cannot bind (legacy path, no repository) is refused with 422 rather than run without them.
   */
  const startComposed = async (taskId: string, body: Record<string, unknown>, guard: StartGuard): Promise<StartOutcome> => {
    const c = composer!;
    const fail = (status: number, payload: Record<string, unknown>): StartOutcome => ({ status, body: payload });
    if (Object.keys(body).some((k) => !["assistantId", "compositionDigest", "overrides"].includes(k))) {
      return fail(400, { error: "body must be { assistantId?, compositionDigest?, overrides?, confirm?, idempotencyKey? }" });
    }
    const { assistantId, compositionDigest } = body;
    if (compositionDigest !== undefined && compositionDigest !== null && (typeof compositionDigest !== "string" || !DIGEST.test(compositionDigest))) {
      return fail(400, { error: "compositionDigest must be sha256:<64 lowercase hex>" });
    }
    const confirmedDigest = typeof guard.confirm?.compositionDigest === "string" ? guard.confirm.compositionDigest : undefined;
    if (typeof compositionDigest === "string" && confirmedDigest !== undefined && compositionDigest !== confirmedDigest) {
      return fail(400, { error: "compositionDigest and confirm.compositionDigest disagree" });
    }
    if (assistantId !== undefined && typeof assistantId !== "string") return fail(400, { error: "assistantId must be a string" });
    const parsed = parseOverrides(body.overrides, registry.list().map((a) => a.id));
    if (!parsed.ok) return fail(400, { error: parsed.error });
    let overrides = parsed.overrides;
    if (assistantId !== undefined) {
      const named = overrides?.harness_model?.assistantId;
      if (named !== undefined && named !== assistantId) return fail(400, { error: "assistantId and overrides.harness_model.assistantId disagree" });
      if (!registry.list().some((a) => a.id === assistantId)) return fail(400, { error: `assistantId ${assistantId} is not a configured assistant` });
      overrides = { ...overrides, harness_model: { ...overrides?.harness_model, assistantId } };
    }
    const digest = typeof compositionDigest === "string" ? compositionDigest : confirmedDigest;
    const required = !!guard.limits || config.composer.requireRevision || orchestrator.requiresProfile(taskId, assistantId as string | undefined);
    const boundOverride = needsBoundOverride(overrides);
    const noRevision = (attempt: object, reason: string, extra: object = {}) => fail(422, {
      error: "no composition revision for this start", reason, composition: attempt, ...extra,
    });

    // A start that can never carry a revision is not composed (plan Q4).
    const unbindable = orchestrator.compositionUnbindable(taskId);
    let chosen: string;
    let routingDecisionId: number;
    let explanation: unknown;
    let binding: StartBinding | undefined;
    let attempt: StartAttempt | undefined;
    if (unbindable) {
      // A confirmed digest or a composition override asks for a composition this start cannot carry.
      const asked = digest !== undefined || (body.overrides !== undefined && body.overrides !== null);
      if (asked || required) {
        const skipped = c.recordSkippedStart(taskId, unbindable, null);
        return noRevision(skipped, asked ? "revision_unbindable" : unbindable);
      }
      const routed = computeRoute(taskId, assistantId as AssistantId | undefined);
      if (!routed?.explanation.chosen) {
        return fail(422, { error: "No eligible assistant", reason: "no_eligible_assistant", explanation: routed?.explanation, composition: c.recordSkippedStart(taskId, unbindable, routed?.routingDecisionId ?? null) });
      }
      chosen = routed.explanation.chosen;
      routingDecisionId = routed.routingDecisionId;
      explanation = routed.explanation;
      attempt = c.recordSkippedStart(taskId, unbindable, routingDecisionId);
    } else {
      const started = await c.start(taskId, overrides, digest, guard.limits);
      if (started.kind === "refused") return fail(400, { error: started.error, reason: started.reason });
      if (started.kind === "drift") {
        if (guard.confirm) return routeChanged(taskId);
        return fail(409, { error: "the composition changed since it was previewed", reason: "composition_drift", preview: started.preview });
      }
      if (started.kind === "no_candidate") return fail(422, { error: "No eligible assistant", reason: "no_eligible_assistant", explanation: started.explanation, composition: started.attempt });
      if (started.kind === "route_only" && (required || boundOverride ||
        started.attempt.reason === "policy_unenforceable" || orchestrator.requiresProfile(taskId, started.assistantId))) return noRevision(started.attempt, started.attempt.reason ?? "no_revision", { explanation: started.explanation });
      chosen = started.assistantId;
      routingDecisionId = started.routingDecisionId;
      explanation = started.explanation;
      if (started.kind === "composed") binding = started.binding;
      else attempt = started.attempt;
    }
    const actualDigest = binding ? binding.compositionDigest : null;
    if (!confirmMatches(guard.confirm, chosen, actualDigest)) return routeChanged(taskId);
    // The preview digest checked the press of Start. Only actual choices bind subsequent grants.
    if (guard.confirm?.model && guard.confirm.model !== binding?.selectedModel) return routeChanged(taskId);
    if (guard.confirm || boundOverride || overrides?.harness_model?.assistantId) {
      const model = binding?.selectedModel;
      guard.confirm = { ...guard.confirm, assistantId: chosen, overrides, model,
        ...(model && !offersModel(taskId, chosen, model) ? { privateAlias: true } : {}) };
    }
    if (binding && (guard.confirm || digest)) guard.limits = binding.limits;
    return launch(taskId, chosen as AssistantId, routingDecisionId, () => ({ explanation, composition: binding?.attempt ?? attempt ?? null }), guard, binding);
  };

  app.post<{
    Params: { id: string };
    Body: { kind?: string; requestId?: string; approved?: boolean; answers?: unknown; remember?: unknown };
  }>("/api/tasks/:id/input", approvalRespond, async (req, reply) => {
    const { kind, requestId, approved, answers, remember } = req.body ?? {};
    if (kind === "approval.forget" && typeof requestId === "string" && requestId) {
      try {
        orchestrator.forgetApproval(req.params.id, requestId);
        return { ok: true };
      } catch (err) {
        return reply.status(409).send({ error: message(err) });
      }
    }
    if (kind !== "approval" || !requestId || typeof approved !== "boolean") {
      return reply.status(400).send({ error: "Body must be {kind:'approval', requestId, approved}" });
    }
    if (answers !== undefined && (!approved || !Array.isArray(answers) || answers.length < 1 || answers.length > MAX_ANSWERS ||
        !answers.every((a) => typeof a === "string" && a.trim() !== "" && a.length <= MAX_ANSWER_CHARS))) {
      return reply.status(400).send({ error: `answers goes with approved: true and holds 1 to ${MAX_ANSWERS} texts of up to ${MAX_ANSWER_CHARS} characters` });
    }
    if (remember !== undefined && (typeof remember !== "boolean" || (remember && (!approved || answers !== undefined)))) {
      return reply.status(400).send({ error: "remember goes with approved: true, and never with answers" });
    }
    try {
      await orchestrator.respondApproval(req.params.id, requestId, approved, tickets.get(req), {
        ...(answers ? { answers: answers as string[] } : {}), ...(remember ? { remember: true } : {}),
      });
      return { ok: true };
    } catch (err) {
      if (err instanceof AdmissionBlocked) return admissionRefused(reply);
      return reply.status(err instanceof ApprovalAnswerRefused ? 400 : 409).send({ error: message(err) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/cancel", taskCancel, async (req, reply) => {
    try {
      return { ok: true, ...(await scheduler.cancel(req.params.id)) };
    } catch (err) {
      return reply.status(409).send({ error: message(err) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/checkpoint", write, async (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    try {
      const cp = await orchestrator.createCheckpoint(req.params.id);
      return { id: cp.id, gitRef: cp.gitRef, diffStat: cp.diffStat, at: cp.at };
    } catch (err) {
      return reply.status(500).send({ error: message(err) });
    }
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/checkpoints", read.tasks, (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    return checkpoints.list(req.params.id);
  });

  app.post<{ Params: { id: string }; Body: { to?: AssistantId } }>(
    "/api/tasks/:id/handoff", write,
    async (req, reply) => {
      if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
      try {
        const saved = orchestrator.retryPlan(req.params.id);
        if (saved && req.body?.to) {
          const out = await resumeStart(req.params.id, saved, { ticket: tickets.get(req), recorded: false }, req.body.to);
          if (out.status === 202 && out.body.queued) return { deferred: "continuation", reason: out.body.reason };
          if (out.status !== 200) return reply.status(out.status).send(out.body);
          return { runId: out.body.runId, assistantId: out.body.assistantId };
        }
        return await orchestrator.handoff(req.params.id, req.body?.to, tickets.get(req));
      } catch (err) {
        if (err instanceof AdmissionBlocked) return admissionRefused(reply);
        return reply.status(409).send({ error: message(err) });
      }
    },
  );

  // Phase 7 resume: continue a task boot recovery parked with a `resume_offered` session. The
  // session is released, then the task continues from its checkpoint through a scheduler wait,
  // on the same assistant, so dispatch, recomposition and provisioning are the run-now path's.
  app.post<{ Params: { id: string } }>("/api/tasks/:id/restart", write, async (req, reply) => {
    const taskId = req.params.id;
    if (!tasks.get(taskId)) return reply.status(404).send({ error: "not found" });
    if (!scheduler.enabled) return reply.status(409).send({ error: "A restart continues through the scheduler, which is disabled (scheduler.enabled is false)" });
    // Before the session is released: a refused restart leaves the offer as it was.
    if (admission && !admission.holds(tickets.get(req))) return admissionRefused(reply);
    let released: { sessionId: string; checkpointId: string };
    try {
      released = await orchestrator.releaseResumeOffered(taskId);
    } catch (err) {
      return reply.status(409).send({ error: message(err) });
    }
    try {
      scheduler.attach(taskId, { kind: "time", notBefore: now().toISOString(), reason: "Operator restart after a crash" }, tickets.get(req));
      const wake = admission ? await scheduler.runNow(taskId, undefined, false, tickets.get(req)) : await scheduler.runNow(taskId);
      return { ...released, wake };
    } catch (err) {
      if (err instanceof AdmissionBlocked) return admissionRefused(reply, released);
      return reply.status(409).send({ error: message(err), ...released });
    }
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/handoffs", read.tasks, (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    const live = db
      .prepare(
        `SELECT h.id, h.trigger, h.at, h.checkpoint_id,
                fr.assistant_id AS from_assistant, tr.assistant_id AS to_assistant
         FROM handoffs h
         LEFT JOIN runs fr ON fr.id = h.from_run_id
         LEFT JOIN runs tr ON tr.id = h.to_run_id
         WHERE h.task_id = ? ORDER BY h.at`,
      )
      .all(req.params.id);
    return live;
  });

  // tlm-02a: the joins between runs, requests, dispatches, routing decisions, checkpoints,
  // handoff records and Harness envelopes, made once here so no client recomputes them. Each
  // join names its source; `inferred` ones follow the stated rule in `inferenceRules`.
  app.get<{ Params: { id: string } }>("/api/tasks/:id/provenance", read.sessions, (req, reply) => {
    const provenance = taskProvenance(db, req.params.id, {
      accountingOf: (assistantId) => registry.get(assistantId)?.manifestParsed?.harness?.usageAccounting,
    });
    if (!provenance) return reply.status(404).send({ error: "not found" });
    return provenance;
  });

  // qcq-01 (API 2.15): ADVISORY run estimate and scheduling recommendation, before dispatch. Routes the
  // task with the router's pure inputs (nothing persisted) and reads history; it never dispatches,
  // reserves, schedules or enforces. `deadline` (ISO), `approval=required` and `assistant` (what-if) are optional.
  const runEstimates = new RunEstimates({ db, config, tasks, registry, cooldowns, now, ...(modelCatalog ? { catalog: modelCatalog } : {}) });
  /**
   * qcq-05 (packet section 3): the bound a `run-in-window` recommendation for this route would write, recorded
   * when it is created: the window, the estimator version and its evidence, the policy hash, the confirmed
   * assistant and digest, and the effective approval and read-only modes. Any other recommendation is returned
   * as its action and reasons. A window that leaves less than the minimum slice is not a window.
   */
  function windowBound(taskId: string, assistantId: string, compositionDigest: string | null): WindowBound | { action: string; reasons: string[] } {
    const est = runEstimates.forTask(taskId, { assistantId });
    if (!est) return { action: "unknown_task", reasons: [] };
    const rec = est.recommendation;
    const windowing = config.windowing ?? DEFAULT_WINDOWING;
    if (rec.action !== "run-in-window" || !rec.window) return { action: rec.action, reasons: rec.reasons };
    if (Date.parse(rec.window.end) - windowing.windowMinSliceMs <= Math.max(Date.parse(rec.window.start), now().getTime())) {
      return { action: "run-in-window", reasons: [...rec.reasons, `the window leaves less than the minimum slice of ${windowing.windowMinSliceMs} ms`] };
    }
    const policy = config.scheduling ?? defaultSchedulingPolicy(config.workspace);
    const approvalMode = orchestrator.approvalModeFor(taskId);
    return {
      schemaVersion: 1, action: "run-in-window", kind: rec.window.kind, start: rec.window.start, end: rec.window.end,
      minSliceMs: windowing.windowMinSliceMs, estimatorVersion: est.estimate.estimatorVersion, evidenceRunIds: est.estimate.evidence.runIds,
      policyHash: `sha256:${createHash("sha256").update(JSON.stringify(policy)).digest("hex")}`,
      assistantId, compositionDigest, approvalMode, readOnly: config.policy.approvalMode === "read-only",
      recordedAt: now().toISOString(), replans: 0,
    };
  }
  app.get<{ Params: { id: string }; Querystring: { deadline?: string; approval?: string; assistant?: string } }>("/api/tasks/:id/estimate", read.routing, (req, reply) => {
    const { deadline, approval, assistant } = req.query;
    if (deadline !== undefined && !Number.isFinite(Date.parse(deadline))) return reply.status(400).send({ error: "deadline must be an ISO instant" });
    if (approval !== undefined && approval !== "required") return reply.status(400).send({ error: "approval must be 'required' when given" });
    if (assistant !== undefined && !registry.get(assistant)) return reply.status(400).send({ error: `unknown assistant ${assistant}` });
    const estimate = runEstimates.forTask(req.params.id, {
      ...(deadline !== undefined ? { deadline: new Date(deadline).toISOString() } : {}),
      ...(approval === "required" ? { approvalRequired: true } : {}),
      ...(assistant !== undefined ? { assistantId: assistant } : {}),
    });
    if (!estimate) return reply.status(404).send({ error: "not found" });
    return estimate;
  });
  // 2.57: what a create, its composition, its estimate and its plan would answer, with nothing stored (task-preview.ts).
  // The body is a create's, checked by the same code, plus `on` for another agent.
  app.post<{ Body: CreateBody & { on?: unknown } }>("/api/tasks/preview", taskCreate, async (req, reply) => {
    // Its answer holds what the routing, composition and estimate reads answer, so it takes what they take.
    if (!req.cred || !(["tasks.read", "routing.read"] as const).every((c) => req.cred!.capabilities.includes(c))) {
      return refuse(reply, 403, "narrow_credential", "a preview also needs tasks.read and routing.read");
    }
    const { on, ...body } = req.body ?? {};
    const extra = ["wait", "mode", "idempotencyKey", "propose", "draftId"].filter((k) => Object.hasOwn(body, k));
    if (extra.length > 0) return refuse(reply, 400, "invalid_input", `a preview does not take ${extra.join(", ")}`);
    if (on !== undefined && (typeof on !== "string" || !registry.get(on))) return refuse(reply, 400, "invalid_input", "on must be a configured assistant");
    req.body = body;
    const intake = intakeOf(req, reply, { preview: true });
    if (!intake.ok) return intake.refused;
    const { goal, repoPath, runAs, conversationRoot } = intake;
    try { assertMissionFields(body, { repoPath, runAs }, config); }
    catch (err) { return reply.status(400).send({ error: message(err) }); }
    await readSize(goal);
    const routing = { db, config, registry, cooldowns, now, ...(modelCatalog ? { catalog: modelCatalog } : {}) };
    const result = await previewMission({
      route: routing, estimate: routing, composer, plan: (row) => planOf(row).plan, unbindable: (repository) => orchestrator.newTaskUnbindable(repository),
    }, {
      goal, constraints: body.constraints, repoPath, profile: body.profile, overrides: body.overrides, ...(body.requiredAppId ? { requirements: { appId: body.requiredAppId } } : {}), ...(runAs === "agent" ? { runAs } : {}),
      ...(conversationRoot !== undefined ? { conversation: { id: conversationRoot, digest: conversations.digest(conversationRoot) } } : {}),
    }, on);
    return result.ok ? result.preview : reply.status(result.status).send({ error: result.error, ...(result.reason ? { reason: result.reason } : {}) });
  });
  // qcq-06 S3 (API 2.30): ADVISORY parent estimate: one part per subtask (its own run estimate, unchanged)
  // plus handoff, retry and verification overhead measured from history. Read-only; no dispatch,
  // scheduler, budget, approval or Autopilot path reads it. A part with no evidence is null with a reason.
  const parentEstimates = new ParentEstimates({ db, subtasks, runEstimates, now });
  app.get<{ Params: { id: string } }>("/api/tasks/:id/estimate/breakdown", read.routing, (req, reply) => {
    const breakdown = parentEstimates.forParent(req.params.id);
    if (!breakdown) return reply.status(404).send({ error: "not found" });
    return breakdown;
  });
  // qcq-02 (API 2.16): every run start stores the estimate as it stood then (record-only; nothing
  // in dispatch reads it back). The orchestrator calls it after the run row exists and swallows failures.
  orchestrator.estimateSnapshots = runEstimates;
  // qcq-02: the task's stored estimates, oldest first, each joined to its run's actual once it ended.
  app.get<{ Params: { id: string } }>("/api/tasks/:id/estimates/recorded", read.routing, (req, reply) => {
    const recorded = runEstimates.recordedForTask(req.params.id);
    if (!recorded) return reply.status(404).send({ error: "not found" });
    return recorded;
  });
  // qcq-01: estimate accuracy, by replaying the versioned estimator over recorded actuals.
  // qcq-02: `source=recorded` scores the estimates stored at start instead of a replay.
  app.get<{ Querystring: { limit?: string; source?: string } }>("/api/estimates/accuracy", read.routing, (req, reply) => {
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return reply.status(400).send({ error: "limit must be an integer 1..500" });
    const source = req.query.source ?? "replay";
    if (source !== "replay" && source !== "recorded") return reply.status(400).send({ error: "source must be 'replay' or 'recorded'" });
    return source === "recorded" ? runEstimates.recordedAccuracy(limit) : runEstimates.accuracy(limit);
  });

  // tlm-02b: GitHub issues and PRs a task belongs to. Operator links are claims (not checked
  // against GitHub); autopilot publications are derived from their P0-5 records at read time.
  const taskLinks = new TaskLinkService(db, now);
  const linkError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof TaskLinkError) return reply.status(err.status).send({ error: err.code, detail: err.message });
    throw err;
  };
  app.get<{ Params: { id: string } }>("/api/tasks/:id/links", read.tasks, (req, reply) => {
    const links = taskLinks.forTask(req.params.id);
    if (!links) return reply.status(404).send({ error: "not found" });
    return links;
  });
  app.post<{ Params: { id: string }; Body: unknown }>("/api/tasks/:id/links", write, (req, reply) => {
    try { return reply.status(201).send(taskLinks.add(req.params.id, req.body, req.cred?.kid ?? null)); } catch (err) { return linkError(reply, err); }
  });
  app.delete<{ Params: { id: string; linkId: string } }>("/api/tasks/:id/links/:linkId", write, (req, reply) => {
    try { taskLinks.remove(req.params.id, req.params.linkId, req.cred?.kid ?? null); return reply.status(204).send(); } catch (err) { return linkError(reply, err); }
  });
  app.get<{ Querystring: { repo?: string; number?: string } }>("/api/task-links", read.tasks, (req, reply) => {
    try { return taskLinks.forTarget(req.query.repo, req.query.number); } catch (err) { return linkError(reply, err); }
  });

  // C1 (API 2.44): the diff audit. Read-only facts about a mission's diff (base to latest checkpoint
  // commit), read from git objects through the same workspace authority the Harness uses. A flag is
  // information only: nothing here feeds verification, publication or the task state machine.
  const taskDiffs = new TaskDiffReader(db, new WorkspaceAuthority({
    repoAllowlist: config.repoAllowlist,
    worktreeRoot: join(config.dir, "worktrees"),
    ...(config.execution.agentUser ? { agentWorktreeRoot: config.execution.agentUser.worktreesRoot } : {}),
  }));
  const diffAudit = new DiffAuditService(db, taskDiffs, config.autopilot);
  app.get<{ Params: { id: string } }>("/api/tasks/:id/diff-audit", read.tasks, async (req, reply) => {
    try {
      const audit = await diffAudit.forTask(req.params.id);
      if (!audit) return reply.status(404).send({ error: "not found" });
      return audit;
    } catch (err) {
      if (err instanceof WorkspaceError) return reply.status(409).send({ error: "workspace_refused", check: err.check });
      throw err;
    }
  });

  // Reviews (API 2.48): another model reads a finished task's work at one commit. The POST creates and
  // starts an ordinary read-only task (commands.write: never the narrow or the remote credential); the
  // GET serves the reports and the plane's verdict. A verdict starts, merges and approves nothing.
  const reviews = new ReviewService({
    db, tasks, diffs: taskDiffs, now, log: app.log,
    assistants: () => registry.list().map((a) => ({ id: a.id, provider: a.provider, manifest: a.manifestParsed })),
    route: (taskId, assistantId) => orchestrator.routeTask(taskId, "intake", assistantId ? { override: assistantId } : {}),
    repoAllowed,
    settled: (taskId) => orchestrator.settled(taskId),
  });
  const wakeDependents = tasks.onTerminal;
  tasks.onTerminal = (taskId) => { wakeDependents?.(taskId); reviews.onTerminal(taskId); if (!bootHeld) { reviewLoops.onTerminal(); follows.onTerminal(taskId); } };
  app.addHook("onClose", async () => { await reviewLoops.close(); await reviews.idle(); await follows.idle(); });
  app.get<{ Params: { id: string } }>("/api/tasks/:id/reviews", read.tasks, (req, reply) => {
    const body = reviews.read(req.params.id);
    return body ? { ...body, loop: reviewLoops.read(req.params.id) } : reply.status(404).send({ error: "not found" });
  });
  /** A review or a fix whose task exists: start it. `reason` is typed; after a refusal the caller keeps or cancels the task. */
  const startRound = async (taskId: string, created: { assistantId: AssistantId; routingDecisionId: number }, ticket: TaskTicket | undefined) => {
    let composition: StartComposition | undefined;
    // The review isolation is a fixed profile, stricter than any composed one, so it stands in for a revision
    // under `composer.requireRevision`. The attempt row says so. A fix is ordinary work and is composed as such.
    if (reviews.isReview(taskId)) composer?.recordSkippedStart(taskId, "review_profile", created.routingDecisionId);
    else {
      const composed = await orchestrator.recompose(taskId, created.assistantId, "run-now", created.routingDecisionId);
      if (composed?.kind === "blocked") {
        return { status: 409, body: { error: `the fix cannot start without a composed profile (${composed.reason})`, reason: composed.reason } };
      }
      if (composed?.kind === "compose") composition = composed.composition;
    }
    return launch(taskId, created.assistantId, created.routingDecisionId, () => ({}), { ticket, recorded: false }, composition);
  };
  /** Nothing else would ever end it. */
  const dropUnstarted = (taskId: string) => { if (tasks.get(taskId)?.state === "CREATED") tasks.transition(taskId, "CANCELLED"); };
  const launchRound = async (key: "reviewTaskId" | "fixTaskId", taskId: string, created: { assistantId: AssistantId; routingDecisionId: number }, targetId: string, ticket: TaskTicket | undefined, reply: FastifyReply) => {
    const started = await startRound(taskId, created, ticket);
    if (started.status >= 400) {
      dropUnstarted(taskId);
      return reply.status(started.status).send({ ...started.body, [key]: taskId });
    }
    return reply.status(started.status === 202 ? 202 : 201).send({ ...started.body, taskId: targetId, [key]: taskId });
  };
  const roundRefused = (err: unknown, reply: FastifyReply) => {
    if (err instanceof AdmissionBlocked) return admissionRefused(reply);
    if (err instanceof ReviewError) return refuse(reply, err.status, err.reason, err.message, err.extra);
    if (err instanceof WorkspaceError) return reply.status(409).send({ error: "workspace_refused", reason: "workspace_refused", check: err.check });
    throw err;
  };
  app.post<{ Params: { id: string; reviewId: string }; Body: { assistantId?: unknown } | null }>("/api/tasks/:id/reviews/:reviewId/fix", write, async (req, reply) => {
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => k !== "assistantId")) return refuse(reply, 400, "invalid_input", "body must be { assistantId? }");
    if (held(req)) return admissionRefused(reply);
    try {
      const ticket = tickets.get(req);
      const created = reviews.createFix(req.params.id, req.params.reviewId, body, (work) => guarded(req, work), ticket);
      return await launchRound("fixTaskId", created.fixTaskId, created, req.params.id, ticket, reply);
    } catch (err) {
      return roundRefused(err, reply);
    }
  });
  app.post<{ Params: { id: string }; Body: { assistantId?: unknown; criteria?: unknown } | null }>("/api/tasks/:id/reviews", write, async (req, reply) => {
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => k !== "assistantId" && k !== "criteria")) {
      return refuse(reply, 400, "invalid_input", "body must be { assistantId?, criteria? }");
    }
    if (held(req)) return admissionRefused(reply);
    try {
      const ticket = tickets.get(req);
      const created = await reviews.create(req.params.id, body, (work) => guarded(req, work), ticket);
      return await launchRound("reviewTaskId", created.reviewTaskId, created, req.params.id, ticket, reply);
    } catch (err) {
      return roundRefused(err, reply);
    }
  });

  // The loop (API 2.52): one approval for several of the starts above. A loop never merges or approves anything.
  // The refusals that pass by themselves. Every other one stops the loop.
  const LOOP_WAITS_FOR: Readonly<Record<string, string>> = {
    admission_blocked: "the workspace is closed",
    unreachable: "Cockpit cannot be reached, so the fix has no composed profile yet",
    timeout: "Cockpit did not answer in time, so the fix has no composed profile yet",
  };
  const statusOf = (taskId: string) => {
    const row = tasks.get(taskId)!;
    return statuses.of({ id: taskId, state: row.state, pauseKind: row.pause_kind, stage: stages.of(taskId), wait: scheduler.condition(taskId), ...queueAheadOf(scheduler.resourceWaitStatus(taskId)) });
  };
  /** What the tries of a followed mission may still spend is read from the same records as every budget. */
  const accounting = composer?.accounting ?? new TaskAccounting({ db, config, registry, now });
  const launchStep = async (taskId: string, created: { assistantId: AssistantId; routingDecisionId: number }, ticket: TaskTicket | undefined): Promise<{ ok: true } | { ok: false; error: string; waitFor?: string }> => {
    const started = await startRound(taskId, created, ticket);
    if (started.status < 400) return { ok: true };
    const { error = `HTTP ${started.status}`, reason } = started.body as { error?: unknown; reason?: unknown };
    const waitFor = tasks.get(taskId)?.state === "CREATED" ? LOOP_WAITS_FOR[String(reason)] : undefined;
    if (waitFor !== undefined) return { ok: false, error: String(error), waitFor };
    dropUnstarted(taskId);
    return { ok: false, error: String(error) };
  };
  const reviewLoops = new ReviewLoops({
    db, tasks, reviews, admission, now, log: app.log, checksRun: config.execution.harnessModes.single,
    assistants: () => registry.list().map((a) => ({ id: a.id, manifest: a.manifestParsed })),
    launch: launchStep,
    reroute: (taskId, assistantId) => {
      const { explanation, routingDecisionId } = orchestrator.routeTask(taskId, "intake", { override: assistantId });
      return explanation.chosen ? { assistantId: explanation.chosen, routingDecisionId } : null;
    },
    status: statusOf,
  });
  scheduler.stopLoop = (taskId) => { reviewLoops.stop(taskId); };
  app.post<{ Params: { id: string }; Body: { maxRounds?: unknown; maxTokens?: unknown } | null }>("/api/tasks/:id/review-loop", write, async (req, reply) => {
    const body = req.body ?? {};
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => k !== "maxRounds" && k !== "maxTokens")) {
      return refuse(reply, 400, "invalid_input", "body must be { maxRounds?, maxTokens? }");
    }
    if (held(req)) return admissionRefused(reply);
    try {
      return reply.status(201).send(reviewLoops.create(req.params.id, body, tickets.get(req)));
    } catch (err) {
      return roundRefused(err, reply);
    }
  });
  app.post<{ Params: { id: string } }>("/api/tasks/:id/review-loop/stop", write, (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    return reviewLoops.stop(req.params.id) ?? refuse(reply, 409, "no_loop", "no review loop is running on this work");
  });

  // Following a mission until its pull request is merged (API 2.82). Off until a person turns it on, and nothing here merges.
  const followView = (req: FastifyRequest<{ Params: { id: string } }>): MissionFollowView | undefined => {
    const view = follows.read(req.params.id);
    return view && { ...view, canChange: !req.cred || capabilityGranted(req.cred.capabilities, "commands.write") };
  };
  app.get<{ Params: { id: string } }>("/api/tasks/:id/follow", read.tasks, (req, reply) =>
    followView(req) ?? reply.status(404).send({ error: "not found" }));
  app.post<{ Params: { id: string } }>("/api/tasks/:id/follow", write, async (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    try {
      follows.start(req.params.id, tickets.get(req));
      return followView(req);
    } catch (err) {
      if (err instanceof AdmissionBlocked) return admissionRefused(reply);
      if (err instanceof FollowRefused) return refuse(reply, 409, err.reason, err.message);
      throw err;
    }
  });
  app.post<{ Params: { id: string } }>("/api/tasks/:id/follow/stop", write, async (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    return await follows.stop(req.params.id) ? followView(req) : refuse(reply, 409, "not_followed", "this mission is not followed");
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/files/handoff.md", read.tasks, (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    const cp = checkpoints.latest(req.params.id);
    if (!cp) return reply.status(404).send({ error: "no checkpoint yet — take one first" });
    const from = cp.runId
      ? (db.prepare("SELECT assistant_id FROM runs WHERE id = ?").get(cp.runId) as
          | { assistant_id: string }
          | undefined)
      : undefined;
    reply.type("text/markdown; charset=utf-8");
    return renderHandoffMd(cp.envelope, {
      reason: "Prepared handoff package",
      fromAssistantId: from?.assistant_id,
      gitRef: cp.gitRef,
      diffStat: cp.diffStat,
      activitySummary: cp.activitySummary,
      personMessages: messagesToCarry(db, req.params.id),
    });
  });

  app.post<{ Params: { id: string }; Body: { assistants?: AssistantId[]; mode?: "compare" | "race" } }>(
    "/api/tasks/:id/parallel", write,
    async (req, reply) => {
      const { assistants, mode } = req.body ?? {};
      if (!Array.isArray(assistants) || assistants.length < 2) {
        return reply.status(400).send({ error: "Provide at least two assistants to run in parallel" });
      }
      try {
        if (admission && !admission.holds(tickets.get(req))) return admissionRefused(reply);
        return await orchestrator.startParallel(req.params.id, assistants, mode ?? "compare", tickets.get(req));
      } catch (err) {
        if (err instanceof AdmissionBlocked) return admissionRefused(reply);
        return reply.status(409).send({ error: message(err) });
      }
    },
  );

  app.get<{ Params: { id: string } }>("/api/tasks/:id/comparison", read.tasks, async (req, reply) => {
    try {
      return await orchestrator.comparison(req.params.id);
    } catch (err) {
      return reply.status(404).send({ error: message(err) });
    }
  });

  app.post<{ Params: { id: string }; Body: { winnerRunId?: string; reason?: string } }>(
    "/api/tasks/:id/comparison/resolve", write,
    async (req, reply) => {
      const { winnerRunId, reason } = req.body ?? {};
      if (!winnerRunId) return reply.status(400).send({ error: "winnerRunId is required" });
      try {
        return await orchestrator.resolveComparison(req.params.id, winnerRunId, reason);
      } catch (err) {
        return reply.status(409).send({ error: message(err) });
      }
    },
  );

  // API 2.81: the owner decides about a finished result whose checks did not pass. Nothing else can be taken or sent back here.
  const resultBody = (body: unknown, fields: readonly string[]): Record<string, unknown> & { runId: string } => {
    const b = body as Record<string, unknown> | null;
    if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => !fields.includes(k)) || typeof b.runId !== "string" || !b.runId) {
      throw new ResultDecisionError(400, "invalid_input", `body must be { ${fields.join(", ")} }`);
    }
    return b as Record<string, unknown> & { runId: string };
  };
  const decisionRefused = (err: unknown, reply: FastifyReply) => {
    if (err instanceof AdmissionBlocked) return admissionRefused(reply);
    if (err instanceof ResultDecisionError) return refuse(reply, err.status, err.reason, err.message);
    return refuse(reply, 409, "not_continued", message(err));
  };
  app.post<{ Params: { id: string }; Body: unknown }>("/api/tasks/:id/result/accept", write, (req, reply) => {
    const taskId = req.params.id;
    try {
      const { runId } = resultBody(req.body, ["runId"]);
      orchestrator.acceptResult(taskId, () => resultDecisions.record(taskId, resultDecisions.waiting(taskId, runId), "accepted", null));
      return { ok: true };
    } catch (err) {
      return decisionRefused(err, reply);
    }
  });
  app.post<{ Params: { id: string }; Body: unknown }>("/api/tasks/:id/result/fix", write, async (req, reply) => {
    const taskId = req.params.id;
    try {
      const { runId, note } = resultBody(req.body, ["runId", "note"]);
      const text = fixNote(note);
      resultDecisions.waiting(taskId, runId);
      if (held(req)) return admissionRefused(reply);
      if (!scheduler.enabled) return refuse(reply, 409, "scheduler_disabled", "a fix continues through the scheduler, which is disabled (scheduler.enabled is false)");
      // What the agent left uncommitted is committed here, so the next run and the diff both have it.
      const { id } = await checkpoints.create(taskId, runId, "handoff");
      const wake = await scheduler.continueWithFix(taskId, id, () => resultDecisions.record(taskId, resultDecisions.waiting(taskId, runId), "fix", text), tickets.get(req));
      return { ok: true, wake };
    } catch (err) {
      return decisionRefused(err, reply);
    }
  });

  app.get<{ Querystring: { kind?: string } }>("/api/scores", read.tasks, (req) => {
    // What the router is actually measuring, so a recommendation can be checked.
    return [...telemetry.scores(req.query.kind).values()];
  });

  app.get<{ Params: { id: string }; Querystring: { "since-seq"?: string } }>("/api/tasks/:id/events", read.events, (req, reply) => {
    const row = tasks.get(req.params.id);
    if (!row) return reply.status(404).send({ error: "not found" });
    // Sequence numbers are per run. A reconnect can cross a retry or handoff and get rows from both runs.
    const cursor = req.query["since-seq"];
    const parsed = cursor === undefined ? {} : typeof cursor === "string" ? safeJson(cursor) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
        || Object.values(parsed).some(seq => typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0)) {
      return reply.status(400).send({ error: "since-seq must be a JSON object mapping run IDs to nonnegative sequence numbers" });
    }
    const since = new Map(Object.entries(parsed) as [string, number][]);
    const live = db
      .prepare(
        `SELECT e.run_id, e.seq, e.ts, e.type, e.phase, e.summary, e.payload, r.assistant_id
         FROM events e JOIN runs r ON r.id = e.run_id
         ${since.size ? "LEFT JOIN json_each(?) cursor ON cursor.key = e.run_id" : ""}
         WHERE r.task_id = ? ${since.size ? "AND (cursor.value IS NULL OR e.seq > cursor.value)" : ""}
         ORDER BY e.ts, e.seq`,
      )
      .all(...(since.size ? [JSON.stringify(parsed)] : []), req.params.id)
      .map((raw) => {
        const e = raw as Record<string, unknown> & { payload: string | null };
        return { ...e, payload: e.payload ? (JSON.parse(e.payload) as unknown) : null };
      });
    const archived = retention.events(req.params.id).filter(e => {
      const seq = since.get(String(e.run_id));
      return seq === undefined || Number(e.seq) > seq;
    });
    return [...archived, ...live];
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/events/stream", read.stream, (req, reply) => {
    const row = tasks.get(req.params.id);
    if (!row) return reply.status(404).send({ error: "not found" });
    sseHeaders(reply, req.cred?.kind === "remote" && req.headers.origin === config.api.remote?.webOrigin ? req.headers.origin : undefined);
    send(reply, { kind: "state", state: { state: row.state, phase: row.activity_phase ?? undefined, wait: scheduler.condition(row.id), schedulerEnabled: scheduler.enabled, stage: stages.of(row.id) } });
    const unsubscribe = bus.subscribe(req.params.id, (payload) => send(reply, payload));
    req.raw.on("close", unsubscribe);
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/routing", read.routing, (req, reply) => {
    if (remoteAuthFor(req.raw)?.publicListener) return missions.routing(req.params.id) ?? reply.code(404).send({ error: "not found" });
    const row = tasks.get(req.params.id);
    if (!row) return reply.status(404).send({ error: "not found" });
    return routingHistory(db, req.params.id);
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/files/progress.md", read.tasks, (req, reply) => {
    const row = tasks.get(req.params.id);
    if (!row) return reply.status(404).send({ error: "not found" });
    const lastRun = db
      .prepare("SELECT assistant_id FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1")
      .get(req.params.id) as { assistant_id: string } | undefined;
    reply.type("text/markdown; charset=utf-8");
    return renderProgressMd(tasks.envelope(req.params.id), lastRun?.assistant_id);
  });

  // ---- Execution Harness durable reads (§11) — additive, read-only ----------
  // Every state distinction in §11 is renderable from these durable rows alone;
  // nothing is inferred from SSE. `sessionState` is primary (§5); the legacy
  // `state` vocabulary is still served during the dual-field window.

  app.get<{ Params: { id: string } }>("/api/tasks/:id/sessions", read.sessions, (req, reply) => {
    if (!tasks.get(req.params.id)) return reply.status(404).send({ error: "not found" });
    const rows = db
      .prepare(
        `SELECT r.id, r.execution_request_id, r.assistant_id, r.session_state, r.state, r.attempt,
                r.provider_start_acked, r.cancel_requested, r.settlement_owner, r.started_at, r.ended_at,
                er.parent_task_id, er.group_id, er.target_kind, er.workspace_id,
                er.repository_id, er.worktree_id
           FROM runs r JOIN execution_requests er ON er.id = r.execution_request_id
          WHERE r.task_id = ?
          ORDER BY r.started_at, r.id`,
      )
      .all(req.params.id) as Array<Record<string, unknown>>;
    return rows.map(sessionSummary);
  });

  // Correlated navigation (§11): sessions across a subtask GROUP or under a
  // PARENT task — the fan-out the single-task list above cannot express.
  app.get<{ Querystring: { groupId?: string; parentTaskId?: string } }>("/api/sessions", read.sessions, (req, reply) => {
    const { groupId, parentTaskId } = req.query;
    if (!groupId && !parentTaskId) {
      return reply.status(400).send({ error: "provide groupId or parentTaskId" });
    }
    const where = groupId ? "er.group_id = ?" : "er.parent_task_id = ?";
    const rows = db
      .prepare(
        `SELECT r.id, r.execution_request_id, r.assistant_id, r.session_state, r.state, r.attempt,
                r.provider_start_acked, r.cancel_requested, r.settlement_owner, r.started_at, r.ended_at,
                er.parent_task_id, er.group_id, er.target_kind, er.workspace_id,
                er.repository_id, er.worktree_id, r.task_id
           FROM runs r JOIN execution_requests er ON er.id = r.execution_request_id
          WHERE ${where}
          ORDER BY r.started_at, r.id`,
      )
      .all((groupId ?? parentTaskId) as string) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...sessionSummary(r), taskId: r.task_id }));
  });

  app.get<{ Params: { id: string } }>("/api/sessions/:id", read.sessions, (req, reply) => {
    const run = db
      .prepare(
        `SELECT id, task_id, execution_request_id, assistant_id, session_state, state, version,
                provider_session_ref, provider_start_acked, cancel_requested, settlement_owner,
                attempt, lease_token, lease_expires_at, started_at, ended_at
           FROM runs WHERE id = ?`,
      )
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!run || run.execution_request_id == null) return reply.status(404).send({ error: "not found" });

    const requestRow = db
      .prepare(
        `SELECT id, attempt, assistant_id, model, routing_decision_ref, request_fingerprint,
                fingerprint_algorithm, prompt_source, prompt_source_ref, origin_envelope_id,
                superseded, policy, verification, origin, parent_task_id, group_id,
                target_kind, workspace_id, repository_id, worktree_id, created_at
           FROM execution_requests WHERE id = ?`,
      )
      .get(run.execution_request_id) as Record<string, unknown> | undefined;

    const resultRow = db
      .prepare("SELECT result FROM execution_results WHERE session_id = ?")
      .get(req.params.id) as { result: string } | undefined;
    // A well-formed ExecutionResult is an object with a string `outcome` and an
    // `enforcement` object; anything else (corrupt row) degrades to null so a
    // client never dereferences `result.enforcement.tools` on garbage.
    const parsed = resultRow ? safeJson(resultRow.result) : null;
    const result =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).outcome === "string"
        ? (parsed as Record<string, unknown>)
        : null;

    const checkpoints = (
      db
        .prepare(
          "SELECT id, reason, git_ref, diff_stat, at FROM checkpoints WHERE session_id = ? ORDER BY at, id",
        )
        .all(req.params.id) as Array<Record<string, unknown>>
    ).map((c) => ({ id: c.id, reason: c.reason, gitRef: c.git_ref, diffStat: c.diff_stat, at: c.at }));

    const handoffEnvelopes = (
      db
        .prepare(
          `SELECT id, state, checkpoint_id, claimed_by_request_id, claimed_at, start_attempted_at,
                  from_assistant_id, reason, created_at, updated_at
             FROM handoff_envelopes WHERE source_session_id = ? ORDER BY created_at, id`,
        )
        .all(req.params.id) as Array<Record<string, unknown>>
    ).map((e) => ({
      id: e.id,
      state: e.state,
      checkpointId: e.checkpoint_id,
      claimedByRequestId: e.claimed_by_request_id,
      claimedAt: e.claimed_at,
      startAttemptedAt: e.start_attempted_at,
      fromAssistantId: e.from_assistant_id,
      reason: e.reason,
      createdAt: e.created_at,
      updatedAt: e.updated_at,
    }));

    const approvals = (
      db
        .prepare(
          `SELECT id, provider_request_id, state, decision, answered_by, answered_at, delivered_at,
                  delivery_note, settled_reason, answers, grant_key, remembered_at, revoked_at, created_at, updated_at
             FROM approvals LEFT JOIN approval_replies ON approval_id = id WHERE session_id = ? ORDER BY created_at, id`,
        )
        .all(req.params.id) as Array<Record<string, unknown>>
    ).map((a) => ({
      id: a.id,
      providerRequestId: a.provider_request_id,
      state: a.state,
      decision: a.decision,
      answeredBy: a.answered_by,
      answeredAt: a.answered_at,
      deliveredAt: a.delivered_at,
      deliveryNote: a.delivery_note,
      settledReason: a.settled_reason,
      answers: a.answers ? safeJson(a.answers as string) : null,
      rememberable: grantKind(a.grant_key as string | null),
      remembered: a.remembered_at !== null && a.revoked_at === null && run.ended_at === null,
      createdAt: a.created_at,
      updatedAt: a.updated_at,
    }));

    // Typed audit events for the drill-down: guard decisions, verification
    // results, checkpoint markers, recovery decisions (orphan vs resume, §9).
    // Absence means "stage did not happen".
    const audit = (
      db
        .prepare(
          `SELECT seq, ts, type, phase, summary, payload FROM events
             WHERE run_id = ?
               AND type IN ('guard.decision', 'verification.result', 'checkpoint.created', 'recovery.decision')
             ORDER BY seq`,
        )
        .all(req.params.id) as Array<Record<string, unknown> & { payload: string | null }>
    ).map((e) => ({
      seq: e.seq,
      ts: e.ts,
      type: e.type,
      phase: e.phase,
      summary: e.summary,
      payload: e.payload ? safeJson(e.payload) : null,
    }));

    return {
      sessionId: run.id,
      taskId: run.task_id,
      executionRequestId: run.execution_request_id,
      assistantId: run.assistant_id,
      attempt: run.attempt,
      sessionState: run.session_state, // primary (§5)
      state: run.state, // legacy vocabulary, still served (dual-field window)
      version: run.version,
      providerSessionRef: run.provider_session_ref,
      providerStartAcked: run.provider_start_acked === 1,
      cancelRequested: run.cancel_requested === 1,
      settlementOwner: run.settlement_owner,
      lease: run.lease_token ? { expiresAt: run.lease_expires_at } : null,
      startedAt: run.started_at,
      endedAt: run.ended_at,
      // K7: what we asked for vs what the provider said it served. A null
      // `resolvedModelId` is an honest unknown, never back-filled from the request.
      modelIdentity: {
        requestedSelector: run.model_requested ?? null,
        resolvedModelId: run.model_resolved ?? null,
        resolvedSource: run.model_resolved_source ?? "unknown",
      },
      // Opaque observability join keys (§2) — carried for navigation, never read by logic.
      correlation: requestRow
        ? { parentTaskId: requestRow.parent_task_id ?? null, groupId: requestRow.group_id ?? null }
        : null,
      request: requestRow
        ? {
            id: requestRow.id,
            attempt: requestRow.attempt,
            assistantId: requestRow.assistant_id,
            model: requestRow.model ? safeJson(requestRow.model as string) : null,
            routingDecisionRef: requestRow.routing_decision_ref,
            requestFingerprint: requestRow.request_fingerprint,
            fingerprintAlgorithm: requestRow.fingerprint_algorithm,
            promptSource: requestRow.prompt_source,
            promptSourceRef: requestRow.prompt_source_ref,
            originEnvelopeId: requestRow.origin_envelope_id,
            superseded: requestRow.superseded === 1,
            policy: safeJson(requestRow.policy as string),
            verification: safeJson(requestRow.verification as string),
            origin: safeJson(requestRow.origin as string),
            target: targetOf(requestRow),
            createdAt: requestRow.created_at,
          }
        : null,
      // verification + enforcement live inside `result` — not duplicated here.
      result,
      checkpoints,
      handoffEnvelopes,
      approvals,
      audit,
    };
  });

  app.get<{ Params: { id: string } }>("/api/sessions/:id/verification", read.verification, (req, reply) => {
    if (remoteAuthFor(req.raw)?.publicListener) return missions.verification(req.params.id) ?? reply.code(404).send({ error: "not found" });
    const run = db.prepare(
      "SELECT id, execution_request_id FROM runs WHERE id = ?",
    ).get(req.params.id) as { id: string; execution_request_id: string | null } | undefined;
    // Legacy orchestrator rows have no accepted ExecutionRequest and therefore
    // are not Harness sessions, even if their ids happen to be known.
    if (!run || run.execution_request_id === null) return reply.status(404).send({ error: "not found" });

    const revisions = (db.prepare(
      `SELECT id, session_id, execution_request_id, revision, supersedes_revision_id,
              plan_fingerprint, plan, reason, created_at
         FROM verification_plan_revisions
        WHERE session_id = ? ORDER BY revision, id`,
    ).all(req.params.id) as Array<Record<string, unknown> & { plan: string }>).map((revision) => ({
      id: revision.id,
      sessionId: revision.session_id,
      executionRequestId: revision.execution_request_id,
      revision: revision.revision,
      supersedesRevisionId: revision.supersedes_revision_id,
      planFingerprint: revision.plan_fingerprint,
      plan: safeLifecycleJson(revision.plan),
      reason: revision.reason,
      createdAt: revision.created_at,
    }));
    const runs = (db.prepare(
      `SELECT vr.id, vr.session_id, vr.execution_request_id, vr.plan_revision_id, vr.state,
              vr.claimed_at, vr.evaluation, vr.artifacts, vr.interruption_reason,
              vr.created_at, vr.updated_at
         FROM verification_runs vr
         JOIN verification_plan_revisions p ON p.id = vr.plan_revision_id
        WHERE vr.session_id = ? ORDER BY p.revision, vr.created_at, vr.id`,
    ).all(req.params.id) as Array<Record<string, unknown> & { evaluation: string | null; artifacts: string | null }>).map((verificationRun) => ({
      id: verificationRun.id,
      sessionId: verificationRun.session_id,
      executionRequestId: verificationRun.execution_request_id,
      planRevisionId: verificationRun.plan_revision_id,
      state: verificationRun.state,
      claimedAt: verificationRun.claimed_at,
      evaluation: verificationRun.evaluation === null ? null : safeLifecycleJson(verificationRun.evaluation),
      artifacts: verificationRun.artifacts === null ? [] : safeLifecycleJsonArray(verificationRun.artifacts),
      interruptionReason: safeLifecycleText(verificationRun.interruption_reason),
      createdAt: verificationRun.created_at,
      updatedAt: verificationRun.updated_at,
    }));
    return { sessionId: req.params.id, revisions, runs };
  });

  // Lease sweeper (execution-harness §9): a periodic tick hands any session whose
  // fencing lease has expired to recovery. ponytail: fixed 60s = the lease TTL;
  // make it config if a deployment ever needs a different cadence.
  // The entry holds boot (`holdBoot`) until it has reconciled everything: a sweep that ran meanwhile would recover sessions boot started.
  let bootHeld = false;
  const leaseSweep = setInterval(() => {
    if (bootHeld) return;
    void harnessRecovery.sweepExpiredLeases().catch((err) => app.log.error(err, "lease sweep failed"));
  }, 60_000);
  leaseSweep.unref();
  // P0-5: publications reconcile on the same cadence (uncertain creates, interrupted publishes,
  // late duplicates). A no-op while no GitHub client is configured.
  const publicationSweep = setInterval(() => {
    if (bootHeld) return;
    void publications.sweep().catch((err) => app.log.error(err, "publication sweep failed"));
    void follows.sweep().catch((err) => app.log.error(err, "following missions failed"));
  }, 60_000);
  publicationSweep.unref();
  if (!deps.maintenance) heartbeat?.start();
  if (!deps.maintenance) waitingPulls?.start();
  app.addHook("onClose", async () => { clearInterval(leaseSweep); clearInterval(publicationSweep); heartbeat?.stop(); waitingPulls?.stop(); dispatcher.stop(); scheduler.stop(); await dispatcher.idle(); });
  // ---- Durable session-addressed conversational input (default OFF) ----
  //
  // The whole capability is behind `sessionInput.enabled`. While it is false
  // NOTHING below is registered: the routes 404 exactly as they did before this
  // slice, no ledger row is ever written, and the Shell composer keeps saying
  // truthfully that session-addressed delivery is unavailable.
  let sessionInputs: SessionInputService | undefined;
  let sessionInputRedelivery: (() => Promise<unknown>) | undefined;
  if (config.sessionInput.enabled) {
    // `AgentAdapter.send` is still NOT reused as the delivery seam: it has no
    // idempotency, receipt or acknowledgement contract, and a typed method is
    // not acceptance evidence. Which providers can deliver, and how, is each
    // runtime descriptor's `sessionInput` binding (Claude Code, Codex, the
    // fake); every OTHER provider declares no session-input capability at all.
    const resolve: SessionInputAdapterResolver = deps.sessionInputAdapters ?? sessionInputResolver(
      (assistantId) => (db.prepare("SELECT provider FROM assistants WHERE id = ?").get(assistantId) as { provider: string } | undefined)?.provider,
      (assistantId) => registry.adapter(assistantId),
    );
    sessionInputs = new SessionInputService(db, { workspace: config.workspace, adapters: resolve, now, ...(admission ? { admission } : {}) });
    // A previous incarnation's in-flight attempts are unknown outcomes, not
    // deliveries and not failures. Fence them before serving anything.
    sessionInputs.reconcileOpenAttempts();
    const inputs = sessionInputs;

    app.post<{
      Params: { sessionId: string };
      Body: { clientMessageId?: string; text?: string; kind?: string; expiresAt?: string };
    }>("/api/sessions/:sessionId/inputs", write, async (req, reply) => {
      const body = req.body ?? {};
      const actor = `${req.cred?.kind ?? "unknown"}:${req.cred?.kid ?? "unknown"}`;
      let messageId: string;
      try {
        const { row } = inputs.submit({
          sessionId: req.params.sessionId,
          clientMessageId: String(body.clientMessageId ?? ""),
          text: String(body.text ?? ""),
          kind: body.kind,
          expiresAt: body.expiresAt,
          actor,
        }, tickets.get(req));
        messageId = row.id;
      } catch (err) {
        if (err instanceof AdmissionBlocked) return admissionRefused(reply);
        if (err instanceof SessionInputUnknownSessionError) return reply.status(404).send({ error: "not found" });
        if (err instanceof SessionInputConflictError) return reply.status(409).send({ error: message(err) });
        if (err instanceof SessionInputInvalidError) return reply.status(400).send({ error: message(err) });
        throw err;
      }
      // The record is already durable; a dispatch fault must never turn a
      // persisted input into a failed request.
      try {
        await inputs.dispatch(messageId, tickets.get(req));
      } catch (err) {
        app.log.error(err);
      }
      const row = inputs.get(messageId)!;
      // 202 means persisted — never "the provider has it". A message refused on
      // arrival is reported as such rather than dressed up as accepted work.
      return reply.status(row.state === "rejected" || row.state === "expired" ? 422 : 202).send(inputView(row, inputs));
    });

    app.get<{ Params: { sessionId: string }; Querystring: { after?: string; limit?: string } }>(
      "/api/sessions/:sessionId/inputs", read.sessions,
      (req, reply) => {
        if (!inputs.session(req.params.sessionId)) return reply.status(404).send({ error: "not found" });
        const limit = req.query.limit ? Number(req.query.limit) : undefined;
        const rows = inputs.list(req.params.sessionId, { after: req.query.after, limit });
        return { inputs: rows.map((row) => inputView(row, inputs)), nextCursor: rows.at(-1)?.id ?? null };
      },
    );

    // Probe the adapter for this exact session, rather than inferring liveness from configuration.
    app.get<{ Params: { sessionId: string } }>(
      "/api/sessions/:sessionId/input-capability", read.sessions,
      async (req, reply) => {
        if (!inputs.session(req.params.sessionId)) return reply.status(404).send({ error: "not found" });
        return inputs.capability(req.params.sessionId);
      },
    );

    // Explicit session authorization for Codex. Workspace enablement alone grants nothing.
    app.post<{ Params: { sessionId: string }; Body: { enabled?: boolean } }>(
      "/api/sessions/:sessionId/input-enablement", write,
      async (req, reply) => {
        const session = inputs.session(req.params.sessionId);
        if (!session) return reply.status(404).send({ error: "not found" });
        if (typeof req.body?.enabled !== "boolean") return reply.status(400).send({ error: "enabled must be a boolean" });
        const owner = registry.adapter(session.assistantId);
        const adapter = owner instanceof CodexAdapter ? owner.sessionInput : undefined;
        if (!adapter) return reply.status(409).send({ reason: "adapter_input_unsupported" });
        if (!req.body.enabled) adapter.disable(session.sessionId);
        else {
          if (admission && !admission.holds(tickets.get(req))) return admissionRefused(reply); // turning it off is always allowed
          if (session.sessionState !== "RUNNING" || session.approvalPending) return reply.status(409).send({ reason: "session_not_running" });
          const probe = await adapter.enable({
            sessionId: session.sessionId, assistantId: session.assistantId,
            providerSessionRef: session.providerSessionRef ?? undefined,
          });
          if (!probe.available) return reply.status(409).send(probe);
        }
        return inputs.capability(session.sessionId);
      },
    );

    // The operator read: every message this plane cannot account for, across
    // sessions. Registered BEFORE `/api/inputs/:id` and static, so `unresolved`
    // is never mistaken for a message id. It exposes no new fact — the same
    // rows the per-session listing already serves — it just makes them findable
    // without knowing which session to look in.
    app.get<{ Querystring: { limit?: string } }>("/api/inputs/unresolved", read.sessions, (req) => {
      const limit = req.query.limit ? Number(req.query.limit) : undefined;
      const rows = inputs.unresolved(Number.isFinite(limit) ? limit : undefined);
      return { inputs: rows.map((row) => inputView(row, inputs)) };
    });

    // Resolves a lost response: the client knows its own message id from the
    // 202 it never received only via this read plus its client key listing.
    app.get<{ Params: { id: string } }>("/api/inputs/:id", read.sessions, (req, reply) => {
      const row = inputs.get(req.params.id);
      if (!row) return reply.status(404).send({ error: "not found" });
      return inputView(row, inputs);
    });

    // ---- Explicit commands over a message id ----
    //
    // Addressed by MESSAGE id, not session id, and authorized exactly like the
    // send path: a record outside this workspace is invisible, so it answers
    // 404 rather than revealing that it exists. A command the record's own
    // state forbids answers 409 with a machine-readable reason — never a
    // silent no-op, because "nothing happened" and "we refused" are different
    // facts to an operator deciding what to do next.
    const command = (
      run: (id: string, actor: string, expectedVersion: number | undefined, ticket: TaskTicket | undefined) => Promise<SessionInputRow | undefined>,
    ) =>
      async (
        req: FastifyRequest<{ Params: { id: string }; Body?: { expectedVersion?: number } }>,
        reply: FastifyReply,
      ) => {
        const actor = `${req.cred?.kind ?? "unknown"}:${req.cred?.kid ?? "unknown"}`;
        try {
          const row = await run(req.params.id, actor, req.body?.expectedVersion, tickets.get(req));
          if (!row) return reply.status(404).send({ error: "not found" });
          return reply.status(200).send(inputView(row, inputs));
        } catch (err) {
          if (err instanceof AdmissionBlocked) return admissionRefused(reply);
          if (err instanceof SessionInputCommandRejectedError) {
            return reply.status(409).send({ error: message(err), reason: err.reason });
          }
          throw err;
        }
      };

    app.post<{ Params: { id: string }; Body?: { expectedVersion?: number } }>(
      "/api/inputs/:id/retry", write,
      command((id, actor, expectedVersion, ticket) => inputs.retry(id, actor, expectedVersion, ticket)),
    );

    app.post<{ Params: { id: string }; Body?: { expectedVersion?: number } }>(
      "/api/inputs/:id/cancel", write,
      command(async (id, actor, expectedVersion) => inputs.cancel(id, actor, expectedVersion)),
    );

    // ---- Scheduler-owned redelivery ----
    //
    // The kernel already announces every task-state change on the task bus;
    // that is the signal, and this subscribes to it rather than inventing a
    // second one or polling. A message queued behind a quota pause or a
    // pending approval therefore resumes on its own when the condition clears,
    // with no client action.
    //
    // Work is chained rather than started inline for two reasons: a publish can
    // happen inside a SQLite transaction, and serializing the pump means two
    // announcements can never dispatch the same message twice.
    let pump: Promise<unknown> = Promise.resolve();
    sessionInputRedelivery = () => pump;
    const unwatch = bus.subscribeAll((taskId, payload) => {
      if (payload.kind !== "state") return;
      const ticket = admission?.capture(); // the event's, read before the queue it waits in
      pump = pump.then(() =>
        inputs.redeliverForTask(taskId, ticket).catch((err) => {
          app.log.error(err, "session-input redelivery failed");
        }),
      );
    });
    app.addHook("onClose", async () => unwatch());
  }

  deps.registerExtraRoutes?.(app);
  app.setErrorHandler((error, _req, reply) => {
    const statusCode = error && typeof error === "object" && "statusCode" in error &&
      typeof error.statusCode === "number" ? error.statusCode : 500;
    return reply.status(statusCode).send({ error: message(error) });
  });

  const staticRoot = join(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  if (existsSync(staticRoot)) {
    void app.register(fastifyStatic, { root: staticRoot, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (isApiRequest(req)) return reply.code(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  }

  const holdBoot = (): void => { bootHeld = true; scheduler.holdBoot(); };
  const releaseBoot = (): void => { bootHeld = false; };
  return { holdBoot, releaseBoot, ...(admission ? { admission } : {}), app, registry, orchestrator, tasks, bus, checkpoints, cooldowns, telemetry, scheduler, autopilot, publications, ...(acceptance ? { acceptance } : {}), dispatcher, ...(heartbeat ? { heartbeat } : {}), restore, quotaProbes: probes, modelCatalog, registryFederation, appApprovals, memoryFederation, sessionInputs, sessionInputRedelivery, runEstimates, reviews, reviewLoops, follows };
}

function sseHeaders(reply: FastifyReply, corsOrigin?: string): void {
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...(corsOrigin ? { "access-control-allow-origin": corsOrigin, "access-control-allow-credentials": "true", vary: "Origin" } : {}),
  });
  reply.raw.write(":ok\n\n");
}

function send(reply: FastifyReply, payload: unknown): void {
  reply.raw.write(`data: ${JSON.stringify(redactValue(payload))}\n\n`);
}

function message(err: unknown): string {
  return redactValue(err instanceof Error ? err.message : String(err));
}

/** Parse a durable JSON column; a corrupt one yields null rather than a 500. */
function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function safeLifecycleJson(value: string): unknown {
  return scrubLifecycleValue(redactValue(safeJson(value)));
}

function safeLifecycleJsonArray(value: string): unknown[] {
  const parsed = safeLifecycleJson(value);
  return Array.isArray(parsed) ? parsed : [];
}

/** Redact scalar lifecycle fields too; old rows may predate store sanitization. */
function safeLifecycleText(value: unknown): string | null {
  return typeof value === "string" ? redactValue(value).slice(0, 2_000) : null;
}

function scrubLifecycleValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubLifecycleValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !/(claim.?token|transcript|secret)/i.test(key))
    .map(([key, nested]) => [key, scrubLifecycleValue(nested)]));
}

/** One row of the session-list endpoints. */
function sessionSummary(r: Record<string, unknown>): Record<string, unknown> {
  return {
    sessionId: r.id,
    executionRequestId: r.execution_request_id,
    assistantId: r.assistant_id,
    sessionState: r.session_state,
    state: r.state,
    attempt: r.attempt,
    providerStartAcked: r.provider_start_acked === 1,
    cancelRequested: r.cancel_requested === 1,
    settlementOwner: r.settlement_owner,
    correlation: { parentTaskId: r.parent_task_id ?? null, groupId: r.group_id ?? null },
    // Lists expose navigation identity directly; detail keeps it with request provenance.
    target: targetOf(r),
    startedAt: r.started_at,
    endedAt: r.ended_at,
  };
}

/**
 * The canonical wire view of one durable input: the message, every attempt and
 * every normalized trace event. `deliveryUnknown` is surfaced explicitly — a
 * client must never render an unknown outcome as "sent".
 */
function inputView(row: SessionInputRow, service: SessionInputService): Record<string, unknown> {
  return {
    id: row.id,
    sessionId: row.sessionId,
    taskId: row.taskId,
    clientMessageId: row.clientMessageId,
    kind: row.kind,
    text: row.text,
    state: row.state,
    reason: row.reason,
    deliveryUnknown: row.deliveryUnknown,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
    providerReceipt: row.providerReceipt,
    generation: row.generation,
    retryOf: row.retryOf,
    attempts: service.attempts(row.id),
    events: service.events(row.id),
  };
}

function targetOf(row: Record<string, unknown>): Record<string, unknown> | null {
  if (row.target_kind === "repository") {
    return { kind: "repository", workspaceId: row.workspace_id, repositoryId: row.repository_id };
  }
  if (row.target_kind === "worktree") {
    return {
      kind: "worktree",
      workspaceId: row.workspace_id,
      repositoryId: row.repository_id,
      worktreeId: row.worktree_id,
    };
  }
  return null;
}
