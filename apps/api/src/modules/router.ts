import { estimateRoutingCosts } from "./route-cost.js";
import { withJudgedSize } from "./task-size-judge.js";
import { stricterApproval } from "./harness/control-plane-bridge.js";
import { catalogDenials, freshAccountCatalog, unavailableModel } from "./account-catalog.js";
import { accountKey, DEFAULT_ACCOUNTS } from "./accounts.js";
import { QuotaProjection } from './quota.js';
import type { ApprovalMode, ResolvedConfig } from '../config.js';
import type { TaskReader } from './tasks.js';
import type { Registry } from './registry.js';
import type { CooldownStore } from './cooldown.js';
import type { AssistantId, CapabilityManifest, ModelRecommendation, IntentRisk, ClearChoice, ClearHold, RoutingCostEstimate, RoutingExplanation, RoutingProfile, TaskClearShadow, TaskEffortLevel, TaskHistory, TaskIntent, TaskSizeDecision } from "@agent-plane/core";
import type { ModelCatalogService } from "./model-catalog.js";
import { codexCallableTools, reviewedAgentForAsset, CLEAR_TASK_ROWS, classifyIntentRisk, classifyTask, decideTaskSize, effortLevelFor, pickModel, runtimeKindFor, shadowTaskClear, sizeOf, shadowModelSuggestion, type ModelReadout } from "@agent-plane/core";
import { recommendModel } from "./model-selection.js";
import type { Db } from "../db/index.js";
import { TelemetryService, taskKindOf, type AssistantScore } from "./telemetry.js";
import { continuationProvenance } from "./context-continuation.js";
import { clearMoveUp, clearSetupHold, clearTrial } from "./clear-trial.js";
import { openFix } from "./result-decisions.js";
import { ConversationService, earlierOf } from "./conversations.js";
import { conformanceBlock } from "./runtime-lifecycle.js";
import { projectChecksOf } from "./project-verification.js";
import { checkFix, fixBaseCommit, repairSource, reviewFilterFailures, reviewRules, reviewedIntent } from "./review-rules.js";

/** The same floor applies before rendering and when rendering is unavailable. */
export function approvalFloor(config: ResolvedConfig, intent: TaskIntent, kind: ReturnType<typeof taskKindOf>, baseline: ApprovalMode,
  source?: ReturnType<typeof repairSource>) {
  if (source) baseline = stricterApproval(baseline, source.permission);
  if (!config.composer.enabled) return baseline;
  const { risk } = classifyIntentRisk(source?.goal ?? intent.goal, intent.constraints, source?.task_kind ?? kind);
  return stricterApproval(baseline, config.composer.policy.riskPermission[risk] ?? baseline);
}

export function needsProfile(config: ResolvedConfig, intent: TaskIntent, assistantId?: string): boolean {
  return !!intent.requirements?.appId || (!!assistantId && config.assistants[assistantId]?.options?.profiledCodex === true);
}

/** Share selector ownership between ranking and launches that bypass ranking (compare and race).
 * A private alias absent from all manifests and catalogs remains subject to the target catalog. */
export function selectorOffers(config: ResolvedConfig, assistants: ReturnType<Registry["list"]>, lane: "agent" | "plane", now: Date, selector?: string) {
  const catalogs = new Map(assistants.map(a => [a.id, freshAccountCatalog(config, a.id, lane, now)]));
  const owners = new Set<string>();
  if (selector) for (const a of assistants) {
    if (a.manifestParsed?.core.models.some(model => model.id === selector) || catalogs.get(a.id)?.models.includes(selector)) owners.add(a.id);
  }
  return { catalogs, owners };
}

export function sizePolicy(config: ResolvedConfig) {
  return {
    appliedJudge: config.decisions?.sites["task-classifier"].mode === "applied",
    sizeEnabled: config.models.smallTaskRule !== false,
    applyEffort: config.models.selection.applyEffort === true,
  };
}

export function hasCodexRelay(manifest: CapabilityManifest | null | undefined): boolean {
  const h = manifest?.harness;
  return manifest?.provider === "openai" && h?.provisioningContractVersion === "codex-profile-v1" &&
    h.provisioning === "full" && h.approvalRelay === true;
}

/**
 * What the workspace policy refuses an assistant for: an approval mode its runtime cannot enforce, and a
 * partial profile. Shared by `routeInputs` and the plan forecast (operator-preview-models.ts), so the
 * forecast cannot name an assistant that routing refuses for either reason.
 */
export function runtimePolicyFailures(
  config: ResolvedConfig,
  a: Pick<ReturnType<Registry["list"]>[number], "id" | "provider" | "manifestParsed">,
  { approval, enforced, review }: { approval: ApprovalMode; /** The approval mode is checked at routing. */ enforced: boolean; review: boolean },
): string[] {
  const failures: string[] = [];
  if (enforced && approval !== "auto-approve" &&
    !runtimeKindFor(a.provider)?.approvalModes.includes(approval) &&
    !(approval === "prompt-on-escalation" && a.provider === "openai" &&
      config.assistants[a.id]?.options?.profiledCodex === true && hasCodexRelay(a.manifestParsed))) {
    failures.push(`runtime cannot enforce ${approval} approval mode`);
  }
  // A review binds no composed profile: `reviewFilterFailures` asks for the review isolation instead.
  if (!review && config.composer.enabled && a.manifestParsed?.harness?.provisioning === "partial" &&
    !config.composer.policy.permitPartial && !config.composer.policy.permitAmbient) {
    failures.push("profile is partial and partial is not permitted");
  }
  return failures;
}

