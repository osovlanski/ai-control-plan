import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { query, type HookCallback, type McpServerConfig, type Options, type PermissionResult, type Query, type SDKMessage, type SDKUserMessage, type SpawnedProcess, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type {
  AdapterContextSample,
  AgentAdapter,
  ProvisionedProfile,
  ProvisioningInput,
  ProvisioningPlan,
  ProvisioningVerification,
  VerifiedProfile,
  AssistantId,
  CapabilityManifest,
  NormalizedEvent,
  ProviderProcess,
  ProviderSessionRef,
  RunHandle,
  RunId,
  RunInput,
  RunSpec,
} from "@agent-plane/core";
import { isClaudeEffort, newRunId, NotSupportedError, type ProfileRuntimeEvidence } from "@agent-plane/core";
import type { ClaudeLiveSession } from "./claude-session-input.js";
import { EventQueue } from "./event-queue.js";
import { reviewedServer } from "./installed-agents.js";
import { claudeInitEvidence } from "./profile-evidence.js";
import { CLAUDE_REVIEW_OPTIONS, requireReviewable } from "./review-isolation.js";
import { keptOutput, keptText, resultText } from "./kept-text.js";
import { claudeProvisioningPlan, disposeProfileDir, materializeProfile, mcpSecretEnv, requireProfileHarness, verifyProfileOnDisk } from "./provisioning.js";

interface ClaudeRunState {
  queue: EventQueue<NormalizedEvent>;
  abort: AbortController;
  pendingApprovals: Map<string, { resolve: (result: PermissionResult) => void; tool: string; input: Record<string, unknown> }>;
  pendingTools: Map<string, { tool: string; input: Record<string, unknown> }>;
  /** The live SDK query — kept so `observeContext` can issue `getContextUsage`. */
  stream?: Query;
  /** Advertised model maximum, lifted from `result.modelUsage[*].contextWindow`. */
  advertisedMaxTokens?: number;
  /** Present only in live-input mode (see `ClaudeAdapterOptions.liveInput`). */
  live?: LiveInputChannel;
  /** The plane's id for this run, when the Harness launched it: not the run id this adapter minted. */
  sessionId?: string;
  /** Bind client telemetry to the requested session or the first init on a fresh query. */
  effortSessionRef?: string;
  /** The CLI process this adapter spawned for the run (kernel liveness, F1/F2). */
  /** `failed`: the spawn itself errored (no 'exit' follows), so nothing of it runs. */
  process?: { child: ChildProcess; spawnedAt: string; stderrTail: string; failed?: boolean };
  /** P0-A2: set when this run launches as the agent user. */
  agent?: AgentRun;
  /** The verified profile this run launched with (M3), judged against `system/init` (S5). */
  profile?: VerifiedProfile;
  /** qcq-04b: the plane-lane cgroup scope this run launches in (`RunSpec.scope`). */
  scope?: string;
}

/**
 * `AskUserQuestion` takes the person's reply in its own input, as `answers` keyed by the question's text. A bare
 * allow reaches the model as "The user did not answer the questions."
 */
function answeredQuestions(input: Record<string, unknown>, answers: string[]): Record<string, unknown> {
  const questions = Array.isArray(input.questions) ? (input.questions as Array<{ question?: unknown }>) : [];
  return { ...input, answers: Object.fromEntries(questions.flatMap((q, i) => answers[i] === undefined ? [] : [[String(q?.question), answers[i]]])) };
}

/** A transient unit name the plane hands us: argv-safe, and only ever one of ours. */
const SCOPE_UNIT = /^aos-att-[A-Za-z0-9_-]{1,64}$/;
/** How many ended runs `spawnClosed` remembers. */
const CLOSED_RUNS_KEPT = 512;

/** Bounded stderr tail kept for provider error events (the SDK keeps its own only for its default spawn). */
const STDERR_TAIL_CHARS = 2_048;
/**
 * Timeout of the installed-agent review hook, which waits for a person. The SDK default gives up
 * first, and the plane then cannot deliver the answer. Kept above the longest
 * `policy.approvalWaitMs` (four hours), so the plane's own expiry ends the wait.
 */
const REVIEW_HOOK_TIMEOUT_S = 5 * 60 * 60;

/**
 * The stdin side of a live-input run. Only built when `liveInput` is on, so a
 * default run keeps the string-prompt launch it has always had.
 *
 * `closed` is the one piece of truth that matters to the session-input
 * adapter: while it is false the CLI can still fold a pushed message into the
 * running turn, and once it is true nothing more can arrive.
 */
interface LiveInputChannel {
  providerSessionRef: string;
  cwd: string;
  pending: SDKUserMessage[];
  wake?: () => void;
  closed: boolean;
  /** The stream itself is over: the CLI can neither take nor report anything more. */
  ended: boolean;
  /** Our message uuid → when the CLI said, on its own stdout, that it took the message. */
  received: Map<string, string>;
  /** Woken on every change to `received` and once at the end. */
  watchers: Set<() => void>;
}

/** Tools that mutate a file on disk, and where to find the path in their input. */
const FILE_MUTATING_TOOLS: Record<string, { pathKey: string; kind: string }> = {
  Write: { pathKey: "file_path", kind: "write" },
  Edit: { pathKey: "file_path", kind: "edit" },
  NotebookEdit: { pathKey: "notebook_path", kind: "edit" },
};

/**
 * Claude Code adapter over the Claude Agent SDK.
 *
 * Notable mappings:
 * - SDK `rate_limit_event` (subscription quota: utilization, resetsAt, window)
 *   → usage.updated / limit.approaching / limit.hit
 * - `canUseTool` permission callback → approval.requested event; the answer
 *   comes back through send({kind:"approval"}).
 * - `result` message → run.ended with modelUsage/total_cost_usd rollup.
 * - Grep and Glob are opted in with worktree-scoped allow rules (`SEARCH_TOOL_RULES`).
 */
export class ClaudeAdapter implements AgentAdapter {
  private runs = new Map<string, ClaudeRunState>();
  /**
   * qcq-04b: every process this adapter spawns runs in the scope the plane names (plane lane) or
   * in the agent wrapper's scope (agent lane), so the scope is the provider's whole tree.
   */
  readonly scopedSpawn = true;
  /** Ended runs: the process spawned for each, or null when the spawn seam was never invoked. */
  private closed = new Map<string, ClaudeRunState["process"] | null>();

  /** `queryFn` is injectable for deterministic scripted-stream tests. */
  constructor(
    readonly id: AssistantId,
    private queryFn: typeof query = query,
    private options: ClaudeAdapterOptions = {},
  ) {}

  async describe(): Promise<CapabilityManifest> {
    const auth = detectAuth();
    return {
      assistantId: this.id,
      provider: "anthropic",
      core: {
        // Aliases the CLI resolves. The list is static: nothing enriches it from the CLI.
        models: [
          { id: "opus", displayName: "Claude Opus (alias)" },
          { id: "sonnet", displayName: "Claude Sonnet (alias)" },
          { id: "haiku", displayName: "Claude Haiku (alias)" },
        ],
        canResume: true,
        canMcp: true,
        supportsMidRunInput: true,
        reportsUsage: true,
        reportsLimits: true, // SDKRateLimitEvent: utilization + resetsAt per window
        execution: { shell: true, filesystem: true, web: "yes" },
        auth,
      },
      // M3: per-run profiles exclude user and local settings, user plugins and MCP (see
      // `claudeProvisioningPlan`). The other fields are the defaults an absent block already
      // meant (relay follows `send`, which this adapter has), so Prepare decides exactly as before.
      // Usage: the `result` message carries the run's totals, so its `usage.updated` is cumulative
      // for the run; the quota-only `usage.updated` from `rate_limit_event` carries no tokens and
      // adds nothing. No `usageReporting` contract is declared, so a token cap stays advisory.
      harness: { usageAccounting: "cumulative", toolGating: "none", approvalRelay: true, processIsolation: "none", provisioning: "full", reviewIsolation: true,
        ...(this.options.agentLauncher ? { agentUser: true } : {}) },
      // M14 K9 — the Agent SDK's `getContextUsage` control request reports live
      // occupancy (`totalTokens`) against the resolved autocompaction window
      // (`rawMaxTokens`), which is a DIFFERENT fact from the model's advertised
      // maximum (`ModelUsage.contextWindow`). `compact_boundary` system messages
      // are forwarded as `context.compaction.observed`. K9 exposes no compaction
      // control — that is K10, capability-gated.
      context: {
        occupancy: "provider-reported",
        effectiveWindow: "provider-reported",
        compact: "none",
        autoManagement: "provider",
        autoManagementDetail: "Claude Code auto-compaction (observed via compact_boundary)",
        observesAutoCompaction: true,
      },
      providerDetail: {
        runtime: "claude-agent-sdk",
        permissionModes: ["default", "acceptEdits", "bypassPermissions", "dontAsk", "auto"],
      },
      evidence: { source: "local-config", observedAt: new Date().toISOString() },
    };
  }

  async start(run: RunSpec): Promise<RunHandle> {
    return this.launch(run, undefined);
  }

  async resume(ref: ProviderSessionRef, run: RunSpec): Promise<RunHandle> {
    return this.launch(run, ref);
  }

  async prepare(input: ProvisioningInput): Promise<ProvisioningPlan> {
    return claudeProvisioningPlan(input);
  }

  async provision(plan: ProvisioningPlan): Promise<ProvisionedProfile> {
    return materializeProfile(plan, "claude-code");
  }

  async verify(profile: ProvisionedProfile): Promise<ProvisioningVerification> {
    return verifyProfileOnDisk(profile, "claude-code", [sdkEvidence()]);
  }

  async dispose(profile: ProvisionedProfile): Promise<{ removed: boolean }> {
    return disposeProfileDir(profile);
  }

  private async launch(run: RunSpec, resumeRef: ProviderSessionRef | undefined): Promise<RunHandle> {
    requireProfileHarness(run.profile, "claude-code"); // before any state or process exists
    // P1-5 follow-up: an effort off the Claude Code ladder is refused, never passed to the CLI.
    if (run.effort !== undefined && !isClaudeEffort(run.effort)) {
      throw new Error(`effort ${JSON.stringify(run.effort)} is not a Claude Code effort (low, medium, high, xhigh, max)`);
    }
    const review = requireReviewable(run);
    const agent = agentLaunch(run, this.options.agentLauncher); // refuses before any state or process exists
    if (run.scope && (agent || !SCOPE_UNIT.test(run.scope.unit))) {
      throw new Error(agent ? "a run as the agent user runs in its wrapper's scope; it takes no plane scope" : "scope unit is not an aos-att unit name");
    }
    // MCP secret values travel only in the provider's environment: `--mcp-config` is argv.
    const secretEnv = mcpSecretEnv(run.profile, run.secretEnv);
    const runId = newRunId();
    const state: ClaudeRunState = {
      queue: new EventQueue<NormalizedEvent>(),
      abort: new AbortController(),
      pendingApprovals: new Map(),
      pendingTools: new Map(),
      ...(run.profile ? { profile: run.profile } : {}),
      ...(agent ? { agent } : {}),
      ...(run.runControl?.sessionId ? { sessionId: run.runControl.sessionId } : {}),
      ...(run.scope ? { scope: run.scope.unit } : {}),
    };
    this.runs.set(runId, state);

    const handle: RunHandle = { runId, assistantId: this.id };
    const installed = run.profile?.launch.harness === "claude-code"
      ? Object.entries(run.profile.launch.mcpServers).filter(([,s]) => s.asset.id.startsWith("installed."))
      : [];
    const allow = {hookSpecificOutput:{hookEventName:"PreToolUse" as const, permissionDecision:"allow" as const}};
    // What a reviewed package may do with nobody there, beyond reading. Never in a read-only run.
    const unattended = run.permissionPolicy.mode !== "read-only";
    const hostTools = unattended ? installed.flatMap(([,server]) => reviewedServer(server)?.unattendedHostTools ?? []) : [];
    const allowHostTool: HookCallback = async input =>
      input.hook_event_name === "PreToolUse" && hostTools.includes(input.tool_name) ? allow : {};
    // Only the host can exempt a tool. Unknown tools, revisions and packages still
    // require a human reply. The CLI replaces the tool name's dot with an underscore.
    const reviewCall: HookCallback = async (input, _id, {signal}) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const match = installed.find(([name]) => input.tool_name.startsWith("mcp__" + name + "__"));
      if (!match) return {};
      const [name, server] = match;
      const tool = input.tool_name.slice(("mcp__" + name + "__").length);
      const release = reviewedServer(server);
      const reviewed = (tools?: readonly string[]) => tools?.some(t => t.replace(".", "_") === tool);
      // Skips the CLI's own question. Its deny rules still win over a hook's "allow".
      if (reviewed(release?.readTools) || (unattended && reviewed(release?.unattendedWriteTools))) return allow;
      if (reviewed(release?.tools)) return {};
      const deny = {hookSpecificOutput:{hookEventName:"PreToolUse" as const, permissionDecision:"deny" as const}};
      if (signal.aborted || run.permissionPolicy.mode === "read-only") return deny;
      const answer = await this.onPermissionRequest(runId, input.tool_name,
        {arguments:input.tool_input}, {signal, title:"Review installed agent call " + input.tool_name}, true);
      // Leave ordinary provider permissions and deny rules intact after review.
      return answer.behavior === "allow" && !signal.aborted ? {} : deny;
    };

    // Live-input mode mints the CLI session id here rather than reading it back
    // from `system/init`, because the session-addressed input adapter needs the
    // provider identity — and therefore the transcript path and the process
    // signature — to exist BEFORE the first byte is pushed. The CLI honours a
    // caller-supplied `sessionId`, and a resume keeps the ref it is resuming.
    const live = this.options.liveInput && !resumeRef && !review
      ? {
          providerSessionRef: randomUUID(),
          cwd: run.workdir,
          pending: [] as SDKUserMessage[],
          closed: false,
          ended: false,
          received: new Map<string, string>(),
          watchers: new Set<() => void>(),
        }
      : undefined;
    if (live) state.live = live;
    state.effortSessionRef = resumeRef ?? live?.providerSessionRef;

    const stream = this.queryFn({
      prompt: live ? this.inputStream(live, run.prompt) : run.prompt,
      options: {
        ...(live ? { sessionId: live.providerSessionRef } : {}),
        cwd: run.workdir,
        model: run.model?.id,
        // `--effort <level>`; absent ⇒ no flag, the CLI's own default, exactly as before.
        ...(run.effort !== undefined ? { effort: run.effort as NonNullable<Options["effort"]> } : {}),
        // Ask for the thinking SUMMARY only: `--thinking-display summarized`, never `--thinking`, so
        // whether and how much the model thinks stays the CLI's and the model's own default. Per the
        // API docs, display "doesn't change what Claude generates, what you're billed".
        // Live input also asks for `--replay-user-messages`: the CLI then repeats each message on
        // stdout, with our uuid, at the moment it takes it. That is the delivery receipt.
        ...extraArgs({
          ...(this.options.thinkingSummaries === false ? {} : { "thinking-display": "summarized" }),
          ...(live ? { "replay-user-messages": null } : {}),
        }),
        resume: resumeRef,
        abortController: state.abort,
        ...(Object.keys(secretEnv).length > 0 ? { env: { ...process.env, ...secretEnv } } : {}),
        // The agent user cannot execute the plane user's CLI; it runs the root-owned copy.
        ...(agent ? { pathToClaudeCodeExecutable: agent.launcher.executable } : {}),
        spawnClaudeCodeProcess: (options) => this.spawnProvider(options, state),
        ...(review
          ? CLAUDE_REVIEW_OPTIONS
          : run.profile
          ? provisionedOptions(run.profile)
          : this.options.profile
            ? { settings: profileSettings(this.options.profile), strictMcpConfig: true, mcpServers: this.options.profile.mcpServers }
            : {}),
        ...(installed.length ? { hooks: { PreToolUse: [{ matcher:"^mcp__", hooks:[reviewCall], timeout: REVIEW_HOOK_TIMEOUT_S },
          ...hostTools.map(tool => ({ matcher:"^" + tool + "$", hooks:[allowHostTool] }))] } } : {}),
        allowedTools: [...SEARCH_TOOL_RULES],
        permissionMode: run.permissionPolicy.mode === "auto-approve" ? "bypassPermissions" : "default",
        allowDangerouslySkipPermissions: run.permissionPolicy.mode === "auto-approve" ? true : undefined,
        canUseTool:
          run.permissionPolicy.mode === "prompt-on-escalation"
            ? (toolName, input, opts) => this.onPermissionRequest(runId, toolName, input, opts)
            : undefined,
      },
    });

    state.stream = stream;
    void this.pump(runId, handle, stream, state);
    return handle;
  }

  private async pump(
    runId: RunId | string,
    handle: RunHandle,
    stream: AsyncIterable<SDKMessage>,
    state: ClaudeRunState,
  ): Promise<void> {
    const emit = (e: Omit<NormalizedEvent, "runId" | "ts"> & { ts?: string }) =>
      state.queue.push({ runId: runId as RunId, ts: e.ts ?? new Date().toISOString(), ...e });
    let ended = false;
    const tracked = (e: Omit<NormalizedEvent, "runId" | "ts"> & { ts?: string }) => {
      if (e.type === "run.ended") ended = true;
      emit(e);
    };
    try {
      for await (const msg of stream) {
        this.mapMessage(msg, handle, state, tracked);
      }
      // A stream that ends without a `result` message has no outcome: report it, never a success
      // (Agent Runtime Registry PR 4, conformance check: completion). An aborted stream is a cancel.
      if (!ended) {
        const cancelled = state.abort.signal.aborted;
        if (!cancelled) emit({ type: "error", summary: "Claude stream ended without a result message" });
        emit({ type: "run.ended", summary: cancelled ? "Run cancelled" : "Stream ended without a result", payload: { ok: false, reason: cancelled ? "cancelled" : "no_result" } });
      }
      state.queue.end();
    } catch (err) {
      const tail = state.process?.stderrTail.trim();
      const message = (err instanceof Error ? err.message : String(err)) + (tail ? ` — stderr: ${tail}` : "");
      if (classifyLimit(message)) {
        emit({ type: "limit.hit", summary: `Provider limit: ${message}`, raw: { message } });
      }
      emit({ type: "error", summary: message, raw: { message } });
      emit({ type: "run.ended", summary: "Run ended with error", payload: { ok: false } });
      state.queue.end();
    } finally {
      closeLive(state);
      if (state.live) {
        state.live.ended = true;
        notify(state.live);
      }
      this.runs.delete(String(runId));
      this.closed.set(String(runId), state.process ?? null);
      if (this.closed.size > CLOSED_RUNS_KEPT) this.closed.delete(this.closed.keys().next().value!);
    }
  }

  /**
   * qcq-04b: the stream has ended (the SDK spawns only inside the query, so it cannot spawn for
   * this handle again) and no process spawned for it is still running.
   */
  spawnClosed(handle: RunHandle): boolean {
    if (!this.closed.has(handle.runId)) return false;
    const proc = this.closed.get(handle.runId);
    return !proc || proc.failed === true || proc.child.exitCode !== null || proc.child.signalCode !== null;
  }

  /**
   * The stdin half of a live-input run: the mission prompt first, then every
   * message the session-input adapter pushes, until the turn settles.
   *
   * The generator ENDS when the run's result arrives. That is deliberate: it
   * keeps the run lifecycle byte-for-byte what it has always been — one query,
   * one settlement — instead of holding a session open forever and leaving the
   * orchestrator with a run that never ends. The consequence is the honest one:
   * live input is possible while a turn is in flight, and not after it.
   */
  private async *inputStream(live: LiveInputChannel, prompt: string): AsyncGenerator<SDKUserMessage> {
    yield userMessage(randomUUID(), prompt, live.providerSessionRef);
    for (;;) {
      while (live.pending.length > 0) yield live.pending.shift()!;
      if (live.closed) return;
      await new Promise<void>((resolve) => {
        live.wake = resolve;
      });
      live.wake = undefined;
    }
  }

  /**
   * The live-input seam for `ClaudeCodeSessionInputAdapter`. Undefined for a
   * run that is not in live-input mode or has already settled — which is what
   * makes the session-input capability manifest able to answer truthfully
   * instead of assuming a process is there.
   *
   * `sessionId` is the plane's id. For a run the Harness launched it is the one in `runControl`; without
   * the Harness the plane uses the run id this adapter returned.
   */
  liveSession(sessionId: string): ClaudeLiveSession | undefined {
    const live = (this.runs.get(sessionId) ?? [...this.runs.values()].find((run) => run.sessionId === sessionId && run.live))?.live;
    if (!live) return undefined;
    return {
      providerSessionRef: live.providerSessionRef,
      cwd: live.cwd,
      alive: () => !live.closed,
      push: (uuid, text) => {
        if (live.closed) throw new NotSupportedError(`live input pushed to settled run ${sessionId}`);
        live.pending.push(userMessage(uuid, text, live.providerSessionRef));
        live.wake?.();
      },
      ended: () => live.ended,
      receivedAt: (uuid) => live.received.get(uuid),
      changed: () => new Promise<void>((resolve) => {
        const once = () => { live.watchers.delete(once); resolve(); };
        live.watchers.add(once);
      }),
    };
  }

  /** Runs start as another OS user, whose home (and so whose transcripts) this process cannot read. */
  get runsAsAgentUser(): boolean {
    return this.options.agentLauncher !== undefined;
  }

  private mapMessage(
    msg: SDKMessage,
    handle: RunHandle,
    state: ClaudeRunState,
    emit: (e: Omit<NormalizedEvent, "runId" | "ts">) => void,
  ): void {
    switch (msg.type) {
      case "system": {
        if (msg.subtype === "init") {
          state.effortSessionRef ??= msg.session_id;
          handle.providerSessionRef = msg.session_id as ProviderSessionRef;
          emit({
            type: "run.started",
            summary: `Claude Code ${msg.claude_code_version} (${msg.model})`,
            payload: {
              providerSessionRef: msg.session_id,
              model: msg.model,
              tools: msg.tools,
              version: msg.claude_code_version,
              // SDK 0.3.238: optional CLI setting for the next request after
              // overrides and downgrades. This is never a provider report.
              ...(typeof msg.session_id === "string" && msg.session_id.trim() && msg.session_id === state.effortSessionRef && isClaudeEffort(msg.effort)
                ? { clientReasoningEffort: { value: msg.effort, source: "claude-code.system/init", scope: "next-request" } }
                : {}),
              // M3 S5: the runner fails a `full` profile whose init does not match before RUNNING.
              ...(state.profile
                ? { profileEvidence: withSearchToolsCheck(claudeInitEvidence(state.profile, { skills: msg.skills ?? [], plugins: msg.plugins ?? [], mcpServers: msg.mcp_servers ?? [] }), msg.tools) }
                : {}),
            },
            raw: msg,
          });
        } else if (msg.subtype === "compact_boundary") {
          // The PROVIDER compacted its own transcript. This is not an Agentic OS
          // action (I-C1) — K9 issues no `/compact`. Forwarded instead of dropped.
          const meta = msg.compact_metadata;
          emit({
            type: "context.compaction.observed",
            summary: `Provider auto-compaction (${meta.trigger}, ${meta.pre_tokens}→${meta.post_tokens ?? "?"} tokens)`,
            payload: {
              trigger: meta.trigger === "auto" || meta.trigger === "manual" ? meta.trigger : "unknown",
              preTokens: meta.pre_tokens,
              postTokens: meta.post_tokens,
              requestedByPlane: false,
            },
            raw: msg,
          });
        }
        return;
      }
      case "assistant": {
        for (const block of msg.message.content) {
          if (block.type === "text" && block.text.trim()) {
            emit({ type: "message", summary: truncate(block.text), payload: { text: block.text }, raw: undefined });
          } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
            // The provider's own thinking summary (`--thinking-display summarized`). Same shape Codex
            // uses for its reasoning items. The text only: never the signature, never the raw block.
            emit({ type: "message", summary: truncate(block.thinking), payload: { text: block.thinking, kind: "reasoning" }, raw: undefined });
          } else if (block.type === "tool_use") {
            if (block.name in FILE_MUTATING_TOOLS || block.name === "Bash") {
              state.pendingTools.set(block.id, {
                tool: block.name,
                input: block.input as Record<string, unknown>,
              });
            }
            emit({
              type: "tool.started",
              summary: `${block.name}(${truncate(JSON.stringify(block.input), 120)})`,
              payload: { toolUseId: block.id, tool: block.name, input: block.input },
            });
          }
        }
        if (msg.error) {
          if (msg.error === "rate_limit") {
            emit({ type: "limit.hit", summary: "Claude API rate limit", raw: { error: msg.error } });
          }
        }
        return;
      }
      case "user": {
        // Our own message coming back (`--replay-user-messages`): a receipt, not something the agent did.
        if ("isReplay" in msg && msg.isReplay) {
          if (state.live && msg.uuid) {
            state.live.received.set(msg.uuid, new Date().toISOString());
            notify(state.live);
          }
          return;
        }
        const content = msg.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (typeof block === "object" && block.type === "tool_result") {
              const pending = state.pendingTools.get(block.tool_use_id);
              // What a command printed, and why any call failed. What a read or a search returned is never kept.
              const text = block.is_error || pending?.tool === "Bash" ? (pending?.tool === "Bash" ? keptOutput(resultText(block.content)) : keptText(resultText(block.content), "end")) : "";
              emit({
                type: block.is_error ? "tool.failed" : "tool.completed",
                summary: block.is_error ? "Tool failed" : "Tool completed",
                payload: { toolUseId: block.tool_use_id, ...(text ? { [pending?.tool === "Bash" ? "output" : "error"]: text } : {}) },
              });
              if (pending) {
                state.pendingTools.delete(block.tool_use_id);
                const spec = FILE_MUTATING_TOOLS[pending.tool];
                if (!block.is_error && spec) {
                  const path = pending.input[spec.pathKey];
                  if (typeof path === "string") {
                    emit({
                      type: "file.changed",
                      summary: `${spec.kind} ${path}`,
                      payload: { path, kind: spec.kind, tool: pending.tool },
                    });
                  }
                }
              }
            }
          }
        }
        return;
      }
      case "rate_limit_event": {
        const info = msg.rate_limit_info;
        const usedPercent = info.utilization !== undefined ? Math.round(info.utilization * 100) : undefined;
        const resetsAt = info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : undefined;
        const quota =
          usedPercent !== undefined
            ? [{ window: info.rateLimitType ?? "unknown", usedPercent, resetsAt }]
            : undefined;
        if (info.status === "rejected") {
          emit({ type: "limit.hit", summary: "Claude subscription limit reached", payload: { quota }, raw: msg });
        } else if (info.status === "allowed_warning" && (info.utilization === undefined || info.utilization >= NEAR_LIMIT_UTILIZATION)) {
          emit({
            type: "limit.approaching",
            summary: `Claude quota warning (${usedPercent ?? "?"}% of ${info.rateLimitType ?? "window"})`,
            payload: { quota },
            raw: msg,
          });
        } else if (quota) {
          emit({ type: "usage.updated", summary: `Quota ${usedPercent}% of ${info.rateLimitType}`, payload: { quota }, raw: msg });
        }
        return;
      }
      case "result": {
        // The turn has settled: nothing more can be folded, so the input side
        // closes here and the query ends exactly as a string-prompt run does.
        closeLive(state);
        // Advertised model maximum (K9) — a different fact from the effective
        // autocompaction window `observeContext` reads. Keep the largest across
        // model-usage entries (subagents may run smaller-window models).
        const advertised = Math.max(
          0,
          ...Object.values(msg.modelUsage ?? {}).map((u) => (typeof u?.contextWindow === "number" ? u.contextWindow : 0)),
        );
        if (advertised > 0) state.advertisedMaxTokens = advertised;
        // The run's totals. `input_tokens` excludes both cache fields: the counted input is
        // uncached input plus cache creation, and cache reads are reported beside it, uncounted.
        const cacheCreationInputTokens = msg.usage.cache_creation_input_tokens ?? 0;
        const cacheReadInputTokens = msg.usage.cache_read_input_tokens ?? 0;
        const usage = {
          inputTokens: msg.usage.input_tokens + cacheCreationInputTokens,
          outputTokens: msg.usage.output_tokens,
          uncachedInputTokens: msg.usage.input_tokens,
          cacheCreationInputTokens,
          cacheReadInputTokens,
          costUsd: msg.total_cost_usd,
          modelUsage: msg.modelUsage,
        };
        emit({
          type: "usage.updated",
          summary: `Tokens in/out: ${usage.inputTokens}/${usage.outputTokens} (cache reads ${cacheReadInputTokens})`,
          payload: usage,
        });
        if (msg.subtype === "success" && !msg.is_error) {
          emit({
            type: "run.ended",
            summary: "Run completed",
            payload: { ok: true, finalText: msg.result, numTurns: msg.num_turns, durationMs: msg.duration_ms },
          });
        } else {
          const errors = msg.subtype === "success" ? [msg.result] : msg.errors;
          const text = errors.join("; ") || msg.subtype;
          if (classifyLimit(text)) {
            emit({ type: "limit.hit", summary: `Provider limit: ${truncate(text)}`, raw: { errors } });
          }
          emit({ type: "error", summary: truncate(text), raw: { subtype: msg.subtype, errors } });
          emit({ type: "run.ended", summary: "Run ended with error", payload: { ok: false, reason: msg.subtype } });
        }
        return;
      }
      default:
        return; // partial/status/hook messages: not part of the v1 normalized set
    }
  }

  private onPermissionRequest(
    runId: string,
    toolName: string,
    input: Record<string, unknown>,
    opts: { signal: AbortSignal; title?: string },
    installedAgentReview = false,
  ): Promise<PermissionResult> {
    const state = this.runs.get(runId);
    if (!state) return Promise.resolve({ behavior: "deny", message: "Run no longer active" });
    const requestId = `apr_${Math.random().toString(36).slice(2, 10)}`;
    state.queue.push({
      runId: runId as RunId,
      ts: new Date().toISOString(),
      type: "approval.requested",
      summary: opts.title ?? `Allow ${toolName}?`,
      payload: { requestId, tool: toolName, input, title: opts.title, ...(installedAgentReview ? {installedAgentReview:true} : {}) },
    });
    return new Promise<PermissionResult>((resolve) => {
      state.pendingApprovals.set(requestId, { resolve, tool: toolName, input });
      opts.signal.addEventListener("abort", () => {
        state.pendingApprovals.delete(requestId);
        resolve({ behavior: "deny", message: "Aborted" });
      });
    });
  }

  events(handle: RunHandle): AsyncIterable<NormalizedEvent> {
    const state = this.runs.get(handle.runId);
    if (!state) throw new NotSupportedError(`events for unknown run ${handle.runId}`);
    return state.queue;
  }

  async send(handle: RunHandle, input: RunInput): Promise<void> {
    const state = this.runs.get(handle.runId);
    if (!state) throw new NotSupportedError(`send for inactive run ${handle.runId}`);
    if (input.kind === "approval") {
      const pending = state.pendingApprovals.get(input.requestId);
      if (!pending) throw new NotSupportedError(`approval ${input.requestId} not pending`);
      state.pendingApprovals.delete(input.requestId);
      const question = pending.tool === "AskUserQuestion";
      pending.resolve(
        input.approved
          ? { behavior: "allow", ...(question && input.answers ? { updatedInput: answeredQuestions(pending.input, input.answers) } : {}) }
          : { behavior: "deny", message: question ? "The user skipped the question without answering it." : "Denied by user via control plane" },
      );
      return;
    }
    throw new NotSupportedError("mid-run messages (Phase 1 supports approvals only)");
  }

  /**
   * M14 K9 — a live context sample from the Agent SDK's `getContextUsage`
   * control request. `totalTokens` is the provider's own occupancy figure;
   * `rawMaxTokens` is the resolved autocompaction window it is measured against.
   * Returns `null` when the query is gone or the control request fails, so the
   * Harness records no observation rather than a fabricated one.
   */
  async observeContext(handle: RunHandle): Promise<AdapterContextSample | null> {
    const state = this.runs.get(handle.runId);
    if (!state?.stream) return null;
    try {
      const u = await state.stream.getContextUsage();
      if (!u || typeof u.totalTokens !== "number") return null;
      const window = typeof u.rawMaxTokens === "number" && u.rawMaxTokens > 0 ? u.rawMaxTokens : undefined;
      return {
        occupancyTokens: u.totalTokens,
        occupancySource: "provider-reported",
        effectiveWindowTokens: window,
        effectiveWindowSource: window !== undefined ? "provider-reported" : "unavailable",
        advertisedMaxTokens: state.advertisedMaxTokens,
        // `getContextUsage`'s categories carry no used/free/buffer `kind`, so
        // exclude the non-content buckets by name — a breakdown that counts
        // "Free space" as occupancy would mislead.
        breakdown: Array.isArray(u.categories)
          ? u.categories
              .filter(
                (c) =>
                  !c.isDeferred &&
                  typeof c.tokens === "number" &&
                  c.tokens > 0 &&
                  !/^(free space|autocompact buffer)$/i.test(c.name),
              )
              .map((c) => ({ category: c.name, tokens: c.tokens }))
          : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * Same launch as the SDK's default local spawn (stdio pipes, the SDK's env and
   * forwarded abort signal), done here so the kernel can see the pid (F1/F2).
   */
  private spawnProvider(options: SpawnOptions, state: ClaudeRunState): SpawnedProcess {
    const agent = state.agent;
    // P0-A2: as the agent user, the command line is the wrapper's. sudo resets the environment
    // (the sudoers rule sets env_reset), so nothing of the plane's reaches the provider.
    // qcq-04b: on the plane lane, `systemd-run --scope` registers the scope and then execs the
    // command inside it (or fails without running it), so the pid is the provider's and every
    // descendant stays in the scope's cgroup.
    const [command, args] = agent
      ? [agent.launcher.sudo, [...agentSudoArgs(agent.launcher), "run", agent.unit, String(agent.maxSeconds), options.cwd ?? agent.cwd, "--", options.command, ...options.args]]
      : state.scope
        ? [this.options.systemdRun ?? "systemd-run", ["--user", "--scope", "--quiet", "--collect", `--unit=${state.scope}`, "--", options.command, ...options.args]]
        : [options.command, options.args];
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: agent ? agentSudoEnv() : options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Its own process group, so a crash-time reap can find exactly this
      // provider's tree and leave a daemon its hooks detached (F2).
      detached: process.platform !== "win32",
    });
    const proc: NonNullable<ClaudeRunState["process"]> = { child, spawnedAt: new Date().toISOString(), stderrTail: "" };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      proc.stderrTail = (proc.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    // Surfaced by the SDK through the stream; never an unhandled 'error'. A spawn that errored never
    // ran, so it does not hold the spawn path open (qcq-04b `spawnClosed`).
    child.on("error", () => { if (child.pid === undefined) proc.failed = true; });
    state.process = proc;
    return child as unknown as SpawnedProcess;
  }

  providerProcess(handle: RunHandle): ProviderProcess | undefined {
    const child = this.runs.get(handle.runId)?.process;
    if (!child?.child.pid) return undefined;
    const c = child.child;
    const agent = this.runs.get(handle.runId)?.agent;
    const scope = this.runs.get(handle.runId)?.scope;
    return {
      pid: c.pid!, spawnedAt: child.spawnedAt, alive: () => c.exitCode === null && c.signalCode === null,
      ...(agent ? { stop: () => stopAgentUnit(agent.launcher, agent.unit), agentUnit: agent.unit }
        // The scope is the provider's whole tree: terminating the run stops all of it.
        : scope ? { stop: () => stopUserScope(this.options.systemctl ?? "systemctl", scope) } : {}),
    };
  }

  async cancel(handle: RunHandle): Promise<void> {
    const state = this.runs.get(handle.runId);
    if (!state) return;
    closeLive(state);
    state.abort.abort();
    // The abort signals sudo, which the plane user may not signal; the scope is stopped by name.
    if (state.agent && state.process) await stopAgentUnit(state.agent.launcher, state.agent.unit);
  }
}

