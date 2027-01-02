import { HandoffService } from './handoff.js';
/**
 * The Execution-Harness composition root (PLAN.md 8c.6) — the exact wiring
 * `buildServer` uses for its internal `Orchestrator`, extracted so a test
 * factory can build a production-equivalent Harness-wired `Orchestrator`
 * without duplicating (and risking drift from) this wiring (increment 3, D5).
 *
 * One `SessionStore` / `ApprovalService` shared by recovery, the runner and the
 * bridge. `harnessBridge` is the flag-independent seam to `SessionRunner`
 * (increment 3, D6) — `Orchestrator.harnessRouting()` is what gates *new*
 * starts on `config.execution.harnessModes`; a session that started while its
 * mode was on stays Harness-owned regardless of the flag's current value.
 */
import { join } from "node:path";
import type { ResolvedConfig } from "../../config.js";
import type { Db } from "../../db/index.js";
import type { CheckpointService } from "../checkpoint.js";
import { reapInstalls } from "../install-for-checks.js";
import { checkInstall, isFrozenInstall } from "./install-rule.js";
import { reviewRules } from "../review-rules.js";
import type { Registry } from "../registry.js";
import type { TaskEventBus } from "../sse.js";
import type { TaskStore } from "../tasks.js";
import { ApprovalService } from "./approval-service.js";
import { HarnessBridge } from "./control-plane-bridge.js";
import { deriveEnvelopeUpdate } from "./envelope-derivation.js";
import { EventRecorder } from "./event-recorder.js";
import { snapshotQuota } from "./quota-snapshot.js";
import { ProviderProcessTracker, processAlive, markIncarnation, reapStrayAgentUnits, reapStrayProviders } from "./provider-processes.js";
import { recoveryStopFor, releaseRecoveryStop } from "../attempts.js";
import { exitEvidence } from "../exit-evidence.js";
import { HarnessRecovery } from "./recovery.js";
import { SessionRunner, type RunnerDeps } from "./session-runner.js";
import { SessionStore } from "./session-store.js";
import { sweepProfiles } from "./profile-sweep.js";
import { WorkspaceAuthority } from "./workspace-authority.js";
import { VerificationStore } from "./verification-store.js";
import { VerificationCoordinator } from "../verification-coordinator.js";
import { planProjectVerification, snapshotProjectVerification } from "../project-verification.js";
import type { AgentSpec, BundleResponse, DecisionProvider } from "@agent-plane/core";
import {
  DEFAULT_REDACTION_RULES,
  RulesDecisionProvider,
  TOOL_GATE_BATTERY,
  TOOL_GATE_BUDGET_MS,
  buildToolGateState,
  resolveFloorGate,
  toolDeniedRules,
  toolGateFloorHits,
} from "@agent-plane/core";
import { DecisionService, decisionProviders, insertDecisionRecord } from "../decision.js";
import { ReadOnlyPassShadow } from "../read-only-pass.js";
import { mcpLaunchAt } from "../registry-federation.js";
import { plannedEffortForRequest } from "../model-selection.js";

/** Legacy `applyEvent` snapshots quota on exactly these event types. */
const QUOTA_EVENT_TYPES = new Set(["usage.updated", "limit.approaching", "limit.hit"]);

export interface HarnessCompositionDeps {
  db: Db;
  config: ResolvedConfig;
  tasks: TaskStore;
  bus: TaskEventBus;
  checkpoints: CheckpointService;
  registry: Registry;
  onError: (err: unknown) => void;
  onQuotaObserved?: () => void;
  /** P0-2: the autopilot's final launch check and approval rule (see `RunnerDeps`). */
  beforeProviderStart?: RunnerDeps["beforeProviderStart"];
  onApprovalRefused?: RunnerDeps["onApprovalRefused"];
  approvalsHeld?: RunnerDeps["approvalsHeld"];
  /** True for a task the autopilot started: no standing approval reaches it. */
  autopilotTask?: (taskId: string) => boolean;
  /** Replaces `decisionProviders(config.decisions)`. Test/scratch only — production registers `decisionProviders()` (K19d: the model judge). */
  decisionProviders?: DecisionProvider[];
  /** Test/drive seam: the session runner's clock. Absent = the wall clock. */
  now?: () => Date;
  /** Where an I-D8 activation refusal is said out loud. */
  onWarning?: (message: string) => void;
  /** Structured info log: provider spawn/first-event timing, fences, reaps (F1/F2). */
  onInfo?: (message: string, fields: Record<string, unknown>) => void;
}