export interface RouteCandidate {
  id: AssistantId;
  /** Config `enabled` (and not the excluded handoff source). */
  enabled: boolean;
  /**
   * The operator disable overlay (migration 051). It only removes: a candidate it marks fails a
   * hard filter whatever `enabled` says, and its absence never adds one back.
   */
  operatorDisabled?: boolean;
  /**
   * The conformance hard filter's text (runtime-lifecycle.ts `conformanceBlock`): set only for an
   * instance that requires version-bound conformance evidence and lacks a passing row.
   */
  conformanceBlocked?: string;
  manifest: CapabilityManifest | null;
  accountModel?: string;
  modelFailures?: Map<string, string>;
  policyFailures?: string[];
  cost?: RoutingCostEstimate;
}

export interface RouteRequest {
  taskId: string;
  profile: RoutingProfile;
  needsRepo: boolean;
  /**
   * The task runs as the agent Unix user (autopilot, `tasks.run_as = 'agent'`). Only an adapter that
   * declares `harness.agentUser` can be launched that way, so any other candidate fails a hard filter:
   * routing it there only parks the task on `isolation_unavailable` (G15 attempts 9 and 10).
   */
  needsAgentUser?: boolean;
  repoPathAllowed: boolean;
  /** Assistants excluded by cooldown (failed/limited recently), with reason. */
  cooldowns: Map<string, string>;
  userOverride?: AssistantId;
  preferLowerCost?: boolean;
  /**
   * K11 continuation preference: keep the work on the assistant that built the
   * checkpoint when it is still eligible. A PREFERENCE, never a bypass — it is
   * applied only among candidates that already passed every hard filter (auth,
   * capabilities, workspace allowlist, cooldown, quota), and a user override
   * still wins. A healthy context yield adds no cooldown penalty of its own, so
   * the previous assistant is normally still eligible.
   */
  preferSame?: AssistantId;
  projections?: Map<string, ReturnType<QuotaProjection['for']>>;
  /**
   * Rolling telemetry from the user's own runs. Absent until enough runs
   * exist — profiles must degrade to their rule behaviour and say so, never
   * pretend to a measurement they do not have.
   */
  scores?: Map<string, AssistantScore>;
}

/**
 * Phase 1 router: hard filters + deterministic profile rules, with a
 * persisted first-class explanation object (review §3.3). Telemetry-fed
 * scoring replaces the rule step in Phase 5 behind this same interface.
 */
export function route(req: RouteRequest, candidates: RouteCandidate[]): RoutingExplanation {
  const evaluated = candidates.map((c) => {
    const failures = [...(c.policyFailures ?? [])];
    if (!c.enabled) failures.push("disabled in workspace config");
    if (c.operatorDisabled) failures.push("disabled by operator");
    if (!c.manifest) failures.push("no capability manifest (sync has not run)");
    if (c.manifest) {
      if (c.manifest.core.auth.state !== "ok") failures.push(`auth ${c.manifest.core.auth.state}`);
      if (req.needsRepo && !c.manifest.core.execution.filesystem) failures.push("no filesystem capability");
      if (req.needsRepo && !c.manifest.core.execution.shell) failures.push("no shell capability");
      if (req.needsAgentUser && c.manifest.harness?.agentUser !== true) failures.push("cannot launch as the agent user");
    }
    if (c.conformanceBlocked) failures.push(c.conformanceBlocked);
    if (req.needsRepo && !req.repoPathAllowed) failures.push("repository path not in workspace allowlist");
    const cooldown = req.cooldowns.get(c.id);
    if (cooldown) failures.push(`cooldown: ${cooldown}`);
    const projection = req.projections?.get(c.id);
    if (projection?.blockers.length) failures.push(`quota blocked: ${[...new Set(projection.blockers.map(b => `${b.kind} until ${b.retryAt} (${b.reason})`))].join('; ')}`);
    const quota = projection ? projection.quota : latestQuota(c.manifest);
    if (quota && quota.usedPercent >= 100) failures.push("quota exhausted");
    return { assistantId: c.id, passedFilters: failures.length === 0, filterFailures: failures, quota,
      ...(c.modelFailures?.size ? { excludedModels: Object.fromEntries(c.modelFailures) } : {}),
      ...(c.cost ? { cost: c.cost } : {}) };
  });

  const eligible = evaluated.filter((e) => e.passedFilters);

  if (req.userOverride) {
    const target = evaluated.find((e) => e.assistantId === req.userOverride);
    return {
      candidates: evaluated,
      ruleFired: "user-override",
      chosen: target?.passedFilters ? req.userOverride : undefined,
      userOverride: req.userOverride,
      tieBreaker: target?.passedFilters ? undefined : "override target failed hard filters",
    };
  }

  if (eligible.length === 0) {
    return { candidates: evaluated, ruleFired: "no-eligible-candidate" };
  }

  const priced = eligible.filter(candidate => candidate.cost?.estimate !== undefined);
  if (req.preferLowerCost && priced.length) {
    const minimum = Math.min(...priced.map(candidate => candidate.cost!.estimate!.typicalUsd));
    const cheapest = priced.filter(candidate => candidate.cost!.estimate!.typicalUsd === minimum);
    const result = chooseByProfile(req, cheapest, evaluated);
    return { ...result, ruleFired: `lowest estimated USD per task ($${minimum}); ${result.ruleFired}` };
  }
  return chooseByProfile(req, eligible, evaluated);
}

