import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { ensureCredential } from "./auth/credential-file.js";
import { accountCatalogProblems, type AccountCatalog } from "./modules/account-catalog.js";
import { resolveAccounts, type ResolvedAccountsConfig } from "./modules/accounts.js";
import { DEFAULT_MAX_SUBTASKS } from "./modules/subtasks.js";
import { MAX_TASK_JUDGE_DAILY_USD } from "./modules/task-judge-budget.js";
import { resolvePublicRemoteAuth, resolveRemoteAuth, type PublicRemoteAuthConfig, type RemoteAuthConfig } from "./auth/remote/config.js";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { PERSONAL_SCHEDULING_POLICY, TASK_KINDS, WORK_SCHEDULING_POLICY, type TaskKind, runtimeConfigProblems, schedulingPolicyProblems, type McpToolAccess, type McpToolPolicy, type SchedulingPolicy, runtimeKindFor, TASK_EFFORT_LEVELS, TASK_SIZES, type SizeTableOverrides, type ClearRuleScope } from "@agent-plane/core";

/**
 * Workspace instance configuration (revised architecture §1).
 * A workspace IS an instance: one config dir + one DB file per workspace,
 * selected at boot. Nothing here ever holds provider credentials —
 * provider CLIs/SDKs authenticate in place.
 */
export interface AssistantConfig {
  /** A core `RUNTIME_KINDS` provider: anthropic | openai | openrouter | cursor | bedrock | fake (dev). Checked at load. */
  provider: string;
  enabled?: boolean;
  /**
   * Which kind of account this assistant runs under (`api`, `subscription`, …),
   * matched against a K7 price row's `appliesTo.accountKind`. Operator-declared
   * `local-config` evidence and the ONLY proof of account identity we have: with
   * it absent, an account-specific tariff is NOT applicable and the cost
   * dimension has no evidence rather than a guessed one (§4.4.5).
   */
  accountKind?: string;
  accountCatalog?: AccountCatalog;
  /** Task classes verified for this runtime. For Bedrock, servingModel names the model pinned by its deployed qualifier. */
  costRouting?: { taskKinds: TaskKind[]; servingModel?: string };
  /**
   * Provider-specific settings. Bedrock needs the deployed AgentCore agent to
   * invoke (it is a hosting platform, not a discoverable assistant), so that
   * comes from configuration rather than capability discovery.
   */
  options?: Record<string, unknown>;
}

/** How far an assistant may act before it must ask (arch §12.7). */
export type ApprovalMode = "auto-approve" | "prompt-on-escalation" | "read-only";

/** Operator attestation that the pinned root test script requires this installed native addon. */
export interface NativeTestDependency {
  repoPath: string;
  binary: string;
  packageJsonSha256: string;
  lockfileSha256: string;
}

export interface WorkspaceConfig {
  workspace: string;
  api: {
    /** Bind host. Keep 127.0.0.1 unless auth is added first (arch §12.6). */
    host: string;
    port: number;
    auth: { bootstrapTtlSeconds: number; sessionTtlSeconds: number; rotationGraceSeconds: number };
    /**
     * B2: the second loopback listener for the private Web link (Tailscale Serve target). Absent = no
     * remote listener. The local listener above is unchanged either way (D-B). See auth/remote/config.ts.
     */
    remote?: RemoteAuthConfig;
    publicRemote?: PublicRemoteAuthConfig;
  };
  /** Assistant environments this workspace instance may route to. */
  assistants: Record<string, AssistantConfig>;
  /** Absolute repo paths tasks may touch. Empty = refuse all coding tasks. */
  repoAllowlist: string[];
  policy: {
    /** Applied to every run this instance starts. */
    approvalMode: ApprovalMode;
    /**
     * A4 (owner decision 2026-12-12): per run, the total time spent awaiting approval answers
     * that does not count against the run limit. Once it is used up, the pending approval
     * expires and the run is cancelled (never approved). Default two hours (`approvalWaitMsFor`).
     * Autopilot launches bounded by a window or budget get none: their end is absolute.
     */
    approvalWaitMs?: number;
    /**
     * itay, 2026-12-26: `pnpm install --frozen-lockfile` in a mission's own worktree needs no yes while its package
     * files are the same as on main (`install-rule.ts`). On by default; `false` asks every time.
     */
    approveMainInstall?: boolean;
    /** Optional, one exact allowlisted repository per entry. Grants no command execution. */
    nativeTestDependencies?: NativeTestDependency[];
  };
  failover: {
    auto: boolean;
    softThresholdPct: number;
    triggers: string[];
  };
  scheduler?: {
    enabled: boolean;
    maxAutoWakes?: number;
    /**
     * Optional idle quota probes (K3). Off by default: a probe reads the
     * provider's own credential file and calls an account-specific endpoint,
     * so the operator opts in per workspace.
     */
    quotaProbe?: boolean;
    /**
     * K4b named resource pools: pool name -> capacity in units. Empty by default;
     * an undeclared pool cannot be waited on, because a slot count we invented
     * would not be honest. Capacity is re-read at every wake, so an operator edit
     * plus restart is the whole change protocol — no pool CRUD surface.
     *
     * ponytail: only tasks that DECLARE a resource wait claim units; a plain start
     * consumes nothing. Per-launch accounting needs every caller to declare intent,
     * which is a larger slice than K4b.
     */
    resources?: Record<string, number>;
    /**
     * P0-3 (auto-copilot plan §C.2.6): the host gate's floors, per pool, under their own key so
     * the numeric `resources` format stays as it is. Observation only; see `host-admission.ts`.
     */
    admission?: Record<string, AdmissionConfig>;
  };
  /**
   * C6: user schedules. Optional; absent keeps the behaviour from before C6.
   *
   * `maxFiresPerDay` caps how many tasks all `user` schedules together may start in one day.
   * An occurrence that comes due (or a queued occurrence whose turn comes) once the cap is used
   * is recorded `skipped-cap` and starts nothing. `system` schedules and Autopilot windows (which
   * have their own `maxItems`) are not counted. The day is the operator's calendar day in
   * `scheduling.timezone` (the workspace default when unset), not UTC: a nightly run at
   * 01:00 Jerusalem time is 23:00 UTC the day before, and a UTC day would bill it there.
   */
  schedules?: { maxFiresPerDay?: number };
  sync: {
    /** Local hour (0-23) for the daily capability sync. */
    dailyHour: number;
  };
  /**
   * M4 registry federation. Off by default: when enabled the plane reads
   * Cockpit's registry v1 API (loopback, bearer token) on boot and in the daily
   * sync, and caches asset metadata. It never scrapes ~/.claude itself.
   */
  registry?: {
    cockpit?: {
      enabled?: boolean;
      /** Cockpit origin, loopback only, e.g. http://127.0.0.1:8787. */
      baseUrl?: string;
      /** Absolute path of Cockpit's registry token file (0600, same uid, not a symlink). */
      tokenPath?: string;
      /** Absolute path of Cockpit's management token file, with the same rules. Without it the Tools page only looks. */
      manageTokenPath?: string;
      /** A cached snapshot older than this is reported stale. */
      maxCacheAgeHours?: number;
    };
  };
  /**
   * M2 Composer. Everything is off or empty by default: with `enabled` false
   * nothing reads, writes or branches on any other key here, so intake, start,
   * the scheduler and failover behave exactly as before the Composer existed.
   * Unknown keys inside this section are a config error (a typo in a policy
   * key must not silently fall back to a default).
   */
  composer?: {
    enabled?: boolean;
    /** When true, a start that cannot produce a composition revision is refused (422) instead of running route-only. */
    requireRevision?: boolean;
    assets?: {
      /** Positive integer; default 3. */
      maxSkills?: number;
      /** Positive integer; default 2. MCP servers attached per revision (M3 S4). */
      maxMcpServers?: number;
      /** Registry assets the workspace pre-approves, pinned by digest (`sha256:<64 hex>`). Default []. */
      allowlist?: Array<{ id: string; digest: string }>;
    };
    context?: {
      fragments?: { default?: string[]; byRepository?: Record<string, string[]> };
      /** Pinned memory bundles. Default []. */
      memoryBundles?: Array<{ id: string; digest: string; reason: string }>;
      /** Characters per token used to ESTIMATE context size; `default` 3.5, each value > 0 and <= 16. */
      charsPerToken?: { default?: number; byModel?: Record<string, number> };
      /** Positive integer; default 12000. */
      tokenBudget?: number;
    };
    policy?: {
      /** Approval mode a task of each risk class must run under. Default { high: "prompt-on-escalation" }; user keys overlay it. */
      riskPermission?: Partial<Record<"low" | "normal" | "high", ApprovalMode>>;
      /** Whether a revision may request ambient (non-isolated) provisioning. Default false. */
      permitAmbient?: boolean;
      /** M3 S2: whether a revision may bind a `partial` profile (machine-global config stays visible). Default false; `permitAmbient` implies it. */
      permitPartial?: boolean;
      budget?: { maxTokens?: number; maxCostUsd?: number; maxRuntimeMs?: number };
    };
  };
  /**
   * M12 model intelligence (K13). The catalog, its benchmark evidence and the
   * shadow recommendations are always readable; this block only controls
   * whether a recommendation may ever become an execution decision.
   */
  models?: {
    costRouting?: { preferLowerCost?: boolean; maxTaskUsd?: number };
    /**
     * Small, low-risk tasks run on a lighter model of the chosen assistant (`task-size-v1`). On unless
     * this is `false`; a pinned model always wins. It reads the request's text only, so it is not K13
     * and has none of its gates.
     */
    smallTaskRule?: boolean;
    /**
     * A clear task (`task-clear-v1`) on Claude Code runs on Sonnet first, and on Opus in a new session when the
     * plane's checks fail. Off unless this is `true`. It stops by itself when more than 3 of its first 10
     * missions needed Opus, and stays stopped for that rule version. Independent of `smallTaskRule`.
     * `with-checks` (API 2.86) does the same for every normal task whose project has checks, clear or not. Those
     * missions are counted, and stopped, apart from the clear ones.
     */
    clearTaskRule?: boolean | "with-checks";
    /**
     * Changes to the size table (`SIZE_TABLES`) for one Claude Code or Codex assistant, by its id:
     * `{ personal-claude: { hard: { effort: high }, small: { model: haiku } } }`. Sizes: small, normal,
     * hard. Effort: low, medium or high; the levels above are chosen per task by a person.
     */
    taskSizes?: Record<string, SizeTableOverrides>;
    selection?: {
      /**
       * Automatic model selection. Default FALSE and fail-closed: shadow is the
       * shipped mode. Setting it true is necessary but NOT sufficient — every
       * gate in §4.4.3 must also hold (`evaluateActivationGate`).
       */
      enabled?: boolean;
      /**
       * Operator attestation, ISO 8601: "I reviewed the shadow log". The gate
       * additionally requires that the log already spanned a week when it was
       * signed, and that the attestation is under 30 days old.
       */
      shadowReviewedAt?: string;
      /**
       * Operator/CI attestation, ISO 8601: the K8 egress + security test was
       * green on this build. An attestation, not a proof — which is exactly why
       * it expires after 30 days.
       */
      egressVerifiedAt?: string;
      /**
       * Operator attestation, ISO 8601: "my own Claude configuration sets no
       * effort or thinking override". The plane cannot see those settings, so a
       * benchmark prior attaches to a bound candidate only while this is set,
       * not in the future, and under 30 days old (K13 alias identity, slice A4).
       * It never touches the activation gate or any hard filter.
       */
      baseConfigAttestedAt?: string;
      /**
       * P1-5 follow-up: hand the routing decision's planned effort (`effortPlan`, `effort-choice-v1`)
       * to an assistant whose harness is Claude Code, as `--effort <level>`, and record it as the
       * run's applied effort. Codex gets one only together with the model its size table names.
       * Default FALSE: anything but an explicit `true` leaves every launch exactly as before. Independent of `enabled` (model selection).
       */
      applyEffort?: boolean;
    };
  };
  /**
   * M16 Decision Service (K17). Provider seam only — no site is wired to it
   * yet. Fail-closed default `rules` reproduces today's behaviour exactly and
   * makes no network call.
   */
  decisions?: {
    /** typesafe | model | rules (default: rules). `typesafe` needs `typesafeApiKeyRef`. Since K19i the tool gate reads no judge whatever this says; floors decide. */
    provider?: "typesafe" | "model" | "rules";
    /**
     * Reference NAME only, e.g. "TYPESAFE_API_KEY" — resolved through
     * `SecretBroker` at the call boundary when a caller actually needs it
     * (harness/secret-broker.ts). Never the key value, never read from
     * `process.env` here. Naming it is this workspace's opt-in to send decision
     * state to TypeSafe (I-D7), and only the `personal` workspace may.
     */
    typesafeApiKeyRef?: string;
    /**
     * Where Jev is called (plan §4.2): `direct` (default) is TypeSafe's own
     * `api.typesafe.ai`; `openrouter` is OpenRouter's System One API, the same
     * request and answer shapes, authenticated with an OpenRouter key. Either
     * is a third party; naming the route is part of the egress opt-in (I-D7).
     */
    typesafeRoute?: "direct" | "openrouter";
    /**
     * The judge `decision:floor-discovery` asks first (M16, Jev slice). Read by
     * that job only; no other site. Default `typesafe` when `typesafeApiKeyRef`
     * is named (the egress opt-in), else `model`. `typesafe` falls back to
     * `model` on an error; `typesafe` without a reference fails at load.
     */
    discoveryProvider?: "typesafe" | "model";
    /**
     * Per-site mode (§7.4). `shadow` records what the site would do and changes
     * nothing; it is the default and the fail-closed value (I-D3). `applied`
     * is refused at load time — and the site kept in shadow, loudly — unless a
     * judging provider is registered in the chain (I-D8). K19c wires only
     * `tool-gate`; the §7.4 attestations are the activation slice's.
     */
    sites?: {
      "tool-gate"?: { mode?: "shadow" | "applied" };
      /**
       * Jev reads each new task's goal and records its complexity beside the rules (modules/jev-task-shadow.ts).
       * `off` (default) sends nothing. `shadow` sends the goal text to TypeSafe, so it needs
       * `typesafeApiKeyRef`; the answers change nothing. `applied` asks before the first routing and lets
       * the answer set the task's size, and so its model and effort (modules/task-size-judge.ts); without an
       * answer the words decide, as before. `dailyCapUsd` is a hard stop over the last 24 hours, at most
       * (and by default) the approved $0.50.
       */
      "task-classifier"?: { mode?: "off" | "shadow" | "applied"; dailyCapUsd?: number };
    };
    /**
     * K19j: what each MCP tool does, `server → tool → read-only | mutating`.
     * Only this file declares it; an undeclared tool stays `opaque` and
     * prompts. `read-only` removes that one prompt and nothing else.
     */
    mcpTools?: Record<string, Record<string, McpToolAccess>>;
    /**
     * Read-only pass (docs/security/read-only-pass-proposal.md). `off` (default) records nothing.
     * `shadow` classifies every pre-exec tool call and records the verdict; it never answers or
     * changes an approval. `applied` is not built (stage S3) and is refused at load.
     */
    readOnlyPass?: { mode?: "off" | "shadow" | "applied" };
  };
  /**
   * The task-title shadow trial (modules/small-task-shadow.ts). `openrouterApiKeyRef` is a reference
   * NAME only, never the key. Naming it is this workspace's opt-in to send task goals to OpenRouter
   * (I-D7), and only the `personal` workspace may. Nothing is sent unless `AOS_SMALL_TASK_SHADOW=1` too.
   */
  smallTaskShadow?: { openrouterApiKeyRef?: string };
  /**
   * Durable session-addressed conversational input (docs/contracts/session-input.md).
   * Default FALSE. While it is off the routes are not registered at all, so the
   * capability is indistinguishable from absent and the Shell composer stays
   * truthfully disabled.
   */
  sessionInput?: { enabled?: boolean };
  /** Execution-Harness cutover switches (execution-harness.md §5/§10). */
  execution?: {
    /** Opt in to frozen pnpm installs for project checks in changed mission worktrees. */
    installForChecks?: boolean;
    /**
     * Per-mode Execution-Harness routing. `single` is the only key with Harness
     * parity today; `compare` / `race` / `parallel` land in vNext increment 6
     * together with a durable routing key. Every mode defaults OFF.
     */
    harnessModes?: { single?: boolean };
    /**
     * @deprecated Use `harnessModes.single`. Accepted for one release; mapped
     * onto `harnessModes.single` at load with a startup warning. Setting both
     * this and `harnessModes` is a config error.
     */
    harnessSingleMode?: boolean;
    /**
     * Cap on kernel-started providers between spawn and their first event
     * (Harness path). Starts over the cap wait FIFO; the wait is a `phase`
     * trace event. Unset = unlimited, as before.
     */
    maxConcurrentProviderStarts?: number;
    /**
     * Opt-in curated launch for Claude providers: only these plugins stay on and
     * only these MCP servers (full stdio/http configs, keyed by server name)
     * connect; claude.ai connectors are off. Unset = the provider's full user
     * config, as before.
     */
    providerProfile?: { plugins?: string[]; mcpServers?: Record<string, Record<string, unknown>> };
    /**
     * P0-A2 (auto-copilot plan §C.0): the host is set up to run providers as a
     * separate Unix user (`setup/aos-setup`). A task created with `runAs: "agent"`
     * then launches through the wrapper, gets its profile under `profilesRoot`
     * and its worktree under `worktreesRoot`. Every key has the setup's default,
     * so `agentUser: {}` is enough. Unset = no task may ask for it.
     */
    agentUser?: Partial<AgentUserConfig>;
  };
  /** P0-2 (auto-copilot plan §C.2): the autopilot's bounds. Every key has a default. */
  autopilot?: Partial<ResolvedAutopilotConfig>;
  /** 2.14 (mcp-api-grants): what the MCP connector may reach. Absent = no aliases, no Web link. */
  mcp?: { webOrigin?: string; repos?: Record<string, string>; runAs?: "agent" };
  /** qcq-06 S1: bounds on subtask decomposition. Every key has a default. */
  subtasks?: { maxChildren?: number };
  /**
   * 2.78: the pull requests that wait for itay's click, shown on Home. `tokenFile` holds a GitHub token that can only
   * read (Contents, Pull requests and Actions), a 0600 file of the plane user. Absent = nothing is read or shown.
   */
  pullRequests?: { tokenFile: string };
  /**
   * qcq-01: the operator's hours for ADVISORY run estimates and scheduling recommendations
   * (`GET /api/tasks/:id/estimate`). It changes no dispatch, schedule or limit. Every key has the
   * workspace default (personal: Asia/Jerusalem, Sun–Thu 09:00–18:00, evenings and weekends not
   * allowed until set); unknown keys are a config error.
   */
  scheduling?: Partial<Omit<SchedulingPolicy, "workHours" | "evening" | "weekend">> & {
    workHours?: Partial<SchedulingPolicy["workHours"]>;
    evening?: Partial<SchedulingPolicy["evening"]>;
    weekend?: Partial<SchedulingPolicy["weekend"]>;
    /** qcq-04a (packet 2.2): operator-declared provider accounts. Resolved into `ResolvedConfig.accounts`. */
    accounts?: unknown;
    /** qcq-05: let `/start` with `deferToWindow: true` act on a `run-in-window` recommendation. Default false. Resolved into `ResolvedConfig.windowing`. */
    actOnRecommendation?: boolean;
    /** qcq-05: a deferred start never starts with less than this left in its window. Default 10 minutes. */
    windowMinSliceMs?: number;
  };
}

