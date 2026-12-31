import { randomUUID } from "node:crypto";
import { agentLaunch, stopAgentUnit, type AgentLauncher } from "./claude.js";
import { profileEvidence, profileSettingsFor, PROFILE_EXECUTABLE } from "./codex-profile-runtime.js";
import type { RunInput } from "@agent-plane/core";
import { codexTerminalError } from "./codex-terminal-error.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ModelReasoningEffort } from "@openai/codex-sdk";
import { newRunId, NotSupportedError, type AssistantId, type NormalizedEvent, type ProviderSessionRef, type RunHandle, type RunSpec } from "@agent-plane/core";
import { CodexAppServerProtocol, type RpcFrame } from "./codex-app-server-protocol.js";
import { CodexSessionInputAdapter, type CodexInputConnection } from "./codex-session-input.js";
import { codexSdkBinary } from "./codex-sdk-binary.js";
import { codexPermissions } from "./codex-permissions.js";
import { readCodexThreadHistory } from "./codex-app-server-history.js";
import { codexRateLimitEvent } from "./codex-rate-limits.js";
export { codexSdkBinary } from "./codex-sdk-binary.js";
import { EventQueue } from "./event-queue.js";
import { keptOutput, keptText } from "./kept-text.js";

// The 0.154.0 app-server schema allows arbitrary strings. Only retain known SDK
// values here. This is a telemetry allowlist, independent of the routing ladder.
const CLIENT_EFFORTS = new Set<string>([
  "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
] satisfies ModelReasoningEffort[]);

/**
 * Codex's sandbox mounts a worktree's Git files read-only and its private home has no Git author, so each
 * commit it tries is an approval, and the first one fails. The plane commits what a run leaves behind anyway.
 */
export const LEAVE_UNCOMMITTED = "Note from the control plane that runs you: leave your changes uncommitted in this folder. " +
  "The control plane commits them when you finish. Do not run git add or git commit unless the request above asks for a commit.";

/**
 * What a profiled run used. Its thread is always new and serves this run alone, so the thread's total is
 * the run's; `last` is only the latest model request. Same rule as the SDK path (`runUsage` in codex.ts):
 * Codex's input includes cached reads, which are reported beside it and not counted.
 */
function freshThreadUsage(total: Record<string, unknown>): Record<string, unknown> | undefined {
  const { inputTokens: input, outputTokens, cachedInputTokens: cached = 0 } = total;
  if (typeof input !== "number" || typeof outputTokens !== "number" || typeof cached !== "number") return undefined;
  return {
    scope: "run", inputTokens: Math.max(0, input - cached), outputTokens, cachedInputTokens: cached,
    cacheWriteInputTokens: total.cacheWriteInputTokens, reasoningOutputTokens: total.reasoningOutputTokens,
    threadTotal: { inputTokens: input, cachedInputTokens: cached, outputTokens },
  };
}

const MAX_WAITING_APPROVALS = 4;

interface Approval {
  id: number | string;
  requestId: string;
  event: Omit<NormalizedEvent, "runId" | "ts">;
}

interface State {
  handle: RunHandle;
  queue: EventQueue<NormalizedEvent>;
  child?: ChildProcessWithoutNullStreams;
  rpc?: CodexAppServerProtocol;
  input?: CodexInputConnection;
  ended: boolean;
  cancelling?: boolean;
  usage?: Record<string, unknown>;
  /** A `limit.hit` was already emitted for this run (from `account/rateLimits/updated`). */
  limitHit?: boolean;
  agent?: ReturnType<typeof agentLaunch>;
  settings?: ReturnType<typeof profileSettingsFor>;
  /** Only the head has been shown and can receive an answer. */
  approvals: Approval[];
  seen?: Set<string | number>;
  runningMs: number;
  waitMs: number;
  since: number;
  timer?: ReturnType<typeof setTimeout>;
}

function appServerPermissions(run: RunSpec): { sandbox: string; approvalPolicy: string } {
  const { sandboxMode, approvalPolicy } = codexPermissions(run.permissionPolicy);
  return { sandbox: sandboxMode, approvalPolicy };
}

/** Explicitly opted-in execution owner. One app-server child per run. */
export class CodexAppServerRuntime {
  private readonly runs = new Map<string, State>();
  readonly sessionInput: CodexSessionInputAdapter;

  constructor(private readonly id: AssistantId, private readonly binary?: string, private readonly profiled?: { launcher?: AgentLauncher }) {
    this.sessionInput = new CodexSessionInputAdapter(id, (ref) => {
      for (const state of this.runs.values()) if (!state.ended && !state.cancelling && state.input?.threadId === ref) return state.input;
      return undefined;
    }, threadId => readCodexThreadHistory(threadId, this.binary));
  }