function chooseByProfile(req: RouteRequest, eligible: RoutingExplanation["candidates"], evaluated: RoutingExplanation["candidates"]): RoutingExplanation {
  if (req.preferSame && eligible.some((e) => e.assistantId === req.preferSame)) {
    return {
      candidates: evaluated,
      ruleFired: `prefer-same: continuing on ${req.preferSame}, which still passes every filter`,
      chosen: req.preferSame,
    };
  }

  switch (req.profile) {
    case "preserve-quota": {
      // Most headroom first; unknown quota (reportsLimits: false) sorts as 50%.
      const sorted = [...eligible].sort((a, b) => (a.quota?.usedPercent ?? 50) - (b.quota?.usedPercent ?? 50));
      return {
        candidates: evaluated,
        ruleFired: "preserve-quota: most headroom",
        chosen: sorted[0]!.assistantId,
        tieBreaker: sorted.length > 1 ? `over ${sorted[1]!.assistantId}` : undefined,
      };
    }
    case "fastest": {
      // Real measurement now that Phase 5 records it — but only where it exists.
      const timed = eligible
        .map((e) => ({ e, ms: req.scores?.get(e.assistantId)?.medianDurationMs }))
        .filter((x): x is { e: typeof eligible[number]; ms: number } => x.ms !== undefined);
      if (timed.length === 0) {
        return {
          candidates: evaluated,
          ruleFired: "fastest: no latency telemetry yet, first eligible by stable order",
          chosen: eligible[0]!.assistantId,
        };
      }
      timed.sort((a, b) => a.ms - b.ms);
      return {
        candidates: evaluated,
        ruleFired: `fastest: lowest median run time (${formatMs(timed[0]!.ms)} over ${req.scores?.get(timed[0]!.e.assistantId)?.runs ?? 0} runs)`,
        chosen: timed[0]!.e.assistantId,
        tieBreaker: timed.length > 1 ? `over ${timed[1]!.e.assistantId}` : undefined,
      };
    }
    case "best-quality": {
      // Quality proxy from the user's real workload: did runs finish, did the
      // tests they ran pass, and did work have to be handed off elsewhere.
      const ranked = eligible
        .map((e) => ({ e, score: qualityScore(req.scores?.get(e.assistantId)) }))
        .filter((x): x is { e: typeof eligible[number]; score: number } => x.score !== undefined);
      if (ranked.length === 0) {
        return {
          candidates: evaluated,
          ruleFired: "best-quality: no telemetry yet, first eligible by stable order",
          chosen: eligible[0]!.assistantId,
        };
      }
      ranked.sort((a, b) => b.score - a.score);
      return {
        candidates: evaluated,
        ruleFired: `best-quality: highest measured success/test/reliability score (${ranked[0]!.score.toFixed(2)})`,
        chosen: ranked[0]!.e.assistantId,
        tieBreaker: ranked.length > 1 ? `over ${ranked[1]!.e.assistantId}` : undefined,
      };
    }
    case "lowest-tokens": {
      const measured = eligible
        .map((e) => ({ e, tokens: req.scores?.get(e.assistantId)?.medianTokens }))
        .filter((x): x is { e: typeof eligible[number]; tokens: number } => x.tokens !== undefined);
      if (measured.length === 0) {
        return {
          candidates: evaluated,
          ruleFired: "lowest-tokens: no usage telemetry yet, first eligible by stable order",
          chosen: eligible[0]!.assistantId,
        };
      }
      measured.sort((a, b) => a.tokens - b.tokens);
      return {
        candidates: evaluated,
        ruleFired: `lowest-tokens: lowest median tokens per run (${measured[0]!.tokens})`,
        chosen: measured[0]!.e.assistantId,
      };
    }
    case "auto":
    default: {
      // Eligible observations are below 100%. Unobserved candidates sort last, with ties in config order.
      const sorted = [...eligible].sort((a, b) => (a.quota?.usedPercent ?? 100) - (b.quota?.usedPercent ?? 100));
      const chosen = sorted[0]!.assistantId;
      return {
        candidates: evaluated,
        ruleFired: "auto: observed quota headroom first, config preference order for ties",
        chosen,
      };
    }
  }
}

function latestQuota(
  manifest: CapabilityManifest | null,
): { usedPercent: number; resetsAt?: string } | undefined {
  const limits = manifest?.core.limits;
  if (!limits || limits.length === 0) return undefined;
  const worst = [...limits].sort((a, b) => b.usedPercent - a.usedPercent)[0]!;
  return { usedPercent: worst.usedPercent, resetsAt: worst.resetsAt };
}

/**
 * Never let model intelligence break routing. A catalog read, a cohort query or
 * a normalization bug must degrade to "no recommendation", not to a failed
 * dispatch — routing is local-first and does not depend on this (I-M3). That
 * holds in applied mode too: no recommendation means the request is
 * materialized exactly as it was before K13 existed.
 */
