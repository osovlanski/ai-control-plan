import type {
  AdapterContextSample,
  AgentAdapter,
  AgentSpec,
  AssistantId,
  CapabilityManifest,
  NormalizedEvent,
  ProfileRuntimeEvidence,
  ProvisionedProfile,
  ProvisioningInput,
  ProvisioningPlan,
  ProvisioningVerification,
  ProviderSessionRef,
  RunHandle,
  RunId,
  RunInput,
  RunSpec,
} from "@agent-plane/core";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { newRunId, NotSupportedError, ProvisioningError } from "@agent-plane/core";
import { requireReviewable } from "./review-isolation.js";
import { EventQueue } from "./event-queue.js";
import { claudeInitEvidence, profileSkillNames } from "./profile-evidence.js";
import { claudeProvisioningPlan, codexProvisioningPlan, disposeProfileDir, materializeProfile, mcpSecretEnv, PLUGIN_NAME, sha256, verifyProfileOnDisk } from "./provisioning.js";

type EmittedEvent = Omit<NormalizedEvent, "runId" | "ts">;

export interface FakeScript {
  /** Events emitted before the terminal run.ended (which the adapter appends). */
  events: EmittedEvent[];
  /** Insert an approval.requested after this many events and wait for the answer. */
  approvalAfter?: number;
  ok?: boolean;
  delayMs?: number;
}

const DEFAULT_SCRIPT: FakeScript = {
  ok: true,
  events: [
    { type: "message", summary: "Planning the change", phase: "planning", payload: { text: "Planning the change" } },
    { type: "tool.started", summary: "$ ls src", payload: { toolUseId: "t1", tool: "shell", command: "ls src" } },
    { type: "tool.completed", summary: "$ ls src → exit 0", payload: { toolUseId: "t1", exitCode: 0 } },
    { type: "file.changed", summary: "update src/example.ts", phase: "editing", payload: { path: "src/example.ts", kind: "update" } },
    { type: "test.result", summary: "3 passed / 0 failed", phase: "testing", payload: { passed: 3, failed: 0 } },
    { type: "usage.updated", summary: "Tokens in/out: 1200/450", payload: { inputTokens: 1200, outputTokens: 450 } },
    { type: "message", summary: "Done — change applied and tests pass", payload: { text: "Done — change applied and tests pass" } },
  ],
};

interface FakeRunState {
  queue: EventQueue<NormalizedEvent>;
  cancelled: boolean;
  pendingApproval?: { requestId: string; resolve: (approved: boolean, answers?: string[]) => void };
  /** K9 scripted context observation (from `[FAKE:CONTEXT:…]` prompt markers). */
  context?: { unavailable: boolean; tokens?: number; window?: number };
  /** Set once a scripted `[FAKE:COMPACT]` boundary has fired — later samples show relief. */
  compacted?: boolean;
  /** Env var names an MCP secret was resolved into at launch (M3 S4). Never values. */
  mcpSecretsDelivered?: string[];
  /** qcq-04b: the stream has ended. */
  ended?: boolean;
}

const FAKE_CONTEXT_WINDOW = 200_000;

/** The shape of the CLI's `AskUserQuestion` input. */
const FAKE_QUESTIONS = {
  questions: [
    {
      question: "What should \"the quota helper\" do? I found no spec for it in the code or the docs.", header: "Quota helper", multiSelect: false,
      options: [
        { label: "It was a sample goal", description: "This run came from trying the Operator with the sample text. I stop here and change nothing." },
        { label: "Shared worst-window", description: "Add one function that picks the most-used quota window, and use it in the router." },
        { label: "Headroom helper", description: "Add a new function that returns the remaining quota." },
      ],
    },
    {
      question: "Which checks should I run?", header: "Checks", multiSelect: true,
      options: [{ label: "Unit tests", description: "Fast." }, { label: "Browser tests", description: "Slower." }],
    },
  ],
};