/** The resolved autopilot block: always present. It bounds the autopilot; it never starts it. */
export interface ResolvedAutopilotConfig {
  /** The K4b pool every autopilot task waits on. Must be declared in `scheduler.resources`. */
  pool: string;
  /** D-5: provider sessions and acceptance of one attempt, together. */
  runtimeBudgetMs: number;
  /** D-5. */
  attemptsPerItem: number;
  /** D-5: the default `maxItems` of a new window. */
  itemsPerWindow: number;
  /** §C.2.3: no launch with less than this left in the window. */
  minSliceMs: number;
  /** §C.2.3: a session's deadline is this far before the window closes. */
  graceMs: number;
  /** §C.2.3: the retry of a `host_busy` refusal. */
  hostRetryMs: number;
  /** D-13: how long a billing attestation stays current. */
  attestationMaxAgeDays: number;
  /** P0-6: how often the in-plane dispatcher (`selectNext`, acceptance, publication) ticks. */
  dispatchIntervalMs: number;
  /**
   * P0-6: the backlog's `repo` names the dispatcher can work on. `github` is `owner/name`,
   * `path` the plane user's clone (in the repo allowlist, remote `origin`), `base` the branch
   * reservations and PRs start from. An item whose repo is not listed is never selected.
   */
  repos: Record<string, AutopilotRepoConfig>;
  /** P0-6: which entry of `repos` holds `docs/progress/backlog.yaml` (read at `origin/main`). */
  backlogRepo: string;
  /**
   * The approval mode of an autopilot session that runs as the agent user. Nobody is there to answer
   * an approval, which expires after 30 minutes and blocks the attempt (§C.2.8), so the default is
   * `auto-approve`: the aos-agent sandbox (no network, worktree-only writes) is the boundary, not the
   * prompt. It never loosens `policy.approvalMode: read-only`, and it applies to no other task.
   */
  approvalMode: "auto-approve" | "prompt-on-escalation";
  /**
   * P0-6: the plane user's GitHub token for reservations and publications. The file must be a
   * regular file owned by the plane user with no group or other bits, and is read per request.
   * Absent = no dispatcher and no publication sweep.
   */
  github?: { tokenFile: string; apiBase?: string };
  /**
   * P0-7a (D-14): the external dead-man's-switch ping. `urlFile` holds the check URL (a secret of
   * the plane user: regular file, mode 0600 or tighter, read per ping). `intervalMs` defaults to 10
   * minutes. Absent = no ping, and the morning report says the heartbeat is not tracked.
   */
  heartbeat?: { urlFile: string; intervalMs: number };
  /**
   * P0-7b (§C.5, D-11): the database backup script's settings (`pnpm --filter @agent-plane/api
   * backup`). `localDir` defaults to `<workspace>/backups`, `keepDays` to 7. `destination` is
   * where each copy also goes: only `dir:/absolute/path` is built; the off-host bucket is not.
   */
  backup?: { localDir?: string; keepDays: number; destination?: string };
}
export interface AutopilotRepoConfig { github: string; path: string; base: string }

/**
 * 2.14 (mcp-api-grants, docs/adr/mcp-connector.md). `repos` maps a short alias to a path that must
 * be EXACTLY an entry of `repoAllowlist` (the allowlist matches by prefix; an alias never does).
 * A credential without `commands.write` creates tasks only through an alias. `webOrigin` is the
 * private HTTPS Web origin; create/start answer `webLink: <webOrigin>/#/missions/<taskId>` only when
 * it is set. `runAs: agent` makes every task a narrow credential creates run as the agent user;
 * unset (the default, pending the owner's answer) keeps today's behaviour.
 */
export interface ResolvedMcpConfig { webOrigin?: string; repos: Record<string, string>; runAs?: "agent" }
/** qcq-06 S1 (plan Q10): at most `maxChildren` subtasks under one parent. */
export interface ResolvedSubtasksConfig { maxChildren: number }
const MAX_SUBTASKS_CEILING = 100;

function resolveSubtasks(file: unknown, configPath: string): ResolvedSubtasksConfig {
  const out: ResolvedSubtasksConfig = { maxChildren: DEFAULT_MAX_SUBTASKS };
  if (file === undefined) return out;
  if (!isRecord(file)) throw new Error(`${configPath}: subtasks must be a mapping`);
  const unknown = Object.keys(file).filter((k) => k !== "maxChildren");
  if (unknown.length > 0) throw new Error(`${configPath}: subtasks has unknown key(s): ${unknown.join(", ")}`);
  if (file.maxChildren !== undefined) {
    if (!isPositiveInteger(file.maxChildren) || file.maxChildren > MAX_SUBTASKS_CEILING) {
      throw new Error(`${configPath}: subtasks.maxChildren must be an integer from 1 to ${MAX_SUBTASKS_CEILING}`);
    }
    out.maxChildren = file.maxChildren;
  }
  return out;
}

function resolvePullRequests(file: unknown, configPath: string): { tokenFile: string } | undefined {
  if (file === undefined) return undefined;
  if (!isRecord(file)) throw new Error(`${configPath}: pullRequests must be a mapping`);
  const unknown = Object.keys(file).filter((k) => k !== "tokenFile");
  if (unknown.length > 0) throw new Error(`${configPath}: pullRequests has unknown key(s): ${unknown.join(", ")}`);
  if (typeof file.tokenFile !== "string" || !isAbsolute(file.tokenFile)) throw new Error(`${configPath}: pullRequests.tokenFile must be an absolute path`);
  return { tokenFile: file.tokenFile };
}

