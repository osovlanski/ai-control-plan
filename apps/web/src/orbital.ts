import type { ResourceWaitStatus, TaskEvent, TaskVerificationSummary, TaskWait, VerificationCheckView, VerificationView } from "./api.js";
import { agentName } from "./agent-name.js";
import { missionState, type ExecutionRead } from "./board/execution.js";
import type { Ring } from "./orbit-scene.js";

/** Presentation vocabulary only; this does not extend the kernel state machine. */
export function describeState(state: string, pauseKind?: string | null) {
  const states: Record<
    string,
    { label: string; reason: string; tone: string }
  > = {
    CREATED: {
      label: "Not started",
      reason: "Saved, and nothing has run yet.",
      tone: "neutral",
    },
    ROUTING: {
      label: "Choosing an agent",
      reason: "The control plane evaluates eligible assistants.",
      tone: "active",
    },
    RUNNING: {
      label: "Running",
      reason: "Execution is in progress.",
      tone: "active",
    },
    AWAITING_APPROVAL: {
      label: "Approval required",
      reason: "A session is waiting for your approval. The task remains RUNNING; the paused session is not executing.",
      tone: "human",
    },
    RUNTIME_UNKNOWN: {
      label: "Runtime unknown",
      reason: "Task state is RUNNING, but session-level execution and approval visibility is unavailable on this read or execution path. Inspect recorded events and full controls.",
      tone: "neutral",
    },
    WAITING_RESOURCE: {
      label: "Waiting",
      reason:
        "The scheduler owns this task (K1/K2). It holds a durable wait condition and wakes at the next eligible time; a quota wait revalidates provider evidence before it re-routes.",
      tone: "resource",
    },
    WAITING_INPUT: {
      label: "Needs you",
      reason: "A human decision is required. This is not a scheduler wait.",
      tone: "human",
    },
    LIMIT_PAUSED: {
      label: "Paused at a limit",
      reason:
        "Execution hit a provider limit. K2 checkpoints the run and parks it as a scheduler quota wait; if the wake budget is exhausted it lands here for an operator decision.",
      tone: "limit",
    },
    HANDING_OFF: {
      label: "Handing off",
      reason: "Control is transferring between execution environments.",
      tone: "handoff",
    },
    COMPLETED: {
      label: "Completed",
      reason: "The task is complete.",
      tone: "complete",
    },
    FAILED: {
      label: "Failed",
      reason: "Execution ended in failure. Inspect events and verification.",
      tone: "failed",
    },
    CANCELLED: {
      label: "Cancelled",
      reason: "The task was cancelled.",
      tone: "neutral",
    },
  };
  const pauses: Record<string, string> = {
    approval_pending: "Approval required",
    verification_failed: "Verification decision",
    comparison_pending: "Comparison decision",
    handoff_requested: "Handoff decision",
    dependency_unchanged: "Nothing to build on",
    limit: "Limit — operator decision",
    intervention_required: "Intervention required",
    no_candidate: "No eligible assistant",
  };
  const value = states[state] ?? {
    label: state,
    reason: "Unrecognized state reported by the API.",
    tone: "neutral",
  };
  return state === "WAITING_INPUT" && pauseKind && pauses[pauseKind]
    ? { ...value, label: pauses[pauseKind]! }
    : value;
}

/** Human label for a durable wait condition's kind (K1 time vs K2 quota). */
export function waitKindLabel(wait: Pick<TaskWait, "kind">): string {
  return wait.kind === "quota"
    ? "Quota wait · K2"
    : wait.kind === "time"
      ? "Time wait · K1"
      : wait.kind === "dependency"
        ? "Dependency wait · K4"
        : wait.kind === "resource"
          ? "Resource wait · K4b"
          : `Wait · ${wait.kind}`;
}

/** Coarse freshness bucket for an idle quota probe attempt age (K3). */
export function probeFreshness(ageMs: number): "live" | "recent" | "stale" {
  if (ageMs < 5 * 60_000) return "live";
  if (ageMs < 20 * 60_000) return "recent";
  return "stale";
}

/** Resolve only from this run's persisted provider start evidence, never discovery/catalog aliases. */
export function observedModel(
  events: readonly TaskEvent[],
  runId: string | undefined,
): string {
  if (!runId) return "Unknown";
  const start = events.find(
    (e) =>
      e.run_id === runId &&
      e.type === "run.started" &&
      typeof e.payload?.model === "string",
  );
  return typeof start?.payload?.model === "string"
    ? start.payload.model
    : "Unknown";
}