/**
 * Parse `[FAKE:CONTEXT:0.46]`, `[FAKE:CONTEXT:unavailable]`, `[FAKE:CONTEXT:nowindow]`
 * and the K11 continuation form `[FAKE:CONTEXT:0.95>0.40]` — pressure in a fresh
 * session, then pressure in a session started from a continuation prompt. Two
 * values are what makes a bounded continuation testable end to end: without
 * them the successor inherits the predecessor's marker and can only ever be
 * immediately critical.
 */
function parseContextMarker(prompt: string): FakeRunState["context"] | undefined {
  const m = prompt.match(/\[FAKE:CONTEXT:([^\]]+)\]/);
  if (!m) return undefined;
  const [first, second] = m[1]!.trim().toLowerCase().split(">");
  const arg = (second !== undefined && isHandoff(prompt) ? second : first)!.trim();
  if (arg === "unavailable") return { unavailable: true };
  if (arg === "nowindow") return { unavailable: false, tokens: 72_000 };
  const pressure = Number(arg);
  if (!Number.isFinite(pressure) || pressure < 0) return { unavailable: true };
  return { unavailable: false, tokens: Math.round(pressure * FAKE_CONTEXT_WINDOW), window: FAKE_CONTEXT_WINDOW };
}

/**
 * `[FAKE:CLI_VERSION:<v>]`: run.started reports `version: <v>`, the way the Claude CLI reports
 * `claude_code_version` on `system/init`. Absent ⇒ no version is reported (what Codex does today),
 * so the plane's `runs.harness_cli_version` stays NULL.
 */
function parseCliVersionMarker(prompt: string): string | undefined {
  return prompt.match(/\[FAKE:CLI_VERSION:([^\]\s]+)\]/)?.[1];
}

/**
 * `[FAKE:EFFORT:<v>]`: run.started reports `effort: <v>`, the normalized field a provider adapter
 * uses for the reasoning effort the provider says it is running at (P1-5). Absent ⇒ no effort is
 * reported (what every real adapter does today), so the plane's `runs.effort_reported` stays NULL.
 */
function parseEffortMarker(prompt: string): string | undefined {
  return prompt.match(/\[FAKE:EFFORT:([^\]\s]+)\]/)?.[1];
}

/**
 * `[FAKE:LATE_SESSION]` / `[FAKE:LATE_SESSION:<ref>]`: the run's handle carries no
 * providerSessionRef when start() returns, and the ref is reported only by run.started,
 * the way the Claude CLI learns its session id from `system/init`. With `<ref>`, that is
 * the ref reported (so a drive can import usage for a session before its run exists).
 * Returns undefined when absent, `true` for the bare form.
 */
function parseLateSessionMarker(prompt: string): string | true | undefined {
  const m = prompt.match(/\[FAKE:LATE_SESSION(?::([^\]\s]+))?\]/);
  if (!m) return undefined;
  return m[1] ?? true;
}

/**
 * O6 S5: `[FAKE:MEMORY:<json>]` makes the run's last message end with the fenced
 * `agent-plane-memory` block an operator fragment asks a real agent to write, holding `<json>`
 * verbatim (so a malformed block can be scripted too). `<json>` runs from the colon to its
 * balanced closing bracket or brace, strings honoured, so it may contain `]`. Returns the JSON
 * text, or undefined when there is no marker or it never closes.
 */
export function parseMemoryMarker(prompt: string): string | undefined {
  return parseBlockMarker(prompt, "[FAKE:MEMORY:");
}

/**
 * API 2.48, only for a run launched with the review isolation: `[FAKE:REVIEW:<json>]` ends the run
 * with a `review-report` block holding `<json>` verbatim (bracket rules as in `[FAKE:MEMORY:…]`), and
 * `[FAKE:REVIEW_WRITE:<path>]` makes the reviewer break its rule and write a file in its worktree.
 * `[FAKE:WRITE:<path>]` is the implementer's half: a run that is not a review adds a line to that file.
 */
export function parseReviewMarker(prompt: string): string | undefined {
  // The last marker wins, so a later round's criteria can script another report than the quoted goal does.
  return parseBlockMarker(prompt.slice(Math.max(0, prompt.lastIndexOf("[FAKE:REVIEW:"))), "[FAKE:REVIEW:");
}