export const MCP_REPO_ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function resolveMcp(file: unknown, repoAllowlist: readonly string[], hasAgentUser: boolean, configPath: string): ResolvedMcpConfig {
  const repos: Record<string, string> = Object.create(null) as Record<string, string>;
  if (file === undefined) return { repos };
  if (!isRecord(file)) throw new Error(`${configPath}: mcp must be a mapping`);
  const unknown = Object.keys(file).filter((k) => !["webOrigin", "repos", "runAs"].includes(k));
  if (unknown.length > 0) throw new Error(`${configPath}: mcp has unknown key(s): ${unknown.join(", ")}`);
  const out: ResolvedMcpConfig = { repos };
  if (file.webOrigin !== undefined) {
    let url: URL;
    try { url = new URL(String(file.webOrigin)); } catch { throw new Error(`${configPath}: mcp.webOrigin must be an https origin`); }
    const origin = url.origin;
    if (typeof file.webOrigin !== "string" || url.protocol !== "https:" || url.username || url.password || (file.webOrigin !== origin && file.webOrigin !== `${origin}/`)) {
      throw new Error(`${configPath}: mcp.webOrigin must be an https origin with no path, query, fragment or credentials`);
    }
    out.webOrigin = origin;
  }
  if (file.repos !== undefined) {
    if (!isRecord(file.repos)) throw new Error(`${configPath}: mcp.repos must be a mapping of alias to absolute path`);
    for (const alias of Object.getOwnPropertyNames(file.repos)) {
      const path = file.repos[alias];
      if (!MCP_REPO_ALIAS.test(alias)) throw new Error(`${configPath}: mcp.repos alias ${JSON.stringify(alias)} must match ${MCP_REPO_ALIAS.source}`);
      if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path) throw new Error(`${configPath}: mcp.repos.${alias} must be an absolute, normalized path`);
      if (!repoAllowlist.includes(path)) throw new Error(`${configPath}: mcp.repos.${alias} must be exactly an entry of repoAllowlist (prefix matches are not accepted)`);
      repos[alias] = path;
    }
  }
  if (file.runAs !== undefined) {
    if (file.runAs !== "agent") throw new Error(`${configPath}: mcp.runAs accepts only "agent"`);
    if (!hasAgentUser) throw new Error(`${configPath}: mcp.runAs "agent" needs execution.agentUser`);
    out.runAs = "agent";
  }
  return out;
}
export const AUTOPILOT_DEFAULTS: Omit<ResolvedAutopilotConfig, "repos"> & { repos: Readonly<Record<string, AutopilotRepoConfig>> } = {
  pool: "oci-heavy", runtimeBudgetMs: 90 * 60_000, attemptsPerItem: 2, itemsPerWindow: 3,
  minSliceMs: 10 * 60_000, graceMs: 2 * 60_000, hostRetryMs: 2 * 60_000, attestationMaxAgeDays: 30,
  dispatchIntervalMs: 60_000, repos: {}, backlogRepo: "ai-control-plan", approvalMode: "auto-approve",
};
const AUTOPILOT_KEYS = [...Object.keys(AUTOPILOT_DEFAULTS), "github", "heartbeat", "backup"];

function resolveAutopilot(file: unknown, configPath: string): ResolvedAutopilotConfig {
  if (file === undefined) return { ...AUTOPILOT_DEFAULTS, repos: {} };
  if (!isRecord(file)) throw new Error(`${configPath}: autopilot must be a mapping`);
  const unknown = Object.keys(file).filter((k) => !AUTOPILOT_KEYS.includes(k));
  if (unknown.length > 0) throw new Error(`${configPath}: autopilot has unknown key(s): ${unknown.join(", ")}`);
  const out: ResolvedAutopilotConfig = { ...AUTOPILOT_DEFAULTS, repos: {} };
  if (file.pool !== undefined) {
    if (typeof file.pool !== "string" || !file.pool) throw new Error(`${configPath}: autopilot.pool must be a resource pool name`);
    out.pool = file.pool;
  }
  for (const key of ["runtimeBudgetMs", "attemptsPerItem", "itemsPerWindow", "minSliceMs", "graceMs", "hostRetryMs", "attestationMaxAgeDays", "dispatchIntervalMs"] as const) {
    const value = file[key];
    if (value === undefined) continue;
    if (!isPositiveInteger(value)) throw new Error(`${configPath}: autopilot.${key} must be a positive integer`);
    out[key] = value;
  }
  // The scope's RuntimeMaxSec is bounded by the wrapper at four hours; a longer budget could never launch.
  if (out.runtimeBudgetMs > 4 * 3_600_000) throw new Error(`${configPath}: autopilot.runtimeBudgetMs must be at most four hours`);
  if (out.graceMs >= out.minSliceMs) throw new Error(`${configPath}: autopilot.graceMs must be below autopilot.minSliceMs`);
  if (file.approvalMode !== undefined) {
    if (file.approvalMode !== "auto-approve" && file.approvalMode !== "prompt-on-escalation") throw new Error(`${configPath}: autopilot.approvalMode must be auto-approve or prompt-on-escalation`);
    out.approvalMode = file.approvalMode;
  }
  if (out.dispatchIntervalMs < 5_000) throw new Error(`${configPath}: autopilot.dispatchIntervalMs must be at least 5000`);
  if (file.repos !== undefined) {
    if (!isRecord(file.repos)) throw new Error(`${configPath}: autopilot.repos must be a mapping of backlog repo name to { github, path, base }`);
    for (const name of Object.getOwnPropertyNames(file.repos)) {
      const r = file.repos[name];
      if (!isRecord(r)) throw new Error(`${configPath}: autopilot.repos.${name} must be a mapping`);
      const extra = Object.keys(r).filter((k) => !["github", "path", "base"].includes(k));
      if (extra.length > 0) throw new Error(`${configPath}: autopilot.repos.${name} has unknown key(s): ${extra.join(", ")}`);
      if (typeof r.github !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(r.github)) throw new Error(`${configPath}: autopilot.repos.${name}.github must be owner/name`);
      if (typeof r.path !== "string" || !isAbsolute(r.path) || resolve(r.path) !== r.path) throw new Error(`${configPath}: autopilot.repos.${name}.path must be an absolute, normalized path`);
      const base = r.base ?? "main";
      if (typeof base !== "string" || !/^[\w./-]+$/.test(base) || base.includes("..")) throw new Error(`${configPath}: autopilot.repos.${name}.base must be a branch name`);
      out.repos[name] = { github: r.github, path: r.path, base };
    }
  }
  if (file.backlogRepo !== undefined) {
    if (typeof file.backlogRepo !== "string" || !file.backlogRepo) throw new Error(`${configPath}: autopilot.backlogRepo must be a repo name`);
    out.backlogRepo = file.backlogRepo;
  }
  if (file.github !== undefined) {
    const g = file.github;
    if (!isRecord(g)) throw new Error(`${configPath}: autopilot.github must be a mapping`);
    const extra = Object.keys(g).filter((k) => !["tokenFile", "apiBase"].includes(k));
    if (extra.length > 0) throw new Error(`${configPath}: autopilot.github has unknown key(s): ${extra.join(", ")}`);
    if (typeof g.tokenFile !== "string" || !isAbsolute(g.tokenFile)) throw new Error(`${configPath}: autopilot.github.tokenFile must be an absolute path`);
    if (g.apiBase !== undefined && (typeof g.apiBase !== "string" || !/^https:\/\/[^/\s]+(\/[^\s]*)?$/.test(g.apiBase))) throw new Error(`${configPath}: autopilot.github.apiBase must be an https URL`);
    out.github = { tokenFile: g.tokenFile, ...(g.apiBase !== undefined ? { apiBase: g.apiBase as string } : {}) };
  }
  if (file.heartbeat !== undefined) {
    const h = file.heartbeat;
    if (!isRecord(h)) throw new Error(`${configPath}: autopilot.heartbeat must be a mapping`);
    const extra = Object.keys(h).filter((k) => !["urlFile", "intervalMs"].includes(k));
    if (extra.length > 0) throw new Error(`${configPath}: autopilot.heartbeat has unknown key(s): ${extra.join(", ")}`);
    if (typeof h.urlFile !== "string" || !isAbsolute(h.urlFile)) throw new Error(`${configPath}: autopilot.heartbeat.urlFile must be an absolute path`);
    const intervalMs = h.intervalMs ?? 10 * 60_000;
    if (!isPositiveInteger(intervalMs) || intervalMs < 60_000) throw new Error(`${configPath}: autopilot.heartbeat.intervalMs must be an integer of at least 60000`);
    out.heartbeat = { urlFile: h.urlFile, intervalMs };
  }
  if (file.backup !== undefined) {
    const b = file.backup;
    if (!isRecord(b)) throw new Error(`${configPath}: autopilot.backup must be a mapping`);
    const extra = Object.keys(b).filter((k) => !["localDir", "keepDays", "destination"].includes(k));
    if (extra.length > 0) throw new Error(`${configPath}: autopilot.backup has unknown key(s): ${extra.join(", ")}`);
    if (b.localDir !== undefined && (typeof b.localDir !== "string" || !isAbsolute(b.localDir) || resolve(b.localDir) !== b.localDir)) throw new Error(`${configPath}: autopilot.backup.localDir must be an absolute, normalized path`);
    const keepDays = b.keepDays ?? 7;
    if (!isPositiveInteger(keepDays)) throw new Error(`${configPath}: autopilot.backup.keepDays must be a positive integer`);
    if (b.destination !== undefined && (typeof b.destination !== "string" || !/^dir:\/\S*$/.test(b.destination))) throw new Error(`${configPath}: autopilot.backup.destination must be dir:/absolute/path (the off-host bucket is not built)`);
    out.backup = { keepDays, ...(b.localDir !== undefined ? { localDir: b.localDir as string } : {}), ...(b.destination !== undefined ? { destination: b.destination as string } : {}) };
  }
  return out;
}

export interface AgentUserConfig {
  user: string;
  group: string;
  sudo: string;
  /** The single command the sudoers rule allows. */
  wrapper: string;
  /** Root-owned provider CLI the agent user can execute. */
  executable: string;
  /** Plane-owned, setgid, agent-readable (2750). */
  profilesRoot: string;
  /** Plane-owned, setgid, agent-writable (2770). */
  worktreesRoot: string;
  /** P0-3: the close timer's schedule, written by the plane in a plane-owned 2750 directory. */
  closeSchedule: string;
}

/** P0-3: one pool's host-gate floors (§C.2.6). */
export interface AdmissionConfig {
  /** 1-minute load average divided by the CPU count. */
  maxLoadPerCpu: number;
  /** `MemAvailable`, in MB. */
  minFreeMemMb: number;
  /** Free space for an unprivileged user on `diskPath`'s filesystem, in MB. */
  minFreeDiskMb: number;
  /** Defaults to the agent worktrees root, or the workspace directory without an agent user. */
  diskPath: string;
}
export const ADMISSION_DEFAULTS: Omit<AdmissionConfig, "diskPath"> = { maxLoadPerCpu: 1.5, minFreeMemMb: 1024, minFreeDiskMb: 5120 };

function resolveAdmission(raw: unknown, resources: Record<string, number>, defaultDisk: string, configPath: string): Record<string, AdmissionConfig> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error(`${configPath}: scheduler.admission must be a mapping of pool name to floors`);
  const out = Object.create(null) as Record<string, AdmissionConfig>;
  for (const pool of Object.getOwnPropertyNames(raw)) {
    const entry = raw[pool];
    if (!Object.prototype.hasOwnProperty.call(resources, pool)) throw new Error(`${configPath}: scheduler.admission.${pool} names a pool not declared in scheduler.resources`);
    if (entry !== null && entry !== undefined && !isRecord(entry)) throw new Error(`${configPath}: scheduler.admission.${pool} must be a mapping`);
    const e = (entry ?? {}) as Record<string, unknown>;
    const unknown = Object.keys(e).filter((k) => !["maxLoadPerCpu", "minFreeMemMb", "minFreeDiskMb", "diskPath"].includes(k));
    if (unknown.length > 0) throw new Error(`${configPath}: scheduler.admission.${pool} has unknown key(s): ${unknown.join(", ")}`);
    const a: AdmissionConfig = { ...ADMISSION_DEFAULTS, diskPath: defaultDisk };
    for (const key of ["maxLoadPerCpu", "minFreeMemMb", "minFreeDiskMb"] as const) {
      if (e[key] === undefined) continue;
      if (typeof e[key] !== "number" || !Number.isFinite(e[key]) || (e[key] as number) <= 0) throw new Error(`${configPath}: scheduler.admission.${pool}.${key} must be a positive number`);
      a[key] = e[key] as number;
    }
    if (e.diskPath !== undefined) {
      if (typeof e.diskPath !== "string" || !isAbsolute(e.diskPath) || resolve(e.diskPath) !== e.diskPath) throw new Error(`${configPath}: scheduler.admission.${pool}.diskPath must be an absolute, normalized path`);
      a.diskPath = e.diskPath;
    }
    out[pool] = a;
  }
  return out;
}