/**
 * The two identity facts an operator reads (K7): what was asked for, and what
 * the provider said it served. `servedKnown: false` is an honest unknown — the
 * Inspector renders it muted, never as an error.
 */
export function modelIdentityView(
  identity: { requestedSelector: string | null; resolvedModelId: string | null; servingProvider: string | null } | undefined,
  fallbackResolved: string,
): { requested: string; served: string; servedKnown: boolean; servingProvider: string | null } {
  // "Unknown" is `observedModel`'s sentinel for "no provider evidence".
  const served = identity?.resolvedModelId ?? (fallbackResolved === "Unknown" ? null : fallbackResolved);
  return {
    requested: identity?.requestedSelector ?? "Unspecified — no model was requested",
    served: served ?? "Unknown — provider did not report model identity",
    servedKnown: served !== null,
    servingProvider: identity?.servingProvider ?? null,
  };
}

export interface ContextView {
  occupancyTokens?: number;
  effectiveWindowTokens?: number;
  advertisedMaxTokens?: number;
  occupancySource: "provider-reported" | "estimated" | "unavailable";
  freshness: "live" | "stale" | "unavailable";
  observedAt?: string;
  estimator?: { name: string; version: string };
}
export function contextPercent(observation: ContextView): number | undefined {
  const { occupancyTokens: used, effectiveWindowTokens: capacity } =
    observation;
  return observation.freshness === "live" &&
    observation.occupancySource !== "unavailable" &&
    used !== undefined &&
    Number.isFinite(used) &&
    used >= 0 &&
    capacity !== undefined &&
    Number.isFinite(capacity) &&
    capacity > 0
    ? Math.round((used / capacity) * 100)
    : undefined;
}

/** Which ring a mission sits on: in motion, held, or settled. A state group, never a forecast. */
const HELD = new Set(["WAITING_RESOURCE", "WAITING_INPUT", "AWAITING_APPROVAL", "RUNTIME_UNKNOWN", "LIMIT_PAUSED", "CREATED"]);
const SETTLED = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
export function ringOf(state: string): Ring {
  return SETTLED.has(state) ? 2 : HELD.has(state) ? 1 : 0;
}
/** Only work in progress moves. */
export const isMoving = (state: string) => state === "RUNNING" || state === "ROUTING" || state === "HANDING_OFF";

export interface FieldPulse {
  running: number;
  attention: number;
  waiting: number;
  ready: number;
  unknown: number;
  done: number;
  failed: number;
  cancelled: number;
  total: number;
}
export type PulseGroup = Exclude<keyof FieldPulse, "total">;
/** The one group a mission counts in, from its effective state. */
export function pulseGroup(state: string): PulseGroup {
  if (isMoving(state)) return "running";
  if (state === "WAITING_INPUT" || state === "LIMIT_PAUSED" || state === "AWAITING_APPROVAL") return "attention";
  if (state === "WAITING_RESOURCE") return "waiting";
  if (state === "CREATED") return "ready";
  if (state === "COMPLETED") return "done";
  return state === "FAILED" ? "failed" : state === "CANCELLED" ? "cancelled" : "unknown";
}
/** Workload summary behind Orbit's filter chips. */
export function fieldPulse(tasks: Array<{ state: string; execution?: ExecutionRead }>): FieldPulse {
  const pulse = { running: 0, attention: 0, waiting: 0, ready: 0, unknown: 0, done: 0, failed: 0, cancelled: 0, total: tasks.length };
  for (const task of tasks) pulse[pulseGroup(missionState(task))]++;
  return pulse;
}

/**
 * K4b next action for a pool wait. Says what the task needs and what event frees
 * it; it never invents an availability number the API did not report.
 *
 * A requirement is carried independently of `wait.kind`, so this also has to be
 * honest about the case where the POOL is not what the task is waiting for: a
 * dependency or a quota retry can hold a task that still owes the pool a claim
 * before it can route, and saying "the pool can satisfy it now" there would be
 * an answer to a question nobody asked.
 */
