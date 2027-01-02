import type { InstalledVersion, AgentSpec, AgentSpecDraft, AutopilotStateV1, BudgetCaps, BudgetOverrunPayload, ComposerOutcome, CompositionDecision, CompositionDecisionDraft, MissionFollowTurn, MissionFollowView, MissionIdea, MissionIdeaSource, MissionIdeaTaskLink, MissionPlace, MissionPlaceImport, MissionPlaceImportResult, MissionPlacePatch, MissionPlacesDone, MissionPlacesDoneResult, SaveMissionIdea, ModelPriceProposal, ModelRecommendation, RegistryAsset, RunEstimate, Schedule, ScheduleRecommendation, ScheduleOccurrence, ScheduleOverlap, ScheduleWeek, SessionSettlement, SizeTableRecheck, TaskConsumption, UsageAccountingMode, VerificationCheckStatus, ParentEstimate, ReviewLoop, TaskReviews, ApprovalAnswerRecord, ResultDecision } from "@agent-plane/core";
export type { MissionFollow, MissionFollowReason, MissionFollowTurn, MissionFollowView } from "@agent-plane/core";
import { apiUrl } from "./api-origin.js";
import { isGatewayMode } from "./auth/remote.js";
export interface Workspace {
  workspace: string;
  assistants: string[];
  repoAllowlist: string[];
  failover: { auto: boolean; softThresholdPct: number; triggers: string[] };
  /** Absent on a plane that predates the session-input contract — treat as off. */
  sessionInput?: { enabled: boolean };
  /** Absent on older planes — unknown, so composition reads still probe. */
  composer?: { enabled: boolean; requireRevision: boolean };
  /** 2.41: whether a create may ask for `runAs: "agent"`. Absent on older planes and the public projection: treat as false. */
  execution?: { agentUser: boolean };
  /** 2.54: whether a start hands the planned effort to a Claude Code agent. Absent on older planes: treat as false. */
  routing?: { appliesEffort: boolean };
  /** Absent on older planes and the public projection. */
  scheduler?: { enabled: boolean };
}

/** What `POST /api/tasks/:id/start` may additionally confirm (API 2.14): the plane refuses `route_changed` on a mismatch. */
export interface StartGuard {
  confirm?: { assistantId?: string; compositionDigest?: string | null };
  /** `^[A-Za-z0-9._:-]{16,128}$`. A replay with the same key returns the first answer instead of starting again. */
  idempotencyKey?: string;
}

/** One durable session-addressed input, exactly as the plane records it. */
export interface SessionInput {
  id: string;
  sessionId: string;
  taskId: string;
  clientMessageId: string;
  text: string;
  state: "queued" | "accepted" | "delivered" | "rejected" | "expired";
  reason: string | null;
  /** An attempt was made and its outcome is unknown. Never render this as sent. */
  deliveryUnknown: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  providerReceipt: { reference: string; ackLevel: string; at: string } | null;
  /** Incarnation of `clientMessageId`; an explicit retry of a rejection adds one. */
  generation?: number;
  /** The settled record this one retries, when it is not the first incarnation. */
  retryOf?: string | null;
  /**
   * Dispatch attempts, oldest first. Present on the single-record and operator
   * reads; the `diagnostic` is the bounded reason an attempt ended the way it
   * did, which is the cause behind an unresolved row's verdict.
   */
  attempts?: Array<{ ordinal: number; adapter: string; outcome: string; diagnostic: string | null; startedAt: string }>;
}

export interface Assistant {
  id: string;
  provider: string;
  enabled: boolean;
  manifestUpdatedAt: string | null;
  manifest: {
    core: {
      models: { id: string; displayName?: string }[];
      canResume: boolean;
      canMcp: boolean;
      supportsMidRunInput: boolean;
      reportsUsage: boolean;
      reportsLimits: boolean;
      execution: { shell: boolean; filesystem: boolean; web: string };
      auth: { state: string; account?: string };
      limits?: { window: string; usedPercent: number; resetsAt?: string }[];
    };
    providerDetail: Record<string, unknown>;
    harness?: { provisioningContractVersion?: string; agentUser?: boolean };
    evidence?: { source: string; observedAt: string };
  } | null;
  /** The newest reading of each limit window, by the plane. A reading, not a promise: `observedAt` says how old it is. */
  quotaObservations?: { scope: { account?: string; bucket?: string }; usedPercent?: number; resetsAt?: string; observedAt: string }[];
  /** Agent runtime v1 (API 2.10+). Absent on an older plane: show nothing rather than guess. */
  lifecycle?: AssistantLifecycle;
}

// ---- Agent runtime v1 (API 2.10/2.11, docs/contracts/agent-runtime-v1.md) ------------------------
// Shapes mirror apps/api `runtime-lifecycle.ts` and `runtime-conformance.ts`. The browser renders
// them as served: readiness and its reasons are the plane's, never recomputed here.

/** `GET /api/runtimes/catalog`: the in-tree catalogue as data. Being listed grants nothing. */
export interface RuntimeCatalogEntry {
  provider: string;
  label: string;
  transport: "native" | "acp";
  maturity: "verified" | "scaffold";
  harness?: string;
  registryAssistant?: string;
  approvalModes: string[];
  conformanceRequired: boolean;
  /** Official `https://` links for the operator. The plane never fetches them. */
  docs?: { install?: string; auth?: string };
}
export interface RuntimeCatalog { schemaVersion: string; descriptorVersion: number; runtimes: RuntimeCatalogEntry[] }

export interface ProviderLabDecision {
  model: string;
  status: "eligible" | "concluded" | "recommend";
  attempts: number;
  blockers: string[];
  evidenceCount: number;
  deferredCount: number;
  recommendation: "operator_approval_required" | null;
}

export interface ProviderLabStatus {
  schemaVersion: "1";
  state: "not-configured" | "available";
  updatedAt: string | null;
  decisions: ProviderLabDecision[];
}

/** Each state has its own evidence; none implies the next. */
export interface AssistantLifecycle {
  schemaVersion: string;
  catalogued: boolean;
  configured: boolean;
  installed: { state: "present" | "missing" | "in-process" | "unknown"; version?: string; observedAt?: string };
  auth: { state: "ok" | "expired" | "missing" | "unknown"; source?: string; observedAt?: string };
  conformance: { required: boolean; state: "not-run" | "pass" | "fail" | "stale"; descriptorVersion: number; cliVersion?: string; checkedAt?: string };
  enablement: { config: boolean; operator: "none" | "disabled"; operatorChangedAt?: string; effective: boolean };
  /** Request-independent only. It is NOT "will be routed": the router decides that per task. */
  readiness: { scope: "request-independent"; ready: boolean; reasons: string[] };
  requestDependent: string[];
}

export interface OperatorStateChange { schemaVersion: string; assistantId: string; operatorState: "none" | "disabled"; changed: boolean; lifecycle: AssistantLifecycle }

export interface ConformanceCheck {
  name: string;
  status: "pass" | "fail" | "unsupported" | "unavailable" | "not-run";
  level: "build" | "host" | "provider";
  reason: string;
}
/** `POST /api/assistants/:id/test`. A `pass` covers exactly the checks listed as `pass`. */
export interface ConformanceResult {
  schemaVersion: string;
  assistantId: string;
  provider: string;
  descriptorVersion: number;
  cliVersion?: string;
  status: "pass" | "fail" | "unsupported";
  reasons: string[];
  recorded: boolean;
  checkedAt: string;
  checks: ConformanceCheck[];
  lifecycle: AssistantLifecycle;
}

export interface CapabilityChange { assistant_id: string; field: string; old_value: string; new_value: string; source: string; observed_at: string }

export interface QuotaBlocker { assistantId: string; reason: string; kind: string; source: string; observedAt: string; retryAt?: string; resetProvenance: string; scope: { bucket?: string; account?: string } }
export interface WaitHistoryEntry { at: string; actor: string; outcome: string; reason?: string }
/** Frontend view of the kernel `WaitCondition` served by `/api/tasks` and `/api/tasks/:id` (K1 time / K2 quota). */
export interface TaskWait {
  generation: number;
  state: string;
  kind: "time" | "quota" | "dependency" | "resource";
  reason: string;
  notBefore: string;
  checkpointId?: string;
  autoWakes?: number;
  assistants?: string[];
  /** K4 dependency subjects — the tasks that must be terminal before a wake. */
  dependsOn?: string[];
  onDependencyFailure?: "cancel" | "wake-anyway" | "wait-input";
  /** K4b — the named pool and unit count this wait needs. */
  resource?: string;
  units?: number;
  history?: WaitHistoryEntry[];
  blockers?: QuotaBlocker[];
}