function modelRecommendation(
  deps: { db: Db; config: ResolvedConfig; registry: Registry; now?: () => Date },
  catalog: ModelCatalogService,
  intent: TaskIntent,
  candidates: RoutingExplanation['candidates'],
  chosenAssistantId: AssistantId | undefined,
  history?: TaskHistory,
): ModelRecommendation | undefined {
  try {
    return recommendModel({ db: deps.db, config: deps.config, registry: deps.registry, catalog, ...(deps.now ? { now: deps.now } : {}) }, intent, candidates, chosenAssistantId, history);
  } catch {
    return undefined;
  }
}

/** Returns the inserted `routing_decisions.id`, for a real routing→session audit join. */
export function persistRoutingDecision(db: Db, taskId: string, explanation: RoutingExplanation): number {
  const info = db
    .prepare("INSERT INTO routing_decisions (task_id, chosen_assistant_id, explanation, at) VALUES (?, ?, ?, ?)")
    .run(taskId, explanation.chosen ?? null, JSON.stringify(explanation), new Date().toISOString());
  return Number(info.lastInsertRowid);
}

export function routingHistory(db: Db, taskId: string): unknown[] {
  return (
    db
      .prepare("SELECT id, chosen_assistant_id, explanation, at FROM routing_decisions WHERE task_id = ? ORDER BY id")
      .all(taskId) as Array<{ id: number; chosen_assistant_id: string | null; explanation: string; at: string }>
  ).map((r) => ({ id: r.id, chosen: r.chosen_assistant_id, at: r.at, explanation: JSON.parse(r.explanation) as unknown }));
}

/** Sub-second runs must not render as a misleading "0s" in the explanation. */
function formatMs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Blends the three signals telemetry can honestly supply. Weighted, not
 * averaged: finishing at all matters most, then whether the tests the assistant
 * ran actually passed, then whether its work had to be rescued by someone else.
 */
function qualityScore(score: AssistantScore | undefined): number | undefined {
  if (!score || score.runs === 0) return undefined;
  const reliability = score.runs > 0 ? 1 - Math.min(1, score.failovers / score.runs) : 1;
  return 0.5 * score.successRate + 0.3 * (score.testPassRate ?? score.successRate) + 0.2 * reliability;
}

export type RouteOrigin = 'intake' | 'wake' | 'run-now' | 'failover' | 'context-yield';

export interface RouteDeps {
  db: Db; config: ResolvedConfig; tasks: TaskReader;
  registry: Registry; cooldowns: CooldownStore; now?: () => Date;
  /**
   * K13 model catalog. Optional: without it the routing decision simply
   * carries no `modelRecommendation`. Routing NEVER waits on, or fails
   * because of, model intelligence (I-M3).
   */
  catalog?: ModelCatalogService;
  approvalMode?: ApprovalMode;
}

export interface RouteOptions { exclude?: string; /** A person moved the task away from `exclude`. */ handedOff?: boolean; /** This start already holds its place on this assistant: only its model and effort are decided again. */ heldOn?: string; override?: AssistantId; dispatchId?: string; modelOverride?: string; maxCostUsd?: number; approvalMode?: ApprovalMode; risk?: IntentRisk }

/**
 * Everything `route()` needs for one task, plus the durable facts the explanation
 * is assembled from afterwards. Pure reads: nothing here writes.
 */
export interface RouteInputs {
  /** The `route()` request, exactly as `routeTask` has always built it. */
  request: RouteRequest;
  candidates: RouteCandidate[];
  /** The task's durable intent. */
  intent: TaskIntent;
  remainingUsd?: number | null;
  /** The dispatch's checkpoint anchor; present only when `options.dispatchId` named a dispatch of this task. */
  dispatch?: { checkpoint_id: string | null };
  /** K11 provenance, read back from the checkpoint anchor. Present only for the `context-yield` origin. */
  continuation?: ReturnType<typeof continuationProvenance>;
  /** conversation-v1: the thread's previous assistant, for a follow-up mission with no K11 continuation. */
  conversation?: ReturnType<ConversationService["previous"]>;
  /** A clear task whose first try failed its checks: this start belongs to the stronger model on the same assistant. */
  moveUp?: ReturnType<typeof clearMoveUp>;
}

/**
 * The input-building half of `routeTask`: reads durable intent, telemetry, quota
 * projections and the registry, and returns the `route()` request without
 * routing or persisting anything. Split out so a caller can route the same
 * inputs more than once (for example with and without an override) and persist
 * only the outcome it uses.
 */