export function resourceNextStep(status?: ResourceWaitStatus | null): string {
  if (!status) return "Waits for a resource slot; pool occupancy is not available.";
  const need = `${status.units} unit${status.units === 1 ? "" : "s"} of ${status.resource}`;
  const slot = `${status.resource}/${status.units}`;
  if (status.blockedBy === "undeclared") return `Needs ${need}, but that pool is not declared; an operator must restore it in scheduler.resources.`;
  if (status.blockedBy === "unsatisfiable") return `Needs ${need}, above the pool capacity of ${status.capacity ?? 0}; an operator must raise capacity or reduce the request.`;
  // A FAILED dependency is not a wait: the next wake applies the recorded policy.
  // Describing it as "waiting for the dependency to clear" would tell the operator
  // to wait for something that has already happened and will never change.
  const failed = status.dependencyFailure;
  if (status.blockedBy === "condition") {
    // Only cancel/wait-input hold the requirement out of the pool. Under
    // wake-anyway the requirement is competing and something else (a future
    // re-check) is what "condition" means here, so the ordinary wording applies.
    if (failed && failed.policy !== "wake-anyway") {
      return failed.policy === "cancel"
        ? `Dependency failed; the next wake cancels this task. The resource requirement is not competing for a slot.`
        : `Dependency failed; the next wake moves this task to operator input. The resource requirement is not competing for a slot.`;
    }
    if (status.waitKind === "dependency") return `Waiting for dependency; the resource requirement remains ${slot} and is re-evaluated after the dependency clears.`;
    if (status.waitKind === "quota") return `Quota retry must clear first; then the task must reacquire ${slot} before routing.`;
    return `Not due yet; the resource requirement remains ${slot} and re-enters the pool queue at its original place once it is due.`;
  }
  // Ready for the pool, but the wake it is waiting for still re-checks its own kind.
  const also = status.waitKind === "quota" ? " Quota evidence is revalidated at that same wake."
    : failed?.policy === "wake-anyway" ? " The failed dependency policy allows continuation, so the resource requirement is competing for the slot."
    : status.waitKind === "dependency" ? " The dependencies are re-checked at that same wake." : "";
  if (status.blockedBy === "queue") return `Needs ${need}; it is ${status.queuePosition} of ${status.queueLength} in the pool queue and wakes when the tasks ahead release.${also}`;
  if (status.blockedBy === "capacity") return `Needs ${need}; ${status.availableUnits} of ${status.capacity ?? 0} free. Wakes when a holder releases.${also}`;
  return `Needs ${need}; the pool can satisfy it now, so the next wake claims the slot and dispatches.${also}`;
}