/** One `/api/scheduler/status` snapshot — scheduler ownership plus optional K3 idle probes. */
export interface SchedulerStatus {
  enabled: boolean;
  armed: boolean;
  dueConditions: number;
  openDispatches: number;
  lastTick: string | null;
  probesEnabled: boolean;
  probes: Array<{
    assistantId: string;
    attemptedAt: string;
    outcome: "ok" | "unavailable" | "unauthorized" | "unsupported";
    ageMs: number;
    detail?: string;
  }>;
  /** K4b pools: configured capacity, live claims and the FIFO wait queue. */
  resources?: Array<{ resource: string; capacity?: number; claimedUnits: number; availableUnits: number; waitingTaskIds: string[]; notReadyTaskIds: string[] }>;
}

/** K4b derived pool truth for one waiting task. Computed per request, never stored. */
export interface ResourceWaitStatus {
  resource: string;
  units: number;
  capacity?: number;
  claimedUnits: number;
  availableUnits: number;
  /** 0 when the task is not in the pool queue at all (another condition blocks it). */
  queuePosition: number;
  queueLength: number;
  blockedBy: "capacity" | "queue" | "undeclared" | "unsatisfiable" | "condition" | "eligible";
  /** Why another condition keeps it out of the queue; set only for blockedBy "condition". */
  blockedReason?: string;
  /** The kind of the wait carrying the requirement — it is often not "resource". */
  waitKind: TaskWait["kind"];
  /**
   * Set only when the carrying wait is a dependency wait whose subjects have
   * FAILED. A failed dependency never "clears", so the next action is the
   * recorded policy, not more waiting.
   */
  dependencyFailure?: { failed: string[]; policy: "cancel" | "wake-anyway" | "wait-input" };
}

/** A granted K4b slot claim. */
/** qcq-04a (API 2.19, unit and stop fields 2.20): one open execution attempt and the claims it owns. */
export interface AttemptStatus {
  attemptId: string;
  kind: "dispatch" | "direct" | "candidate";
  executionPath: "harness" | "legacy";
  slot: number;
  state: "queued" | "held" | "starting" | "live" | "stopping" | "ambiguous" | "settled" | "dropped";
  assistantId: string | null;
  dispatchId: string | null;
  sessionId: string | null;
  account: { key: string | null; source: string };
  enteredAt: string | null;
  /** 2.20: optional so a 2.19 plane still parses. */
  providerUnit?: string | null;
  unitRegistered?: boolean;
  stopRequestedAt?: string | null;
  exitPending?: boolean;
  requirements: { resource: string; units: number }[];
  claims: { resource: string; units: number; dispatchId: string | null; claimedAt: string }[];
}

export interface ResourceClaim {
  claim_id: number;
  resource: string;
  units: number;
  dispatch_id: string;
  claimed_at: string;
}

export interface Dispatch {
  dispatch_id: string;
  task_id: string;
  condition_generation: number;
  origin: string;
  execution_path: string;
  phase: string;
  created_at: string;
  updated_at: string;
  checkpoint_id: string | null;
  routing_decision_id: number | null;
  session_id: string | null;
  reason: string | null;
}

/**
 * Task stage v1 (API 2.9, `docs/contracts/task-stage-v1.md`): the plane's coarse answer to "where is
 * this task", with the one rule that produced it. Clients show it; they never derive it. `value` is
 * typed as a string so a value a newer plane adds is shown, not dropped.
 */
export interface TaskStage {
  value: string;
  rule: string;
}

