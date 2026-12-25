import type { PauseKind, QuotaBlocker, WaitCondition } from "./scheduler.js";
import type { TaskStage } from "./task-stage.js";
import type { TaskState } from "./state-machine.js";

/**
 * Task status v1 (docs/contracts/task-status-v1.md, API 2.45): one plane-computed sentence per task
 * that says what it is doing now or what it waits on, so the Web, the CLI and Cockpit stop guessing
 * from `state` and generic stage words. Pure: no clock, I/O, environment or locale (held to the
 * Composer's purity lint rule). The api gathers the facts; this module only words them.
 *
 * A status never moves a stage and never drives a transition. It refines the stage's answer with
 * the newest durable facts the plane already holds: the pending approval's tool, the wait's kind and
 * time, the quota blocker's assistant and reset, and the run's newest tool event.
 *
 * Times stay in the data (`until`, `since`, ISO-8601 as stored). `text` never embeds a clock time,
 * so it is the same in every time zone; a client that wants "retrying at 14:05" formats `until`
 * itself in the viewer's zone.
 */
export const TASK_STATUS_VERBS = [
  "done",
  "cancelled",
  "failed",
  "waiting-approval",
  "waiting-input",
  "limit",
  "verifying",
  "settling",
  "running",
  "working",
  "starting",
  "scheduled",
  "waiting-dependency",
  "queued",
  "routing",
  "handing-off",
] as const;
export type TaskStatusVerb = (typeof TASK_STATUS_VERBS)[number];

export interface TaskStatus {
  /** One short sentence, no clock time, no command text. */
  text: string;
  verb: TaskStatusVerb;
  /** What the verb acts on, when the plane knows it: "tests", "files", a tool name, "2 missions". */
  object?: string;
  /** ISO time the wait is expected to end (quota reset, scheduled wake). */
  until?: string;
  /** The tool involved, as the provider named it. */
  tool?: string;
  /** ISO time the current activity started (an open tool call, a pending approval, a failure). */
  since?: string;
}

/** The newest tool-ish event of the task's latest run, as the api read it. */
export type TaskStatusActivity =
  | { kind: "tool-open"; tool?: string; command?: string; startedAt: string }
  | { kind: "tool-done"; tool?: string; at: string }
  | { kind: "tool-failed"; tool?: string; exitCode?: number; at: string }
  | { kind: "error"; errorKind?: string; at: string };

/** The only facts a status is worded from. */
export interface TaskStatusFacts {
  taskState: TaskState;
  stage: TaskStage;
  /** `tasks.pause_kind`, meaningful while the task is `WAITING_INPUT`. */
  pauseKind?: PauseKind | null;
  /** The task's latest wait condition (any state); only an `active` one is used. */
  wait?: Pick<WaitCondition, "state" | "kind" | "notBefore" | "dependsOn"> & { blockers?: Array<Pick<QuotaBlocker, "kind" | "assistantId" | "retryAt">> };
  /** The newest pending approval request of the task's latest run: its tool and when it was asked. */
  approval?: { tool?: string; requestedAt?: string };
  /** The newest tool / error event of the task's latest run. */
  activity?: TaskStatusActivity;
  /** Missions ahead of this one in its pool queue, when it waits on a resource and the plane knows. */
  queueAhead?: number;
  /** Display name per assistant id (see `assistantLabel`); unknown ids show as themselves. */
  assistantLabels?: Readonly<Record<string, string>>;
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  anthropic: "Claude",
  openai: "Codex",
  cursor: "Cursor",
  bedrock: "Bedrock",
  openrouter: "OpenRouter",
};

/** A short brand name for an assistant, from its registry provider; falls back to the id. */
export function assistantLabel(provider: string | null | undefined, assistantId: string): string {
  return (provider && PROVIDER_LABELS[provider]) || assistantId;
}