export const AGENT_USER_DEFAULTS: AgentUserConfig = {
  user: "aos-agent",
  group: "aos",
  sudo: "/usr/bin/sudo",
  wrapper: "/usr/local/lib/aos/run-as-agent",
  executable: "/usr/local/lib/aos/claude",
  profilesRoot: "/var/lib/aos/profiles",
  worktreesRoot: "/var/lib/aos/worktrees",
  closeSchedule: "/var/lib/aos/schedule/windows",
};

/** A4: the default approval-wait allowance per run, and the bounds `policy.approvalWaitMs` may take. */
export const APPROVAL_WAIT_DEFAULT_MS = 2 * 3_600_000;
export const APPROVAL_WAIT_MIN_MS = 60_000;
export const APPROVAL_WAIT_MAX_MS = 4 * 3_600_000;

/** A4: the approval-wait allowance a run of this workspace gets (`policy.approvalWaitMs`, default two hours). */
export function approvalWaitMsFor(config: Pick<ResolvedConfig, "policy">): number {
  return config.policy.approvalWaitMs ?? APPROVAL_WAIT_DEFAULT_MS;
}

/** The adapter-facing half of the block: how to reach the wrapper. */
export function agentLauncher(a: AgentUserConfig): { sudo: string; user: string; group: string; wrapper: string; executable: string } {
  return { sudo: a.sudo, user: a.user, group: a.group, wrapper: a.wrapper, executable: a.executable };
}

/** Where a task's worktree is created: the agent tree for an agent task, the workspace's own otherwise. */
export function worktreesRoot(config: Pick<ResolvedConfig, "dir" | "execution">, runAs?: string | null): string {
  return runAs === "agent" && config.execution.agentUser ? config.execution.agentUser.worktreesRoot : join(config.dir, "worktrees");
}

/** The resolved execution block — always canonical `harnessModes`, never the deprecated key. */
export interface ResolvedExecutionConfig {
  installForChecks?: boolean;
  harnessModes: { single: boolean };
  maxConcurrentProviderStarts?: number;
  providerProfile?: { plugins: string[]; mcpServers: Record<string, Record<string, unknown>> };
  /** P0-A2: present only when the host runs providers as a separate Unix user. */
  agentUser?: AgentUserConfig;
}

/** The resolved model block — always present, always fail-closed by default. */
export interface ResolvedModelsConfig {
  costRouting?: NonNullable<NonNullable<WorkspaceConfig["models"]>["costRouting"]>;
  /** Present only when the operator turned the small-task rule off. */
  smallTaskRule?: false;
  /** Present only when the operator turned the clear-task rule on. */
  clearTaskRule?: ClearRuleScope;
  taskSizes?: Record<string, SizeTableOverrides>;
  selection: { enabled: boolean; shadowReviewedAt?: string; egressVerifiedAt?: string; baseConfigAttestedAt?: string; applyEffort?: true };
}

/** The resolved decisions block — always present, always fail-closed to "rules". */
export interface ResolvedDecisionsConfig {
  provider: "typesafe" | "model" | "rules";
  typesafeApiKeyRef?: string;
  typesafeRoute?: "direct" | "openrouter";
  /** The floor discovery job's first judge; always resolved (see `WorkspaceConfig.decisions.discoveryProvider`). */
  discoveryProvider: "typesafe" | "model";
  /** The REQUESTED mode. The effective one is resolved against the provider chain (I-D8) at composition. */
  sites: { "tool-gate": { mode: "shadow" | "applied" }; "task-classifier": { mode: "off" | "shadow" | "applied"; dailyCapUsd: number } };
  /** Null-prototype maps of own keys only; empty when nothing is declared. */
  mcpTools: McpToolPolicy;
  /** Stage S1 only: `applied` is refused at load. */
  readOnlyPass: { mode: "off" | "shadow" };
}

export interface ResolvedRegistryConfig {
  cockpit: { enabled: boolean; baseUrl: string; tokenPath: string; manageTokenPath?: string; maxCacheAgeHours: number };
}

export interface ResolvedComposerConfig {
  enabled: boolean;
  requireRevision: boolean;
  assets: { maxSkills: number; maxMcpServers: number; allowlist: Array<{ id: string; digest: string }> };
  context: {
    fragments: { default: string[]; byRepository: Record<string, string[]> };
    memoryBundles: Array<{ id: string; digest: string; reason: string }>;
    charsPerToken: { default: number; byModel: Record<string, number> };
    tokenBudget: number;
  };
  policy: {
    riskPermission: Partial<Record<"low" | "normal" | "high", ApprovalMode>>;
    permitAmbient: boolean;
    permitPartial: boolean;
    budget: { maxTokens?: number; maxCostUsd?: number; maxRuntimeMs?: number };
  };
}

export interface ResolvedConfig extends Omit<WorkspaceConfig, "execution" | "models" | "decisions" | "sessionInput" | "registry" | "composer" | "autopilot" | "mcp" | "scheduling" | "subtasks"> {
  /** qcq-06 S1: resolved subtask bounds. `loadConfig` always sets it; absent means the defaults. */
  subtasks?: ResolvedSubtasksConfig;
  /** qcq-01: resolved advisory scheduling policy. `loadConfig` always sets it; absent means the workspace default. */
  scheduling?: SchedulingPolicy;
  /** qcq-04a: resolved `scheduling.accounts` (enforcement off only in this build). Absent means `DEFAULT_ACCOUNTS`. */
  accounts?: ResolvedAccountsConfig;
  /** qcq-05: resolved `scheduling.actOnRecommendation` and `scheduling.windowMinSliceMs`. Absent means `DEFAULT_WINDOWING` (off). */
  windowing?: ResolvedWindowingConfig;
  registry: ResolvedRegistryConfig;
  /** Always present; empty aliases and no Web origin unless the workspace sets `mcp`. */
  mcp: ResolvedMcpConfig;
  /** Always present: the autopilot's bounds (it is started by an operator call, never by config). */
  autopilot: ResolvedAutopilotConfig;
  /** Always present; `enabled` is false unless the workspace turns it on. */
  composer: ResolvedComposerConfig;
  execution: ResolvedExecutionConfig;
  models: ResolvedModelsConfig;
  decisions: ResolvedDecisionsConfig;
  /** Always present, always fail-closed by default. */
  sessionInput: { enabled: boolean };
  /** Directory holding config.yaml and the workspace DB. */
  dir: string;
  dbPath: string;
  /** Non-fatal load-time diagnostics (e.g. deprecated keys). Never written to stdout by the loader. */
  warnings: string[];
}

/**
 * Pool declarations as a null-prototype map of OWN keys only.
 *
 * A pool name is durable TASK data — it arrives from a wait row, not from the
 * config file — so the map it is looked up in must not be able to answer for a
 * name nobody declared. A plain object spread cannot give that guarantee twice
 * over: `{...x}` invokes the `__proto__` SETTER, so one crafted key silently
 * re-parents the whole map, and every inherited member (`constructor`,
 * `toString`, `valueOf`) then reads back as a declaration. A null-prototype
 * target has no setter and nothing to inherit, so an own key is the only key.
 *
 * Values are copied unvalidated on purpose: `validate` below reports a bad
 * capacity by name rather than silently dropping it, and `Scheduler.capacity`
 * fails closed on anything that is not a finite integer.
 */
function pools(declared?: Record<string, number>): Record<string, number> {
  const resources = Object.create(null) as Record<string, number>;
  if (declared && typeof declared === 'object') {
    for (const name of Object.getOwnPropertyNames(declared)) resources[name] = (declared as Record<string, number>)[name]!;
  }
  return resources;
}

const PERSONAL_DEFAULTS: Omit<WorkspaceConfig, "workspace"> = {
  api: { host: "127.0.0.1", port: 4176, auth: { bootstrapTtlSeconds: 10, sessionTtlSeconds: 43200, rotationGraceSeconds: 300 } },
  assistants: {
    "personal-claude": { provider: "anthropic" },
    "personal-codex": { provider: "openai" },
  },
  repoAllowlist: [],
  // `approvalMode` is workspace-global, not per-assistant (arch §12.7) — every
  // configured assistant must be able to honor it. CodexAdapter has no
  // approval-relay path by design (it self-sandboxes, approvalPolicy "never"),
  // so "prompt-on-escalation" here made any personal-codex invocation fail
  // instantly with policy_unenforceable. auto-approve is the mode every
  // shipped adapter can honor; a workspace that wants escalation prompts for
  // Claude specifically needs a per-assistant override this schema doesn't
  // have yet, not this shared default.
  policy: { approvalMode: "auto-approve" },
  failover: {
    auto: true,
    softThresholdPct: 85,
    triggers: ["quota", "rate_limit", "provider_unavailable"],
  },
  scheduler: { enabled: true, maxAutoWakes: 3, quotaProbe: false, resources: pools() },
  sync: { dailyHour: 7 },
  execution: { harnessModes: { single: false }, installForChecks: false },
  // K13 ships in shadow. Turning this on is an explicit operator act that still
  // has to satisfy every activation gate.
  models: { selection: { enabled: false } },
  // The session-input contract ships disabled: no route, no ledger write.
  sessionInput: { enabled: false },
  // M16 seam only (K17): no vendor provider exists yet, so `rules` is the only
  // real choice. Reproduces today's regex/threshold behaviour exactly.
  decisions: { provider: "rules", sites: { "tool-gate": { mode: "shadow" } } },
};

/**
 * A non-personal workspace starts stricter and opts in, rather than starting
 * permissive and hoping the user tightens it: automatic failover is
 * approval-gated (rerouting work code to another provider is a decision, not a
 * default) and no assistants are assumed present.
 */
const WORK_DEFAULTS: Omit<WorkspaceConfig, "workspace"> = {
  ...PERSONAL_DEFAULTS,
  api: { host: "127.0.0.1", port: 4186, auth: { ...PERSONAL_DEFAULTS.api.auth } },
  assistants: {},
  policy: { approvalMode: "prompt-on-escalation" },
  failover: { ...PERSONAL_DEFAULTS.failover, auto: false },
};

function defaultsFor(workspace: string): Omit<WorkspaceConfig, "workspace"> {
  return workspace === "personal" ? PERSONAL_DEFAULTS : WORK_DEFAULTS;
}

export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_PLANE_HOME ?? join(homedir(), ".agent-plane");
}

export function workspaceName(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.AGENT_PLANE_WORKSPACE ?? "personal";
  if (!/^[a-z0-9][a-z0-9-_]*$/i.test(name)) {
    throw new Error(`Invalid workspace name: ${JSON.stringify(name)}`);
  }
  return name;
}

/**
 * Where the active workspace's API listens and where its credential file lives, for a client on
 * this machine (the `aos` CLI). Read-only: unlike `loadConfig` it creates no directory, default
 * config or credential, and it validates nothing but `api.host` / `api.port`. A missing config file
 * means the workspace defaults, which is what the plane would boot with.
 */
export function readApiEndpoint(env: NodeJS.ProcessEnv = process.env): { workspace: string; dir: string; host: string; port: number } {
  const workspace = workspaceName(env);
  const dir = join(configHome(env), workspace);
  const configPath = join(dir, "config.yaml");
  const defaults = defaultsFor(workspace).api;
  if (!existsSync(configPath)) return { workspace, dir, host: defaults.host, port: defaults.port };
  const raw: unknown = parse(readFileSync(configPath, "utf8"));
  const api = (raw as { api?: { host?: unknown; port?: unknown } } | null)?.api;
  const host = api?.host ?? defaults.host;
  const port = api?.port ?? defaults.port;
  if (typeof host !== "string" || !Number.isInteger(port)) throw new Error(`${configPath} api.host must be a string and api.port an integer`);
  return { workspace, dir, host, port: port as number };
}