export interface TaskSummary {
  /** Absent on a plane older than 2.9. */
  stage?: TaskStage;
  /** Where the owner put it in the list (API 2.79). Absent when it has no place of its own. */
  place?: MissionPlace;
  /** A name for what it needs from the owner now; null or absent when it needs nothing. */
  need?: string | null;
  /** Its pull request waits for the owner (API 2.87). Absent while it does not, and when it is not followed. */
  follow?: MissionFollowTurn;
  wait?: TaskWait;
  schedulerEnabled?: boolean;
  id: string;
  goal: string;
  state: string;
  phase: string | null;
  profile: string;
  repoPath: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TaskSizeName = "small" | "normal" | "hard";

/** The model asked for and which rule chose it (API 2.36), with what the comparison that only observes suggests. */
export interface ModelReadout {
  selector: string | null;
  source: "task-override" | "stage-override" | "k13-applied" | "task-clear" | "task-size" | "default" | "cost-routing" | "account-catalog" | "unrecorded";
  shadowSuggestion?: string;
}

export interface RoutingExplanation {
  /** Absent on decisions older than API 2.36. */
  modelSelection?: ModelReadout;
  origin?: string;
  candidates: Array<{
    assistantId: string;
    passedFilters: boolean;
    filterFailures: string[];
    quota?: { usedPercent: number; resetsAt?: string };
  }>;
  ruleFired: string;
  chosen?: string;
  tieBreaker?: string;
  userOverride?: string;
  /** K13 model recommendation, recorded on the decision (§4.4.3). */
  modelRecommendation?: ModelRecommendation;
  /** The task's size (API 2.62; `size` since 2.63, `effort` since 2.64). With a selector, an unpinned run uses that model. */
  /** Whether the task is clear (API 2.68). With a `choice` (2.70), the clear-task rule picked that model. */
  taskClear?: { clear: boolean; choice?: { basis?: "project-checks"; step: "first" | "after-failed-checks"; selector: string; effort: string; next?: { selector: string; effort: string } } };
  taskSize?: { small: boolean; size?: TaskSizeName; rule: string; selector?: string; effort?: string; notCounted?: string };
}

export interface TaskEvent {
  run_id: string;
  seq: number;
  ts: string;
  type: string;
  phase: string | null;
  summary: string;
  payload: Record<string, unknown> | null;
  assistant_id: string;
}

/** API 2.22 (ver-01): the revision a Harness verification tested and whether it still holds. */
export interface VerificationEvidence {
  testedSha: string | null;
  source: "checkpoint" | "unrecorded";
  freshness: "current" | "stale" | "unknown";
  staleReasons: Array<"head_moved" | "superseded_by_acceptance">;
  verifier: "worktree-scripts" | "none";
  basis: "plane-records";
}

/** API 2.17: the latest verification of the task's latest Harness session; 2.22 adds `evidence`. */
export interface TaskVerificationSummary {
  sessionId: string;
  verificationRunId: string;
  runState: "ready" | "claimed" | "completed" | "interrupted";
  passed: boolean | null;
  checks: { passed: number; failed: number; skipped: number; blocked: number };
  evidence?: VerificationEvidence;
}

/** conversation-v1 (API 2.42): one chat, its missions in order. */
export interface Conversation {
  conversationId: string;
  missions: Array<{ taskId: string; goal: string; state: string; assistantId: string | null; createdAt: string; updatedAt: string }>;
  truncated: boolean;
}

export interface InstalledApp {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  pinned: boolean;
  runtimes: string[];
  toolCount: number;
  effects: string[];
  /** The exact version. An approval names it, so it covers no other (API 2.71). */
  packageDigest: string;
}
/** An app Cockpit holds and has not installed, or holds in a newer version (API 2.71). */
export interface AvailableApp extends Pick<InstalledApp, "id" | "name" | "version" | "toolCount" | "effects" | "packageDigest"> {
  /** Names only. The values stay on the server. */
  secrets: Array<{ type: string; name: string }>;
  schedules: number;
  update: boolean;
}

/** `GET /api/registry/assets`: the plane's last copy of the tool list Cockpit keeps. Reading it never asks Cockpit. */
export interface ToolRegistry {
  enabled: boolean;
  /** When the copy was taken. Null while no copy exists. */
  observedAt: string | null;
  stale: boolean;
  /** Why the last read of Cockpit failed, or null after one that worked. */
  lastFailure: string | null;
  assets: RegistryAsset[];
}
/**
 * `GET /api/cockpit/health` (API 2.72): what Cockpit says about its own parts, asked at most once a minute. A part it did not
 * answer for is null. It answers 502 when Cockpit is silent and 503 while the link is off.
 */
export interface CockpitHealth {
  checkedAt: string;
  jobs: Array<{ name: string; installed: boolean; failed: boolean | null; lastRunAt: string | null }> | null;
  search: { logErrors: boolean; emptyInARow: number; waiting: number } | null;
  sources: Array<{ id: "github" | "youtube" | "reddit"; state: "ok" | "limited" | "off" }> | null;
  memory: { findings: Record<string, number> | null } | null;
  usage: { on: boolean; waiting: number; lastSentAt: string | null; stopped: boolean } | null;
}
/**
 * `GET /api/cockpit/memory` (API 2.73, `memory.read`): the notes Cockpit keeps and the proposals that wait there. A part it did
 * not answer for is null. 502 when Cockpit is silent, 503 while the link is off.
 */
export interface CockpitMemory {
  checkedAt: string;
  notes: Array<{
    name: string; about: string; project: string | null; kind: "index" | "note" | "missing"; changedAt: string | null; x: number; y: number;
    tidy: Array<"orphan" | "ghost" | "stale" | "unindexed" | "duplicate" | "oversized">;
  }> | null;
  /** Pairs of places in `notes`. */
  links: Array<[number, number]>;
  more: number;
  checked: boolean | null;
  inbox: { on: boolean; waiting: Array<{
    id: string; kind: "decision" | "gotcha" | "fact"; name: string; about: string; text: string; taskId: string; into: string | null;
    replaces: string[]; checksPassed: boolean | null; at: string | null;
  }> } | null;
}
/**
 * `GET /api/pull-requests/waiting` (API 2.78): the ready pull requests that wait for a click on GitHub, oldest first, as
 * the plane last read them. `reasons` are the merge rule's own; a repository without the rule has none.
 */
export interface WaitingPull {
  repo: string; number: number; title: string; url: string; head: string; createdAt: string;
  reasons: Array<{ name: string; detail: string }>;
  card: { changed: string; feel: string; risk: string } | null;
  summary: string;
  hasPicture: boolean;
  /** Put off until then (API 2.79). */
  laterUntil?: string;
}
export interface WaitingPulls {
  configured: boolean;
  repos: Array<{ repo: string; readAt: string | null; failing: boolean }>;
  waiting: WaitingPull[];
}

/**
 * `GET /api/cockpit/usage` (API 2.74): the last 14 days, oldest first, in the workspace's own days. `outside` counts Claude Code
 * sessions that the plane did not start. A part Cockpit did not answer for is null. 502 when it is silent, 503 while the link is off.
 */
export interface CockpitUsage {
  checkedAt: string;
  days: Array<{ date: string; missions: number; outside: number | null }>;
  missions: number;
  outside: number | null;
  /** More ran outside than Cockpit gives. */
  atLeast: boolean;
  tools: Array<{ name: string; kind: "skill" | "plugin"; uses: number }> | null;
  findings: Array<{ kind: "repeats" | "denied" | "unused-tools" | "unused-servers" | "slow-hooks" | "long-instructions" | "instructions-differ" | "one-model"; n: number; name?: string }> | null;
}
/** `GET /api/cockpit/finds` (API 2.75): the tools Cockpit's search found and nobody decided on, the best fit first. 502 when Cockpit is silent, 503 while the link is off. */
export interface CockpitFinds {
  checkedAt: string;
  finds: Array<{
    id: string; name: string; kind: "skill" | "plugin" | "agent" | "hook" | "rule"; assistant: "claude" | "codex" | "cursor" | "copilot";
    /** From 0 to 15. */
    score: number | null; stars: number | null; foundOn: string; url: string | null;
  }>;
  more: number;
}
/** `GET /api/cockpit/finds/:id`: short plain text that Cockpit's agent wrote from pages on the web. */
export interface FindWords { what: string | null; why: string | null; watch: string | null }
/**
 * `GET /api/cockpit/instructions` (API 2.76): the parts of the instructions, and in each place the file every agent reads them from.
 * A null place is every project. 502 when Cockpit is silent, 503 while the link is off.
 */
export interface CockpitInstructions {
  checkedAt: string;
  on: boolean;
  parts: Array<{ name: string; about: string; assistants: Array<"claude" | "codex" | "cursor" | "copilot">; size: number; long: boolean }>;
  places: Array<{ name: string | null; files: Array<{
    assistant: "claude" | "codex" | "cursor" | "copilot"; name: string; state: "edited" | "behind" | "unwritten" | "left" | "ok";
    /** How many of `files` are in that state: Cursor has a file for each part. */
    inState: number; files: number; parts: string[]; size: number;
  }> }>;
  unreadable: string[];
  /** The files the agents have now, given only while no part is written. */
  today: Array<{ assistant: "claude" | "codex" | "cursor" | "copilot"; place: string | null; name: string }> | null;
}
/** `GET /api/registry/changes`, newest first. The first copy is a baseline and records none. */
/**
 * `GET /api/cockpit/tools` (API 2.77): what can be done to a tool now, and what was removed and can be put back. A tool that is
 * not listed can only be looked at. It answers 503 until the server is set up for changes.
 */
export type ToolAction = "enable" | "disable" | "remove";
/** API 2.90: what Cockpit read where a tool is published, and what its check said. Installing names `look`. */
export type ToolLook =
  | { state: "ready"; look: string; name: string; update: boolean; edited: boolean; repo: string; url: string; files: number; runs: number;
      check: { passed: boolean; finished: boolean; score: number; needed: number; summary: string; findings: string[] } | null }
  | { state: "same" } | { state: "choose"; paths: string[] }
  | { state: "none"; why: "no-source" | "not-supported" | "nothing-there" | "too-big" | "taken" | "unreadable" };
export interface ToolPowers {
  /** `keepsOn`: assistants whose own copy stays on when the tool goes off. */
  tools: Array<{ id: string; actions: ToolAction[]; keepsOn: string[];
    /** The repository it is published in. Only with it can the tool be updated. */
    source?: string;
    newer?: boolean }>;
  trash: Array<{ id: string; name: string; kind: string; removedAt: string; assistants: string[] }>;
}
export interface ToolChange { asset_id: string; change: "added" | "digest_changed" | "removed"; observed_at: string }

export interface TaskDetail {
  attachedApps?: string[];
  matchingApps?: string[];
  sourceIdea?: MissionIdeaSource;
  /** API 2.17; absent on an older plane, null when the task has no Harness verification. */
  verification?: TaskVerificationSummary | null;
  schedulerEvents?: Array<{ id: number; at: string; type: string; payload: Record<string, unknown> }>;
  dispatches?: Dispatch[];
  wait?: TaskWait;
  /** API 2.70: this scheduler wait can be handed to another assistant. */
  handoffFromWait?: boolean;
  /** K4b: why this task waits on a pool, and the slot it holds. */
  resourceWait?: ResourceWaitStatus | null;
  resourceClaim?: ResourceClaim | null;
  /** qcq-04a (API 2.19; 2.20 adds unit and stop fields): the task's open execution attempts. */
  attempts?: AttemptStatus[];
  schedulerEnabled?: boolean;
  id: string;
  goal: string;
  state: string;
  /** qcq-06 S1 (API 2.29): the parts of a split mission. */
  subtaskIds?: string[];
  /** Why a WAITING_INPUT task waits for its owner. */
  pause_kind?: string | null;
  retryStart?: boolean;
  /** API 2.81: what the owner decided about finished results whose checks did not pass, oldest first. */
  resultDecisions?: ResultDecision[];
  /** API 2.81: how each thing the agent asked for was answered. */
  approvalAnswers?: ApprovalAnswerRecord[];
  activity_phase: string | null;
  profile: string;
  repo_path: string | null;
  branch: string | null;
  /** The task row's creation time (ISO), already on this read. */
  created_at?: string;
  /** conversation-v1 (API 2.42): the chat's root mission, null on a root; absent on an older plane. */
  conversationId?: string | null;
  envelope: {
    goal: string;
    constraints: string[];
    status: { state: string; phase?: string };
    completed: string[];
    remaining: string[];
    decisions: { text: string; madeBy: string; at: string }[];
    artifacts: {
      changedFiles: string[];
      testResults: { at: string; passed: number; failed: number }[];
    };
  };
  runs: Array<{
    id: string;
    assistant_id: string;
    state: string;
    usage: Record<string, unknown> | null;
    started_at: string;
    ended_at: string | null;
    /** API 2.88: when two agents did the same mission, whether this result was kept. Null for every other run. */
    outcome?: "winner" | "rejected" | null;
    /** M1: the immutable composition revision this run executed, or null (pre-M1 runs and route-only starts). */
    compositionRevisionId?: string | null;
    /** K7. `resolvedModelId: null` = the provider reported no model identity. */
    routingDecisionId?: number | null;
    modelIdentity?: {
      requestedSelector: string | null;
      /** API 2.36: which rule chose the requested model. */
      requestedSource?: ModelReadout["source"];
      shadowSuggestion?: string;
      resolvedModelId: string | null;
      resolvedSource: string;
      servingProvider: string | null;
      /** API 2.18: the effort the provider reported or the plane applied to it; null when neither is known. */
      reportedEffort?: string | null;
    };
  }>;
  active: boolean;
}

type Prov = {
  source: string;
  tier: string;
  observedAt: string;
  attribution?: string;
  /** External benchmark only: the source's own release/config identity (K8). */
  benchmark?: {
    release: string;
    configuration?: string;
    publishedAt?: string;
    /** The model's own release date per the source — not the benchmark's publication date. */
    modelReleaseDate?: string;
    /** The source's own slug for the model (display only). */
    sourceSlug?: string;
    category: string;
  };
};
/** A merged fact and the evidence that supplied it — not the entry's provenance. */
type Attributed<T> = { value: T; provenance: Prov };

/** API 2.51: a price read from the provider's page that waits for a person's approval. */
export type { ModelPriceProposal };
/** API 2.69: which model tables by task size need a new check, and why. */
export type { SizeTableRecheck };
interface ClearTaskCounts {
  stopped: boolean;
  first: { of: number; missions: number; movedUp: number; maxMovedUp: number; withCodexReview: number };
  later: { missions: number; movedUp: number };
}
/** The clear-task rule (`models.clearTaskRule`, API 2.70): on or off, its first missions, and whether it stopped by itself. */
export interface ClearTaskStatus extends ClearTaskCounts {
  on: boolean; version: string; held?: "no-automatic-next-try" | "effort-not-applied";
  /** API 2.86: the same for normal tasks that only the project's checks speak for. */
  withChecks?: ClearTaskCounts & { on: boolean };
}

/** K7 catalog entry as served by `GET /api/models`. Evidence, never a score. */
export interface CatalogModel {
  /** `provider:modelId` — model ids alone are not unique across providers. */
  modelKey: string;
  modelId: string;
  provider: string;
  displayName?: Attributed<string>;
  aliases: Array<Attributed<string>>;
  contextWindowTokens?: Attributed<number>;
  maxOutputTokens?: Attributed<number>;
  capabilities?: Attributed<Record<string, boolean | number | string>>;
  availableVia: string[];
  status: string;
  freshness: string;
  catalogRevision: string;
  provenance: Prov;
  pricing: Array<{
    inputPerMtok: number;
    outputPerMtok: number;
    currency: string;
    pricingVersion: string;
    freshness: string;
    appliesTo?: { servingProvider: string; accountKind?: string };
    provenance: Prov;
  }>;
  /** K8 normalized external benchmark priors. Evidence about intelligence, never a selection. */
  benchmarkPriors?: Array<{
    dimension: "coding" | "general" | "speed";
    normalized: number;
    raw: { metric: string; value: number; unit: string };
    sourceModelId: string;
    normalizationVersion: string;
    freshness: string;
    provenance: Prov;
  }>;
}

// ---- Run estimate (qcq-01 API 2.15, qcq-02 API 2.16; docs/contracts/run-estimate-v1.md) ------------
// ADVISORY reads. The web shows them as served and never recomputes a range, a confidence or a window.

/** `GET /api/tasks/:id/estimate` (routing.read). */
export interface TaskEstimate {
  taskId: string;
  advisory: true;
  routing: { chosen: string | null; ruleFired: string; whatIf: boolean };
  estimate: RunEstimate;
  recommendation: ScheduleRecommendation;
  policy: { timezone: string; eveningsAllowed: boolean; weekendsAllowed: boolean };
}

/** `GET /api/tasks/:id/estimates/recorded` (routing.read): what was shown at each start, beside the actual. */
export interface RecordedEstimates {
  taskId: string;
  advisory: true;
  records: Array<{
    runId: string; assistantId: string; estimatorVersion: string; recordedAt: string;
    estimate: RunEstimate; recommendation: ScheduleRecommendation;
    actual: {
      state: string; endedAt: string; durationMs: number;
      tokens: { input: number; output: number } | null;
      costUsd: number | null; costMethod: "measured" | "estimated" | "unknown";
    } | null;
  }>;
}

/** `GET /api/tasks/:id/estimate/breakdown` (routing.read, API 2.30): the advisory parent estimate (qcq-06). */
export type EstimateBreakdown = ParentEstimate;

/** `GET /api/tasks/:id/plan` (tasks.read, API 2.47): the parts the Operator would split this task into. */
export interface OperatorPlanPart {
  id: "code" | "tests" | "review" | "docs";
  goal: string;
  readOnly: boolean;
  dependsOn: OperatorPlanPart["id"][];
  effort: "low" | "medium" | "high" | null;
  modelStatus: "ranked" | "no-clear-winner" | "no-evidence" | "withheld-classification";
  proposal: { assistantId: string; model: string; effort?: string | null } | null;
  /** API 2.58: what a part without a proposal would run on, as things stand. */
  expected?: { assistantId: string; model: string; because?: "task-size"; size?: TaskSizeName; effort?: string } | null;
}
export interface OperatorPlan {
  taskId: string;
  planDigest: string;
  blockedBy: "required_app" | "parent_is_subtask" | "parent_started" | "already_split" | "not_splittable" | null;
  subtaskIds: string[];
  /** Exactly the subtasks an approval creates. */
  parts: OperatorPlanPart[];
  /** API 2.50: the independent review of the parts' work. Not a part: a person asks for it once the work is done. */
  review?: {
    goal: string;
    after: OperatorPlanPart["id"][];
    status: "expected" | "undecided" | "no-eligible-reviewer" | "no_repository" | "agent_lane_unsupported";
    reviewers: string[];
  } | null;
  /** API 2.53: who does what, and whether a second vendor is worth its quota. Null once the task is not a proposal any more. */
  team?: {
    tier: "solo" | "pair";
    because: Array<"review_requested" | "high_stakes" | "sensitive_area">;
    review: Pick<NonNullable<OperatorPlan["review"]>, "status" | "reviewers">;
    loop: { maxRounds: number; blockedBy: string | null; taskId: string | null };
  } | null;
  evidenceAsOf: string | null;
}

/** A non-2xx answer. `reason` and `body` carry what the plane said beyond the message (M2: `composer_disabled`, `composition_drift`). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly reason: string | undefined, readonly body: unknown,
    /** Seconds from the plane's `Retry-After` on a 429; null otherwise. */
    readonly retryAfter: number | null = null) {
    super(message);
    this.name = "ApiError";
  }
}