/** What a `WAITING_INPUT` pause asks of the owner, in words. Exhaustive over `PauseKind`. */
const PAUSE_TEXT: Readonly<Record<PauseKind, string>> = {
  limit: "Paused at a usage limit, waiting for you",
  provider_unavailable: "Agent unavailable, waiting for you",
  no_candidate: "No agent can take this, waiting for you",
  harness_error: "Stopped on an error, waiting for you",
  approval_pending: "Waiting for your approval",
  verification_failed: "Checks failed, waiting for you",
  comparison_pending: "Waiting for you to pick a result",
  handoff_requested: "Handoff requested, waiting for you",
  intervention_required: "Waiting for your help",
  dependency_failed: "A mission it depends on failed, waiting for you",
  dependency_unchanged: "The part before it changed no files, waiting for you",
  continuation_evidence_missing: "Could not continue in a fresh session, waiting for you",
  continuation_limit_reached: "Reached the continuation limit, waiting for you",
  continuation_no_progress: "Stopped making progress, waiting for you",
  successor_immediately_critical: "Could not continue in a fresh session, waiting for you",
  budget_exhausted: "Out of budget, waiting for you",
  window_replan: "Its run window closed, waiting for you",
  unknown: "Waiting for you",
};

const READ_TOOLS = new Set(["read", "grep", "glob", "ls", "list", "view", "notebookread", "search"]);
const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit", "apply_patch", "applypatch", "str_replace_editor"]);
const WEB_TOOLS = new Set(["webfetch", "websearch", "web_search", "fetch"]);
const AGENT_TOOLS = new Set(["task", "agent"]);
const SHELL_TOOLS = new Set(["bash", "shell", "exec", "exec_command", "local_shell", "command", "terminal"]);
const TEST_COMMAND = /\b(vitest|jest|pytest|mocha|rspec|phpunit|ctest)\b|\b(go|cargo|dotnet|mvn|gradle|deno|bun|make)\s+test\b|\b(npm|pnpm|yarn)\b[^;&|\n]*?\s(run\s+)?test(:\S+)?(\s|$)|\bnode\s+--test\b/;
const CHECK_COMMAND = /\b(tsc|eslint|ruff|mypy|clippy)\b|\b(npm|pnpm|yarn)\b[^;&|\n]*?\s(run\s+)?(typecheck|lint|build)(\s|$)|\bcargo\s+(check|build)\b/;

/** What an open tool call is doing, worded without its command text. */
function describeRun(tool: string | undefined, command: string | undefined): { text: string; object?: string } {
  const name = (tool ?? "").toLowerCase();
  const cmd = command ?? "";
  if (cmd && TEST_COMMAND.test(cmd)) return { text: "Running tests", object: "tests" };
  if (cmd && CHECK_COMMAND.test(cmd)) return { text: "Running checks", object: "checks" };
  if (READ_TOOLS.has(name)) return { text: "Reading files", object: "files" };
  if (EDIT_TOOLS.has(name)) return { text: "Editing files", object: "files" };
  if (WEB_TOOLS.has(name)) return { text: "Searching the web", object: "web" };
  if (AGENT_TOOLS.has(name)) return { text: "Running a subagent", object: "subagent" };
  if (tool && !SHELL_TOOLS.has(name)) return { text: `Running ${tool}`, object: tool };
  if (tool) return { text: `Running a ${tool} command`, object: tool };
  return { text: "Running a tool" };
}