export function routeInputs(deps: RouteDeps, taskId: string, origin: RouteOrigin, options: RouteOptions = {}): RouteInputs {
  const row = deps.tasks.get(taskId);
  if (!row) throw new Error(`Unknown task ${taskId}`);
  const intent = withJudgedSize(deps, JSON.parse(row.intent_json) as TaskIntent, row.conversation_digest !== null);
  const telemetry = new TelemetryService(deps.db);
  const scores = telemetry.scores();
  const kind = taskKindOf(row);
  for (const [id, score] of telemetry.scores(kind)) scores.set(id, score);
  const now = deps.now?.() ?? new Date();
  const lane = row.run_as === "agent" ? "agent" : "plane";
  const modelsDenied = catalogDenials(deps.db, taskId);
  const review = reviewRules(deps.db, taskId);
  const accountOf = (id: string) => accountKey(deps.config.accounts ?? DEFAULT_ACCOUNTS, id, lane);
  const requested = intent.overrides?.model ?? options.modelOverride;
  const costPolicy = row.mode === "single" ? deps.config.models.costRouting : undefined;
  let approval = approvalFloor(deps.config, intent, kind, deps.approvalMode ?? deps.config.policy.approvalMode, repairSource(deps.db, taskId));
  if (deps.config.composer.enabled && options.risk) approval = stricterApproval(approval, deps.config.composer.policy.riskPermission[options.risk] ?? approval);
  if (options.approvalMode) approval = stricterApproval(approval, options.approvalMode);
  const assistants = deps.registry.list();
  const { catalogs, owners } = selectorOffers(deps.config, assistants, lane, now, requested);
  const knownUnavailable = requested !== undefined && assistants.some(a => {
    const catalog = catalogs.get(a.id);
    return a.enabled === 1 && a.operator_state !== 'disabled' && catalog && unavailableModel(catalog, requested);
  });
  const candidates = assistants.map((a): RouteCandidate => {
    const conformanceBlocked = conformanceBlock(deps.db, deps.config, a);
    const catalog = catalogs.get(a.id);
    const account = accountOf(a.id);
    const denial = modelsDenied.find(denied => denied.assistant_id === a.id ||
      (account.source === "declared" && accountOf(denied.assistant_id).key === account.key));
    const modelFailures = new Map<string, string>();
    const policyFailures: string[] = review ? reviewFilterFailures(review, a.provider, a.manifestParsed) : [];
    policyFailures.push(...runtimePolicyFailures(deps.config, a, {
      approval, review: !!review, enforced: deps.config.composer.enabled || !!costPolicy || !!catalog || modelsDenied.length > 0,
    }));
    if (denial) {
      policyFailures.push(`Codex account rejected ${denial.model_requested ?? "its configured default"} on ${denial.assistant_id} for this task (model_not_in_accessible_catalog)`);
    }
    let manifest = a.manifestParsed;
    if (needsProfile(deps.config, intent, a.id) &&
        (!deps.config.composer.enabled || !deps.config.execution?.harnessModes?.single || !intent.repository || review)) {
      policyFailures.push("this assistant or app requires a bindable Harness composition with a repository");
    }
    const appId = intent.requirements?.appId;
    if (appId) {
      const harness = harnessIdOf(a.provider, manifest);
      const native = harness === "codex" && deps.config.assistants[a.id]?.options?.profiledCodex === true;
      if (harness !== "claude-code" && !(native && codexCallableTools(reviewedAgentForAsset("installed.skill:" + appId), approval === "read-only").length)) {
        policyFailures.push(`runtime cannot use the required app ${appId}`);
      }
    }
    if ((owners.size || costPolicy || knownUnavailable) && requested && !owners.has(a.id)) {
      policyFailures.push(`runtime does not advertise the explicit selector ${requested}`);
    }
    if (costPolicy) {
      const qualification = deps.config.assistants[a.id]?.costRouting;
      const needsQualification = a.provider === "bedrock" || manifest?.providerDetail?.experimental === true;
      if ((qualification && !qualification.taskKinds.includes(kind)) || (needsQualification && !qualification)) {
        policyFailures.push(`runtime has no declared qualification for ${kind} tasks`);
      }
      if (approval === "read-only" && intent.repository && !review) policyFailures.push("read-only approval mode blocks repository work");
    }
    let accountModel: string | undefined;
    if (catalog && manifest) {
      const offered = manifest.core.models.filter(model => {
        const failure = unavailableModel(catalog, model.id);
        if (failure) modelFailures.set(model.id, failure);
        return !failure;
      });
      const explicitFailure = requested ? unavailableModel(catalog, requested) : undefined;
      if (explicitFailure) policyFailures.push(explicitFailure);
      else if (!requested && !offered.length) {
        policyFailures.push(`No configured selector is available in the fresh catalog for account ${catalog.account}. Configure an available model or refresh the catalog after checking the active login.`);
      }
      manifest = { ...manifest, core: { ...manifest.core, models: offered } };
      accountModel = offered[0]?.id;
    }
    return { id: a.id as AssistantId, enabled: a.enabled === 1 && a.id !== options.exclude,
      ...(a.operator_state === 'disabled' ? { operatorDisabled: true } : {}),
      ...(conformanceBlocked ? { conformanceBlocked } : {}), manifest, policyFailures, modelFailures, accountModel };
  });
  const dispatch = options.dispatchId ? deps.db.prepare('SELECT checkpoint_id FROM dispatches WHERE dispatch_id = ? AND task_id = ?').get(options.dispatchId, taskId) as { checkpoint_id: string | null } | undefined : undefined;
  // K11 provenance: read back from the checkpoint anchor, never from a second
  // continuation-history store. Absent for every other origin.
  const continuation = origin === 'context-yield' && dispatch?.checkpoint_id
    ? continuationProvenance(deps.db, taskId, dispatch.checkpoint_id)
    : undefined;
  // conversation-v1: a follow-up prefers the agent the thread last ran on (D5a). A K11 continuation
  // of this same task is the stronger fact, so it wins when both exist.
  // A clear task that moves to the stronger model waits for its own assistant and that model. Only a person sends it elsewhere.
  const failedFirst = options.handedOff ? undefined : clearMoveUp(deps.db, deps.config, taskId, intent);
  const moveUp = failedFirst && (options.override ?? failedFirst.assistantId) === failedFirst.assistantId ? failedFirst : undefined;
  if (moveUp) for (const candidate of candidates) {
    const next = CLEAR_TASK_ROWS[harnessIdOf(candidate.manifest?.provider ?? "", candidate.manifest) ?? ""]?.next.model;
    if (candidate.id !== moveUp.assistantId) candidate.policyFailures!.push(`the next try of this clear task stays on ${moveUp.assistantId}`);
    else if (!next || !candidate.manifest!.core.models.some((m) => m.id === next)) candidate.policyFailures!.push(`${next ?? "the stronger model"}, which takes over this clear task, is not available`);
  }
  if (options.heldOn) for (const candidate of candidates) {
    if (candidate.id !== options.heldOn) candidate.policyFailures!.push(`this start already has its place on ${options.heldOn}`);
  }
  const conversation = continuation ? undefined : new ConversationService(deps.db).previous(row);
  const request: RouteRequest = {
    taskId, profile: intent.profile, needsRepo: !!intent.repository,
    ...(row.run_as === 'agent' ? { needsAgentUser: true } : {}),
    repoPathAllowed: !intent.repository || deps.config.repoAllowlist.some(p => intent.repository!.path === p || intent.repository!.path.startsWith(`${p}/`)),
    cooldowns: new Map(), scores, projections: new Map(deps.registry.list().map(a => [a.id, new QuotaProjection(deps.db, deps.now).for(a.id, a.manifestParsed)])), userOverride: options.override ?? intent.overrides?.assistantId,
    // Whoever made a result fixes it, while it still passes every filter.
    preferSame: (continuation?.previousAssistantId ?? moveUp?.assistantId ?? openFix(deps.db, taskId)?.assistantId ?? conversation?.previousAssistantId) as AssistantId | undefined,
    preferLowerCost: costPolicy?.preferLowerCost,
  };
  let remainingUsd: number | null | undefined;
  if (costPolicy) {
    const baseline = route({ ...request, preferLowerCost: false }, candidates);
    const recommendation = deps.catalog && deps.config.models.selection.enabled
      ? modelRecommendation(deps, deps.catalog, intent, baseline.candidates, undefined) : undefined;
    const preferred = recommendation?.activation.active
      ? recommendation.candidates.find(candidate => candidate.label === recommendation.recommended)
      : undefined;
    const costs = estimateRoutingCosts(deps, taskId, kind, now, options.maxCostUsd);
    remainingUsd = costs.remainingUsd;
    for (const candidate of candidates) {
      if (!baseline.candidates.find(c => c.assistantId === candidate.id)?.passedFilters ||
        (request.userOverride && request.userOverride !== candidate.id)) continue;
      const configured = deps.config.assistants[candidate.id];
      if (!configured) continue;
      const selector = requested ?? (preferred?.assistantId === candidate.id ? preferred.selector : undefined)
        ?? candidate.manifest?.core.models[0]?.id;
      const provider = configured.provider;
      const minContext = intent.requirements?.minContextTokens;
      if (minContext !== undefined) {
        const model = provider === "bedrock" ? configured?.costRouting?.servingModel : selector;
        const capacity = model ? deps.catalog?.resolve(`${provider}:${model}`).entry?.contextWindowTokens?.value : undefined;
        if (capacity === undefined || capacity < minContext) candidate.policyFailures!.push(`runtime does not establish the required ${minContext}-token context window`);
      }
      const cost = costs.estimate(candidate.id, provider, selector);
      if (remainingUsd === null) cost.budgetRefusal = "Remaining USD budget is unknown because prior task spend is unknown";
      else if (remainingUsd !== undefined) {
        if (!cost.estimate) cost.budgetRefusal = `Cannot verify the USD budget: ${cost.reason}`;
        else if (cost.estimate.highUsd > remainingUsd) cost.budgetRefusal = `Estimated high cost $${cost.estimate.highUsd} exceeds remaining USD budget $${remainingUsd}`;
      }
      candidate.cost = cost;
      if (cost.budgetRefusal) candidate.policyFailures!.push(cost.budgetRefusal);
    }
  }
  return { request, candidates, intent, remainingUsd, ...(dispatch ? { dispatch } : {}), ...(continuation ? { continuation } : {}), ...(conversation ? { conversation } : {}), ...(moveUp ? { moveUp } : {}) };
}