export interface HarnessComposition {
  harnessBridge: HarnessBridge;
  harnessRecovery: HarnessRecovery;
  projectVerification: (worktreePath: string) => ReturnType<typeof planProjectVerification>;
  /** The tool gate's EFFECTIVE mode after the I-D8 check — `shadow` whenever `applied` was refused. */
  toolGateMode: "shadow" | "applied";
  /** The gate the runner is given; exposed so tests can drive a pre-exec evaluation directly. */
  toolGate: NonNullable<RunnerDeps["toolGate"]>;
}

/** Fail-closed mode resolution (increment 3, D6): a Harness session only ever
 * exists for a `single`-mode task (compare/race are rejected at start), so this
 * reduces to "is harnessModes.single currently disabled". A missing or corrupt
 * session -> execution_request -> task binding terminalises too. */
function shouldTerminalizeOnRecovery(db: Db, config: ResolvedConfig, sessionId: string): boolean {
  const row = db
    .prepare(
      `SELECT t.mode AS mode
         FROM runs r
         JOIN execution_requests er ON er.id = r.execution_request_id
         JOIN tasks t ON t.id = er.task_id
        WHERE r.id = ?`,
    )
    .get(sessionId) as { mode: string } | undefined;
  if (!row || row.mode !== "single") return true;
  return !config.execution.harnessModes.single;
}