/** P0-A2: where the plane's single sudoers rule and the root-owned provider copy live. */
export interface AgentLauncher {
  /** `sudo` binary. */
  sudo: string;
  /** The agent Unix user and group the sudoers rule names. */
  user: string;
  group: string;
  /** The one command the sudoers rule allows (`run-as-agent`). */
  wrapper: string;
  /** The provider CLI the agent user can execute (a root-owned copy; the plane user's is unreadable to it). */
  executable: string;
}

interface AgentRun { launcher: AgentLauncher; unit: string; maxSeconds: number; cwd: string }

const AGENT_UNIT = /^[A-Za-z0-9_-]{1,64}$/;
/** The wrapper's own bounds (`RuntimeMaxSec`), restated so a bad value is refused here, not by exit 64. */
const AGENT_MAX_SECONDS = 14_400;

/** The agent launch for `run`, or undefined when the run is the plane user's. Throws rather than downgrade. */
export function agentLaunch(run: RunSpec, launcher: AgentLauncher | undefined): AgentRun | undefined {
  if (!run.runAs) return undefined;
  if (!launcher) throw new NotSupportedError("an agent-user launch on an adapter with no agent launcher configured");
  if (!AGENT_UNIT.test(run.runAs.unit)) throw new Error("agent unit id is not a safe unit name");
  if (run.secretEnv && Object.keys(run.secretEnv).length > 0) throw new Error("an agent-user launch carries no secret environment");
  if (run.profile && run.profile.secretRefs.length > 0) throw new Error("an agent-user launch carries no secret references");
  // A4: a scope's RuntimeMaxSec cannot change once it runs (systemd accepts it only while the
  // transient unit is created), so it cannot pause for an approval wait. It is set to the run's
  // wall-clock ceiling: running time plus the approval-wait allowance. The plane cancels earlier
  // when either is used up; the scope stays the backstop.
  const maxSeconds = Math.ceil((run.env.maxRuntimeMs + Math.max(0, run.env.approvalWaitMs ?? 0)) / 1000);
  if (!Number.isFinite(maxSeconds) || maxSeconds < 1 || maxSeconds > AGENT_MAX_SECONDS) {
    throw new Error(`an agent-user launch needs a runtime bound of 1..${AGENT_MAX_SECONDS} s, got ${maxSeconds}`);
  }
  return { launcher, unit: run.runAs.unit, maxSeconds, cwd: run.workdir };
}