/** A read refused with 429, by the plane or by the browser's own gate while it waits out `Retry-After`. */
export const isRateLimited = (e: unknown): boolean => e instanceof ApiError && e.status === 429;

/**
 * Every read and write of the app. A GET goes through the read budget (`read-budget.ts`): one request
 * per URL in flight, and none while a 429's `Retry-After` runs. Writes are sent as they are.
 */
async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const read = (init?.method ?? "GET").toUpperCase() === "GET" && init?.body === undefined;
  if (!read) return write<T>(url, init);
  const wait = readGateRemaining();
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    throw new ApiError(`Too many reads. Retrying in ${seconds} s.`, 429, "client_backoff", {}, seconds);
  }
  return sharedRead(url, () => send<T>(url, init));
}

/**
 * A failed request as a sentence. A fetch that got no answer at all is a TypeError whose text differs per
 * browser ("Failed to fetch", "Load failed") and says nothing about what happened.
 */
export function failureText(e: unknown): string {
  if (e instanceof TypeError) return "The connection dropped before the plane's answer arrived.";
  const message = e instanceof Error ? e.message : String(e);
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

/** Waits before each repeat of a write whose answer was lost. */
const LOST_ANSWER_WAITS_MS = [500, 1_500];

/**
 * Repeats a write whose answer never arrived. Only for a request that stores nothing, or one that carries its
 * own key: the plane then returns the first answer instead of doing the work twice, or says the first one is still being handled.
 * An answer from the plane, including a refusal, is never repeated.
 */
export async function repeatLostWrite<T>(write: () => Promise<T>, waits: readonly number[] = LOST_ANSWER_WAITS_MS): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await write(); }
    catch (e) {
      const lost = e instanceof TypeError || (e instanceof ApiError && e.reason === "idempotency_in_progress");
      const wait = waits[attempt];
      if (!lost || wait === undefined) throw e;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

const newRequestKey = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * Every command goes out with its own key (API 2.59), so one whose answer was lost is asked for again and the
 * plane answers it without doing the work twice. A split-origin API and the gateway do not take the header; there only a
 * command that is safe by itself (`safeAlone`) is repeated.
 */
export function keyedWrite<T>(call: (headers: Record<string, string>) => Promise<T>, safeAlone = false): Promise<T> {
  const keyed = !isGatewayMode() && apiUrl("/api").startsWith("/");
  const headers: Record<string, string> = keyed ? { "idempotency-key": newRequestKey() } : {};
  return keyed || safeAlone ? repeatLostWrite(() => call(headers)) : call(headers);
}

const write = <T>(url: string, init?: RequestInit, safeAlone = false): Promise<T> =>
  keyedWrite((headers) => send<T>(url, { ...init, headers }), safeAlone);

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(url), {
    ...init,
    credentials: "include",
    // B2: unsafe requests on the private Web link carry the remote session's CSRF token (empty locally).
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers as Record<string, string> | undefined), ...csrfHeaders(init?.method) },
  });
  if (!res.ok) {
    if (res.status === 401) { emitAuthExpired(); throw new AuthExpiredError(); }
    const body: unknown = await res.json().catch(() => ({}));
    const detail = (body as { error?: string }).error ?? `HTTP ${res.status}`;
    const reason = (body as { reason?: unknown }).reason;
    const retryAfter = res.status === 429 ? retryAfterSeconds(res.headers.get("retry-after")) : null;
    if (res.status === 429 && (init?.method ?? "GET").toUpperCase() === "GET") noteRateLimited(retryAfter);
    throw new ApiError(detail, res.status, typeof reason === "string" ? reason : undefined, body, retryAfter);
  }
  return (await res.json()) as T;
}