function parseBlockMarker(prompt: string, tag: string): string | undefined {
  const start = prompt.indexOf(tag);
  if (start < 0) return undefined;
  const from = start + tag.length;
  let depth = 0;
  let inString = false;
  for (let i = from; i < prompt.length; i += 1) {
    const ch = prompt[i]!;
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") {
      if (depth === 0) return prompt.slice(from, i);
      depth -= 1;
    }
  }
  return undefined;
}

/** The harness a fake assistant presents itself as (the AgentSpec harness vocabulary). */
export type FakeHarness = AgentSpec["harness"];

const FAKE_HARNESSES: readonly FakeHarness[] = ["claude-code", "codex", "cursor", "bedrock"];

/** Optional per-assistant knobs, passed straight from workspace `assistants.<id>.options`. */
export interface FakeOptions {
  /**
   * TEST-ONLY. The harness this fake assistant reports in its manifest
   * (`providerDetail.harness`), so a drive can stand fake assistants in for
   * Claude Code, Codex, Cursor or Bedrock. Default `claude-code`. Only the fake
   * provider reads it; no real adapter has this option, and an unknown value
   * throws at construction rather than being coerced.
   */
  harness?: FakeHarness;
  /**
   * TEST-ONLY (P0-A2). Declare `harness.agentUser`, so a drive can take an agent task through
   * the plane without a provider. Honest for the fake: it spawns no process and runs no
   * repository code, so nothing of the task runs as the plane user. Default off.
   */
  agentUser?: boolean;
  /**
   * Model selectors this fake assistant advertises. Default `[{ id: "fake-1" }]`
   * — unchanged for every existing caller. A demo/test that needs two distinct
   * candidate identities (K13) sets this to two ids; each becomes its own
   * `catalog-exact` entry once discovery is ingested.
   */
  models?: Array<{ id: string; displayName?: string }>;
  /**
   * TEST-ONLY. When true, start() returns a handle with no providerSessionRef and the ref
   * appears first on run.started, as with the real Claude CLI. Default false (the ref is
   * known at start). The `[FAKE:LATE_SESSION]` prompt marker does the same per run.
   */
  sessionRefAfterStart?: boolean;
  /**
   * TEST-ONLY (qcq-04b). Declare `scopedSpawn`, so the plane assigns the run a cgroup unit whose
   * state a test controls through the exit-evidence seam. The fake spawns no process, so its
   * spawn path is closed as soon as its stream ends. Default off.
   */
  scopedSpawn?: boolean;
  /**
   * TEST-ONLY (API 2.48). Declare `harness.reviewIsolation`, so this fake can be picked as a reviewer.
   * Honest for the fake: it reaches no connector, plugin or hook. Default off, and then it refuses one.
   */
  reviewIsolation?: boolean;
  /** TEST-ONLY (API 2.64). Declare `harness.modelEffort`, as the Codex SDK path does. */
  modelEffort?: boolean;
}

const DEFAULT_MODELS: FakeOptions["models"] = [{ id: "fake-1", displayName: "Fake model" }];

/**
 * Deterministic in-process adapter for tests and local development
 * (provider "fake" in workspace config). Runs no real assistant.
 */
export class FakeAdapter implements AgentAdapter {
  private runs = new Map<string, FakeRunState>();
  /** The harness this fake presents as. Test-only; see {@link FakeOptions.harness}. */
  readonly harness: FakeHarness;
  /** qcq-04b: see {@link FakeOptions.scopedSpawn}. */
  readonly scopedSpawn: boolean;

  constructor(
    readonly id: AssistantId,
    private script: FakeScript = DEFAULT_SCRIPT,
    private options: FakeOptions = {},
  ) {
    const harness = options.harness ?? "claude-code";
    if (!FAKE_HARNESSES.includes(harness)) {
      throw new Error(`Unknown fake harness ${JSON.stringify(harness)} for assistant ${id} (expected one of: ${FAKE_HARNESSES.join(", ")})`);
    }
    this.harness = harness;
    this.scopedSpawn = options.scopedSpawn === true;
  }