/** "at 2:05 PM" today, "tomorrow at 2:05 PM", "on Jan 3 at 2:05 PM"; the time in the format of this browser. */
function whenAt(iso: string, now: Date): string {
  const at = new Date(iso);
  const time = `at ${at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  if (at.toDateString() === now.toDateString()) return time;
  if (at.toDateString() === new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toDateString()) return `tomorrow ${time}`;
  return `on ${at.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}
export const listed = (names: readonly string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

type PausedWait = Pick<TaskWait, "kind" | "notBefore"> & Partial<Pick<TaskWait, "state" | "reason" | "autoWakes" | "history" | "blockers">>;
export interface PausedInput {
  state: string; wait?: PausedWait | null; schedulerEnabled?: boolean; pauseKind?: string | null;
  /** The agent that ran last, for a pause that recorded no limit of its own. */
  assistant?: string | null;
}
export interface PausedLine {
  /** Why it stopped, then what happens next. Read together they are the whole sentence. */
  lead: string; rest: string;
  /** The same in a few words, for a list row. Absent when the mission needs you: its state already says so. */
  row?: string;
  /** The agents whose limit holds it. */
  agents: string[];
  /** When it continues by itself; absent when nothing is scheduled. */
  until?: string;
}

/** The agents that hold a wait at a limit, or null for any other wait: a time you chose, another mission, a free slot. */
function limitHolders(wait: PausedWait): { agents: string[]; down: boolean } | null {
  // An agent that needs a sign-in is not at a limit. The plane lists it beside the ones that are.
  const held = (wait.blockers ?? []).filter(b => b.kind !== "intervention-required");
  // Unattended work waits for its own agent on a time wait. The plane names that agent in the reason only.
  const same = wait.kind === "time" && wait.history?.at(-1)?.reason === "same-assistant quota resume";
  if (wait.kind !== "quota" && !same && !(wait.kind === "time" && wait.reason === "no_candidate" && held.length)) return null;
  const own = same ? /; resuming on (\S+) after its cooldown$/.exec(wait.reason ?? "")?.[1] : undefined;
  return { agents: [...new Set([...(own ? [own] : []), ...held.map(b => b.assistantId)].map(agentName))], down: held.some(b => b.kind === "transient-unavailable") };
}

/**
 * A mission that stopped at a usage limit, in one sentence: why, and when it continues or that it will not.
 * Null for a mission that is not paused at a limit. After the wait the plane routes it again, so another agent
 * may take it: the sentence says that the mission continues, never that the same agent does.
 */
export function pausedLine({ state, wait, schedulerEnabled, pauseKind, assistant }: PausedInput, now = new Date()): PausedLine | null {
  const active = wait && (wait.state ?? "active") === "active" ? wait : null;
  const held = active && (state === "WAITING_RESOURCE" || state === "LIMIT_PAUSED") ? limitHolders(active) : null;
  if (active && held) {
    const { agents, down } = held;
    const be = agents.length === 1 ? "is" : "are";
    const lead = !agents.length ? "It waits for a usage limit to reset."
      : down ? `${listed(agents)} ${be} not available right now.` : `${listed(agents)} ${be} at ${agents.length === 1 ? "its limit" : "their limits"}.`;
    if (schedulerEnabled === false) return { lead, rest: "Scheduling is off, so it does not continue by itself.", row: "Paused", agents };
    if (!(Date.parse(active.notBefore) > now.getTime())) return { lead, rest: "It should continue any minute.", row: "Continues any minute", agents, until: active.notBefore };
    const when = whenAt(active.notBefore, now);
    return { lead, rest: `It continues by itself ${when}.`, row: `Continues ${when}`, agents, until: active.notBefore };
  }
  const agents = [...new Set((wait?.blockers ?? []).filter(b => b.kind !== "intervention-required").map(b => agentName(b.assistantId)))];
  const who = agents.length ? agents : assistant ? [agentName(assistant)] : [];
  const limit = (still: string) => who.length > 1 ? `${listed(who)} are ${still}at their limits` : `${who[0] ?? "The agent"} is ${still}at its limit`;
  const tries = wait?.state === "expired" ? wait.autoWakes ?? 0 : 0;
  const tried = `${tries} ${tries === 1 ? "try" : "tries"}`;
  if (state === "WAITING_INPUT" && tries > 0 && (pauseKind === "limit" || pauseKind === "no_candidate"))
    return { lead: pauseKind === "limit" ? `${limit("still ")} after ${tried}.` : `${agents.length ? `${listed(who)} ${agents.length === 1 ? "was at its limit" : "were at their limits"}, and no agent` : "No agent"} could continue it after ${tried}.`,
      rest: "Nothing is scheduled now, so this one needs you.", agents: who };
  if ((state === "LIMIT_PAUSED" && !active) || (state === "WAITING_INPUT" && pauseKind === "limit"))
    return { lead: `${limit("")} and nothing is scheduled,`, rest: "so this one needs you.", agents: who };
  return null;
}

/**
 * Why a mission waits for its turn and when it goes on, in one sentence, for every kind of wait. A limit is told by
 * `pausedLine`. The scheduler's own reason is shown only when a person wrote it: its codes mean nothing here.
 */
export function waitLine(wait: PausedWait & Partial<Pick<TaskWait, "dependsOn">>, { enabled = true, started = false, resourceWait }: {
  enabled?: boolean; started?: boolean; resourceWait?: Pick<ResourceWaitStatus, "blockedBy" | "queuePosition"> | null } = {}, now = new Date()): { lead: string; rest: string } {
  const paused = pausedLine({ state: "WAITING_RESOURCE", wait, schedulerEnabled: enabled }, now);
  if (paused) return { lead: paused.lead, rest: paused.rest };
  const goes = started ? "continues" : "starts", off = `Scheduling is off, so it does not ${started ? "continue" : "start"} by itself.`;
  if (wait.kind === "dependency") {
    const n = wait.dependsOn?.length ?? 1;
    return { lead: n > 1 ? `It waits for ${n} other missions to finish.` : "It waits for another mission to finish.", rest: enabled ? `It ${goes} by itself after that.` : off };
  }
  if (wait.kind === "resource") {
    const ahead = (resourceWait?.queuePosition ?? 0) - 1;
    const never = resourceWait?.blockedBy === "undeclared" || resourceWait?.blockedBy === "unsatisfiable";
    return { lead: "It waits for a free place to run.", rest: never ? "The settings file has no place that fits it, so this one needs you." : !enabled ? off
      : ahead > 0 ? `${ahead} ${ahead === 1 ? "mission is" : "missions are"} ahead of it.` : `It ${goes} by itself when one is free.` };
  }
  const due = !(Date.parse(wait.notBefore) > now.getTime());
  const said = wait.reason && /\s/.test(wait.reason) && !/[_;:]/.test(wait.reason) ? `${wait.reason.trim().replace(/[.!]$/, "")}.` : "";
  return { lead: !enabled ? "It waits for its time." : due ? `It should ${started ? "continue" : "start"} any minute.` : `It ${goes} ${whenAt(wait.notBefore, now)}.`, rest: enabled ? said : off };
}

/** "What happens next" — derived only from persisted K1–K3 truth. */
export function nextStep(input: {
  state: string;
  wait?: PausedWait | null;
  schedulerEnabled?: boolean;
  assistant?: string | null;
  pauseKind?: string | null;
  /** K4b derived pool truth, when the task waits on a pool. */
  resourceWait?: ResourceWaitStatus | null;
}): string {
  const { state, wait } = input;
  const paused = pausedLine(input);
  if (state === "AWAITING_APPROVAL") return "Waits for your approval. The agent is paused until you approve or deny.";
  if (state === "RUNTIME_UNKNOWN") return "Inspect full controls and recorded events; the next runtime action cannot be confirmed.";
  if (state === "WAITING_RESOURCE" && wait) {
    if (input.schedulerEnabled === false) return "Scheduling is disabled; waits until an operator runs it now.";
    const at = new Date(wait.notBefore).toLocaleString();
    // The requirement outlives one condition, so a pool prerequisite is reported
    // whenever the task has one — not only when `kind` happens to be "resource".
    if (wait.kind === "resource" || input.resourceWait) return resourceNextStep(input.resourceWait);
    return paused ? `${paused.lead} ${paused.rest}` : `Scheduler wakes it at ${at} and dispatches once.`;
  }
  if (paused) return `${paused.lead} ${paused.rest}`;
  if (state === "WAITING_INPUT")
    return input.pauseKind === "approval_pending"
      ? "Waits for your approval; nothing runs until you decide."
      : "Waits for your decision; the scheduler will not wake it.";
  if (state === "RUNNING") return `${input.assistant ?? "The chosen agent"} is working on it.`;
  if (state === "ROUTING") return "Picking the agent that fits this mission.";
  if (state === "HANDING_OFF") return "Control transfers to another execution environment.";
  if (state === "CREATED") return "Nothing has run yet. Open it to choose an agent and start.";
  if (state === "COMPLETED") return "Done. Open it to read the answer.";
  if (state === "FAILED") return "It did not finish. Open it to see what went wrong.";
  if (state === "CANCELLED") return "Cancelled. Nothing more will run.";
  return "Unknown state; no next step can be derived.";
}

/** Presentation buckets over the canonical task/effective-run state. Not a new
 *  kernel state machine — a projection of one that already exists. */
export type ActualLifecycle =
  | "routed"
  | "running"
  | "held-resource"
  | "held-input"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

/** Canonical / effective task state → the ACTUAL lifecycle bucket. */
export function actualLifecycle(effectiveState: string): ActualLifecycle {
  switch (effectiveState) {
    case "RUNNING":
      return "running";
    case "WAITING_RESOURCE":
    case "LIMIT_PAUSED":
      return "held-resource";
    case "WAITING_INPUT":
    case "AWAITING_APPROVAL":
      return "held-input";
    case "COMPLETED":
      return "completed";
    case "FAILED":
      return "failed";
    case "CANCELLED":
      return "cancelled";
    case "RUNTIME_UNKNOWN":
      return "unknown";
    default: // CREATED / ROUTING / HANDING_OFF and any unseen state
      return "routed";
  }
}

/** Truthful ACTUAL status line for the inspector's decision summary. Terminal states
 *  describe the past; none of them contains "will execute". */
export function actualStatusLine(lc: ActualLifecycle): string {
  switch (lc) {
    case "running":
      return "Executing";
    case "routed":
      return "Routed · awaiting execution";
    case "held-resource":
      return "Paused · waiting for resource";
    case "held-input":
      return "Held · waiting on a person";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled · will not execute";
    case "unknown":
      return "Runtime unknown";
  }
}

export type VerificationCheckLabel = "passed" | "failed" | "skipped" | "blocked";

/**
 * How one verification check reads. The plane's `status` wins when present: a
 * skipped check reads as skipped with its reason, a blocked one as blocked with
 * its summary (which carries the install command). A legacy check with no
 * status keeps the plain passed/failed reading.
 */
export function verificationCheckView(check: VerificationCheckView): {
  label: VerificationCheckLabel;
  tone: "tone-complete" | "tone-failed" | "tone-neutral" | "tone-human";
  required: boolean;
  detail: string;
} {
  const label: VerificationCheckLabel = check.status ?? (check.passed ? "passed" : "failed");
  const tone =
    label === "passed" ? "tone-complete" : label === "skipped" ? "tone-neutral" : label === "blocked" ? "tone-human" : "tone-failed";
  return { label, tone, required: check.required, detail: check.summary };
}

/**
 * The aggregate line. `passed` is the plane's verdict and is never recomputed;
 * a non-passed verdict whose only non-passing required checks are blocked reads
 * as blocked (nothing ran and failed), and skipped checks are counted.
 */
export function verificationVerdict(v: VerificationView): { label: "passed" | "failed" | "blocked"; skipped: number; blocked: number } {
  const views = v.checks.map(verificationCheckView);
  const skipped = views.filter((c) => c.label === "skipped").length;
  const blocked = views.filter((c) => c.label === "blocked").length;
  if (v.passed) return { label: "passed", skipped, blocked };
  const failing = views.filter((c) => c.required && c.label !== "passed" && c.label !== "skipped");
  const label = failing.length > 0 && failing.every((c) => c.label === "blocked") ? "blocked" : "failed";
  return { label, skipped, blocked };
}

/** The checks of a `verification.result` event payload, or null when it is not one this UI can read. */
export function verificationFromEvent(event: Pick<TaskEvent, "type" | "payload">): VerificationView | null {
  if (event.type !== "verification.result" || !event.payload) return null;
  const { passed, checks } = event.payload as { passed?: unknown; checks?: unknown };
  if (typeof passed !== "boolean" || !Array.isArray(checks)) return null;
  const statuses = new Set(["passed", "failed", "skipped", "blocked"]);
  const read: VerificationCheckView[] = [];
  for (const c of checks as Array<Record<string, unknown>>) {
    if (!c || typeof c.name !== "string" || typeof c.passed !== "boolean") return null;
    read.push({
      ...(typeof c.checkId === "string" ? { checkId: c.checkId } : {}),
      name: c.name,
      passed: c.passed,
      required: c.required === true,
      summary: typeof c.summary === "string" ? c.summary : "",
      ...(typeof c.status === "string" && statuses.has(c.status) ? { status: c.status as VerificationCheckView["status"] } : {}),
    });
  }
  return { passed, checks: read };
}

/**
 * The newest readable `verification.result` of the run the plane's verification summary names,
 * or of the task's latest run when there is no summary. Selection only; the checks are the plane's.
 */
export function latestRunVerification(
  events: ReadonlyArray<Pick<TaskEvent, "type" | "payload" | "run_id">>,
  summary: TaskVerificationSummary | null | undefined,
  latestRunId: string | undefined,
): VerificationView | null {
  const runId = summary?.sessionId ?? latestRunId;
  return events.filter(e => e.run_id === runId).map(verificationFromEvent).filter(v => v !== null).at(-1) ?? null;
}

/** The plane's verification summary as one word, for when no event carries the checks. */
export function verificationSummaryLabel(summary: TaskVerificationSummary): "interrupted" | "in progress" | "passed" | "blocked" | "failed" | "result unavailable" {
  return summary.runState === "interrupted" ? "interrupted"
    : summary.runState !== "completed" ? "in progress"
      : summary.passed === true ? "passed"
        : summary.passed === false && summary.checks.blocked > 0 && summary.checks.failed === 0 ? "blocked"
          : summary.passed === false ? "failed" : "result unavailable";
}