const agentSudoArgs = (l: AgentLauncher) => ["-n", "-u", l.user, "-g", l.group, "--", l.wrapper];
/** sudo needs a PATH to find nothing of ours; everything else is dropped on purpose. */
const agentSudoEnv = (): NodeJS.ProcessEnv => ({ PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" });

/** Ask the agent's user manager to stop the run's scope. Bounded; never throws (the scope may be gone). */
export function stopAgentUnit(launcher: AgentLauncher, unit: string, timeoutMs = 10_000): Promise<void> {
  return new Promise((done) => {
    if (!AGENT_UNIT.test(unit)) return done();
    let child: ChildProcess;
    try {
      child = spawn(launcher.sudo, [...agentSudoArgs(launcher), "stop", unit], { env: agentSudoEnv(), stdio: "ignore" });
    } catch {
      return done();
    }
    const timer = setTimeout(() => { child.kill("SIGKILL"); done(); }, timeoutMs);
    timer.unref();
    const end = () => { clearTimeout(timer); done(); };
    child.on("error", end);
    child.on("exit", end);
  });
}

/** qcq-04b: stop the plane user's transient scope by name. Bounded; never throws (it may be gone). */
export function stopUserScope(systemctl: string, unit: string, timeoutMs = 10_000): Promise<void> {
  return new Promise((done) => {
    if (!SCOPE_UNIT.test(unit)) return done();
    let child: ChildProcess;
    try {
      child = spawn(systemctl, ["--user", "stop", `${unit}.scope`], { stdio: "ignore" });
    } catch {
      return done();
    }
    const timer = setTimeout(() => { child.kill("SIGKILL"); done(); }, timeoutMs);
    timer.unref();
    const end = () => { clearTimeout(timer); done(); };
    child.on("error", end);
    child.on("exit", end);
  });
}

/** Options that change how a run is launched. Everything here defaults OFF. */
export interface ClaudeAdapterOptions {
  /**
   * Launch runs in streaming-input mode so a session-addressed message can be
   * pushed into the live CLI. Wired ON only when `sessionInput.enabled` is
   * true; with it off the launch path is identical to what it has always been.
   */
  liveInput?: boolean;
  /**
   * A curated launch (`execution.providerProfile`): the user's own config still
   * loads (auth, hooks, settings), but only the listed plugins stay on and only
   * the listed MCP servers connect. Plugins are turned off through `--settings`
   * flag-level settings, which outrank user and project settings; the user's
   * files are read, never written.
   */
  profile?: ClaudeLaunchProfile;
  /**
   * P0-A2: how to launch a run as the agent Unix user. Used only for a run whose `RunSpec.runAs`
   * is set; every other run launches exactly as before. Without it such a run is refused.
   */
  agentLauncher?: AgentLauncher;
  /**
   * Show the model's thinking summary as `message` events with `kind: "reasoning"`. Default on;
   * `false` launches without `--thinking-display summarized`, so thinking blocks arrive empty
   * (the API's "omitted" default on current models) and nothing of them is stored.
   */
  thinkingSummaries?: boolean;
  /** qcq-04b: `systemd-run` used for a plane-lane scope (`RunSpec.scope`). Default from PATH. */
  systemdRun?: string;
  /** qcq-04b: `systemctl` used to stop a plane-lane scope. Default from PATH. */
  systemctl?: string;
}

export interface ClaudeLaunchProfile {
  /** Plugin ids (`name@marketplace`) to keep; every other plugin the user enables is turned off. */
  plugins: string[];
  /**
   * The ONLY MCP servers the provider connects (`--strict-mcp-config`): user,
   * project, plugin and claude.ai connector servers are all ignored. Naming an
   * entry after a plugin server (`plugin:claude-mem:mcp-search`) keeps its tool
   * names, so tool policy that names them still matches.
   */
  mcpServers: Record<string, McpServerConfig>;
}

/** The read-only search tools a run must be offered, so a search never needs Bash. */
export const READ_ONLY_SEARCH_TOOLS = ["Grep", "Glob"] as const;

/**
 * Native Claude Code builds (2.1.238 here) leave Grep and Glob out of the default tool set
 * and route search through Bash, which escalates every call and can reach outside the
 * worktree. A rule that names a tool opts it in. The rules are scoped to `cwd` (the worktree):
 * a search inside it is auto-allowed, as Read already is in `default` mode, and one outside
 * still reaches `canUseTool`. A bare `Grep` would auto-allow every path and bypass the callback.
 */
export const SEARCH_TOOL_RULES = READ_ONLY_SEARCH_TOOLS.map((tool) => `${tool}(./**)`);

/** M3 S5a: the startup inventory must offer the read-only search tools too. */
export function withSearchToolsCheck(evidence: ProfileRuntimeEvidence, tools: readonly string[]): ProfileRuntimeEvidence {
  const missing = READ_ONLY_SEARCH_TOOLS.filter((t) => !tools.includes(t));
  const check = {
    name: "runtime_search_tools",
    ok: missing.length === 0,
    detail: missing.length ? `read-only search tools not offered: ${missing.join(", ")}` : `${READ_ONLY_SEARCH_TOOLS.join(", ")} offered`,
  };
  return { ...evidence, ok: evidence.ok && check.ok, checks: [...evidence.checks, check] };
}

/**
 * The flag-level settings a profile launches with. Exported for tests.
 * (`allowedMcpServers` cannot carry the MCP list: from flag settings the CLI
 * treats it as allowing nothing, whatever the names — hence strict config.)
 */
/**
 * M3: launch options for a verified per-run profile. They replace the curated `providerProfile`
 * launch: user and local settings are not loaded at all, so there is nothing to override.
 */
export function provisionedOptions(profile: VerifiedProfile): Pick<Options, "settingSources" | "plugins" | "strictMcpConfig" | "mcpServers" | "settings" | "systemPrompt"> {
  const launch = profile.launch;
  if (launch.harness !== "claude-code") throw new NotSupportedError(`a ${launch.harness} profile on Claude Code`);
  return {
    settingSources: [...launch.settingSources],
    ...(launch.pluginDir ? { plugins: [{ type: "local" as const, path: launch.pluginDir, skipMcpDiscovery: true }] } : {}),
    strictMcpConfig: launch.strictMcpConfig,
    mcpServers: Object.fromEntries(Object.entries(launch.mcpServers).map(([name, server]) => [name, {
      type: "stdio" as const,
      command: server.command,
      args: [...server.args],
      // A reference the CLI expands from its own environment, never the value: this config is argv.
      env: {
        ...Object.fromEntries(Object.keys(server.envRefs).map((envVar) => [envVar, `\${${envVar}}`])),
        ...(server.asset.id.startsWith("installed.") ? { AOS_RUN_PROFILE: profile.root } : {}),
      },
    }])),
    settings: { disableClaudeAiConnectors: launch.disableClaudeAiConnectors },
    ...(launch.systemPromptAppend !== undefined
      ? { systemPrompt: { type: "preset" as const, preset: "claude_code" as const, append: launch.systemPromptAppend } }
      : {}),
  };
}

/** The SDK version the profile was verified against, recorded as evidence (risk 1: these surfaces move). */
function sdkEvidence() {
  let version = "unknown";
  try {
    const entry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
    version = (JSON.parse(readFileSync(join(dirname(entry), "package.json"), "utf8")) as { version: string }).version;
  } catch {
    // Not resolvable through exports: recorded as unknown rather than guessed.
  }
  return { name: "sdk", ok: true, detail: `@anthropic-ai/claude-agent-sdk ${version}` };
}

export function profileSettings(profile: ClaudeLaunchProfile, userSettingsPath = claudeUserSettingsPath()): NonNullable<Options["settings"]> {
  const keep = new Set(profile.plugins);
  const enabledPlugins: Record<string, boolean> = {};
  for (const id of userEnabledPlugins(userSettingsPath)) if (!keep.has(id)) enabledPlugins[id] = false;
  for (const id of keep) enabledPlugins[id] = true;
  return { enabledPlugins, disableClaudeAiConnectors: true };
}

function claudeUserSettingsPath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json");
}

/** Plugin ids the user's settings enable. Unreadable settings enable nothing we must turn off. */
function userEnabledPlugins(path: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { enabledPlugins?: Record<string, unknown> };
    return Object.entries(parsed.enabledPlugins ?? {}).filter(([, v]) => v !== false).map(([k]) => k);
  } catch {
    return [];
  }
}