  /** The fake never spawns a process, so its spawn path closes with its stream. */
  spawnClosed(handle: RunHandle): boolean {
    return this.runs.get(handle.runId)?.ended === true;
  }

  async describe(): Promise<CapabilityManifest> {
    return {
      assistantId: this.id,
      provider: "fake",
      core: {
        models: this.options.models?.length ? this.options.models : DEFAULT_MODELS!,
        canResume: true,
        canMcp: false,
        supportsMidRunInput: true,
        reportsUsage: true,
        reportsLimits: true,
        execution: { shell: true, filesystem: true, web: "no" },
        auth: { state: "ok", account: "fake" },
      },
      // Honest for a synthetic double: `pump()` deterministically emits one
      // final-total `usage.updated` event, relays approvals via `send()`, and
      // gates nothing else — declaring it lets the Execution Harness's
      // token-usage telemetry (deferral-#5-adjacent, increment 3) see the same
      // numbers the legacy path reads straight off the raw event payload.
      // M3: a fake standing in for Claude Code or Codex runs that harness's real provisioning plan
      // (files, digest, verify, dispose); only the launch is fake. Cursor and Bedrock have none.
      harness: { usageAccounting: "cumulative", toolGating: "none", approvalRelay: true, processIsolation: "none", provisioning: FAKE_PROVISIONING[this.harness],
        ...(this.options.agentUser === true ? { agentUser: true } : {}),
        ...(this.options.reviewIsolation === true ? { reviewIsolation: true } : {}),
        ...(this.options.modelEffort === true ? { modelEffort: true } : {}) },
      // K9: `observeContext` returns whatever `[FAKE:CONTEXT:…]` scripted. No
      // compaction control is exposed (that is K10) — `compact: "none"`.
      context: {
        occupancy: "provider-reported",
        effectiveWindow: "provider-reported",
        compact: "none",
        autoManagement: "none",
        observesAutoCompaction: true,
      },
      providerDetail: { runtime: "fake", harness: this.harness },
      evidence: { source: "runtime-probe", observedAt: new Date().toISOString() },
    };
  }

  async prepare(input: ProvisioningInput): Promise<ProvisioningPlan> {
    if (this.harness === "claude-code") return claudeProvisioningPlan(input);
    if (this.harness === "codex") return codexProvisioningPlan(input);
    throw new ProvisioningError("unsupported_transport", `a fake ${this.harness} has no provisioning mechanism`);
  }

  async provision(plan: ProvisioningPlan): Promise<ProvisionedProfile> {
    return materializeProfile(plan, this.provisionedHarness());
  }

  async verify(profile: ProvisionedProfile): Promise<ProvisioningVerification> {
    return verifyProfileOnDisk(profile, this.provisionedHarness());
  }

  async dispose(profile: ProvisionedProfile): Promise<{ removed: boolean }> {
    return disposeProfileDir(profile);
  }

  /** The harness this fake provisions as; a plan for any other is refused like a real adapter would. */
  private provisionedHarness() {
    if (this.harness !== "claude-code" && this.harness !== "codex") throw new ProvisioningError("unsupported_transport", `a fake ${this.harness} has no provisioning mechanism`);
    return this.harness;
  }

  async start(run: RunSpec): Promise<RunHandle> {
    if (requireReviewable(run) && this.options.reviewIsolation !== true) throw new NotSupportedError("a review on this fake assistant");
    if (run.profile && run.profile.harness !== this.harness) {
      throw new ProvisioningError("harness_mismatch", `run carries a ${run.profile.harness} profile; this fake presents as ${this.harness}`);
    }
    // Like a real adapter, refuse a launch whose MCP secrets were not resolved. Only the names of
    // the delivered env vars are kept: the values go out of scope here.
    const delivered = Object.keys(mcpSecretEnv(run.profile, run.secretEnv)).sort();
    const runId = newRunId();
    const state: FakeRunState = {
      queue: new EventQueue<NormalizedEvent>(),
      cancelled: false,
      context: parseContextMarker(run.prompt),
      mcpSecretsDelivered: delivered,
    };
    this.runs.set(runId, state);
    const late = parseLateSessionMarker(run.prompt) ?? (this.options.sessionRefAfterStart ? true : undefined);
    const ref = (typeof late === "string" ? late : `fake-session-${runId}`) as ProviderSessionRef;
    const handle: RunHandle = late === undefined
      ? { runId, assistantId: this.id, providerSessionRef: ref }
      : { runId, assistantId: this.id };
    void this.pump(runId, handle, run, state, ref);
    return handle;
  }