// ---- M2 Composer (API 2.6) -------------------------------------------------------------------
// Served only when the plane runs with `composer.enabled`; otherwise every route below is a 404 with
// `reason: "composer_disabled"`. Shapes mirror apps/api `PreviewResponse`, `history()` and the S6 budget read.

/** `POST /api/tasks/:id/compose`: stages 1 to 5 over the real route(), nothing persisted but one attempt row. */
export interface CompositionPreview {
  decision: CompositionDecisionDraft;
  /** Null when the pipeline did not compose (`outcome.status` is `failed` or `skipped`). */
  specDraft: AgentSpecDraft | null;
  /** The model of this composition and which rule chose it (API 2.36). */
  modelSelection?: ModelReadout;
  compositionDigest: string | null;
  outcome: ComposerOutcome;
  attemptId: string;
  routingDecisionId: number | null;
  /** The registry was stale: synced once and recomposed. */
  resynced: boolean;
}

/** A composition nobody recorded: it belongs to a preview, so there is no attempt and no routing row to name. */
export type DraftComposition = Omit<CompositionPreview, "attemptId" | "routingDecisionId">;

/** `POST /api/tasks/preview` (API 2.57): what a mission would be. Nothing is stored until a create sends `draftId` back. */
export interface MissionPreview {
  draftId: string;
  explanation: RoutingExplanation;
  /** Null when the composer is off for this workspace. */
  composition: DraftComposition | null;
  estimate: TaskEstimate;
  plan: OperatorPlan;
}

/** The mission itself, as both a preview and a create take it. */
export interface MissionRequest { goal: string; requiredAppId?: string; constraints?: string[]; repoPath?: string; profile?: string; runAs?: "agent"; overrides?: { assistantId?: string }; conversationId?: string }

export interface CompositionAttempt {
  id: string;
  origin: string;
  routingDecisionId: number | null;
  compositionDigest: string | null;
  inputsDigest: string | null;
  outcome: "persisted" | "previewed" | "failed" | "skipped";
  reason: string | null;
  compositionRevisionId: string | null;
  createdAt: string;
}

export interface CompositionRevision {
  compositionRevisionId: string;
  bundleDigest: string;
  spec: AgentSpec;
  decision: CompositionDecision;
  createdAt: string;
}

/** One `GET /api/composition/memory-shadow` row (O6 S3): what stage 4 did with one pinned memory bundle and what `memory-shadow/v1` would do. Shadow only. */
export interface MemoryShadowRow {
  attemptId: string;
  bundleId: string | null;
  status: "scored" | "error";
  production: { action: string; reason: string | null } | null;
  shadow: { action: "keep" | "demote" | "unknown" | "drifted"; reason: string } | null;
  error: string | null;
  at: string;
}
export interface MemoryShadowRead { rule: string; taskId: string | null; rows: MemoryShadowRow[] }

/** `GET /api/tasks/:id/composition`. */
export interface CompositionHistory {
  taskId: string;
  revisions: CompositionRevision[];
  attempts: CompositionAttempt[];
  optIns: Array<{ assetId: string; digest: string; actor: string; at: string }>;
}

export interface BudgetRunSettlement extends SessionSettlement {
  runId: string;
  assistantId: string;
  compositionRevisionId: string | null;
  model: string | null;
  accounting: UsageAccountingMode;
}

/** `GET /api/tasks/:id/composition/budget`. Every figure is provisional: usage records may still arrive. */
export interface CompositionBudget {
  taskId: string;
  provisional: boolean;
  caps: BudgetCaps;
  consumed: TaskConsumption;
  remaining: BudgetCaps;
  exhausted: Array<"max_tokens" | "max_cost_usd">;
  latestRevision: null | {
    compositionRevisionId: string;
    caps: BudgetCaps;
    remaining: BudgetCaps;
    exhausted: Array<"max_tokens" | "max_cost_usd">;
  };
  runs: BudgetRunSettlement[];
  overruns: Array<BudgetOverrunPayload & { runId: string; seq: number }>;
}

/**
 * Submits one durable input. A 422 is NOT a transport failure: it carries the
 * persisted record of a message the plane refused, which the caller must show
 * rather than retry.
 */
const submitSessionInput = (sessionId: string, body: { clientMessageId: string; text: string }): Promise<SessionInput> =>
  keyedWrite((headers) => postSessionInput(sessionId, body, headers), true); // `clientMessageId` makes it one message