function failureStatus(activity: Extract<TaskStatusActivity, { kind: "tool-failed" | "error" }>): TaskStatus {
  if (activity.kind === "error") {
    return { text: activity.errorKind ? `Error: ${activity.errorKind}` : "Stopped on an error", verb: "failed", since: activity.at };
  }
  const detail = activity.exitCode !== undefined ? `exit ${activity.exitCode}` : "error";
  return {
    text: `${activity.tool ?? "A tool"} failed: ${detail}`,
    verb: "failed",
    ...(activity.tool ? { tool: activity.tool, object: activity.tool } : {}),
    since: activity.at,
  };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The earliest reset among the wait's blockers, else the wait's own time. */
function limitStatus(facts: TaskStatusFacts): TaskStatus | undefined {
  const wait = facts.wait?.state === "active" ? facts.wait : undefined;
  const blockers = wait?.blockers ?? [];
  if (!wait || (wait.kind !== "quota" && blockers.length === 0)) return undefined;
  const first = [...blockers].sort((a, b) => (a.retryAt < b.retryAt ? -1 : a.retryAt > b.retryAt ? 1 : 0))[0];
  const who = first ? facts.assistantLabels?.[first.assistantId] ?? first.assistantId : undefined;
  const until = first?.retryAt ?? wait.notBefore;
  if (first?.kind === "intervention-required") {
    return { text: `${who} at its limit, needs you to continue`, verb: "limit", ...(who ? { object: who } : {}), until };
  }
  return { text: `${who ?? "Agent"} at its limit, retrying after the reset`, verb: "limit", ...(who ? { object: who } : {}), until };
}

/** The queued stage, worded from the active wait. */
function waitStatus(facts: TaskStatusFacts): TaskStatus | undefined {
  const wait = facts.wait?.state === "active" ? facts.wait : undefined;
  if (!wait) return undefined;
  switch (wait.kind) {
    case "quota":
      return limitStatus(facts);
    case "time":
      return { text: "Scheduled", verb: "scheduled", until: wait.notBefore };
    case "dependency": {
      const n = wait.dependsOn?.length ?? 0;
      return n > 0
        ? { text: `Waiting for ${plural(n, "mission", "missions")} to finish`, verb: "waiting-dependency", object: plural(n, "mission", "missions") }
        : { text: "Waiting for another mission to finish", verb: "waiting-dependency" };
    }
    case "resource":
      return facts.queueAhead !== undefined && facts.queueAhead > 0
        ? { text: `Queued behind ${plural(facts.queueAhead, "mission", "missions")}`, verb: "queued", object: plural(facts.queueAhead, "mission", "missions") }
        : { text: "Waiting for a free slot", verb: "queued" };
  }
}

/** Status v1: the stage's rule picks the branch; the facts word it. */
export function deriveStatus(facts: TaskStatusFacts): TaskStatus {
  const { stage, taskState, activity } = facts;
  switch (stage.rule) {
    case "terminal":
      if (taskState === "COMPLETED") return { text: "Done", verb: "done" };
      if (taskState === "CANCELLED") return { text: "Cancelled", verb: "cancelled" };
      if (activity && (activity.kind === "tool-failed" || activity.kind === "error")) return failureStatus(activity);
      return { text: "Failed", verb: "failed" };
    case "awaiting-approval": {
      const tool = facts.approval?.tool;
      return {
        text: tool ? `Waiting for your approval: ${tool}` : "Waiting for your approval",
        verb: "waiting-approval",
        ...(tool ? { tool, object: tool } : {}),
        ...(facts.approval?.requestedAt ? { since: facts.approval.requestedAt } : {}),
      };
    }
    case "limit-paused":
      return limitStatus(facts) ?? { text: "Paused at a usage limit", verb: "limit" };
    case "waiting-input": {
      if (facts.pauseKind === "limit") {
        const limit = limitStatus(facts);
        if (limit) return limit;
      }
      return { text: PAUSE_TEXT[facts.pauseKind ?? "unknown"] ?? PAUSE_TEXT.unknown, verb: facts.pauseKind === "approval_pending" ? "waiting-approval" : "waiting-input" };
    }
    case "verification-running":
      return { text: "Checking the work", verb: "verifying" };
    case "run-ended-unsettled":
      return { text: "Settling the result", verb: "settling" };
    case "live-run":
      if (activity?.kind === "tool-open") {
        const run = describeRun(activity.tool, activity.command);
        return { text: run.text, verb: "running", ...(run.object ? { object: run.object } : {}), ...(activity.tool ? { tool: activity.tool } : {}), since: activity.startedAt };
      }
      if (activity?.kind === "tool-failed" || activity?.kind === "error") return failureStatus(activity);
      return { text: "Working", verb: "working", ...(activity?.kind === "tool-done" ? { since: activity.at } : {}) };
    case "run-starting":
      return { text: "Starting", verb: "starting" };
    case "wait-condition":
      return waitStatus(facts) ?? { text: "Waiting", verb: "queued" };
    case "no-run":
      if (taskState === "ROUTING") return { text: "Choosing an agent", verb: "routing" };
      if (taskState === "HANDING_OFF") return { text: "Handing off", verb: "handing-off" };
      return { text: "Queued", verb: "queued" };
    default:
      return unhandled(stage.rule);
  }
}

function unhandled(rule: never): never {
  throw new Error(`deriveStatus: unhandled stage rule ${String(rule)}`);
}
