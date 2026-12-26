import type { CapabilityManifest } from "./capabilities.js";
import type { AdapterContextSample } from "./context.js";
import type { NormalizedEvent } from "./events.js";
import type { AssistantId, ProviderSessionRef, TaskId } from "./ids.js";
import type { ModelRef } from "./capabilities.js";
import type { ProvisionedProfile, ProvisioningInput, ProvisioningPlan, ProvisioningVerification, VerifiedProfile } from "./provisioning.js";

/**
 * The 6-method adapter contract (revised architecture §4).
 * Checkpoint/handoff are deliberately NOT here — they are control-plane
 * functions over data the plane already owns.
 */
export interface AgentAdapter {
  readonly id: AssistantId;

  /** Full capability manifest. Called by registry sync; cached. */
  describe(): Promise<CapabilityManifest>;

  /** Start a fresh provider session for this run. */
  start(run: RunSpec): Promise<RunHandle>;

  /** Same-provider continuation. Throws NotSupportedError if !manifest.core.canResume. */
  resume(ref: ProviderSessionRef, run: RunSpec): Promise<RunHandle>;

  /** Normalized events, mapped in-stream by the adapter. Ends when the run ends. */
  events(handle: RunHandle): AsyncIterable<NormalizedEvent>;

  /** Mid-run user input / approval responses. Optional capability. */
  send?(handle: RunHandle, input: RunInput): Promise<void>;

  /**
   * Capability-gated context observation (M14 K9). Implemented ONLY by an
   * adapter with a real provider mechanism (Claude via the Agent SDK's
   * `getContextUsage`). Returns `null` when momentarily unavailable — the
   * Harness then records no observation rather than a fabricated one. K9 adds no
   * `compact` counterpart; that arrives capability-gated in K10.
   */
  observeContext?(handle: RunHandle): Promise<AdapterContextSample | null>;

  /**
   * The local OS process behind a run, once spawned. The kernel reads its
   * liveness to renew a session's lease before the first provider event, and
   * signals its tree when the session is fenced or orphaned. Undefined =
   * not spawned yet, already reaped, or an adapter with no local process.
   */
  providerProcess?(handle: RunHandle): ProviderProcess | undefined;

  /**
   * qcq-04b (review packet 2.6.1): true when the adapter launches its provider inside the cgroup
   * scope the plane names (`RunSpec.scope` on the plane lane, the agent wrapper's scope on the
   * agent lane), so every process the provider starts, whatever its parentage, is in that scope.
   * Absent or false: the plane assigns no unit and the run has no strong exit evidence.
   */
  readonly scopedSpawn?: boolean;

  /**
   * qcq-04b: the spawn path of this run is closed. The run's event stream has ended and no
   * process the adapter spawned for it is still running (it never spawned one, or that one has
   * exited), so the adapter can no longer spawn for this handle. Only a closed spawn path lets
   * the plane read an absent, never-registered scope as `unscoped_exit`.
   */
  spawnClosed?(handle: RunHandle): boolean;

  cancel(handle: RunHandle): Promise<void>;

  /**
   * M3 provisioning lifecycle (plan §3.4). All four or none. The plane calls them in order for a
   * revision-bound run, before `start`, and `dispose` once the session has ended.
   *
   * `prepare` computes an inspectable plan and writes nothing; it throws `ProvisioningError` when
   * the revision cannot be provisioned here (another harness, an asset it cannot deliver).
   */
  prepare?(input: ProvisioningInput): Promise<ProvisioningPlan>;
  /** Atomically materialize the plan under its root, with an ownership marker. Idempotent for the same plan. */
  provision?(plan: ProvisioningPlan): Promise<ProvisionedProfile>;
  /** Prove the profile on disk is exactly the plan, before `start`. Never throws for a failed check. */
  verify?(profile: ProvisionedProfile): Promise<ProvisioningVerification>;
  /** Remove the profile. Idempotent; refuses a directory it does not own. */
  dispose?(profile: ProvisionedProfile): Promise<{ removed: boolean }>;
}

export interface ProviderProcess {
  pid: number;
  /** ISO time the adapter spawned it. */
  spawnedAt: string;
  alive(): boolean;
  /**
   * Set when the process runs as another Unix user (`RunSpec.runAs`): the plane
   * user may not signal it, so the kernel stops it through this first. Resolves
   * once the stop was asked for; never throws.
   */
  stop?(): Promise<void>;
  /** The transient unit the process runs in, when `stop` is set: recorded so a restart can stop a stray one. */
  agentUnit?: string;
}