async function postSessionInput(sessionId: string, body: { clientMessageId: string; text: string }, headers: Record<string, string>): Promise<SessionInput> {
  const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/inputs`), {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", ...headers, ...csrfHeaders("POST") },
    body: JSON.stringify(body),
  });
  if (res.status === 401) { emitAuthExpired(); throw new AuthExpiredError(); }
  if (res.status !== 202 && res.status !== 422) {
    const failure: unknown = await res.json().catch(() => ({}));
    throw new Error((failure as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as SessionInput;
}

export const api = {
  workspace: () => req<Workspace>("/api/workspace"),
  missionIdeas: () => req<MissionIdea[]>("/api/mission-ideas"),
  missionIdeaTaskLinks: () => req<MissionIdeaTaskLink[]>("/api/mission-ideas/task-links"),
  /** The mission's place in the list. It never changes the mission. `keepalive`: one press and a closed page still saves. */
  placeMission: (id: string, patch: MissionPlacePatch) => write<{ taskId: string; place: MissionPlace }>(`/api/mission-places/${encodeURIComponent(id)}`, { method: "PUT", keepalive: true, body: JSON.stringify(patch) }, true),
  placeDone: (body: MissionPlacesDone) => write<MissionPlacesDoneResult>("/api/mission-places", { method: "PUT", keepalive: true, body: JSON.stringify(body) }, true),
  bringPlaces: (body: MissionPlaceImport) => write<MissionPlaceImportResult>("/api/mission-places/import", { method: "POST", body: JSON.stringify(body) }, true),
  saveMissionIdea: (id: string, draft: SaveMissionIdea) => req<MissionIdea>(`/api/mission-ideas/${encodeURIComponent(id)}`, {
    method: "PUT", body: JSON.stringify(draft),
  }),
  /** The client generates `clientMessageId` BEFORE the first attempt and reuses it. */
  sendSessionInput: submitSessionInput,
  // Explicit commands over the MESSAGE id. The plane answers 409 with a reason
  // when the record's own state forbids the command; that reason is shown as-is
  // rather than retried, because it is a fact about the record, not a blip.
  retrySessionInput: (messageId: string, expectedVersion?: number) =>
    req<SessionInput>(`/api/inputs/${encodeURIComponent(messageId)}/retry`, {
      method: "POST", body: JSON.stringify({ expectedVersion }),
    }),
  cancelSessionInput: (messageId: string, expectedVersion?: number) =>
    req<SessionInput>(`/api/inputs/${encodeURIComponent(messageId)}/cancel`, {
      method: "POST", body: JSON.stringify({ expectedVersion }),
    }),
  sessionInputs: (sessionId: string) =>
    req<{ inputs: SessionInput[]; nextCursor: string | null }>(`/api/sessions/${encodeURIComponent(sessionId)}/inputs`),
  /** Every message this workspace cannot account for, across sessions. */
  unresolvedInputs: () => req<{ inputs: SessionInput[] }>("/api/inputs/unresolved"),
  assistants: () => req<Assistant[]>("/api/assistants"),
  changes: () => req<CapabilityChange[]>("/api/assistants/changes"),
  syncAssistant: (id: string) => req<unknown>(`/api/assistants/${id}/sync`, { method: "POST" }),
  installedAgents: () => req<InstalledApp[]>("/api/installed-agents"),
  setInstalledAgentEnabled: (id: string, enabled: boolean) =>
    req<{ ok: true }>(`/api/installed-agents/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`, { method: "POST" }),
  availableApps: () => req<AvailableApp[]>("/api/installed-agents/available"),
  /** `install` has Cockpit install that version first. Both let missions use it, and no other version. */
  approveApp: (id: string, packageDigest: string, action: "install" | "approve") =>
    req<{ ok: true }>(`/api/installed-agents/${encodeURIComponent(id)}/${action}`, { method: "POST", body: JSON.stringify({ packageDigest }) }),
  toolRegistry: () => req<ToolRegistry>("/api/registry/assets"),
  toolChanges: async () => (await req<{ changes: ToolChange[] }>("/api/registry/changes")).changes,
  toolPowers: () => req<ToolPowers>("/api/cockpit/tools"),
  /** `digest` names the version that was shown. If the tool changed since, nothing happens. */
  changeTool: (id: string, action: ToolAction, digest: string) =>
    req<{ ok: true }>(`/api/cockpit/tools/${encodeURIComponent(id)}/${action}`, { method: "POST", body: JSON.stringify({ digest }) }),
  restoreTool: (trashId: string) => req<{ ok: true }>(`/api/cockpit/trash/${encodeURIComponent(trashId)}/restore`, { method: "POST" }),
  /** Cockpit reads the newest version and checks it. Nothing is installed. It can take two minutes. */
  lookAtTool: (id: string, digest: string) => req<ToolLook>(`/api/cockpit/tools/${encodeURIComponent(id)}/look`, { method: "POST", body: JSON.stringify({ digest }) }),
  lookAtFind: (id: string, path?: string) => req<ToolLook>(`/api/cockpit/finds/${encodeURIComponent(id)}/look`, { method: "POST", body: JSON.stringify({ path }) }),
  installLook: (look: string) => req<{ ok: true }>(`/api/cockpit/looks/${encodeURIComponent(look)}/install`, { method: "POST" }),
  dismissFind: (id: string) => req<{ ok: true }>(`/api/cockpit/finds/${encodeURIComponent(id)}/dismiss`, { method: "POST" }),
  cockpitHealth: () => req<CockpitHealth>("/api/cockpit/health"),
  cockpitMemory: () => req<CockpitMemory>("/api/cockpit/memory"),
  cockpitFinds: () => req<CockpitFinds>("/api/cockpit/finds"),
  cockpitFind: (id: string) => req<FindWords>(`/api/cockpit/finds/${encodeURIComponent(id)}`),
  cockpitInstructions: () => req<CockpitInstructions>("/api/cockpit/instructions"),
  /** Until when a waiting pull request is put off, or null to bring it back. GitHub is never told. */
  pullLater: (name: string, number: number, laterUntil: string | null) => write<{ laterUntil: string | null }>(`/api/pull-requests/${encodeURIComponent(name)}/${number}/later`, { method: "PUT", keepalive: true, body: JSON.stringify({ laterUntil }) }, true),
  waitingPulls: () => req<WaitingPulls>("/api/pull-requests/waiting"),
  cockpitUsage: () => req<CockpitUsage>("/api/cockpit/usage"),
  version: () => req<InstalledVersion>("/api/version"),
  runtimeCatalog: () => req<RuntimeCatalog>("/api/runtimes/catalog"),
  /** Reads saved experiment state only; it never launches a provider request. */
  providerLabStatus: () => req<ProviderLabStatus>("/api/provider-lab/status"),
  /** Credential-free, quota-free conformance probe; never starts a generation. */
  testAssistant: (id: string) => req<ConformanceResult>(`/api/assistants/${encodeURIComponent(id)}/test`, { method: "POST" }),
  /** Operator overlay only: removes the assistant from future routing; config is never written. */
  disableAssistant: (id: string) => req<OperatorStateChange>(`/api/assistants/${encodeURIComponent(id)}/disable`, { method: "POST" }),
  /** Clears the operator overlay and nothing else: a config-disabled assistant stays disabled. */
  enableAssistant: (id: string) => req<OperatorStateChange>(`/api/assistants/${encodeURIComponent(id)}/enable`, { method: "POST" }),
  runNow: (id: string, generation: number) => req(`/api/tasks/${id}/run-now`, { method: "POST", body: JSON.stringify({ generation }) }),
  schedulerStatus: () => req<SchedulerStatus>("/api/scheduler/status"),
  // K5. Queue order, backlog count and the active occurrence task all come from
  // the plane — the browser renders the order it is given and computes none.
  schedules: () => req<Schedule[]>("/api/schedules"),
  /** API 2.66: seven days of planned and recorded runs, cut at midnight in `timezone`. */
  scheduleWeek: (timezone?: string) => req<ScheduleWeek>(`/api/schedules/runs${timezone ? `?${new URLSearchParams({ timezone })}` : ""}`),
  /** Autopilot state v1 (read-only contract): booked windows, the next opening, status. */
  autopilotState: () => req<AutopilotStateV1>("/api/autopilot/state"),
  schedule: (id: string) => req<Schedule & { occurrences: ScheduleOccurrence[]; queuedOccurrences: ScheduleOccurrence[] }>(`/api/schedules/${id}`),
  setOverlap: (id: string, overlap: ScheduleOverlap) =>
    req<Schedule>(`/api/schedules/${id}`, { method: "PATCH", body: JSON.stringify({ overlap }) }),
  attachWait: (id: string, wait: { kind: "time" | "quota"; notBefore: string; reason?: string }) =>
    req<TaskWait>(`/api/tasks/${id}/wait`, { method: "POST", body: JSON.stringify(wait) }),
  tasks: () => req<TaskSummary[]>("/api/tasks"),
  task: (id: string) => req<TaskDetail>(`/api/tasks/${id}`),
  createTask: (body: MissionRequest & { wait?: { kind: "time"; notBefore: string }; sourceIdea?: MissionIdeaSource; idempotencyKey?: string; draftId?: string }) =>
    write<{ taskId: string; replayed?: boolean; conversationId?: string }>("/api/tasks", { method: "POST", body: JSON.stringify(body) }, !!body.idempotencyKey),
  /** `on` asks what the mission would be on another agent. It stores nothing, so a lost answer is simply asked for again. */
  previewTask: (body: MissionRequest & { on?: string }) =>
    write<MissionPreview>("/api/tasks/preview", { method: "POST", body: JSON.stringify(body) }, true),
  /** conversation-v1 (API 2.42): the chat a mission belongs to, root first. Any mission id answers for its chat. */
  conversation: (id: string) => req<Conversation>(`/api/conversations/${encodeURIComponent(id)}`),
  route: (id: string, assistantId?: string) =>
    req<RoutingExplanation>(`/api/tasks/${id}/route`, {
      method: "POST",
      body: JSON.stringify({ assistantId }),
    }),
  /**
   * With the composer on, `compositionDigest` makes the start confirm exactly the composition the
   * operator was shown: a re-run that does not reproduce it is a 409 `composition_drift`.
   */
  start: (id: string, assistantId?: string, compositionDigest?: string, guard: StartGuard = {}) =>
    write<{ runId?: string; queued?: boolean; reason?: string; assistantId: string; composition?: { outcome: CompositionAttempt["outcome"]; reason: string | null; compositionRevisionId: string | null } | null }>(`/api/tasks/${id}/start`, {
      method: "POST",
      body: JSON.stringify({
        ...(isGatewayMode() ? (assistantId ? { assistantId } : {}) : { assistantId }),
        ...(compositionDigest ? { compositionDigest } : {}),
        ...(guard.confirm ? { confirm: guard.confirm } : {}),
        ...(guard.idempotencyKey ? { idempotencyKey: guard.idempotencyKey } : {}),
      }),
    }, !!guard.idempotencyKey),
  compose: (id: string, assistantId?: string) =>
    req<CompositionPreview>(`/api/tasks/${id}/compose`, {
      method: "POST",
      body: JSON.stringify(assistantId ? { overrides: { harness_model: { assistantId } } } : {}),
    }),
  composition: (id: string) => req<CompositionHistory>(`/api/tasks/${id}/composition`),
  taskPlan: (id: string) => req<OperatorPlan>(`/api/tasks/${id}/plan`),
  /** Creates exactly the plan with this digest, or nothing. It starts none of the parts. `reviewLoop` also approves the loop on the last one. */
  approveTaskPlan: (id: string, planDigest: string, reviewLoop = false) =>
    req<{ taskId: string; planDigest: string; parts: Array<{ taskId: string }> }>(`/api/tasks/${id}/plan`, { method: "POST", body: JSON.stringify({ planDigest, ...(reviewLoop ? { reviewLoop } : {}) }) }),
  estimate: (id: string) => req<TaskEstimate>(`/api/tasks/${id}/estimate`),
  recordedEstimates: (id: string) => req<RecordedEstimates>(`/api/tasks/${id}/estimates/recorded`),
  estimateBreakdown: (id: string) => req<EstimateBreakdown>(`/api/tasks/${id}/estimate/breakdown`),
  memoryShadow: (id: string) => req<MemoryShadowRead>(`/api/composition/memory-shadow?taskId=${encodeURIComponent(id)}`),
  compositionBudget: (id: string) => req<CompositionBudget>(`/api/tasks/${id}/composition/budget`),
  events: (id: string) => req<TaskEvent[]>(`/api/tasks/${id}/events`),
  routing: (id: string) =>
    req<Array<{ id?: number; chosen: string | null; at: string; explanation: RoutingExplanation }>>(
      `/api/tasks/${id}/routing`,
    ),
  /** `answers` replies to an agent's question; `remember` allows the same action until this run ends. */
  approve: (id: string, requestId: string, approved: boolean, reply: { answers?: string[]; remember?: boolean } = {}) =>
    req<{ ok: true }>(`/api/tasks/${id}/input`, {
      method: "POST",
      body: JSON.stringify({ kind: "approval", requestId, approved, ...reply }),
    }),
  /** Takes "always" back: the next such action asks again. */
  forgetApproval: (id: string, requestId: string) =>
    req<{ ok: true }>(`/api/tasks/${id}/input`, { method: "POST", body: JSON.stringify({ kind: "approval.forget", requestId }) }),
  cancel: (id: string) => req<{ ok: true }>(`/api/tasks/${id}/cancel`, { method: "POST" }),
  checkpoint: (id: string) =>
    req<{ id: string; gitRef: string | null; at: string }>(`/api/tasks/${id}/checkpoint`, {
      method: "POST",
    }),
  checkpoints: (id: string) =>
    req<Array<{ id: string; reason: string; at: string; gitRef: string | null }>>(
      `/api/tasks/${id}/checkpoints`,
    ),
  restart: (id: string) => req<unknown>(`/api/tasks/${id}/restart`, { method: "POST" }),
  /** Takes a finished result as it is, although its checks did not pass. The mission is then done. */
  acceptResult: (id: string, runId: string) => req<{ ok: true }>(`/api/tasks/${id}/result/accept`, { method: "POST", body: JSON.stringify({ runId }) }),
  /** Sends it back with what to fix; the work continues where it stopped. */
  fixResult: (id: string, runId: string, note: string) => req<{ ok: true }>(`/api/tasks/${id}/result/fix`, { method: "POST", body: JSON.stringify({ runId, note }) }),
  handoff: (id: string, to?: string) =>
    // A task that still owes a K4b pool claim is not started by the handoff: it
    // re-enters the scheduler and starts when the pool can grant the slot.
    req<{ runId: string; assistantId: string } | { deferred: "resource"; resource: string; units: number } | { deferred: "continuation"; reason: string }>(`/api/tasks/${id}/handoff`, {
      method: "POST",
      body: JSON.stringify({ to }),
    }),
  handoffs: (id: string) =>
    req<
      Array<{
        id: string;
        trigger: string;
        at: string;
        from_assistant: string | null;
        to_assistant: string | null;
      }>
    >(`/api/tasks/${id}/handoffs`),
  models: () =>
    req<{ catalogRevision: string; models: CatalogModel[]; refreshes: Array<{ source: string; status: string; detail: string | null; finishedAt: string }>; priceProposals?: ModelPriceProposal[]; sizeTables?: SizeTableRecheck[]; clearTasks?: ClearTaskStatus }>(
      "/api/models",
    ),
  approvePrices: (proposals: string[]) =>
    req<{ approved: ModelPriceProposal[]; priceProposals: ModelPriceProposal[] }>("/api/models/prices/approve", { method: "POST", body: JSON.stringify({ proposals }) }),
  refreshModels: () => req<{ attempts: Array<{ source: string; status: string; entries: number; detail?: string }> }>("/api/models/refresh", { method: "POST" }),
  cooldowns: () =>
    req<Array<{ assistantId: string; reason: string; until: string }>>("/api/cooldowns"),
  startParallel: (id: string, assistants: string[], mode: "compare" | "race") =>
    req<{ runs: Array<{ runId: string; assistantId: string }> }>(`/api/tasks/${id}/parallel`, {
      method: "POST",
      body: JSON.stringify({ assistants, mode }),
    }),
  comparison: (id: string) => req<Comparison>(`/api/tasks/${id}/comparison`),
  resolveComparison: (id: string, winnerRunId: string, reason?: string) =>
    req<{ mergedRef: string | null }>(`/api/tasks/${id}/comparison/resolve`, {
      method: "POST",
      body: JSON.stringify({ winnerRunId, reason }),
    }),
  sessions: (taskId: string) => req<SessionSummary[]>(`/api/tasks/${taskId}/sessions`),
  taskContext: (id: string) => req<TaskContext>(`/api/tasks/${id}/context`),
  session: (id: string) => req<SessionDetail>(`/api/sessions/${id}`),
  verification: (id: string) => req<SessionVerification>(`/api/sessions/${id}/verification`),
  sessionsByGroup: (groupId: string) =>
    req<SessionSummary[]>(`/api/sessions?groupId=${encodeURIComponent(groupId)}`),
  sessionsByParent: (parentTaskId: string) =>
    req<SessionSummary[]>(`/api/sessions?parentTaskId=${encodeURIComponent(parentTaskId)}`),
  provenance: (id: string) => req<TaskProvenance>(`/api/tasks/${encodeURIComponent(id)}/provenance`),
  taskLinks: (id: string) => req<TaskLinks>(`/api/tasks/${encodeURIComponent(id)}/links`),
  taskReviews: (id: string) => req<TaskReviews>(`/api/tasks/${encodeURIComponent(id)}/reviews`),
  /** Starts a read-only run on the task's finished commit. Without a named assistant the plane picks an independent one. */
  startReview: (id: string, assistantId?: string) =>
    req<{ reviewTaskId: string }>(`/api/tasks/${encodeURIComponent(id)}/reviews`, { method: "POST", body: JSON.stringify(assistantId ? { assistantId } : {}) }),
  /** API 2.52: reviews and fixes in turn until a review passes or a limit is met. */
  startReviewLoop: (id: string) => req<ReviewLoop>(`/api/tasks/${encodeURIComponent(id)}/review-loop`, { method: "POST", body: "{}" }),
  stopReviewLoop: (id: string) => req<ReviewLoop>(`/api/tasks/${encodeURIComponent(id)}/review-loop/stop`, { method: "POST" }),
  /** API 2.83: where a followed mission's pull request stands, as the plane last read it. Both changes answer with the same. */
  missionFollow: (id: string) => req<MissionFollowView>(`/api/tasks/${encodeURIComponent(id)}/follow`),
  followMission: (id: string) => req<MissionFollowView>(`/api/tasks/${encodeURIComponent(id)}/follow`, { method: "POST" }),
  stopFollowing: (id: string) => req<MissionFollowView>(`/api/tasks/${encodeURIComponent(id)}/follow/stop`, { method: "POST" }),
  /** API 2.49: starts a task that fixes what this review found, from the commit it read. */
  startReviewFix: (id: string, reviewId: string, assistantId?: string) =>
    req<{ fixTaskId: string }>(`/api/tasks/${encodeURIComponent(id)}/reviews/${encodeURIComponent(reviewId)}/fix`, { method: "POST", body: JSON.stringify(assistantId ? { assistantId } : {}) }),
};

/**
 * tlm-02a: `GET /api/tasks/:id/provenance` (API 2.12, sessions.read), as the plane serves it.
 * The plane makes every join and labels where it came from: a stored key, `inferred` (a fixed,
 * stated rule in `inferenceRules`) or `unrecorded`. The Web prints the joins; it never makes one.
 */
export type ProvenanceJoinSource =
  | "execution_request" | "dispatch" | "handoff_record" | "handoff_envelope" | "checkpoint" | "inferred" | "unrecorded";
export interface ProvenanceContinuation {
  runId: string | null; assistantId: string | null; source: ProvenanceJoinSource;
  checkpointId: string | null; handoffId: string | null; envelopeId: string | null;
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
  launch: {
    kind: "scheduler" | "handoff" | "parallel" | "operator";
    dispatch: { id: string; origin: string; phase: string; generation: number } | null;
    handoffTrigger: string | null;
  };
  routingDecision: { id: number | null; source: ProvenanceJoinSource; chosenAssistantId: string | null; at: string | null };
  continuedFrom: ProvenanceContinuation | null;
  /** API 2.25 evidence edges; absent on an older plane, null when no record holds them. */
  verification?: {
    verificationRunId: string; state: "ready" | "claimed" | "completed" | "interrupted"; passed: boolean | null;
    testedSha: string | null; freshness: "current" | "stale" | "unknown"; staleReasons: Array<"head_moved" | "superseded_by_acceptance">;
  } | null;
  executionAttempt?: { attemptId: string; kind: string; state: string; exitProof: string | null } | null;
  usage?: ProvenanceUsage | null;
}
/** API 2.25: tokens as the adapter reported them; an unreported field is null, never 0. */
export interface ProvenanceUsage { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheReadShare: number | null }
export interface HandoffProvenance {
  id: string;
  record: "handoff" | "envelope_only";
  trigger: string | null;
  at: string;
  checkpointId: string | null;
  from: { runId: string | null; assistantId: string | null; source: ProvenanceJoinSource };
  to: { runId: string | null; assistantId: string | null };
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
  /** The plane's `INFERENCE_RULES`: the stated rule each `inferred` join follows. */
  inferenceRules: { routingDecision: string; predecessor: string };
  /** API 2.25: the Autopilot records of the task's attempt; null for an operator task. */
  autopilot?: {
    attemptId: string;
    acceptance: Array<{ acceptanceRunId: string; runNo: number; sha: string | null; state: string; reason: string | null; endedAt: string | null }>;
    publication: { publicationId: string; state: string; verifiedSha: string; head: string; prNumber: number | null; prUrl: string | null } | null;
  } | null;
  /** API 2.25: the task's tokens over the runs that reported usage. */
  usage?: ProvenanceUsage & { runsReporting: number; runsTotal: number };
}

/**
 * tlm-02b: `GET /api/tasks/:id/links` (API 2.13, tasks.read). `operator` evidence is a stored
 * claim the plane never checks against GitHub; autopilot evidence is derived at read time.
 */
export type TaskLinkEvidence =
  | { source: "operator"; linkId: string; relation: "tracks" | "implements" | "closes" | "related"; note: string | null; createdBy: string | null; createdAt: string }
  | { source: "autopilot_publication"; publicationId: string; attemptId: string; state: string; head: string; base: string; verifiedSha: string; at: string }
  | { source: "autopilot_duplicate"; publicationId: string; attemptId: string; prState: string; at: string };
export interface TaskLink { kind: "issue" | "pull_request"; repo: string; number: number; url: string; evidence: TaskLinkEvidence[] }
export interface TaskLinks { taskId: string; links: TaskLink[] }

export interface SessionVerification {
  sessionId: string;
  revisions: Array<{
    id: string;
    sessionId: string;
    executionRequestId: string;
    revision: number;
    supersedesRevisionId: string | null;
    planFingerprint: string;
    plan: unknown | null;
    reason: "initial" | "post_change" | "recovery";
    createdAt: string;
  }>;
  runs: Array<{
    id: string;
    sessionId: string;
    executionRequestId: string;
    planRevisionId: string;
    state: "ready" | "claimed" | "completed" | "interrupted";
    claimedAt: string | null;
    evaluation: unknown | null;
    artifacts: unknown;
    interruptionReason: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
}

/** M14 K9 — `GET /api/tasks/:id/context`. KNOWN (occupancy + window + source +
 * freshness) or UNAVAILABLE. No percentage without a fresh, known effective window. */
export interface TaskContext {
  status: "known" | "unavailable";
  sessionId?: string;
  reason?: string;
  capability?: {
    occupancy: "provider-reported" | "estimated" | "unavailable";
    effectiveWindow: "provider-reported" | "catalog" | "unavailable";
    compact: "provider-command" | "none";
    autoManagement: "provider" | "none";
    autoManagementDetail?: string;
    observesAutoCompaction: boolean;
  };
  observation?: {
    sequence: number;
    observedAt: string;
    occupancyTokens?: number;
    occupancySource: "provider-reported" | "estimated" | "unavailable";
    estimator?: { name: string; version: string };
    effectiveWindowTokens?: number;
    effectiveWindowSource: "provider-reported" | "catalog" | "unavailable";
    advertisedMaxTokens?: number;
    pressure?: number;
    freshness: "live" | "stale";
    breakdown?: Array<{ category: string; tokens: number }>;
  };
  autoCompaction?: { observed: boolean; count: number; lastAt?: string; trigger?: string };
  /** K11 — bounded checkpoint-backed clean-session continuation state. */
  continuation?: {
    number: number;
    limit: number;
    reason: string;
    checkpointId?: string;
    predecessorSessionId?: string;
    successorSessionId?: string;
    waitingReason?:
      | "continuation_evidence_missing"
      | "continuation_limit_reached"
      | "continuation_no_progress"
      | "successor_immediately_critical";
  };
}

/** One row of the Execution Harness session list for a task (§11 drill-down). */
export interface SessionSummary {
  sessionId: string;
  executionRequestId: string;
  assistantId: string;
  /** Primary session vocabulary (§5). */
  sessionState: string;
  /** Legacy `runs.state`, still served during the dual-field window. */
  state: string;
  attempt: number;
  providerStartAcked: boolean;
  cancelRequested: boolean;
  settlementOwner: string | null;
  correlation: { parentTaskId: string | null; groupId: string | null };
  startedAt: string | null;
  endedAt: string | null;
}

/**
 * One check of `verification.result` (core `VerificationCheckResult`). `status`
 * is absent on legacy results, where `passed` alone is the truth; `skipped` and
 * `blocked` arrive with `passed: false` and their reason in `summary`.
 */
export interface VerificationCheckView {
  checkId?: string;
  name: string;
  passed: boolean;
  required: boolean;
  summary: string;
  status?: VerificationCheckStatus;
}

export interface VerificationView {
  passed: boolean;
  checks: VerificationCheckView[];
}

export interface SessionResult {
  outcome: "completed" | "failed" | "cancelled" | "timed_out" | "yielded";
  terminalState: string;
  failure?: { kind: string; retryable: boolean; message: string };
  verification?: VerificationView;
  /** Optional in the type because a corrupt durable row can be missing it. */
  enforcement?: { tools: string; budget: string; isolation: string };
  usage?: { inputTokens?: number; outputTokens?: number; accounting: string };
  checkpoint?: { attempted: boolean; committed: boolean; checkpointId?: string; gitRef?: string };
}

export interface SessionRequestView {
  id: string;
  attempt: number;
  assistantId: string;
  model: { id: string } | null;
  routingDecisionRef: string;
  requestFingerprint: string;
  fingerprintAlgorithm: string;
  promptSource: "fresh" | "handoff" | "resume";
  promptSourceRef: string | null;
  originEnvelopeId: string | null;
  superseded: boolean;
  policy: Record<string, unknown> | null;
  verification: unknown;
  origin: { kind: string; envelopeId?: string; sessionId?: string; checkpointId?: string } | null;
  createdAt: string;
}

export interface SessionDetail extends Omit<SessionSummary, "correlation"> {
  taskId: string;
  version: number;
  providerSessionRef: string | null;
  lease: { expiresAt: string | null } | null;
  /** null when the request row is missing/corrupt. */
  correlation: { parentTaskId: string | null; groupId: string | null } | null;
  request: SessionRequestView | null;
  /** verification + enforcement live inside `result`, not duplicated. */
  result: SessionResult | null;
  checkpoints: Array<{ id: string; reason: string; gitRef: string | null; diffStat: string | null; at: string }>;
  handoffEnvelopes: Array<{ id: string; state: string; checkpointId: string; reason: string }>;
  approvals: Array<{ id: string; providerRequestId: string; state: string; decision: string | null;
    /** API 2.59. What "always" would cover, and whether it holds now. */
    rememberable?: "command" | "edits" | null; remembered?: boolean }>;
  audit: Array<{ seq: number; ts: string; type: string; summary: string; payload: unknown }>;
}

export interface Competitor {
  runId: string;
  assistantId: string;
  state: string;
  outcome: string | null;
  branch: string | null;
  durationMs: number | null;
  usage: { inputTokens?: number; outputTokens?: number } | null;
  tests: { passed?: number; failed?: number } | null;
  diff: { diffStat: string; changedFiles: string[]; insertions: number; deletions: number } | null;
}

export interface Comparison {
  mode: string;
  decided: { winnerRunId: string | null; decidedBy: string; mergedRef: string | null; at: string } | null;
  competitors: Competitor[];
}

import { AuthExpiredError, emitAuthExpired } from "./auth.js";
import { csrfHeaders } from "./auth/remote.js";
import { noteRateLimited, readGateRemaining, retryAfterSeconds, sharedRead } from "./read-budget.js";