export function buildHarnessComposition(deps: HarnessCompositionDeps): HarnessComposition {
  const { db, config, tasks, bus, checkpoints, registry, onError } = deps;

  const sessionStore = new SessionStore(db);
  // M3: per-run profiles live in the plane's own data dir, one directory per session.
  const profilesRoot = join(config.dir, "profiles");
  const approvals = new ApprovalService(db);
  const verificationStore = new VerificationStore(db);
  // F2: stamp this incarnation before any provider can be spawned, so a later
  // boot can tell this process's strays from a live sibling's.
  const incarnation = markIncarnation(config.dir);
  const processes = new ProviderProcessTracker(undefined, deps.onInfo, config.dir);
  let bootSweepPending = false;
  const harnessRecovery = new HarnessRecovery({
    store: sessionStore,
    approvals,
    checkpoints, // CheckpointService is structurally a RunnerCheckpoints
    registry, // Registry is structurally a { adapter, manifest } facade
    verification: verificationStore,
    shouldTerminalizeOnRecovery: (sessionId) => shouldTerminalizeOnRecovery(db, config, sessionId),
    processes,
    reapStrays: () => {
      bootSweepPending = true; // only reconcileOnBoot reaps, and it sweeps profiles last
      // P0-A2: agent-user units first. They are not this user's to signal, so they are stopped
      // by name through the wrapper; the process reap below then finds their sudo parents gone.
      // #272 review: a unit is stopped through the wrapper recorded at its attempt's entry (also once
      // `execution.agentUser` is gone), and once: the proof test's recovery stop at the scheduler's
      // boot sweep sees this claim and does not repeat it. A stop that could not be issued gives its
      // claim back and keeps the tracking record, so the next sweep or boot tries again.
      const evidence = exitEvidence(db);
      const units = reapStrayAgentUnits(config.dir, async (unitId) => {
        const target = recoveryStopFor(db, unitId);
        const unit = target.unit ?? `aos-run-${unitId}.scope`;
        // The tracking record goes only once the unit reads absent or empty: not when a stop was
        // declined (a live incarnation holds it, or this one stopped it already), not when the
        // installed wrapper reported success for a `systemctl stop` that failed (round 4), and not
        // when today's manager says absent for a unit whose own manager nobody recorded (round 6).
        const gone = (): boolean => {
          const read = target.owner ? evidence.readUnit(unit, "agent", target.owner) : evidence.readUnitAnyOwner(unit);
          return read === "absent" || read === "empty";
        };
        if (!target.stop) return gone();
        const issued = await evidence.stopUnit(unit, "agent", target.owner);
        if (!issued && target.attemptId) releaseRecoveryStop(db, target.attemptId);
        return issued && gone();
      }, { log: deps.onInfo });
      return units.then(() => reapStrayProviders(config.dir, { log: deps.onInfo })).then(() => reapInstalls(authority, config.dir));
    },
    sweepProfiles: () => {
      // On boot no runner is alive (§9), so a lease a dead incarnation left on a terminal session
      // holds nothing; the boot sweep decides on session state alone, as before.
      const boot = bootSweepPending;
      bootSweepPending = false;
      // P0-A2: the agent-readable root is swept by the same rules; it exists only on a set-up host.
      for (const root of [profilesRoot, ...(config.execution.agentUser ? [config.execution.agentUser.profilesRoot] : [])]) {
      const swept = sweepProfiles({
        root,
        sessionState: (sid) => sessionStore.get(sid)?.state,
        // A terminal state lands before the runner terminates its provider and disposes the
        // profile; its lease is released last. Until then the profile may still be in use.
        inUse: boot ? undefined : (sid) => {
          const s = sessionStore.get(sid);
          const leased = !!s?.leaseToken && !!s.leaseExpiresAt && s.leaseExpiresAt > new Date().toISOString();
          return leased || processes.get(sid) !== undefined;
        },
        record: (sid, events) => recorder.appendSettled(sid, events),
      });
      if (swept.removed.length || swept.unowned.length) deps.onInfo?.("profile sweep", { root, removed: swept.removed.length, retained: swept.retained.length, unowned: swept.unowned });
      }
    },
  });

  const sessionTaskCache = new Map<string, string>();
  const taskOfSession = (sid: string): string | undefined => {
    let t = sessionTaskCache.get(sid);
    if (!t) {
      t = (db.prepare("SELECT task_id FROM runs WHERE id = ?").get(sid) as { task_id?: string } | undefined)?.task_id;
      if (t) sessionTaskCache.set(sid, t); // a session's task is immutable — no invalidation
    }
    return t;
  };
  const assistantOfSession = (sid: string): string | undefined =>
    (db.prepare("SELECT assistant_id FROM runs WHERE id = ?").get(sid) as { assistant_id?: string } | undefined)
      ?.assistant_id;
  const lastPublishedPhase = new Map<string, string | undefined>();
  // Task stage v1: a session entering or leaving AWAITING_APPROVAL or VERIFYING moves the stage
  // without a task-state change, so nothing else would announce it. One frame per stage move.
  sessionStore.onCommittedTransition = (sessionId) => {
    const taskId = taskOfSession(sessionId);
    if (!taskId) return;
    bus.publishIfStageChanged(taskId, () => {
      const row = tasks.get(taskId);
      return row ? { state: row.state, phase: row.activity_phase ?? undefined, assistantId: assistantOfSession(sessionId) } : undefined;
    });
  };

  const recorder = new EventRecorder(
    db,
    DEFAULT_REDACTION_RULES,
    // publish (post-commit, best-effort): reproduce the legacy per-event SSE
    // frame verbatim, plus a deduped {kind:"state"} on a derived phase change.
    (sessionId, durableEvents) => {
      const taskId = taskOfSession(sessionId);
      if (!taskId) return;
      for (const { seq, event } of durableEvents) {
        bus.publish(taskId, { kind: "event", event: { ...event, seq } });
        if (QUOTA_EVENT_TYPES.has(event.type)) deps.onQuotaObserved?.();
      }
      const status = tasks.envelope(taskId).status;
      if (status.phase !== lastPublishedPhase.get(taskId)) {
        lastPublishedPhase.set(taskId, status.phase);
        bus.publish(taskId, {
          kind: "state",
          state: { state: status.state, phase: status.phase, assistantId: assistantOfSession(sessionId) },
        });
      }
    },
    undefined, // now
    undefined, // onPublishError
    // afterInsertInTx (transactional): task-envelope derivation + quota
    // snapshots, atomic with the event insert. Never writes `runs`.
    (sessionId, committed, txDb) => {
      const taskId = taskOfSession(sessionId);
      if (!taskId) return;
      const assistantId = assistantOfSession(sessionId) ?? "";
      const envelope = tasks.envelope(taskId);
      let changed = false;
      for (const { event } of committed) {
        if (deriveEnvelopeUpdate(envelope, event)) changed = true;
        // Same event-type gate as the legacy applyEvent switch — a quota
        // snapshot only on usage.updated / limit.approaching / limit.hit.
        if (QUOTA_EVENT_TYPES.has(event.type)) snapshotQuota(txDb, assistantId, event);
      }
      if (changed) tasks.saveEnvelope(envelope);
    },
  );
  const authority = new WorkspaceAuthority({
    repoAllowlist: config.repoAllowlist,
    worktreeRoot: join(config.dir, "worktrees"),
    ...(config.execution.agentUser ? { agentWorktreeRoot: config.execution.agentUser.worktreesRoot } : {}),
  });
  const projectVerification = (worktreePath: string): ReturnType<typeof planProjectVerification> => {
    try {
      return planProjectVerification(snapshotProjectVerification(authority, worktreePath));
    } catch {
      return { warnings: ["project verification skipped: project metadata rejected by workspace authority"] };
    }
  };
  // M16 tool gate (K18 records, K19b state boundary, K19c wiring). The
  // effective mode is resolved ONCE here against the provider chain: `applied`
  // with no judging provider is refused and the site kept in shadow (I-D8),
  // loudly, never silently. Constructing the service also refuses, at
  // startup, a configured provider this build does not register (K19i).
  const decisions = new DecisionService(
    config.decisions,
    deps.decisionProviders ?? decisionProviders(config.decisions),
    undefined,
    db,
  );
  let activation = decisions.activation("tool-gate", config.decisions.sites["tool-gate"].mode);
  // K19d registers the first real judge, so I-D8 alone would now let a
  // workspace with a key reach `applied`. The §7.4 attestations that must also
  // hold do not exist yet (the activation slice's), so `applied` stays closed
  // for the build's own providers. Only an injected test/scratch chain opens it.
  if (activation.mode === "applied" && !deps.decisionProviders) {
    activation = {
      mode: "shadow",
      refusal:
        "decisions.sites.tool-gate.mode: applied REFUSED — the §7.4 activation attestations are not implemented " +
        "in this build (K19d ships the judge in shadow only). The site stays in shadow.",
    };
  }
  if (activation.refusal) deps.onWarning?.(activation.refusal);
  const rules = new RulesDecisionProvider();
  // Read-only pass S1 (docs/security/read-only-pass-proposal.md): shadow records only. It runs after
  // the gate's own verdict is computed, never feeds it, and a failure in it is logged and dropped.
  const readOnlyPass =
    config.decisions.readOnlyPass.mode === "shadow"
      ? new ReadOnlyPassShadow({
          db,
          workspaceDir: config.dir,
          taskOfSession,
          assistantOfSession,
          isClaudeAssistant: (id) => config.assistants[id]?.provider === "anthropic",
        })
      : undefined;
  const toolGate: NonNullable<RunnerDeps["toolGate"]> = {
    mode: activation.mode,
    async evaluate(input) {
      // K19b: the state is built by the §4.4 builder, never assembled inline.
      const built = buildToolGateState({
        toolName: input.toolName,
        commandText: input.commandText,
        paths: input.paths,
        toolsAllow: input.toolsAllow,
        toolsDeny: input.toolsDeny,
        worktreePath: input.worktreePath,
        repoPath: input.repoPath,
        repoAllowlist: config.repoAllowlist,
      });
      // K19i: the judge is off the hot path. Floors decide; the rules
      // provider still answers `denied`, so every row keeps its baseline (K18).
      // The judge runs only in the offline floor discovery job.
      const req = { site: "tool-gate" as const, state: built.state, questions: TOOL_GATE_BATTERY, budgetMs: TOOL_GATE_BUDGET_MS.applied };
      const outcome = await rules.decide(req);
      // The deny comes from the deterministic match on the RAW inputs — the
      // same one toolPolicyGuard runs — never from any provider's answer (I-D1).
      const verdict = resolveFloorGate({
        rulesDenied: toolDeniedRules(input.toolName, { allow: input.toolsAllow, deny: input.toolsDeny }),
        approvalMode: input.approvalMode,
        hits: toolGateFloorHits({
          toolName: input.toolName,
          commandText: input.commandText,
          paths: input.paths,
          worktreePath: input.worktreePath,
          shell: input.shell,
          mcpTools: config.decisions.mcpTools,
        }),
      });
      // Written here rather than via `decide(req, ctx)` because the record
      // carries the verdict, which only exists after the answers do. Still one
      // row per evaluation, through the one writer.
      insertDecisionRecord(
        db,
        req,
        outcome,
        {
          taskId: taskOfSession(input.sessionId),
          sessionId: input.sessionId,
          mode: activation.mode,
          stateTruncated: built.truncated,
          gate: { ...verdict, hook: input.hook, tier: input.hook === "pre-exec" ? "preventive" : "audit" },
        },
        new Date().toISOString(),
      );
      if (readOnlyPass && input.hook === "pre-exec") {
        try {
          readOnlyPass.observe({
            hook: input.hook,
            sessionId: input.sessionId,
            providerRequestId: input.providerRequestId,
            toolName: input.toolName,
            commandText: input.commandText,
            shell: input.shell,
            approvalMode: input.approvalMode,
            worktreePath: input.worktreePath,
            repoPath: input.repoPath,
          });
        } catch (err) {
          deps.onWarning?.(`read-only pass shadow record failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return verdict;
    },
  };
  const runner = new SessionRunner({
    ...(deps.now ? { now: deps.now } : {}),
    store: sessionStore,
    recorder,
    approvals,
    checkpoints,
    registry,
    authority,
    verificationCoordinator: new VerificationCoordinator(verificationStore, checkpoints, authority, undefined, config.policy.nativeTestDependencies,
      config.execution.installForChecks ? {
        dir: config.dir, incarnation,
        // Use the existing boot reap for this plane's detached installation and check groups.
        onSpawn: pid => processes.track("project-checks", { pid, spawnedAt: new Date().toISOString(), alive: () => processAlive(pid) }),
        eligible: (request, sessionId) => {
          const task = tasks.get(request.taskId);
          return !!task && !deps.approvalsHeld?.(sessionId) && task.repo_path === request.context.worktree?.repoPath && task.run_as !== "agent" &&
            !reviewRules(db, request.taskId) && !deps.autopilotTask?.(request.taskId);
        },
      } : undefined),
    softThresholdPct: config.failover.softThresholdPct,
    ...(config.execution.maxConcurrentProviderStarts ? { maxConcurrentProviderStarts: config.execution.maxConcurrentProviderStarts } : {}),
    handoff: new HandoffService(db),
    toolGate,
    processes,
    log: deps.onInfo,
    ...(config.execution.agentUser ? { agentUser: { profilesRoot: config.execution.agentUser.profilesRoot } } : {}),
    taskRunAs: (taskId) => (tasks.get(taskId)?.run_as === "agent" ? "agent" : undefined),
    taskIsReview: (taskId) => reviewRules(db, taskId) !== undefined,
    // P1-5 follow-up: opt-in only. Without `models.selection.applyEffort` no effort reaches an adapter.
    ...(config.models.selection.applyEffort ? { plannedEffort: (request) => plannedEffortForRequest(db, request) } : {}),
    ...(deps.beforeProviderStart ? { beforeProviderStart: deps.beforeProviderStart } : {}),
    ...(deps.onApprovalRefused ? { onApprovalRefused: deps.onApprovalRefused } : {}),
    ...(deps.approvalsHeld ? { approvalsHeld: deps.approvalsHeld } : {}),
    ...(config.policy.approveMainInstall === false ? {} : {
      standingApproval: async (request, payload) => {
        const worktree = request.context.worktree?.worktreePath;
        const repoPath = tasks.get(request.taskId)?.repo_path;
        if (!worktree || !repoPath || !isFrozenInstall(payload, worktree)) return undefined;
        if (request.policy.runAs === "agent" || reviewRules(db, request.taskId) || deps.autopilotTask?.(request.taskId)) return undefined;
        const verdict = await checkInstall(worktree, repoPath);
        return verdict.approve
          ? { approve: true, by: "rule:main-install", summary: `approved without asking: the package files are the same as on main (${verdict.commit.slice(0, 7)})` }
          : { approve: false, by: "rule:main-install", summary: `the install needs your yes: ${verdict.reason}` };
      },
    }),
    provisioning: {
      root: profilesRoot,
      load: (compositionRevisionId) => {
        const row = db.prepare("SELECT spec_json, bundle_response_json FROM agent_specs WHERE composition_revision_id = ?").get(compositionRevisionId) as
          | { spec_json: string; bundle_response_json: string }
          | undefined;
        if (!row) return undefined;
        const spec = JSON.parse(row.spec_json) as AgentSpec;
        // M3 S4: each attached MCP server's launch shape at its pinned digest. A shape that is gone
        // is left out, and `prepare` refuses the revision for it.
        const mcpServers = spec.assets.mcp_servers.flatMap((ref) => {
          const launch = mcpLaunchAt(db, ref.id, ref.digest);
          return launch ? [{ ref, launch }] : [];
        });
        return { spec, bundle: JSON.parse(row.bundle_response_json) as BundleResponse, mcpServers };
      },
      // Only the references a verified profile's MCP servers name, from the plane's own
      // environment, at launch, in memory only (§3). Request-level secretRefs stay unwired.
      resolveSecret: (ref) => process.env[ref],
    },
  });
  const harnessBridge = new HarnessBridge({ runner, store: sessionStore, approvals, db, onError });

  return { harnessBridge, harnessRecovery, projectVerification, toolGateMode: activation.mode, toolGate };
}