export interface RunSpec {
  taskId: TaskId;
  /** Rendered from the TaskEnvelope (fresh-start or handoff template). */
  prompt: string;
  /** Task branch / worktree path the assistant works in. */
  workdir: string;
  model?: ModelRef;
  permissionPolicy: PermissionPolicy;
  /**
   * API 2.48: this run reads untrusted work and must reach nothing else. The adapter launches with no
   * MCP servers, apps, plugins, hooks or user configuration, and read-only. One that cannot must
   * refuse to start; only an adapter declaring `harness.reviewIsolation` is handed it.
   */
  isolation?: "review";
  env: {
    redactionRules: RedactionRule[];
    maxRuntimeMs: number;
    /**
     * A4: copied from `ExecutionPolicy.timeout.approvalWaitMs`. Time awaiting approval is not
     * counted in `maxRuntimeMs`, so a provider-side bound that cannot pause (the agent lane's
     * scope `RuntimeMaxSec`) must allow `maxRuntimeMs + approvalWaitMs`. Absent = 0.
     */
    approvalWaitMs?: number;
  };
  /**
   * Execution-harness §6: the adapter installs this BEFORE any tool executes
   * (Claude: permission rules / allowed tools; Codex: sandbox + approval config;
   * fake: scripted gate). A manifest may declare `toolGating: "preventive"` only
   * if the adapter consumes this field, proven by the conformance suite.
   */
  toolPolicy?: { allow?: string[]; deny?: string[]; mode: "preventive" | "audit" };
  /** Passed to provider SDKs as an idempotency key where supported (§6, §9). */
  runControl?: {
    executionRequestId: string;
    /** The plane's own id for this session. An adapter mints its own run id, so it needs this one to be addressed by the plane later. */
    sessionId?: string;
  };
  /**
   * Transient launch-env secrets resolved by the Harness SecretBroker (§3)
   * immediately before start/resume. NEVER persisted, NEVER part of the request
   * fingerprint — the adapter injects these into the provider launch environment
   * and the Harness drops them right after.
   */
  secretEnv?: Record<string, string>;
  /**
   * M3: the verified per-run profile this launch must use, deep-frozen. Set by the plane after
   * `verify`, never part of the request fingerprint. An adapter given a profile for another
   * harness refuses to start rather than launch against it (risk 9).
   */
  profile?: VerifiedProfile;
  /**
   * P0-A2 (auto-copilot plan §C.0): launch the provider as the agent Unix user
   * through the plane's single sudoers wrapper, in a transient systemd scope
   * named after `unit` and bounded by `env.maxRuntimeMs`. Set by the Harness
   * from `ExecutionPolicy.runAs`, never by a caller. An adapter that cannot
   * launch this way refuses to start rather than run as the plane user.
   */
  runAs?: { kind: "agent"; unit: string };
  /**
   * qcq-04b (review packet 2.6.1): on the plane lane, launch the provider as
   * `systemd-run --user --scope --unit=<unit>`, so the run has one cgroup that
   * holds every process it starts. Set by the Harness at provider entry, only
   * for an adapter that declares `scopedSpawn` on a host with a user manager
   * and cgroup v2. Never set together with `runAs`, whose wrapper already
   * creates the scope.
   */
  scope?: { unit: string };
  /**
   * P1-5 follow-up: the reasoning effort to launch at, on the adapter's own harness ladder. Set by
   * the Harness at provider entry, only when the workspace opts in (`models.selection.applyEffort`)
   * and the routing decision planned one for a Claude Code assistant, or one that belongs to the model
   * it chose (`harness.modelEffort`); never part of the request
   * fingerprint. Absent ⇒ the provider's own default, exactly as before. An adapter that applies it
   * refuses a value off its ladder rather than passing it on; one that has no effort setting
   * ignores it (the Harness never hands it one).
   */
  effort?: string;
}

export type PermissionPolicy =
  | { mode: "auto-approve" }
  | { mode: "prompt-on-escalation" }
  | { mode: "read-only" };

export interface RedactionRule {
  name: string;
  pattern: string; // RegExp source, applied to event summaries/payloads and rendered files
}

export interface RunHandle {
  runId: string;
  assistantId: AssistantId;
  providerSessionRef?: ProviderSessionRef;
}

export type RunInput =
  | { kind: "message"; text: string }
  | {
      kind: "approval";
      requestId: string;
      approved: boolean;
      /** The reply to an agent's question (`AskUserQuestion`), one string per question in the order asked. */
      answers?: string[];
    };

export class NotSupportedError extends Error {
  constructor(what: string) {
    super(`Not supported by this adapter: ${what}`);
    this.name = "NotSupportedError";
  }
}