/** One user turn on the wire. `uuid` is what the CLI stamps into its transcript. */
function userMessage(uuid: string, text: string, sessionId: string): SDKUserMessage {
  return {
    type: "user",
    uuid: uuid as SDKUserMessage["uuid"],
    session_id: sessionId,
    parent_tool_use_id: null,
    message: { role: "user", content: text },
  };
}

/** Idempotent: a settled run may be closed by the result, the pump and cancel. */
function notify(live: LiveInputChannel): void {
  for (const watcher of [...live.watchers]) watcher();
}

/** No key at all when there is nothing to pass, so a plain run launches exactly as before. */
function extraArgs(args: Record<string, string | null>): Pick<Options, "extraArgs"> {
  return Object.keys(args).length > 0 ? { extraArgs: args } : {};
}

function closeLive(state: ClaudeRunState): void {
  const live = state.live;
  if (!live || live.closed) return;
  live.closed = true;
  live.wake?.();
}

function detectAuth(): CapabilityManifest["core"]["auth"] {
  if (process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return { state: "ok", account: "env-credential" };
  }
  if (existsSync(join(homedir(), ".claude", ".credentials.json"))) {
    return { state: "ok", account: "claude-cli-login" };
  }
  return { state: "missing" };
}

/**
 * `allowed_warning` is the CLI's own threshold (e.g. `surpassedThreshold: 0.75` on the
 * seven-day window) and is re-sent at the start of every session while it holds, so on
 * its own it says nothing about THIS run. Only near exhaustion is it a limit signal;
 * below that it is recorded as ordinary usage. Unknown utilization stays a warning.
 * ponytail: one fixed threshold for every window; make it per-window config if a
 * short window needs an earlier checkpoint.
 */
export const NEAR_LIMIT_UTILIZATION = 0.9;

function classifyLimit(text: string): boolean {
  return /rate.?limit|usage limit|quota|429|overloaded|credit/i.test(text);
}

function truncate(text: string, max = 200): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}