/** The harness an assistant runs on. A fake stands in for the one it declares; a real provider's is fixed by the catalogue. */
export function harnessIdOf(provider: string, manifest: Pick<CapabilityManifest, "providerDetail"> | null | undefined): string | undefined {
  const declared = provider === "fake" ? manifest?.providerDetail?.harness : undefined;
  return runtimeKindFor(provider)?.harness ?? (typeof declared === "string" ? declared : undefined);
}

/**
 * What this task's own work already showed: it failed the plane's checks, filled its context, or is a fix
 * round that a review asked for. Each one moves the task up one size.
 *
 * Only a required check that ran and failed counts. A run refused because its checks were blocked or skipped
 * (no dependencies, a rejected command) shows a broken environment, not a hard task: `notCounted` keeps that
 * for the explanation. A check from before statuses existed has only `passed`.
 */
function taskHistory(deps: Pick<RouteDeps, "db">, taskId: string, origin: RouteOrigin): { history?: TaskHistory; notCounted?: TaskSizeDecision["notCounted"] } {
  if (origin === "context-yield") return { history: "context-full" };
  if (fixBaseCommit(deps.db, taskId)) return { history: checkFix(deps.db, taskId) ? "checks-failed" : "review-asked" };
  const refused = deps.db.prepare(
    `SELECT EXISTS (SELECT 1 FROM json_each(v.evaluation, '$.checks') c
       WHERE json_extract(c.value, '$.required') IS NOT 0
         AND COALESCE(json_extract(c.value, '$.status'), CASE json_extract(c.value, '$.passed') WHEN 0 THEN 'failed' END) = 'failed') AS failed
     FROM verification_runs v JOIN runs r ON r.id = v.session_id
     WHERE r.task_id = ? AND v.state = 'completed' AND json_extract(v.evaluation, '$.passed') = 0`,
  ).all(taskId) as Array<{ failed: number }>;
  if (refused.some((run) => run.failed === 1)) return { history: "checks-failed" };
  return refused.length > 0 ? { notCounted: "checks-could-not-run" } : {};
}