  async start(run: RunSpec, ref?: ProviderSessionRef): Promise<RunHandle> {
    const state: State = { handle: { runId: newRunId(), assistantId: this.id }, queue: new EventQueue(), ended: false, approvals: [],
      runningMs: run.env.maxRuntimeMs, waitMs: run.env.approvalWaitMs ?? 0, since: Date.now() };
    if (this.profiled) {
      state.agent = agentLaunch(run, this.profiled.launcher);
      state.settings = profileSettingsFor(run);
    } else if (run.runAs) throw new NotSupportedError("agent lane without launcher");
    this.runs.set(state.handle.runId, state);
    void this.launch(state, run, ref).catch(() => this.finish(state, false, "Codex app-server execution failed"));
    return state.handle;
  }

  private async launch(state: State, run: RunSpec, ref?: ProviderSessionRef): Promise<void> {
    const agent = state.agent;
    const l = agent?.launcher;
    const binary = l?.sudo ?? (state.settings ? PROFILE_EXECUTABLE : this.binary ?? codexSdkBinary());
    const args = agent && l ? ["-n", "-u", l.user, "-g", l.group, "--", l.wrapper, "run", agent.unit,
      String(agent.maxSeconds), agent.cwd, "--", PROFILE_EXECUTABLE] : state.settings ? [] : ["app-server", "--listen", "stdio://"];
    const child = spawn(binary, args, {
      cwd: run.workdir, env: state.settings ? { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" }
        : { ...process.env, ...run.secretEnv }, stdio: ["pipe", "pipe", "pipe"],
    });
    state.child = child;
    child.stderr.resume(); // Diagnostics can contain credentials or transcript text.
    const rpc = new CodexAppServerProtocol(child.stdin, child.stdout, (frame) => this.notification(state, frame), 10_000,
      () => this.finish(state, false, "Codex app-server disconnected"),
      state.settings ? frame => this.approval(state, frame) : undefined);
    state.rpc = rpc;
    child.on("error", () => rpc.disconnect());
    child.on("exit", () => rpc.disconnect());
    if (state.settings) child.stdin.write(state.settings.prelude);
    this.arm(state);
    await rpc.initialize();
    const method = ref ? "thread/resume" : "thread/start";
    const response = await rpc.request(method, {
      ...(ref ? { threadId: ref } : {}), cwd: run.workdir,
      model: run.model?.id === "default" ? undefined : run.model?.id,
      ...(state.settings?.params ?? appServerPermissions(run)),
    });
    const thread = object(response.result?.thread);
    if (response.error) return this.finish(state, false, "Codex thread start failed", JSON.stringify(response.error));
    if (typeof thread.id !== "string" || (ref && thread.id !== ref)) throw new Error("thread identity unavailable");
    if (state.ended) return;
    const evidence = state.settings ? await profileEvidence(rpc, state.settings, response, thread.id, run.workdir) : undefined;
    if (state.ended || state.cancelling) return;
    state.handle.providerSessionRef = thread.id as ProviderSessionRef;
    // Only the correlated RPC result for this thread. Never promote client
    // configuration to payload.effort (the provider report consumed by K13).
    const value = response.result?.reasoningEffort;
    this.emit(state, {
      type: "run.started",
      summary: "Codex app-server thread started",
      payload: {
        providerSessionRef: thread.id,
        ...(evidence ? { profileEvidence: evidence } : {}),
        ...(thread.id.trim() && typeof value === "string" && CLIENT_EFFORTS.has(value)
          ? { clientReasoningEffort: { value, source: `codex-app-server.${method}`, scope: "thread" } }
          : {}),
      },
    });
    const turnResponse = await rpc.request("turn/start", { threadId: thread.id, input: [
      { type: "text", text: run.prompt },
      ...(state.settings?.params.sandbox === "workspace-write" ? [{ type: "text", text: LEAVE_UNCOMMITTED }] : []),
    ] });
    const turn = object(turnResponse.result?.turn);
    if (turnResponse.error) return this.finish(state, false, "Codex turn start failed", JSON.stringify(turnResponse.error));
    if (typeof turn.id !== "string") throw new Error("turn identity unavailable");
    if (!state.ended && !state.cancelling) state.input = { threadId: thread.id, turnId: turn.id, rpc };
  }

  private arm(state: State) {
    clearTimeout(state.timer);
    state.since = Date.now();
    const budget = state.approvals.length && state.waitMs > 0 ? state.waitMs : state.runningMs;
    state.timer = setTimeout(() => { void this.cancel(state.handle); }, Math.max(1, budget));
  }

  private approval(state: State, frame: RpcFrame): boolean {
    const p = frame.params;
    const command = frame.method === "item/commandExecution/requestApproval";
    if (!command && frame.method !== "item/fileChange/requestApproval") return false;
    const id = frame.id;
    if (state.ended || state.cancelling || !state.input || state.approvals.length > MAX_WAITING_APPROVALS ||
        state.settings?.params.approvalPolicy !== "on-request" || !p || p.threadId !== state.input.threadId ||
        p.turnId !== state.input.turnId || typeof p.itemId !== "string" || p.grantRoot || p.additionalPermissions ||
        (command && ((p.kind !== undefined && p.kind !== "command") || typeof p.command !== "string" || !p.command.trim())) ||
        (typeof id !== "number" && typeof id !== "string") || state.seen?.has(id)) return false;
    (state.seen ??= new Set()).add(id);
    const requestId = "apr_" + randomUUID();
    const tool = command ? "shell" : "fileChange";
    const approval: Approval = { id, requestId, event: {
      type: "approval.requested", summary: "Review Codex " + tool,
      payload: { requestId, tool, input: { itemId: p.itemId, command: p.command, cwd: p.cwd, reason: p.reason } },
    } };
    if (!state.approvals.length && state.waitMs > 0) state.runningMs -= Math.max(0, Date.now() - state.since);
    if (state.runningMs <= 0) return false;
    if (state.approvals.push(approval) > 1) return true;
    if (state.waitMs > 0) this.arm(state);
    this.emit(state, approval.event);
    return true;
  }

  async send(handle: RunHandle, input: RunInput): Promise<void> {
    const state = this.runs.get(handle.runId);
    const current = state?.approvals[0];
    if (!state || !current || state.ended || state.cancelling || !state.rpc || input.kind !== "approval" ||
        input.requestId !== current.requestId) throw new NotSupportedError("approval not pending");

    // One continuous wait, even if the timer callback has not had a chance to run yet.
    const elapsed = Math.max(0, Date.now() - state.since);
    if (elapsed >= (state.waitMs || state.runningMs)) return this.finish(state, false, "Approval expired");
    state.approvals.shift();
    const next = state.approvals[0];
    if (!next && state.waitMs > 0) {
      state.waitMs -= elapsed;
      this.arm(state);
    }
    state.rpc.decision(current.id, input.approved === true);
    if (next && !state.ended && !state.cancelling) this.emit(state, next.event);
  }

  private declineApprovals(state: State): void {
    const pending = state.approvals.splice(0);
    for (const { id } of pending) {
      if (!state.rpc?.connected) break;
      state.rpc.decision(id, false);
    }
  }

  private notification(state: State, frame: RpcFrame): void {
    const p = frame.params;
    // Account-scoped, so it carries no threadId: one app-server child per run means every
    // update on this child is this run's account. Ignored until the thread is started, so
    // `run.started` stays the first event.
    if (frame.method === "account/rateLimits/updated") {
      if (state.ended || !state.handle.providerSessionRef) return;
      const event = codexRateLimitEvent(p);
      if (!event || (event.type === "limit.hit" && state.limitHit)) return;
      if (event.type === "limit.hit") state.limitHit = true;
      this.emit(state, event);
      return;
    }
    if (state.ended || !p || !state.handle.providerSessionRef || p.threadId !== state.handle.providerSessionRef) return;
    const item = object(p.item);
    const turn = object(p.turn);
    if (state.input && typeof p.turnId === "string" && p.turnId !== state.input.turnId) return;
    switch (frame.method) {
      case "turn/started":
        if (!state.cancelling && typeof turn.id === "string" && state.rpc) state.input = { threadId: p.threadId as string, turnId: turn.id, rpc: state.rpc };
        break;
      case "item/started":
        if (item.type === "commandExecution") this.emit(state, { type: "tool.started", summary: `$ ${short(item.command)}`, payload: { toolUseId: item.id, tool: "shell", command: item.command } });
        break;
      case "item/completed":
        this.item(state, item);
        break;
      case "thread/tokenUsage/updated": {
        if (state.settings) {
          // Cancellation and hard limits can stop the harness before it reads the terminal events.
          const usage = freshThreadUsage(object(object(p.tokenUsage).total));
          if (usage) this.emit(state, { type: "usage.updated", summary: "Codex turn token usage", payload: usage });
          break;
        }
        const usage = object(object(p.tokenUsage).last);
        if (typeof usage.inputTokens === "number" && typeof usage.outputTokens === "number") {
          state.usage = {
            inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
            cachedInputTokens: usage.cachedInputTokens, reasoningOutputTokens: usage.reasoningOutputTokens,
          };
        }
        break;
      }
      case "turn/completed":
        // cancel() revoked the active turn before awaiting the interrupt acknowledgment.
        if (state.cancelling) return this.finish(state, false, "Run cancelled");
        if (state.input && turn.id !== state.input.turnId) return;
        if (!state.limitHit && /rate.?limit|usage limit|quota|429/i.test(String(object(turn.error).message ?? ""))) {
          this.emit(state, { type: "limit.hit", summary: "Codex provider limit" });
        }
        this.finish(state, turn.status === "completed", turn.status === "completed" ? "Run completed" : "Codex turn failed or interrupted", JSON.stringify(turn.error));
        break;
      // User input items and model output NEVER produce session-input receipts.
    }
  }

  private item(state: State, item: Record<string, unknown>): void {
    switch (item.type) {
      case "agentMessage":
        if (typeof item.text === "string") this.emit(state, { type: "message", summary: short(item.text), payload: { text: item.text } });
        break;
      case "reasoning": {
        const text = [...(Array.isArray(item.summary) ? item.summary : []), ...(Array.isArray(item.content) ? item.content : [])].filter(x => typeof x === "string").join("\n");
        if (text) this.emit(state, { type: "message", summary: short(text), payload: { text, kind: "reasoning" } });
        break;
      }
      case "commandExecution":
        this.emit(state, { type: item.status === "completed" ? "tool.completed" : "tool.failed", summary: `$ ${short(item.command, 100)} → exit ${item.exitCode ?? "?"}`, payload: {
          toolUseId: item.id, tool: "shell", command: item.command, exitCode: item.exitCode, output: typeof item.aggregatedOutput === "string" ? keptOutput(item.aggregatedOutput) : "",
        } });
        break;
      case "fileChange":
        for (const value of Array.isArray(item.changes) ? item.changes : []) {
          const change = object(value);
          this.emit(state, { type: "file.changed", summary: short(change.path), payload: { path: change.path, kind: object(change.kind).type, ok: item.status === "completed",
            ...(typeof change.diff === "string" && change.diff ? { diff: keptText(change.diff, "start") } : {}) } });
        }
        break;
      case "mcpToolCall":
        this.emit(state, { type: item.status === "completed" ? "tool.completed" : "tool.failed", summary: `MCP ${short(item.server)}.${short(item.tool)}`, payload: { toolUseId: item.id, tool: `mcp:${short(item.server)}.${short(item.tool)}` } });
        break;
    }
  }

  private emit(state: State, event: Omit<NormalizedEvent, "runId" | "ts">): void {
    state.queue.push({ runId: state.handle.runId as NormalizedEvent["runId"], ts: new Date().toISOString(), ...event });
  }

  private finish(state: State, ok: boolean, summary: string, terminalError?: string): void {
    if (state.ended) return;
    state.ended = true;
    this.declineApprovals(state);
    state.input = undefined;
    clearTimeout(state.timer);
    // Only the resumable input transport defers its last request until the end.
    if (state.usage) this.emit(state, { type: "usage.updated", summary: "Codex turn token usage", payload: state.usage });
    if (!ok) {
      const error = terminalError ? codexTerminalError(terminalError) : undefined;
      this.emit(state, error?.payload ? { ...error, summary: "Codex account rejected the requested model" } : { type: "error", summary });
    }
    this.emit(state, { type: "run.ended", summary, payload: { ok } });
    state.queue.end();
    state.rpc?.disconnect();
    if (state.agent && state.child) void stopAgentUnit(state.agent.launcher, state.agent.unit);
    state.child?.kill();
    // Bound child cleanup even if a broken runtime ignores SIGTERM.
    const child = state.child;
    if (child) { const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2_000); timer.unref(); }
  }

  async *events(handle: RunHandle): AsyncIterable<NormalizedEvent> {
    const state = this.runs.get(handle.runId);
    if (!state) throw new NotSupportedError("events for unknown Codex app-server run");
    try { yield* state.queue; } finally { this.finish(state, false, "Event consumer closed"); this.runs.delete(handle.runId); }
  }

  async cancel(handle: RunHandle): Promise<void> {
    const state = this.runs.get(handle.runId);
    if (!state || state.ended) return;
    state.cancelling = true;
    clearTimeout(state.timer);
    this.declineApprovals(state);
    const input = state.input;
    // Revoke send reachability before awaiting cancellation.
    state.input = undefined;
    try {
      if (input?.rpc.connected) await input.rpc.request("turn/interrupt", { threadId: input.threadId, turnId: input.turnId });
    } catch { /* Killing our execution owner is the bounded cancellation fallback. */ }
    finally { this.finish(state, false, "Run cancelled"); }
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function short(value: unknown, max = 200): string { return typeof value === "string" ? value.slice(0, max) : ""; }