/**
 * Loads the active workspace config, creating a commented default on first boot.
 * Unknown keys are preserved-ignored; missing keys fall back to defaults so a
 * hand-edited partial file still boots.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { checkOnly?: boolean } = {}): ResolvedConfig {
  const workspace = workspaceName(env);
  const dir = join(configHome(env), workspace);
  const configPath = join(dir, "config.yaml");

  // `checkOnly` (apps/api/src/bin/config-check.ts): the same parse and every same check, but nothing is
  // created, changed or written: no default config, no directory, no chmod, no credential file.
  if (opts.checkOnly && !existsSync(configPath)) throw new Error(`${configPath} does not exist`);
  if (!existsSync(configPath)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(configPath, renderDefaultConfig(workspace), "utf8");
  }

  const defaults = defaultsFor(workspace);
  const raw: unknown = parse(readFileSync(configPath, "utf8"));
  if (raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    throw new Error(`${configPath} must be a YAML mapping`);
  }
  const file = (raw ?? {}) as Partial<WorkspaceConfig>;
  if (file.execution !== undefined && (typeof file.execution !== "object" || Array.isArray(file.execution))) {
    throw new Error(`${configPath} execution must be a mapping`);
  }

  const warnings: string[] = [];
  const execution = resolveExecution(file.execution, env, configPath, warnings);
  const models = resolveModels(file.models, file.assistants ?? {}, configPath);
  const decisions = resolveDecisions(file.decisions, configPath);
  const sessionInput = resolveSessionInput(file.sessionInput, configPath);
  const registry = resolveRegistry(file.registry, configPath);
  const composer = resolveComposer(file.composer, configPath);
  const autopilot = resolveAutopilot(file.autopilot, configPath);
  // `scheduling.accounts` is its own block, not part of the advisory SchedulingPolicy contract.
  const schedulingIsMapping = typeof file.scheduling === "object" && file.scheduling !== null && !Array.isArray(file.scheduling);
  const { accounts: rawAccounts, actOnRecommendation, windowMinSliceMs, ...fileScheduling } = (schedulingIsMapping ? file.scheduling : {}) as NonNullable<WorkspaceConfig["scheduling"]>;
  const windowing = resolveWindowing({ actOnRecommendation, windowMinSliceMs }, configPath);
  const scheduling = resolveScheduling(schedulingIsMapping ? fileScheduling : file.scheduling, file.workspace ?? workspace, configPath);
  const resources = pools(file.scheduler?.resources);
  const schedules = resolveSchedules(file.schedules, configPath);
  const accounts = resolveAccounts(rawAccounts, {
    assistants: file.assistants ?? defaults.assistants,
    pools: Object.keys(resources),
    schedulerEnabled: file.scheduler?.enabled ?? true,
  }, configPath);
  const admission = resolveAdmission(file.scheduler?.admission, resources, execution.agentUser?.worktreesRoot ?? dir, configPath);

  // Remote listeners are parsed strictly outside the permissive `...file.api` spread.
  const { remote: rawRemote, publicRemote: rawPublicRemote, ...fileApi }: Partial<WorkspaceConfig["api"]> = file.api ?? {};
  const remoteProblems: string[] = [];
  const remoteContext = { localPort: fileApi.port ?? defaults.api.port, configDir: dir, workspace, fileWorkspace: file.workspace };
  const remote = resolveRemoteAuth(rawRemote, remoteContext, remoteProblems);
  const publicRemote = resolvePublicRemoteAuth(rawPublicRemote, remoteContext, remoteProblems);
  if (remote && publicRemote) {
    const privateOrigins = [remote.canonicalOrigin, remote.webOrigin].map((origin) => new URL(origin).hostname);
    if ([publicRemote.canonicalOrigin, publicRemote.webOrigin].some((origin) => privateOrigins.includes(new URL(origin).hostname))) {
      remoteProblems.push("api.publicRemote hosts must differ from api.remote hosts (browser cookies are scoped by host)");
    }
  }
  if (remoteProblems.length) throw new Error(`Invalid config at ${configPath}:\n  - ${remoteProblems.join("\n  - ")}`);

  const config: WorkspaceConfig = {
    workspace: file.workspace ?? workspace,
    api: { ...defaults.api, ...fileApi, auth: { ...defaults.api.auth, ...file.api?.auth }, ...(remote ? { remote } : {}), ...(publicRemote ? { publicRemote } : {}) },
    assistants: file.assistants ?? defaults.assistants,
    repoAllowlist: file.repoAllowlist ?? defaults.repoAllowlist,
    policy: { ...defaults.policy, ...file.policy },
    failover: { ...defaults.failover, ...file.failover },
    sync: { ...defaults.sync, ...file.sync },
    ...(schedules ? { schedules } : {}),
    scheduler: { enabled: file.scheduler?.enabled ?? true, maxAutoWakes: file.scheduler?.maxAutoWakes ?? 3, quotaProbe: file.scheduler?.quotaProbe ?? false, resources, ...(admission ? { admission } : {}) },
    execution,
  };

  validate(config, configPath);
  const mcp = resolveMcp(file.mcp, config.repoAllowlist, execution.agentUser !== undefined, configPath);
  const subtasks = resolveSubtasks(file.subtasks, configPath);
  const pullRequests = resolvePullRequests(file.pullRequests, configPath);
  if (pullRequests) config.pullRequests = pullRequests;
  validateModels(models, configPath);
  validateDecisions(decisions, configPath, workspace);
  const smallTaskShadow = resolveSmallTaskShadow(file.smallTaskShadow, configPath, workspace);
  if (smallTaskShadow) config.smallTaskShadow = smallTaskShadow;

  if (opts.checkOnly) return { ...config, execution, models, decisions, sessionInput, registry, composer, autopilot, mcp, subtasks, scheduling, accounts, windowing, dir, dbPath: join(dir, "agent-plane.db"), warnings };

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const ds = statSync(dir);
  if (!ds.isDirectory() || ds.uid !== process.getuid?.() || (ds.mode & 0o077) !== 0) {
    throw new Error(`Unsafe config directory ${dir}; run: chmod 700 ${dir} && chown $(id -u) ${dir}`);
  }
  ensureCredential(dir);

  return { ...config, execution, models, decisions, sessionInput, registry, composer, autopilot, mcp, subtasks, scheduling, accounts, windowing, dir, dbPath: join(dir, "agent-plane.db"), warnings };
}

const SCHEDULES_KEYS = ["maxFiresPerDay"];

/**
 * C6: what is wrong with a `schedules` block, one line per problem. Empty when the block is
 * absent or valid. `loadConfig` throws on any of them, so `pnpm config:check` lists them.
 */
export function schedulesConfigProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isRecord(raw)) return ["schedules must be a mapping"];
  const problems: string[] = [];
  for (const key of Object.keys(raw)) if (!SCHEDULES_KEYS.includes(key)) problems.push(`schedules.${key} is not a known key`);
  const cap = raw.maxFiresPerDay;
  if (cap !== undefined && cap !== null && !isPositiveInteger(cap)) {
    problems.push(`schedules.maxFiresPerDay must be a positive integer (leave it out for no cap), got ${JSON.stringify(cap)}`);
  }
  return problems;
}

function resolveSchedules(raw: unknown, configPath: string): WorkspaceConfig["schedules"] {
  const problems = schedulesConfigProblems(raw);
  if (problems.length) throw new Error(`Invalid config at ${configPath}:\n  - ${problems.join("\n  - ")}`);
  if (!isRecord(raw) || raw.maxFiresPerDay === undefined || raw.maxFiresPerDay === null) return undefined;
  return { maxFiresPerDay: raw.maxFiresPerDay as number };
}

/** qcq-05: acting on a `run-in-window` recommendation. */
export interface ResolvedWindowingConfig { actOnRecommendation: boolean; windowMinSliceMs: number }
export const DEFAULT_WINDOWING: ResolvedWindowingConfig = Object.freeze({ actOnRecommendation: false, windowMinSliceMs: 10 * 60_000 });

function resolveWindowing(file: { actOnRecommendation?: unknown; windowMinSliceMs?: unknown }, configPath: string): ResolvedWindowingConfig {
  const act = file.actOnRecommendation ?? DEFAULT_WINDOWING.actOnRecommendation;
  const slice = file.windowMinSliceMs ?? DEFAULT_WINDOWING.windowMinSliceMs;
  if (typeof act !== "boolean") throw new Error(`${configPath}: scheduling.actOnRecommendation must be a boolean`);
  if (typeof slice !== "number" || !Number.isInteger(slice) || slice < 0 || slice > 24 * 3_600_000) {
    throw new Error(`${configPath}: scheduling.windowMinSliceMs must be an integer from 0 to 86400000`);
  }
  return { actOnRecommendation: act, windowMinSliceMs: slice };
}

/** The workspace default advisory scheduling policy (qcq-01). */
export function defaultSchedulingPolicy(workspace: string): SchedulingPolicy {
  return workspace === "personal" ? PERSONAL_SCHEDULING_POLICY : WORK_SCHEDULING_POLICY;
}

const SCHEDULING_KEYS = ["timezone", "workDays", "workHours", "evening", "weekend", "dueSoonMs", "offHoursMinDurationMs", "accountConcurrency"];
const WINDOW_KEYS: Record<string, string[]> = { workHours: ["start", "end"], evening: ["start", "end", "allowed"], weekend: ["start", "end", "allowed", "days"] };