  async resume(ref: ProviderSessionRef, run: RunSpec): Promise<RunHandle> {
    const handle = await this.start(run);
    handle.providerSessionRef = ref;
    return handle;
  }

  private async pump(runId: RunId | string, handle: RunHandle, run: RunSpec, state: FakeRunState, ref: ProviderSessionRef): Promise<void> {
    const emit = (e: EmittedEvent) =>
      state.queue.push({ runId: runId as RunId, ts: new Date().toISOString(), ...e });

    // A late-session run learns its ref only after start() has returned (a macrotask later),
    // like Claude's system/init; resume() has set it by then and keeps its own ref.
    if (!handle.providerSessionRef) {
      await new Promise((r) => setTimeout(r, 0));
      handle.providerSessionRef ??= ref;
    }
    emit({
      type: "run.started",
      summary: "Fake run started",
      payload: {
        providerSessionRef: handle.providerSessionRef,
        model: run.model?.id ?? "fake-1",
        ...(parseCliVersionMarker(run.prompt) ? { version: parseCliVersionMarker(run.prompt) } : {}),
        ...(parseEffortMarker(run.prompt) ? { effort: parseEffortMarker(run.prompt) } : {}),
        ...(run.profile && this.harness === "claude-code" ? fakeInitEvidence(run.profile, run.prompt) : {}),
      },
    });
    if (run.profile) emit(launchedWith(run.profile, state.mcpSecretsDelivered ?? []));

    // Prompt-driven scenario switches (used by dev UI walkthroughs).
    const wantsApproval = this.script.approvalAfter !== undefined || run.prompt.includes("[FAKE:APPROVAL]");
    const approvalAfter = this.script.approvalAfter ?? 2;

    // Read-only pass S1: `[FAKE:BASH:<command>]` asks for approval of one Bash call per marker,
    // shaped as Claude's `canUseTool` request, so the pre-exec hook sees a real command line.
    for (const m of run.prompt.matchAll(/\[FAKE:BASH:([^\]]+)\]/g)) {
      if (state.cancelled) return this.finish(state, emit, false, "cancelled");
      const approved = await this.requestApproval(runId as string, state, emit, { tool: "Bash", input: { command: m[1]! } });
      if (!approved) return this.finish(state, emit, false, "denied");
    }