/**
 * The model the task's size names on the assistant this decision chose. It stays out where another rule
 * owns the model or the text says too little: cost routing, a fix round of a review, and the agent user's
 * unattended work. A review is sized by the work it reads.
 */
function taskSizeFor(deps: RouteDeps, inputs: RouteInputs, candidate: RouteCandidate, { history, notCounted }: ReturnType<typeof taskHistory>): TaskSizeDecision | undefined {
  const { taskId, needsAgentUser } = inputs.request;
  if (deps.config.models.smallTaskRule === false || deps.config.models.costRouting || needsAgentUser) return undefined;
  if (inputs.intent.overrides?.model || fixBaseCommit(deps.db, taskId)) return undefined;
  const manifest = candidate.manifest;
  if (!manifest) return undefined;
  const own = deps.config.models.taskSizes?.[candidate.id];
  const work = reviewedIntent(deps.db, taskId);
  const reviewed = work && withJudgedSize(deps, work, false);
  // A review's own goal names only a commit, so no profile rule can read a level from it.
  const level = !reviewed ? modelEffortLevel(manifest, inputs.intent, history) : manifest.harness?.modelEffort === true ? "medium" : undefined;
  return decideTaskSize({
    intent: inputs.intent, harness: harnessIdOf(manifest.provider, manifest), offered: manifest.core.models.map((m) => m.id),
    ...(history ? { history } : {}), ...(notCounted ? { notCounted } : {}), ...(reviewed ? { reviewed } : {}), ...(own ? { own } : {}), ...(level ? { level } : {}),
  });
}

/**
 * Whether the task is clear, and with `models.clearTaskRule` on, the model that follows from it, or from the project's
 * checks when the rule covers every normal task that has them. A pinned model,
 * a size the operator set a row for, a request for low effort and a plan's part keep what they have. Left out where the clear rule would not
 * apply at all: a review, a fix round of one, the agent user's work and cost routing.
 */
function taskClearFor(deps: RouteDeps, inputs: RouteInputs, candidate: RouteCandidate, history: TaskHistory | undefined, taskSize: TaskSizeDecision | undefined): TaskClearShadow | undefined {
  const { taskId, needsAgentUser, repoPathAllowed } = inputs.request;
  const { intent } = inputs;
  if (deps.config.models.costRouting || needsAgentUser || fixBaseCommit(deps.db, taskId) || reviewedIntent(deps.db, taskId)) return undefined;
  const manifest = candidate.manifest;
  if (!manifest) return undefined;
  // Through the reader, because a preview's mission has no stored row.
  const task = deps.tasks.get(taskId);
  const pinned = !!intent.overrides?.model;
  const size = sizeOf(intent);
  const held = (basis: ClearChoice["basis"]): ClearHold | undefined => clearSetupHold(deps.config) ?? (intent.planPart ? "plan-part"
    : size.size === "hard" ? "hard-task"
    : deps.config.models.taskSizes?.[candidate.id]?.[size.size] ? "own-size-row"
    : taskSize?.selector ? "small-task-rule"
    : effortLevelFor(intent.profile, classifyTask({ ...intent, constraints: intent.constraints ?? [] }), size).level === "low" ? "low-effort-asked"
    : clearTrial(deps.db, basis).stopped ? "rule-stopped" : undefined);
  return shadowTaskClear({
    intent, harness: harnessIdOf(manifest.provider, manifest), offered: manifest.core.models.map((m) => m.id),
    // The plane runs project checks only under the harness.
    projectChecks: intent.repository && repoPathAllowed && deps.config.execution.harnessModes.single ? projectChecksOf(deps.db, intent.repository.path) : undefined,
    earlier: earlierOf(task?.conversation_digest),
    free: !pinned && !history,
    ...(deps.config.models.clearTaskRule && task?.mode === "single" ? { rule: { scope: deps.config.models.clearTaskRule, held, failedFirst: inputs.moveUp?.assistantId === candidate.id } } : {}),
  });
}