function resolveScheduling(file: unknown, workspace: string, configPath: string): SchedulingPolicy {
  const d = defaultSchedulingPolicy(workspace);
  if (file === undefined || file === null) return d;
  if (typeof file !== "object" || Array.isArray(file)) throw new Error(`${configPath}: scheduling must be a mapping`);
  const f = file as Record<string, unknown>;
  const unknown = Object.keys(f).filter((k) => !SCHEDULING_KEYS.includes(k));
  if (unknown.length > 0) throw new Error(`${configPath}: scheduling has unknown key(s): ${unknown.join(", ")}`);
  for (const [k, keys] of Object.entries(WINDOW_KEYS)) {
    const v = f[k];
    if (v === undefined) continue;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${configPath}: scheduling.${k} must be a mapping`);
    const extra = Object.keys(v).filter((x) => !keys.includes(x));
    if (extra.length > 0) throw new Error(`${configPath}: scheduling.${k} has unknown key(s): ${extra.join(", ")}`);
  }
  const p = file as NonNullable<WorkspaceConfig["scheduling"]>;
  const resolved: SchedulingPolicy = {
    ...d,
    ...(p.timezone !== undefined ? { timezone: p.timezone } : {}),
    ...(p.workDays !== undefined ? { workDays: p.workDays } : {}),
    ...(p.dueSoonMs !== undefined ? { dueSoonMs: p.dueSoonMs } : {}),
    ...(p.offHoursMinDurationMs !== undefined ? { offHoursMinDurationMs: p.offHoursMinDurationMs } : {}),
    ...(p.accountConcurrency !== undefined ? { accountConcurrency: p.accountConcurrency } : {}),
    workHours: { ...d.workHours, ...p.workHours },
    evening: { ...d.evening, ...p.evening },
    weekend: { ...d.weekend, ...p.weekend },
  };
  const problems = schedulingPolicyProblems(resolved);
  if (problems.length > 0) throw new Error(`${configPath}: scheduling: ${problems.join("; ")}`);
  return resolved;
}

/**
 * Resolve `execution` to the canonical `{ harnessModes: { single } }` shape.
 * Precedence (low → high): default `false` < exactly one file representation
 * (`harnessModes` XOR the deprecated `harnessSingleMode`) < the
 * `AGENT_PLANE_HARNESS_SINGLE_MODE` env var. Setting both file keys, an unknown
 * `harnessModes` key, or a non-`1|true|0|false` env value is a hard error.
 */
function resolveExecution(
  fileExecution: WorkspaceConfig["execution"] | undefined,
  env: NodeJS.ProcessEnv,
  configPath: string,
  warnings: string[],
): ResolvedExecutionConfig {
  let single = false;

  const hasModes = fileExecution?.harnessModes !== undefined;
  const hasLegacy = fileExecution?.harnessSingleMode !== undefined;
  if (hasModes && hasLegacy) {
    throw new Error(
      `${configPath}: set either execution.harnessModes or the deprecated execution.harnessSingleMode, not both`,
    );
  }

  if (hasModes) {
    const modes = fileExecution!.harnessModes as Record<string, unknown>;
    if (typeof modes !== "object" || modes === null || Array.isArray(modes)) {
      throw new Error(`${configPath}: execution.harnessModes must be a mapping`);
    }
    for (const key of Object.keys(modes)) {
      if (key !== "single") {
        throw new Error(
          `${configPath}: execution.harnessModes.${key} — "${key}" mode has no Execution Harness parity yet (vNext increment 6); only "single" is accepted`,
        );
      }
    }
    if (modes.single !== undefined) {
      if (typeof modes.single !== "boolean") {
        throw new Error(
          `${configPath}: execution.harnessModes.single must be a boolean, got ${JSON.stringify(modes.single)}`,
        );
      }
      single = modes.single;
    }
  } else if (hasLegacy) {
    if (typeof fileExecution!.harnessSingleMode !== "boolean") {
      throw new Error(
        `${configPath}: execution.harnessSingleMode must be a boolean, got ${JSON.stringify(fileExecution!.harnessSingleMode)}`,
      );
    }
    single = fileExecution!.harnessSingleMode;
    warnings.push(
      "config: execution.harnessSingleMode is deprecated — use execution.harnessModes.single. The old key is accepted for one release.",
    );
  }

  const raw = env.AGENT_PLANE_HARNESS_SINGLE_MODE;
  if (raw !== undefined && raw !== "") {
    const v = raw.toLowerCase();
    if (v === "1" || v === "true") single = true;
    else if (v === "0" || v === "false") single = false;
    else {
      throw new Error(
        `AGENT_PLANE_HARNESS_SINGLE_MODE must be one of 1|true|0|false, got ${JSON.stringify(raw)}`,
      );
    }
  }

  const cap = fileExecution?.maxConcurrentProviderStarts;
  if (cap !== undefined && (!Number.isInteger(cap) || cap < 1)) {
    throw new Error(`${configPath}: execution.maxConcurrentProviderStarts must be a positive integer, got ${JSON.stringify(cap)}`);
  }
  const profile = fileExecution?.providerProfile;
  let providerProfile: ResolvedExecutionConfig["providerProfile"];
  if (profile !== undefined) {
    if (typeof profile !== "object" || profile === null || Array.isArray(profile)) {
      throw new Error(`${configPath}: execution.providerProfile must be a mapping`);
    }
    const plugins = profile.plugins ?? [];
    if (!Array.isArray(plugins) || !plugins.every((x) => typeof x === "string" && x.length > 0)) {
      throw new Error(`${configPath}: execution.providerProfile.plugins must be a list of plugin ids`);
    }
    const servers = profile.mcpServers ?? {};
    if (typeof servers !== "object" || servers === null || Array.isArray(servers)
      || !Object.values(servers).every((v) => typeof v === "object" && v !== null && !Array.isArray(v))) {
      throw new Error(`${configPath}: execution.providerProfile.mcpServers must map server names to server configs`);
    }
    providerProfile = { plugins, mcpServers: servers };
  }

  const rawAgent = fileExecution?.agentUser;
  let agentUser: AgentUserConfig | undefined;
  if (rawAgent !== undefined) {
    if (typeof rawAgent !== "object" || rawAgent === null || Array.isArray(rawAgent)) {
      throw new Error(`${configPath}: execution.agentUser must be a mapping`);
    }
    const unknown = Object.keys(rawAgent).filter((k) => !(k in AGENT_USER_DEFAULTS));
    if (unknown.length > 0) throw new Error(`${configPath}: execution.agentUser has unknown key(s): ${unknown.join(", ")}`);
    agentUser = { ...AGENT_USER_DEFAULTS, ...rawAgent };
    for (const key of ["user", "group"] as const) {
      if (typeof agentUser[key] !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(agentUser[key])) {
        throw new Error(`${configPath}: execution.agentUser.${key} must be a Unix account name`);
      }
    }
    for (const key of ["sudo", "wrapper", "executable", "profilesRoot", "worktreesRoot", "closeSchedule"] as const) {
      const value = agentUser[key];
      if (typeof value !== "string" || !isAbsolute(value) || resolve(value) !== value) {
        throw new Error(`${configPath}: execution.agentUser.${key} must be an absolute, normalized path`);
      }
    }
    if (!single) throw new Error(`${configPath}: execution.agentUser needs execution.harnessModes.single: only the Harness path launches as the agent user`);
  }

  const install = fileExecution?.installForChecks;
  if (install !== undefined && typeof install !== "boolean") throw new Error(`${configPath}: execution.installForChecks must be a boolean`);
  return {
    installForChecks: install ?? false,
    harnessModes: { single },
    ...(cap !== undefined ? { maxConcurrentProviderStarts: cap } : {}),
    ...(providerProfile ? { providerProfile } : {}),
    ...(agentUser ? { agentUser } : {}),
  };
}

/** `models.taskSizes`. A typo is refused at start: a row that changes nothing would look as if it did. */
function resolveTaskSizes(value: unknown, assistants: WorkspaceConfig["assistants"], configPath: string): Record<string, SizeTableOverrides> {
  const at = `${configPath}: models.taskSizes`;
  if (!isRecord(value)) throw new Error(`${at} must map an assistant id to its sizes`);
  for (const [id, rows] of Object.entries(value)) {
    const assistant = Object.hasOwn(assistants, id) ? assistants[id]! : undefined;
    if (!assistant) throw new Error(`${at}.${id}: no such assistant`);
    // A fake names its harness only in its manifest, so it is let through.
    const harness = runtimeKindFor(assistant.provider)?.harness;
    if (assistant.provider !== "fake" && harness !== "claude-code" && assistant.provider !== "openai") throw new Error(`${at}.${id}: only a Claude Code or Codex assistant has a size table`);
    if (!isRecord(rows)) throw new Error(`${at}.${id} must be a mapping`);
    for (const [size, row] of Object.entries(rows)) {
      if (!(TASK_SIZES as readonly string[]).includes(size)) throw new Error(`${at}.${id}.${size}: sizes are ${TASK_SIZES.join(", ")}`);
      if (!isRecord(row) || Object.keys(row).some((k) => k !== "model" && k !== "effort") ||
        (row.model !== undefined && (typeof row.model !== "string" || !row.model.trim())) ||
        (row.effort !== undefined && !(TASK_EFFORT_LEVELS as readonly unknown[]).includes(row.effort))) {
        throw new Error(`${at}.${id}.${size} takes model (a model the assistant offers) and effort (${TASK_EFFORT_LEVELS.join(", ")})`);
      }
    }
  }
  return value as Record<string, SizeTableOverrides>;
}

/**
 * Resolve `models.selection` to its canonical shape. Fail-closed: an absent
 * block, an absent key, or anything but an explicit `true` leaves selection
 * disabled. There is deliberately NO environment-variable override — activation
 * is an operator decision recorded in the workspace file, not an ambient one.
 */
function resolveModels(file: WorkspaceConfig["models"], assistants: WorkspaceConfig["assistants"], configPath: string): ResolvedModelsConfig {
  if (file !== undefined && (typeof file !== "object" || Array.isArray(file))) {
    throw new Error(`${configPath}: models must be a mapping`);
  }
  const selection = file?.selection;
  if (selection !== undefined && (typeof selection !== "object" || Array.isArray(selection))) {
    throw new Error(`${configPath}: models.selection must be a mapping`);
  }
  const cost = file?.costRouting;
  if (cost !== undefined && (!isRecord(cost) ||
    Object.keys(cost).some(key => key !== "preferLowerCost" && key !== "maxTaskUsd") ||
    (cost.preferLowerCost !== undefined && typeof cost.preferLowerCost !== "boolean") ||
    (cost.maxTaskUsd !== undefined && (!Number.isFinite(cost.maxTaskUsd) || cost.maxTaskUsd <= 0)))) {
    throw new Error(`${configPath}: models.costRouting takes preferLowerCost (boolean) and maxTaskUsd (positive finite USD)`);
  }
  if (file?.smallTaskRule !== undefined && typeof file.smallTaskRule !== "boolean") {
    throw new Error(`${configPath}: models.smallTaskRule must be true or false`);
  }
  if (file?.clearTaskRule !== undefined && typeof file.clearTaskRule !== "boolean" && file.clearTaskRule !== "with-checks") {
    throw new Error(`${configPath}: models.clearTaskRule must be true or false, or with-checks`);
  }
  return {
    ...(file?.clearTaskRule ? { clearTaskRule: file.clearTaskRule } : {}),
    ...(file?.smallTaskRule === false ? { smallTaskRule: false as const } : {}),
    ...(file?.taskSizes !== undefined ? { taskSizes: resolveTaskSizes(file.taskSizes, assistants, configPath) } : {}),
    ...(cost?.preferLowerCost || cost?.maxTaskUsd !== undefined ? { costRouting: cost } : {}),
    selection: {
      enabled: selection?.enabled === true,
      ...(selection?.shadowReviewedAt !== undefined ? { shadowReviewedAt: selection.shadowReviewedAt } : {}),
      ...(selection?.egressVerifiedAt !== undefined ? { egressVerifiedAt: selection.egressVerifiedAt } : {}),
      ...(selection?.baseConfigAttestedAt !== undefined ? { baseConfigAttestedAt: selection.baseConfigAttestedAt } : {}),
      ...(selection?.applyEffort === true ? { applyEffort: true as const } : {}),
    },
  };
}

const DECISION_PROVIDERS = ["typesafe", "model", "rules"] as const;

/**
 * Resolve `decisions` to its canonical shape. Fail-closed: an absent block or
 * an absent `provider` key resolves to `rules`, which makes no network call
 * and reproduces today's behaviour exactly (K17). `typesafeApiKeyRef` is
 * carried through as a reference NAME only — never resolved here.
 */
function resolveDecisions(file: WorkspaceConfig["decisions"], configPath: string): ResolvedDecisionsConfig {
  if (file !== undefined && (typeof file !== "object" || Array.isArray(file))) {
    throw new Error(`${configPath}: decisions must be a mapping`);
  }
  const provider = file?.provider ?? "rules";
  if (!DECISION_PROVIDERS.includes(provider as (typeof DECISION_PROVIDERS)[number])) {
    throw new Error(`${configPath}: decisions.provider must be one of ${DECISION_PROVIDERS.join(" | ")}, got ${JSON.stringify(provider)}`);
  }
  const toolGateMode = file?.sites?.["tool-gate"]?.mode ?? "shadow";
  if (toolGateMode !== "shadow" && toolGateMode !== "applied") {
    throw new Error(`${configPath}: decisions.sites.tool-gate.mode must be shadow | applied, got ${JSON.stringify(toolGateMode)}`);
  }
  const judge = file?.sites?.["task-classifier"];
  const judgeMode = judge?.mode ?? "off";
  if (judgeMode !== "off" && judgeMode !== "shadow" && judgeMode !== "applied") {
    throw new Error(`${configPath}: decisions.sites.task-classifier.mode must be off | shadow | applied, got ${JSON.stringify(judgeMode)}`);
  }
  const judgeCap = judge?.dailyCapUsd ?? MAX_TASK_JUDGE_DAILY_USD;
  if (typeof judgeCap !== "number" || !(judgeCap >= 0 && judgeCap <= MAX_TASK_JUDGE_DAILY_USD)) {
    throw new Error(`${configPath}: decisions.sites.task-classifier.dailyCapUsd must be a number from 0 to ${MAX_TASK_JUDGE_DAILY_USD}, got ${JSON.stringify(judgeCap)}`);
  }
  if (judgeMode !== "off" && file?.typesafeApiKeyRef === undefined) {
    throw new Error(`${configPath}: decisions.sites.task-classifier.mode ${judgeMode} needs decisions.typesafeApiKeyRef; naming the key reference is this workspace's egress opt-in (I-D7)`);
  }
  const route = file?.typesafeRoute;
  if (route !== undefined && route !== "direct" && route !== "openrouter") {
    throw new Error(`${configPath}: decisions.typesafeRoute must be direct | openrouter, got ${JSON.stringify(route)}`);
  }
  const discovery = file?.discoveryProvider ?? (file?.typesafeApiKeyRef !== undefined ? "typesafe" : "model");
  if (discovery !== "typesafe" && discovery !== "model") {
    throw new Error(`${configPath}: decisions.discoveryProvider must be typesafe | model, got ${JSON.stringify(discovery)}`);
  }
  return {
    provider: provider as ResolvedDecisionsConfig["provider"],
    discoveryProvider: discovery,
    sites: { "tool-gate": { mode: toolGateMode }, "task-classifier": { mode: judgeMode, dailyCapUsd: judgeCap } },
    mcpTools: resolveMcpTools(file?.mcpTools, configPath),
    readOnlyPass: { mode: resolveReadOnlyPassMode(file?.readOnlyPass, configPath) },
    ...(file?.typesafeApiKeyRef !== undefined ? { typesafeApiKeyRef: file.typesafeApiKeyRef } : {}),
    ...(route !== undefined ? { typesafeRoute: route } : {}),
  };
}