    // `[FAKE:ASKEDIT:<path>]`: approval of one file edit per marker (`{cwd}` is the run's workdir).
    for (const m of run.prompt.matchAll(/\[FAKE:ASKEDIT:([^\]]+)\]/g)) {
      if (state.cancelled) return this.finish(state, emit, false, "cancelled");
      const file_path = m[1]!.replaceAll("{cwd}", run.workdir);
      if (!(await this.requestApproval(runId as string, state, emit, { tool: "Edit", input: { file_path } }))) return this.finish(state, emit, false, "denied");
    }

    // `[FAKE:QUESTION]`: Claude's `AskUserQuestion`, one single choice and one multiple. The run then says
    // which answers it got, or that there were none, and goes on either way, as Claude does.
    if (run.prompt.includes("[FAKE:QUESTION]")) {
      if (state.cancelled) return this.finish(state, emit, false, "cancelled");
      let got: string[] | undefined;
      await this.requestApproval(runId as string, state, emit, { tool: "AskUserQuestion", input: FAKE_QUESTIONS }, (answers) => { got = answers; });
      const text = got ? `Your answers: ${got.join(" | ")}` : "You did not answer the questions.";
      emit({ type: "message", summary: text, payload: { text } });
    }

    // `[FAKE:THINKING]`: a thinking summary first, shaped as the Claude adapter forwards one
    // (`message` with `kind: "reasoning"`), so the chat's steps fold can be driven end to end.
    if (run.prompt.includes("[FAKE:THINKING]") && !state.cancelled) {
      const text = "The ask is small. I'll look at src first, make the change, then run the tests.";
      emit({ type: "message", summary: text, payload: { text, kind: "reasoning" } });
    }
    let i = 0;
    for (const event of this.script.events) {
      if (state.cancelled) return this.finish(state, emit, false, "cancelled");
      if (wantsApproval && i === approvalAfter) {
        const approved = await this.requestApproval(runId as string, state, emit);
        if (!approved) return this.finish(state, emit, false, "denied");
      }
      if (this.script.delayMs) await sleep(this.script.delayMs);
      emit(event);
      i += 1;
    }
    // K19j: `[FAKE:MCP:<tool name>]` emits one MCP tool call per marker, so the
    // tool gate's MCP policy can be driven through a running API.
    let mcp = 0;
    for (const m of run.prompt.matchAll(/\[FAKE:MCP:([\w:.-]+)\]/g)) {
      if (state.cancelled) break;
      mcp += 1;
      emit({ type: "tool.started", summary: `MCP ${m[1]}`, payload: { toolUseId: `mcp${mcp}`, tool: m[1], input: { query: "fake" } } });
      emit({ type: "tool.completed", summary: `MCP ${m[1]} → ok`, payload: { toolUseId: `mcp${mcp}`, exitCode: 0 } });
    }
    // M6 S2: `[FAKE:SKILL:<name>]` emits a Skill tool call naming the profile skill and a Read of
    // the profile's SKILL.md, two toolUseIds, as Claude does (plan Q6). Without a profile the Read
    // path is relative and matches nothing.
    let skill = 0;
    for (const m of run.prompt.matchAll(/\[FAKE:SKILL:([A-Za-z0-9][\w.-]*)\]/g)) {
      if (state.cancelled) break;
      skill += 1;
      const skillMd = join(run.profile?.root ?? "", "plugin", "skills", m[1]!, "SKILL.md");
      emit({ type: "tool.started", summary: `Skill ${m[1]}`, payload: { toolUseId: `skill${skill}`, tool: "Skill", input: { skill: `${PLUGIN_NAME}:${m[1]}` } } });
      emit({ type: "tool.completed", summary: `Skill ${m[1]} → ok`, payload: { toolUseId: `skill${skill}`, exitCode: 0 } });
      emit({ type: "tool.started", summary: `Read ${skillMd}`, payload: { toolUseId: `skillread${skill}`, tool: "Read", input: { file_path: skillMd } } });
      emit({ type: "tool.completed", summary: `Read ${skillMd} → ok`, payload: { toolUseId: `skillread${skill}`, exitCode: 0 } });
    }
    // K19k: `[FAKE:READ:<path>]` emits one Read per marker; `{cwd}` is the run's
    // workdir, so a path inside a task's scratch directory can be scripted.
    let read = 0;
    for (const m of run.prompt.matchAll(/\[FAKE:READ:([^\]]+)\]/g)) {
      if (state.cancelled) break;
      read += 1;
      const filePath = m[1]!.replaceAll("{cwd}", run.workdir);
      emit({ type: "tool.started", summary: `Read ${filePath}`, payload: { toolUseId: `read${read}`, tool: "Read", input: { file_path: filePath } } });
      emit({ type: "tool.completed", summary: `Read ${filePath} → ok`, payload: { toolUseId: `read${read}`, exitCode: 0 } });
    }
    // O6 S5: the memory block is the run's last message, emitted before a scripted limit or
    // failure so a failed run carries one too (and must still propose nothing).
    const memory = parseMemoryMarker(run.prompt);
    if (memory !== undefined && !state.cancelled) {
      const text = `Recording what I learned.\n\n\`\`\`agent-plane-memory\n${memory}\n\`\`\``;
      emit({ type: "message", summary: "Recording what I learned.", payload: { text } });
    }
    const review = run.isolation === "review";
    for (const m of run.prompt.matchAll(review ? /\[FAKE:REVIEW_WRITE:([\w./-]+)\]/g : /\[FAKE:WRITE:([\w./-]+)\]/g)) {
      appendFileSync(join(run.workdir, m[1]!), `written by ${this.id}\n`);
    }
    const report = review ? parseReviewMarker(run.prompt) : undefined;
    if (report !== undefined && !state.cancelled) {
      emit({ type: "message", summary: "Review finished.", payload: { text: `Review finished.\n\n\`\`\`review-report\n${report}\n\`\`\`` } });
    }
    // Scripted provider auto-compaction (K9). Emitted AFTER the script events so
    // the Harness's next observation samples the post-compaction relief below.
    if (run.prompt.includes("[FAKE:COMPACT]") && !state.cancelled) {
      const pre = state.context?.tokens ?? 0;
      state.compacted = true;
      emit({
        type: "context.compaction.observed",
        summary: `Provider auto-compaction (${pre}→${Math.round(pre / 2)} tokens)`,
        payload: { trigger: "auto", preTokens: pre, postTokens: Math.round(pre / 2), requestedByPlane: false },
      });
    }
    // The limit fires only on a fresh start: a run that picked the task up via
    // handoff must be able to finish it, or a failover test never terminates.
    if (run.prompt.includes("[FAKE:LIMIT]") && !isHandoff(run.prompt)) {
      emit({
        type: "limit.hit",
        summary: "Fake quota exhausted",
        payload: { quota: [{ window: "5h", usedPercent: 100, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] },
      });
      return this.finish(state, emit, false, "limit");
    }
    if (run.prompt.includes("[FAKE:FAIL]") && !isHandoff(run.prompt)) {
      emit({ type: "error", summary: "Fake provider crashed" });
      return this.finish(state, emit, false, "error");
    }
    this.finish(state, emit, this.script.ok !== false);
  }

  private requestApproval(
    runId: string,
    state: FakeRunState,
    emit: (e: EmittedEvent) => void,
    call: { tool: string; input: Record<string, unknown> } = { tool: "shell", input: { command: "rm -rf ./dist" } },
    onAnswers?: (answers: string[] | undefined) => void,
  ): Promise<boolean> {
    const requestId = `apr_fake_${Math.random().toString(36).slice(2, 8)}`;
    emit({
      type: "approval.requested",
      summary: typeof call.input.command === "string" ? `Fake tool wants to run \`${call.input.command}\`` : `Allow ${call.tool}?`,
      payload: { requestId, tool: call.tool, input: call.input },
    });
    return new Promise((resolve) => {
      state.pendingApproval = { requestId, resolve: (approved, answers) => { onAnswers?.(answers); resolve(approved); } };
    });
  }

  private finish(state: FakeRunState, emit: (e: EmittedEvent) => void, ok: boolean, reason?: string): void {
    emit({ type: "run.ended", summary: ok ? "Run completed" : `Run ended (${reason})`, payload: { ok, reason } });
    state.queue.end();
    state.ended = true;
  }

  events(handle: RunHandle): AsyncIterable<NormalizedEvent> {
    const state = this.runs.get(handle.runId);
    if (!state) throw new NotSupportedError(`events for unknown run ${handle.runId}`);
    return state.queue;
  }

  async send(handle: RunHandle, input: RunInput): Promise<void> {
    const state = this.runs.get(handle.runId);
    if (!state) throw new NotSupportedError(`send for inactive run ${handle.runId}`);
    if (input.kind === "approval" && state.pendingApproval?.requestId === input.requestId) {
      const pending = state.pendingApproval;
      state.pendingApproval = undefined;
      pending.resolve(input.approved, input.answers);
      return;
    }
    throw new NotSupportedError(`no pending approval ${input.kind === "approval" ? input.requestId : ""}`);
  }

  async observeContext(handle: RunHandle): Promise<AdapterContextSample | null> {
    const state = this.runs.get(handle.runId);
    const cfg = state?.context;
    if (!state || !cfg || cfg.unavailable) return null;
    const tokens = cfg.tokens === undefined ? undefined : state.compacted ? Math.round(cfg.tokens / 2) : cfg.tokens;
    return {
      occupancyTokens: tokens,
      occupancySource: "provider-reported",
      effectiveWindowTokens: cfg.window,
      effectiveWindowSource: cfg.window === undefined ? "unavailable" : "provider-reported",
      advertisedMaxTokens: cfg.window,
    };
  }

  async cancel(handle: RunHandle): Promise<void> {
    const state = this.runs.get(handle.runId);
    if (state) {
      state.cancelled = true;
      if (state.pendingApproval) {
        const pending = state.pendingApproval;
        state.pendingApproval = undefined;
        pending.resolve(false);
      }
    }
  }
}