/** The level the profile rule picks, for an adapter that takes its effort with the model. Undefined for any other. */
export function modelEffortLevel(manifest: Pick<CapabilityManifest, "harness">, intent: Pick<TaskIntent, "goal" | "constraints" | "profile" | "planPart">, history?: TaskHistory): TaskEffortLevel | undefined {
  return manifest.harness?.modelEffort === true ? effortLevelFor(intent.profile, classifyTask({ ...intent, constraints: intent.constraints ?? [] }), sizeOf(intent, history)).level : undefined;
}

/**
 * The explanation `routeTask` persists for one `route()` outcome: the outcome, its origin, the
 * K13 recommendation and the dispatch/continuation provenance. Writes nothing. Shared so a
 * caller that routes the same inputs more than once (the Composer's stage-2 port) records the
 * outcome it uses exactly as `routeTask` would have.
 */
export function explainRoute(
  deps: RouteDeps,
  inputs: RouteInputs,
  base: RoutingExplanation,
  origin: RouteOrigin,
  options: RouteOptions = {},
): RoutingExplanation & { origin: string } {
  const { intent, dispatch, continuation, conversation } = inputs;
  // K13. Computed AFTER the assistant decision and folded into the same
  // explanation object — it reads `base.candidates` (the router's own hard-filter
  // verdict) and `base.chosen`, and writes neither back. The assistant decision
  // is never revisited. In shadow the recommendation is inert; when every
  // activation gate passes it commits a selector HERE, in this durable routing
  // decision, and request materialization projects that commitment into
  // `ExecutionRequest.model` — still the only authority, still the only writer
  // of `RunSpec.model` (CR-33).
  const chosenCost = base.candidates.find(c => c.assistantId === base.chosen)?.cost;
  const costModel = chosenCost?.estimate ? chosenCost.selector : undefined;
  const past = taskHistory(deps, inputs.request.taskId, origin);
  const recommendation = deps.catalog
    ? modelRecommendation(deps, deps.catalog, intent, base.candidates, costModel ? undefined : base.chosen, past.history)
    : undefined;
  const candidate = inputs.candidates.find(c => c.id === base.chosen);
  const accountModel = candidate?.accountModel;
  const taskSize = candidate && !costModel ? taskSizeFor(deps, inputs, candidate, past) : undefined;
  const taskClear = candidate ? taskClearFor(deps, inputs, candidate, past.history, taskSize) : undefined;
  const picked = pickModel({
    "task-override": intent.overrides?.model,
    "k13-applied": recommendation?.mode === "applied" && recommendation.applied?.assistantId === base.chosen
      ? recommendation.applied?.selector : undefined,
    "task-clear": taskClear?.choice?.selector,
    "task-size": taskSize?.selector,
    default: costModel ?? accountModel ?? candidate?.manifest?.core.models[0]?.id,
  });
  const modelSelection: ModelReadout = {
    selector: picked?.id ?? null,
    source: picked && picked.source !== "default" ? picked.source
      : costModel ? "cost-routing" : accountModel ? "account-catalog" : "default",
    shadowSuggestion: shadowModelSuggestion(recommendation),
  };
  return { ...base, origin,
    ...(base.chosen ? { modelSelection, sizePolicy: sizePolicy(deps.config) } : {}),
    ...(costModel ? { costModel } : {}),
    ...(inputs.remainingUsd !== undefined ? { remainingUsd: inputs.remainingUsd } : {}),
    ...(accountModel ? { accountModel } : {}),
    ...(taskSize ? { taskSize } : {}),
    ...(taskClear ? { taskClear } : {}),
    ...(recommendation ? { modelRecommendation: recommendation } : {}),
    ...(dispatch ? { dispatchId: options.dispatchId, continuation: dispatch.checkpoint_id ? { kind: 'checkpoint', checkpointId: dispatch.checkpoint_id } : { kind: 'fresh' } } : {}),
    ...(continuation ? { contextContinuation: {
      ...continuation,
      // The requested model selector rides on the task's durable intent, so a
      // continuation asks for exactly what the predecessor asked for.
      requestedModel: intent.overrides?.model,
      preferSameSatisfied: base.chosen !== undefined && base.chosen === continuation.previousAssistantId,
      changedBecause: base.chosen === continuation.previousAssistantId ? undefined
        : base.candidates.find(c => c.assistantId === continuation.previousAssistantId)?.filterFailures.join('; ')
          ?? 'the previous assistant is no longer a configured candidate',
    } } : {}),
    ...(conversation ? { conversationContinuation: {
      ...conversation,
      preferSameSatisfied: base.chosen !== undefined && base.chosen === conversation.previousAssistantId,
      // A user override is not a failed preference: the person asked for that agent.
      ...(base.chosen === conversation.previousAssistantId ? {} : {
        changedBecause: intent.overrides?.assistantId
          ? `you asked for ${intent.overrides.assistantId}`
          : base.candidates.find(c => c.assistantId === conversation.previousAssistantId)?.filterFailures.join('; ')
            || 'the previous assistant is no longer a configured candidate',
      }),
    } } : {}) };
}

/** CR-30: all Control Plane routing uses current evidence and durable intent. */
export function routeTask(
  deps: RouteDeps,
  taskId: string, origin: RouteOrigin,
  options: RouteOptions = {},
) {
  const inputs = routeInputs(deps, taskId, origin, options);
  const explanation = explainRoute(deps, inputs, route(inputs.request, inputs.candidates), origin, options);
  return { explanation, routingDecisionId: persistRoutingDecision(deps.db, taskId, explanation) };
}