/** I-D7 again, for the task-title shadow: fail closed at load on anything but a key reference in `personal`. */
function resolveSmallTaskShadow(file: unknown, path: string, workspace: string): WorkspaceConfig["smallTaskShadow"] {
  if (file === undefined || file === null) return undefined;
  const fail = (problem: string) => new Error(`Invalid config at ${path}:\n  - smallTaskShadow${problem}`);
  if (typeof file !== "object" || Array.isArray(file)) throw fail(" must be a mapping");
  const unknown = Object.keys(file).filter((k) => k !== "openrouterApiKeyRef");
  if (unknown.length > 0) throw fail(` has unknown key(s): ${unknown.join(", ")}`);
  const ref = (file as { openrouterApiKeyRef?: unknown }).openrouterApiKeyRef;
  if (ref === undefined) return undefined;
  if (typeof ref !== "string" || ref.trim() === "") throw fail(".openrouterApiKeyRef must be a non-empty string");
  if (workspace !== "personal") throw fail(`.openrouterApiKeyRef: sending task goals to OpenRouter is opt-in for the personal workspace only (I-D7); workspace "${workspace}" may not`);
  return { openrouterApiKeyRef: ref };
}

/** Read-only pass mode. `applied` would remove prompts and needs an owner decision (proposal D1) plus stage S3. */
function resolveReadOnlyPassMode(file: unknown, configPath: string): "off" | "shadow" {
  if (file === undefined) return "off";
  if (typeof file !== "object" || file === null || Array.isArray(file)) throw new Error(`${configPath}: decisions.readOnlyPass must be a mapping`);
  const mode = (file as { mode?: unknown }).mode ?? "off";
  if (mode === "applied") {
    throw new Error(`${configPath}: decisions.readOnlyPass.mode applied is not built (stage S3 needs the owner decision D1 in docs/security/read-only-pass-proposal.md); use shadow`);
  }
  if (mode !== "off" && mode !== "shadow") throw new Error(`${configPath}: decisions.readOnlyPass.mode must be off | shadow, got ${JSON.stringify(mode)}`);
  return mode;
}

/**
 * Fail closed at load: a value other than `read-only` or `mutating` is an
 * error, never a silent opaque. Server and tool names are agent-visible data at
 * lookup time, so they are copied into null-prototype maps of own keys (see
 * `pools`).
 */
function resolveMcpTools(declared: unknown, configPath: string): McpToolPolicy {
  const policy = Object.create(null) as Record<string, Record<string, McpToolAccess>>;
  if (declared === undefined || declared === null) return policy;
  const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isMap(declared)) throw new Error(`${configPath}: decisions.mcpTools must be a mapping of server → tool → read-only | mutating`);
  for (const server of Object.getOwnPropertyNames(declared)) {
    const tools = declared[server];
    if (!isMap(tools)) throw new Error(`${configPath}: decisions.mcpTools.${server} must be a mapping of tool → read-only | mutating`);
    const out = Object.create(null) as Record<string, McpToolAccess>;
    for (const tool of Object.getOwnPropertyNames(tools)) {
      const access = tools[tool];
      if (access !== "read-only" && access !== "mutating") {
        throw new Error(`${configPath}: decisions.mcpTools.${server}.${tool} must be read-only | mutating, got ${JSON.stringify(access)}`);
      }
      out[tool] = access;
    }
    policy[server] = out;
  }
  return policy;
}

/**
 * I-D7, egress is per-workspace opt-in: naming `typesafeApiKeyRef` IS the
 * opt-in, and only the `personal` workspace may (the Work workspace waits for
 * a vendor review, plan §9.2). `workspace` is the directory's name, not the
 * file's own `workspace:` claim. `provider: typesafe` with no reference would
 * degrade on every call, so it fails here instead (K19i, degrade loud).
 */
function validateDecisions(decisions: ResolvedDecisionsConfig, path: string, workspace: string): void {
  const ref = decisions.typesafeApiKeyRef;
  if (ref !== undefined && (typeof ref !== "string" || ref.trim() === "")) {
    throw new Error(`Invalid config at ${path}:\n  - decisions.typesafeApiKeyRef must be a non-empty string`);
  }
  if (ref !== undefined && workspace !== "personal") {
    throw new Error(
      `Invalid config at ${path}:\n  - decisions.typesafeApiKeyRef: sending decision state to TypeSafe is opt-in for the personal workspace only (I-D7); workspace "${workspace}" may not`,
    );
  }
  if (decisions.provider === "typesafe" && ref === undefined) {
    throw new Error(
      `Invalid config at ${path}:\n  - decisions.provider: typesafe needs decisions.typesafeApiKeyRef; naming the key reference is this workspace's egress opt-in (I-D7)`,
    );
  }
  if (decisions.discoveryProvider === "typesafe" && ref === undefined) {
    throw new Error(
      `Invalid config at ${path}:\n  - decisions.discoveryProvider: typesafe needs decisions.typesafeApiKeyRef; naming the key reference is this workspace's egress opt-in (I-D7)`,
    );
  }
}

/**
 * Resolve `sessionInput`. Fail-closed: only an explicit `true` enables it, and
 * there is deliberately NO environment override — the capability writes durable
 * provider-facing records, so enabling it is a recorded workspace decision.
 */
function resolveSessionInput(
  file: WorkspaceConfig["sessionInput"],
  configPath: string,
): { enabled: boolean } {
  if (file !== undefined && (typeof file !== "object" || Array.isArray(file))) {
    throw new Error(`${configPath}: sessionInput must be a mapping`);
  }
  if (file?.enabled !== undefined && typeof file.enabled !== "boolean") {
    throw new Error(`${configPath}: sessionInput.enabled must be a boolean, got ${JSON.stringify(file.enabled)}`);
  }
  return { enabled: file?.enabled === true };
}

function resolveRegistry(file: WorkspaceConfig["registry"], configPath: string): ResolvedRegistryConfig {
  const c = file?.cockpit ?? {};
  const cockpit = {
    enabled: c.enabled === true,
    baseUrl: c.baseUrl ?? "http://127.0.0.1:8787",
    tokenPath: c.tokenPath ?? "",
    ...(c.manageTokenPath ? { manageTokenPath: c.manageTokenPath } : {}),
    maxCacheAgeHours: c.maxCacheAgeHours ?? 48,
  };
  const problems: string[] = [];
  if (c.enabled !== undefined && typeof c.enabled !== "boolean") problems.push("registry.cockpit.enabled must be a boolean");
  if (typeof cockpit.maxCacheAgeHours !== "number" || !(cockpit.maxCacheAgeHours > 0)) problems.push("registry.cockpit.maxCacheAgeHours must be a positive number");
  let url: URL | undefined;
  try { url = new URL(cockpit.baseUrl); } catch { problems.push(`registry.cockpit.baseUrl is not a URL: ${JSON.stringify(cockpit.baseUrl)}`); }
  // Loopback is transport scope; the token is the authentication. Remote Cockpit is not a v1 deployment.
  if (url && (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) problems.push("registry.cockpit.baseUrl must be an http loopback origin");
  if (cockpit.enabled && !isAbsolute(cockpit.tokenPath)) problems.push("registry.cockpit.tokenPath must be an absolute path when enabled");
  if (cockpit.manageTokenPath && (typeof cockpit.manageTokenPath !== "string" || !isAbsolute(cockpit.manageTokenPath))) problems.push("registry.cockpit.manageTokenPath must be an absolute path");
  else if (cockpit.manageTokenPath && cockpit.manageTokenPath === cockpit.tokenPath) problems.push("registry.cockpit.manageTokenPath must not be the registry's own token file");
  if (problems.length) throw new Error(`Invalid config at ${configPath}:\n  - ${problems.join("\n  - ")}`);
  return { cockpit };
}

const APPROVAL_MODES: readonly ApprovalMode[] = ["auto-approve", "prompt-on-escalation", "read-only"];
const RISK_CLASSES = ["low", "normal", "high"] as const;
// The same shapes the bundle, registry and composition contracts accept, so a bad value fails at boot, not at the first render.
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const REGISTRY_ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,255}$/;
const FRAGMENT_NAME = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const MEMORY_BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_LISTED = 64;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPositiveInteger = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isCharsPerToken = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 16;

/**
 * Resolve `composer`. Fail-closed: nothing is on unless a key says so, and a
 * malformed section is a boot error listing every problem, in the same style
 * as `resolveRegistry`.
 */
function resolveComposer(file: unknown, configPath: string): ResolvedComposerConfig {
  const problems: string[] = [];
  const section = (value: unknown, path: string, known: readonly string[]): Record<string, unknown> => {
    if (value === undefined) return {};
    if (!isRecord(value)) { problems.push(`${path} must be a mapping`); return {}; }
    for (const key of Object.keys(value)) if (!known.includes(key)) problems.push(`${path}.${key} is not a known key`);
    return value;
  };
  const bool = (value: unknown, path: string): boolean | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") { problems.push(`${path} must be a boolean`); return undefined; }
    return value;
  };
  const names = (value: unknown, path: string, pattern: RegExp): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) { problems.push(`${path} must be a list of names`); return []; }
    if (value.length > MAX_LISTED) problems.push(`${path} may list at most ${MAX_LISTED} entries`);
    const out: string[] = [];
    for (const [i, item] of value.entries()) {
      if (typeof item !== "string" || !pattern.test(item)) { problems.push(`${path}[${i}] is not a valid name: ${JSON.stringify(item)}`); continue; }
      if (out.includes(item)) problems.push(`${path}[${i}] duplicates ${JSON.stringify(item)}`);
      else out.push(item);
    }
    return out;
  };
  const pinned = <T extends { id: string; digest: string }>(value: unknown, path: string, idPattern: RegExp, extra: (item: Record<string, unknown>, at: string) => Omit<T, "id" | "digest"> | undefined, keys: readonly string[], max = Infinity): T[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) { problems.push(`${path} must be a list`); return []; }
    if (value.length > max) problems.push(`${path} may list at most ${max} entries`);
    const out: T[] = [];
    for (const [i, item] of value.entries()) {
      const at = `${path}[${i}]`;
      if (!isRecord(item)) { problems.push(`${at} must be a mapping`); continue; }
      for (const key of Object.keys(item)) if (!keys.includes(key)) problems.push(`${at}.${key} is not a known key`);
      const idOk = typeof item.id === "string" && idPattern.test(item.id);
      const digestOk = typeof item.digest === "string" && SHA256_DIGEST.test(item.digest);
      if (!idOk) problems.push(`${at}.id is not a valid id: ${JSON.stringify(item.id)}`);
      if (!digestOk) problems.push(`${at}.digest must be sha256:<64 lowercase hex>, got ${JSON.stringify(item.digest)}`);
      const rest = extra(item, at);
      if (!idOk || !digestOk || !rest) continue;
      if (out.some((o) => o.id === item.id && o.digest === item.digest)) { problems.push(`${at} duplicates ${String(item.id)} at ${String(item.digest)}`); continue; }
      out.push({ id: item.id as string, digest: item.digest as string, ...rest } as T);
    }
    return out;
  };
  const nullProto = <V>(): Record<string, V> => Object.create(null) as Record<string, V>;

  if (file !== undefined && !isRecord(file)) {
    throw new Error(`Invalid config at ${configPath}:\n  - composer must be a mapping`);
  }
  const c = section(file, "composer", ["enabled", "requireRevision", "assets", "context", "policy"]);
  const enabled = bool(c.enabled, "composer.enabled") ?? false;
  const requireRevision = bool(c.requireRevision, "composer.requireRevision") ?? false;
  // Without the Composer no start could carry a revision, so the pair promises what nothing enforces.
  if (requireRevision && !enabled) problems.push("composer.requireRevision needs composer.enabled: true");

  const a = section(c.assets, "composer.assets", ["maxSkills", "maxMcpServers", "allowlist"]);
  if (a.maxSkills !== undefined && !isPositiveInteger(a.maxSkills)) problems.push("composer.assets.maxSkills must be a positive integer");
  const maxSkills = isPositiveInteger(a.maxSkills) ? a.maxSkills : 3;
  if (a.maxMcpServers !== undefined && !isPositiveInteger(a.maxMcpServers)) problems.push("composer.assets.maxMcpServers must be a positive integer");
  const maxMcpServers = isPositiveInteger(a.maxMcpServers) ? a.maxMcpServers : 2;
  const allowlist = pinned<{ id: string; digest: string }>(a.allowlist, "composer.assets.allowlist", REGISTRY_ASSET_ID, () => ({}), ["id", "digest"]);

  const x = section(c.context, "composer.context", ["fragments", "memoryBundles", "charsPerToken", "tokenBudget"]);
  const f = section(x.fragments, "composer.context.fragments", ["default", "byRepository"]);
  const fragmentsDefault = names(f.default, "composer.context.fragments.default", FRAGMENT_NAME);
  const byRepository = nullProto<string[]>();
  if (f.byRepository !== undefined) {
    if (!isRecord(f.byRepository)) problems.push("composer.context.fragments.byRepository must be a mapping of repository id to fragment names");
    else for (const [repo, list] of Object.entries(f.byRepository)) {
      if (repo.length === 0) problems.push("composer.context.fragments.byRepository has an empty repository id");
      byRepository[repo] = names(list, `composer.context.fragments.byRepository.${repo}`, FRAGMENT_NAME);
    }
  }
  const memoryBundles = pinned<{ id: string; digest: string; reason: string }>(x.memoryBundles, "composer.context.memoryBundles", MEMORY_BUNDLE_ID, (item, at) => {
    if (typeof item.reason !== "string" || item.reason.length === 0 || item.reason.length > 512) { problems.push(`${at}.reason must be a string of 1 to 512 characters`); return undefined; }
    return { reason: item.reason };
  }, ["id", "digest", "reason"], MAX_LISTED);
  const cpt = section(x.charsPerToken, "composer.context.charsPerToken", ["default", "byModel"]);
  if (cpt.default !== undefined && !isCharsPerToken(cpt.default)) problems.push("composer.context.charsPerToken.default must be a number greater than 0 and at most 16");
  const charsDefault = isCharsPerToken(cpt.default) ? cpt.default : 3.5;
  const byModel = nullProto<number>();
  if (cpt.byModel !== undefined) {
    if (!isRecord(cpt.byModel)) problems.push("composer.context.charsPerToken.byModel must be a mapping of model id to a number");
    else for (const [model, value] of Object.entries(cpt.byModel)) {
      if (model.length === 0) problems.push("composer.context.charsPerToken.byModel has an empty model id");
      if (!isCharsPerToken(value)) problems.push(`composer.context.charsPerToken.byModel.${model} must be a number greater than 0 and at most 16`);
      else byModel[model] = value;
    }
  }
  if (x.tokenBudget !== undefined && !isPositiveInteger(x.tokenBudget)) problems.push("composer.context.tokenBudget must be a positive integer");
  const tokenBudget = isPositiveInteger(x.tokenBudget) ? x.tokenBudget : 12_000;

  const p = section(c.policy, "composer.policy", ["riskPermission", "permitAmbient", "permitPartial", "budget"]);
  const riskPermission: ResolvedComposerConfig["policy"]["riskPermission"] = { high: "prompt-on-escalation" };
  const rp = section(p.riskPermission, "composer.policy.riskPermission", RISK_CLASSES);
  for (const risk of RISK_CLASSES) {
    const mode = rp[risk];
    if (mode === undefined) continue;
    if (typeof mode !== "string" || !APPROVAL_MODES.includes(mode as ApprovalMode)) problems.push(`composer.policy.riskPermission.${risk} must be one of ${APPROVAL_MODES.join(", ")}`);
    else riskPermission[risk] = mode as ApprovalMode;
  }
  const permitAmbient = bool(p.permitAmbient, "composer.policy.permitAmbient") ?? false;
  const permitPartial = bool(p.permitPartial, "composer.policy.permitPartial") ?? false;
  const b = section(p.budget, "composer.policy.budget", ["maxTokens", "maxCostUsd", "maxRuntimeMs"]);
  const budget: ResolvedComposerConfig["policy"]["budget"] = {};
  for (const key of ["maxTokens", "maxRuntimeMs"] as const) {
    if (b[key] === undefined) continue;
    if (!isPositiveInteger(b[key])) problems.push(`composer.policy.budget.${key} must be a positive integer`);
    else budget[key] = b[key];
  }
  if (b.maxCostUsd !== undefined) {
    if (typeof b.maxCostUsd !== "number" || !Number.isFinite(b.maxCostUsd) || !(b.maxCostUsd > 0)) problems.push("composer.policy.budget.maxCostUsd must be a positive number");
    else budget.maxCostUsd = b.maxCostUsd;
  }

  if (problems.length) throw new Error(`Invalid config at ${configPath}:\n  - ${problems.join("\n  - ")}`);
  return {
    enabled,
    requireRevision,
    assets: { maxSkills, maxMcpServers, allowlist },
    context: {
      fragments: { default: fragmentsDefault, byRepository },
      memoryBundles,
      charsPerToken: { default: charsDefault, byModel },
      tokenBudget,
    },
    policy: { riskPermission, permitAmbient, permitPartial, budget },
  };
}