const FAKE_PROVISIONING: Record<FakeHarness, "full" | "partial" | "none"> = { "claude-code": "full", codex: "partial", cursor: "none", bedrock: "none" };

/**
 * What a provider would have seen at launch: each profile file read back from disk and checked
 * against its digest. A drive reads this to show the profile existed when the run started.
 */
function launchedWith(profile: NonNullable<RunSpec["profile"]>, mcpSecretsDelivered: string[]): EmittedEvent {
  const files = profile.files.map((f) => {
    const abs = join(profile.root, f.relPath);
    return { relPath: f.relPath, present: existsSync(abs) && sha256(readFileSync(abs, "utf8")) === f.digest };
  });
  const seen = files.filter((f) => f.present).length;
  return {
    type: "message",
    summary: `Fake launched with profile ${profile.profileDigest} (${profile.fidelity}): ${seen}/${files.length} files present`,
    payload: {
      text: `launched with profile ${profile.profileDigest}`,
      profile: { digest: profile.profileDigest, fidelity: profile.fidelity, files },
      // Names only: which MCP servers launched and which env vars received a resolved secret.
      mcp: { servers: Object.keys(profile.launch.mcpServers ?? {}).sort(), secretsDelivered: mcpSecretsDelivered },
    },
  };
}

/**
 * What Claude Code's `system/init` would report for this profile, read back from disk, judged
 * like the real adapter judges it (M3 S5). `[FAKE:INIT:<drift>]` scripts a mismatch for drives:
 * `extra-plugin`, `missing-skill`, `mcp-failed`, or `none` (no inventory reported at all).
 */