function validateModels(models: ResolvedModelsConfig, path: string): void {
  const problems: string[] = [];
  for (const key of ["shadowReviewedAt", "egressVerifiedAt", "baseConfigAttestedAt"] as const) {
    const value = models.selection[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
      problems.push(`models.selection.${key} must be an ISO 8601 timestamp, got ${JSON.stringify(value)}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Invalid config at ${path}:\n  - ${problems.join("\n  - ")}`);
  }
}

function validate(config: WorkspaceConfig, path: string): void {
  const problems: string[] = [];
  if (typeof config.scheduler?.enabled !== "boolean") problems.push("scheduler.enabled must be a boolean");
  if (config.scheduler?.maxAutoWakes !== undefined && (!Number.isInteger(config.scheduler.maxAutoWakes) || config.scheduler.maxAutoWakes < 1 || config.scheduler.maxAutoWakes > 100)) problems.push("scheduler.maxAutoWakes must be an integer from 1 to 100");
  if (config.scheduler?.quotaProbe !== undefined && typeof config.scheduler.quotaProbe !== "boolean") problems.push("scheduler.quotaProbe must be a boolean");
  for (const [name, capacity] of Object.entries(config.scheduler?.resources ?? {})) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name)) problems.push(`scheduler.resources key ${JSON.stringify(name)} must be 1-64 chars of letters, digits, dot, dash or underscore`);
    if (!Number.isInteger(capacity) || capacity < 0 || capacity > 10_000) problems.push(`scheduler.resources.${name} must be an integer from 0 to 10000`);
  }
  const loopbackHosts = new Set(["127.0.0.1", "::1", "localhost"]);
  if (!loopbackHosts.has(config.api.host)) {
    problems.push(`api.host must be a loopback address until authenticated remote mode exists, got ${config.api.host}`);
  }
  if (!Number.isInteger(config.api.port) || config.api.port < 1 || config.api.port > 65535) {
    problems.push(`api.port must be 1-65535, got ${config.api.port}`);
  }
  for (const [key, value] of Object.entries(config.api.auth)) {
    if (!Number.isInteger(value) || value <= 0) problems.push(`api.auth.${key} must be a positive integer, got ${value}`);
  }
  if (config.failover.softThresholdPct < 1 || config.failover.softThresholdPct > 100) {
    problems.push(`failover.softThresholdPct must be 1-100, got ${config.failover.softThresholdPct}`);
  }
  if (!Number.isInteger(config.sync.dailyHour) || config.sync.dailyHour < 0 || config.sync.dailyHour > 23) {
    problems.push(`sync.dailyHour must be 0-23, got ${config.sync.dailyHour}`);
  }
  if (!config.repoAllowlist.every((p) => typeof p === "string")) {
    problems.push("repoAllowlist must be a list of paths");
  }
  const modes: ApprovalMode[] = ["auto-approve", "prompt-on-escalation", "read-only"];
  if (!modes.includes(config.policy.approvalMode)) {
    problems.push(`policy.approvalMode must be one of ${modes.join(" | ")}, got ${config.policy.approvalMode}`);
  }
  if (config.policy.approveMainInstall !== undefined && typeof config.policy.approveMainInstall !== "boolean") {
    problems.push("policy.approveMainInstall must be true or false");
  }
  const native = config.policy.nativeTestDependencies;
  if (native !== undefined) {
    const seen = new Set<string>();
    const digest = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
    if (!Array.isArray(native) || !native.every((entry) => {
      if (!entry || typeof entry !== "object" || Object.keys(entry).length !== 4 ||
          typeof entry.repoPath !== "string" || !isAbsolute(entry.repoPath) || !config.repoAllowlist.includes(entry.repoPath) ||
          seen.has(entry.repoPath) || !digest(entry.packageJsonSha256) || !digest(entry.lockfileSha256) ||
          typeof entry.binary !== "string" || entry.binary.length > 1024 ||
          !/^node_modules\/(?:[a-zA-Z0-9@_.+-]+\/)+[a-zA-Z0-9_.+-]+\.node$/.test(entry.binary) ||
          entry.binary.split("/").some((part) => part === "." || part === "..")) return false;
      seen.add(entry.repoPath);
      return true;
    })) problems.push("policy.nativeTestDependencies requires unique exact allowlisted repoPath, binary under node_modules ending in .node, packageJsonSha256 and lockfileSha256");
  }
  const wait = config.policy.approvalWaitMs;
  if (wait !== undefined && (!Number.isInteger(wait) || wait < APPROVAL_WAIT_MIN_MS || wait > APPROVAL_WAIT_MAX_MS)) {
    problems.push(`policy.approvalWaitMs must be an integer from ${APPROVAL_WAIT_MIN_MS} (one minute) to ${APPROVAL_WAIT_MAX_MS} (four hours), got ${String(wait)}`);
  }
  // Provider and known option types come from core `RUNTIME_KINDS`, so a bad provider fails here
  // with its config path instead of later at `Registry.init` (runtime registry design, PR 2).
  for (const [id, assistant] of Object.entries(config.assistants)) {
    problems.push(...runtimeConfigProblems(id, assistant?.provider, assistant?.options), ...accountCatalogProblems(id, assistant));
    const cost = assistant?.costRouting;
    if (cost !== undefined && (!isRecord(cost) ||
      Object.keys(cost).some(key => key !== "taskKinds" && key !== "servingModel") ||
      !Array.isArray(cost.taskKinds) || !cost.taskKinds.length || cost.taskKinds.some(kind => !TASK_KINDS.includes(kind)) ||
      (cost.servingModel !== undefined && (assistant.provider !== "bedrock" || typeof cost.servingModel !== "string" || !cost.servingModel.trim())))) {
      problems.push(`assistants.${id}.costRouting requires verified taskKinds and accepts a servingModel only for a pinned Bedrock deployment`);
    }
  }
  if (typeof config.execution?.harnessModes?.single !== "boolean") {
    problems.push(
      `execution.harnessModes.single must be a boolean, got ${JSON.stringify(config.execution?.harnessModes?.single)}`,
    );
  }
  if (problems.length > 0) {
    throw new Error(`Invalid config at ${path}:\n  - ${problems.join("\n  - ")}`);
  }
}

function renderDefaultConfig(workspace: string): string {
  const doc = { workspace, ...defaultsFor(workspace) };
  const yaml = stringify(doc)
    .replace(
      /^models:/m,
      [
        "# models.selection.enabled: automatic model selection (K13). Default false — K13 ships in SHADOW:",
        "# recommendations are computed and recorded, and execution keeps today's assistant-only semantics.",
        "# Setting it true is necessary but not sufficient; every activation gate in §4.4.3 must also hold.",
        "models:",
      ].join("\n"),
    )
    .replace(
      /^sessionInput:/m,
      [
        "# sessionInput.enabled: durable session-addressed conversational input (docs/contracts/session-input.md).",
        "# Default false. While it is false the input routes are not registered and no input ledger row is written.",
        "# Claude Code, Codex (per-session opt-in) and the deterministic fake adapter can deliver; every other provider declares the capability unsupported.",
        "sessionInput:",
      ].join("\n"),
    )
    .replace(
    /^execution:/m,
    [
      "# execution.harnessModes: per-mode Execution Harness routing. Only `single` has parity today; default off.",
      "# The deprecated `execution.harnessSingleMode: <bool>` is still accepted for one release and maps to harnessModes.single.",
      "# execution.maxConcurrentProviderStarts: <n> caps providers between spawn and first event (Harness path); others queue",
      "#   FIFO and the wait is a `phase` trace event. Unset = unlimited.",
      "# execution.providerProfile: { plugins: [<id@marketplace>], mcpServers: { <name>: <server config> } } launches Claude",
      "#   with only those plugins and exactly those MCP servers (strict), claude.ai connectors off. Unset = full user config.",
      "execution:",
    ].join("\n"),
  )
    .replace(
    /^decisions:/m,
    [
      "# decisions.provider: M16 Decision Service seam (K17). No vendor provider exists yet — `rules`",
      "# reproduces today's regex/threshold behaviour exactly and makes no network call.",
      "decisions:",
    ].join("\n"),
  );
  return [
    `# Agent Control Plane — workspace "${workspace}"`,
    "# This instance IS the workspace: its DB, policy, and repo allowlist live here.",
    "# Provider credentials are never stored here — each provider's own CLI/SDK auth is used in place.",
    "",
    yaml,
  ].join("\n");
}