function fakeInitEvidence(profile: NonNullable<RunSpec["profile"]>, prompt: string): { profileEvidence?: ProfileRuntimeEvidence } {
  const drift = /\[FAKE:INIT:([a-z-]+)\]/.exec(prompt)?.[1];
  if (drift === "none" || profile.launch.harness !== "claude-code") return {};
  const pluginDir = profile.launch.pluginDir;
  const plugins = pluginDir && existsSync(pluginDir) ? [{ name: PLUGIN_NAME, path: pluginDir }] : [];
  if (drift === "extra-plugin") plugins.push({ name: "user-plugin", path: "/fake/user-plugin" });
  const skills = profileSkillNames(profile).filter((s) => existsSync(join(profile.root, "plugin", "skills", s.slice(PLUGIN_NAME.length + 1), "SKILL.md")));
  if (drift === "missing-skill") skills.pop();
  const mcpServers = Object.keys(profile.launch.mcpServers).map((name) => ({ name, status: drift === "mcp-failed" ? "failed" : "connected" }));
  return { profileEvidence: claudeInitEvidence(profile, { skills: ["fake-bundled-skill", ...skills], plugins, mcpServers }) };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Mirrors HANDOFF_MARKER from the control plane's handoff renderer. */
function isHandoff(prompt: string): boolean {
  return prompt.includes("You are continuing work that another assistant started.");
}
