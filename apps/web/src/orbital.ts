import type { ModelRecommendation } from "@agent-plane/core";
import type { ResourceWaitStatus, TaskEvent, TaskVerificationSummary, TaskWait, VerificationCheckView, VerificationView } from "./api.js";
import { missionState, type ExecutionRead } from "./board/execution.js";

/** Presentation vocabulary only; this does not extend the kernel state machine. */
export function describeState(state: string, pauseKind?: string | null) {
  const states: Record<
    string,
    { label: string; reason: string; tone: string }
  > = {
    CREATED: {
      label: "Ready to route",
      reason: "Created; no execution has started.",
      tone: "neutral",
    },
    ROUTING: {
      label: "Choosing environment",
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
      label: "Scheduler wait",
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
      label: "Limit paused",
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
  events: TaskEvent[],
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

/* ---------------------------------------------------------------------------
 * Orbital field geometry. Pure functions; the field component only renders.
 * All coordinates are in a 1000×1000 scene; callers scale to pixels.
 * ------------------------------------------------------------------------- */

/** Which orbit a task sits on. Ring is a state group, angle is an index —
 * neither is a forecast of when anything will happen. */
export type Ring = 0 | 1 | 2;
export const SCENE = 1000;
// A dominant core: the sphere is the product's visual identity, not a widget.
// Rings sit outside it with real spatial separation; the inner ring still
// crosses in front of / behind the core (see orbit-front clip).
export const SPHERE_R = 312;
export const RINGS: ReadonlyArray<{ rx: number; ry: number; rot: number }> = [
  { rx: 352, ry: 166, rot: -24 }, // in motion: ROUTING / RUNNING / HANDING_OFF
  { rx: 410, ry: 188, rot: -9 }, // held: WAITING_RESOURCE / WAITING_INPUT / LIMIT_PAUSED / CREATED
  { rx: 468, ry: 284, rot: 19 }, // settled: COMPLETED / FAILED / CANCELLED
];
const HELD = new Set(["WAITING_RESOURCE", "WAITING_INPUT", "AWAITING_APPROVAL", "RUNTIME_UNKNOWN", "LIMIT_PAUSED", "CREATED"]);
const SETTLED = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
export function ringOf(state: string): Ring {
  return SETTLED.has(state) ? 2 : HELD.has(state) ? 1 : 0;
}

const SAMPLES = 360;
const arcTables = RINGS.map(({ rx, ry }) => {
  // cumulative arc length, so a fraction p maps to the same point that
  // CSS `offset-distance: p%` reaches along the identical path.
  const lengths = [0];
  let prev = [rx, 0];
  for (let i = 1; i <= SAMPLES; i++) {
    const a = (i / SAMPLES) * Math.PI * 2;
    const pt = [rx * Math.cos(a), ry * Math.sin(a)];
    lengths.push(lengths[i - 1]! + Math.hypot(pt[0]! - prev[0]!, pt[1]! - prev[1]!));
    prev = pt;
  }
  return lengths;
});
/** Point on ring `ring` at arc-length fraction `p` (0..1), scene coordinates. */
export function pointAt(ring: Ring, p: number): { x: number; y: number } {
  const { rx, ry, rot } = RINGS[ring]!;
  const table = arcTables[ring]!;
  const target = ((p % 1) + 1) % 1 * table[SAMPLES]!;
  let i = 1;
  while (i < SAMPLES && table[i]! < target) i++;
  const span = table[i]! - table[i - 1]!;
  const t = (i - 1 + (span ? (target - table[i - 1]!) / span : 0)) / SAMPLES;
  const a = t * Math.PI * 2;
  const x = rx * Math.cos(a);
  const y = ry * Math.sin(a);
  const r = (rot * Math.PI) / 180;
  return {
    x: SCENE / 2 + x * Math.cos(r) - y * Math.sin(r),
    y: SCENE / 2 + x * Math.sin(r) + y * Math.cos(r),
  };
}
/** Closed elliptical path for a ring, scaled by `scale`, starting at p=0. */
export function ringPath(ring: Ring, scale = 1): string {
  const { rx, ry, rot } = RINGS[ring]!;
  const a = pointAt(ring, 0);
  const b = pointAt(ring, 0.5);
  const f = (n: number) => (n * scale).toFixed(2);
  return `M ${f(a.x)} ${f(a.y)} A ${f(rx)} ${f(ry)} ${rot} 0 1 ${f(b.x)} ${f(b.y)} A ${f(rx)} ${f(ry)} ${rot} 0 1 ${f(a.x)} ${f(a.y)}`;
}
/** Open arc along a ring from fraction `from` spanning `length`, as a polyline. */
export function arcPath(ring: Ring, from: number, length: number, scale = 1): string {
  const steps = 24;
  return Array.from({ length: steps + 1 }, (_, i) => {
    const { x, y } = pointAt(ring, from + (length * i) / steps);
    return `${i ? "L" : "M"} ${(x * scale).toFixed(2)} ${(y * scale).toFixed(2)}`;
  }).join(" ");
}

export interface Body<T extends { id: string; state: string }> {
  task: T;
  ring: Ring;
  /** Arc-length fraction along the ring. */
  phase: number;
  /** Label on the left of the dot (true) or the right (false). */
  flip: boolean;
}
const LABEL_W = 150; // scene units: label box reach from the dot, on its label side
const LABEL_H = 26;
/** Labels point away from the sphere unless that would leave the scene. */
function flipFor(x: number, reach = LABEL_W): boolean {
  return x < SCENE / 2 ? x > reach + 28 : x > SCENE - reach - 28;
}
/** Executing bodies drift ±DRIFT of the ring around their slot (see `orbit-drift`). */
export const DRIFT = 0.025;
const MOVING = new Set(["RUNNING", "ROUTING", "HANDING_OFF"]);
function box(b: { ring: Ring; phase: number; task: { state: string } }, scale = 1) {
  const { x, y } = pointAt(b.ring, b.phase);
  const reach = LABEL_W / scale;
  const flip = flipFor(x, reach);
  const pad = MOVING.has(b.task.state) ? 60 : 0;
  return {
    x0: (flip ? x - reach : x - 14) - pad,
    x1: (flip ? x + 14 : x + reach) + pad,
    y0: y - LABEL_H / scale - pad / 2,
    y1: y + LABEL_H / scale + pad / 2,
  };
}
/** True when two placed bodies' label boxes intersect (exported for tests). */
export function bodiesCollide(a: Body<{ id: string; state: string }>, b: Body<{ id: string; state: string }>, scale = 1): boolean {
  const p = box(a, scale);
  const q = box(b, scale);
  return p.x0 < q.x1 && q.x0 < p.x1 && p.y0 < q.y1 && q.y0 < p.y1;
}
/** Deterministic placement: tasks share a ring by state group and are spaced
 * evenly along it in list order, then nudged apart where label boxes collide. */
export function layoutBodies<T extends { id: string; state: string }>(tasks: T[], scale = 1): Body<T>[] {
  const byRing: T[][] = [[], [], []];
  for (const t of tasks) byRing[ringOf(missionState(t))]!.push(t);
  const out: Body<T>[] = [];
  byRing.forEach((group, ring) => {
    const start = [0.86, 0.2, 0.55][ring]!;
    group.forEach((task, i) => {
      out.push({ task, ring: ring as Ring, phase: (start + i / group.length) % 1, flip: false });
    });
  });
  // ponytail: O(n²) pairwise separation; fine for the ≤8 bodies the board shows.
  for (let pass = 0; pass < 14; pass++) {
    let moved = false;
    for (let i = 0; i < out.length; i++)
      for (let j = i + 1; j < out.length; j++) {
        if (bodiesCollide(out[i]!, out[j]!, scale)) {
          out[j]!.phase = (out[j]!.phase + 0.03) % 1;
          moved = true;
        }
      }
    if (!moved) break;
  }
  for (const b of out) b.flip = flipFor(pointAt(b.ring, b.phase).x, LABEL_W / scale);
  return out;
}

/** Bound density using the rendered label footprint, keeping selection first.
 * Missions that do not fit remain accessible in the register. */
export type FieldObstacle = { x0: number; x1: number; y0: number; y1: number };
export function visibleBodies<T extends { id: string; state: string }>(tasks: T[], selectedId: string | null, scale: number, obstacles: FieldObstacle[] = []): Body<T>[] {
  const placed: Body<T>[] = [];
  const candidates = layoutBodies(tasks, scale).sort((a, b) => Number(b.task.id === selectedId) - Number(a.task.id === selectedId));
  for (const body of candidates) {
    // Reserve constellation label footprints too. Angle remains an index, never
    // time; nudging a slot does not change its canonical state ring.
    for (let attempt = 0; attempt < 40; attempt++) {
      const bounds = box(body, scale);
      const blocked = obstacles.some(o => bounds.x0 < o.x1 && o.x0 < bounds.x1 && bounds.y0 < o.y1 && o.y0 < bounds.y1);
      if (!blocked && placed.every(other => !bodiesCollide(body, other, scale))) {
        body.flip = flipFor(pointAt(body.ring, body.phase).x, LABEL_W / scale);
        placed.push(body);
        break;
      }
      body.phase = (body.phase + 0.025) % 1;
    }
  }
  return placed;
}

export interface FieldPulse {
  running: number;
  attention: number;
  waiting: number;
  ready: number;
  unknown: number;
  settled: number;
  total: number;
}
/** Workload summary that drives the core ring and the system health pill. */
export function fieldPulse(tasks: Array<{ state: string; execution?: ExecutionRead }>): FieldPulse {
  const pulse = { running: 0, attention: 0, waiting: 0, ready: 0, unknown: 0, settled: 0, total: tasks.length };
  for (const task of tasks) {
    const state = missionState(task);
    if (state === "RUNNING" || state === "ROUTING" || state === "HANDING_OFF") pulse.running++;
    else if (state === "WAITING_INPUT" || state === "LIMIT_PAUSED" || state === "AWAITING_APPROVAL") pulse.attention++;
    else if (state === "WAITING_RESOURCE") pulse.waiting++;
    else if (state === "CREATED") pulse.ready++;
    else if (state === "RUNTIME_UNKNOWN") pulse.unknown++;
    else pulse.settled++;
  }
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

/** "What happens next" — derived only from persisted K1–K3 truth. */
export function nextStep(input: {
  state: string;
  wait?: Pick<TaskWait, "kind" | "notBefore"> | null;
  schedulerEnabled?: boolean;
  assistant?: string | null;
  pauseKind?: string | null;
  /** K4b derived pool truth, when the task waits on a pool. */
  resourceWait?: ResourceWaitStatus | null;
}): string {
  const { state, wait } = input;
  if (state === "AWAITING_APPROVAL") return "Waits for your approval; open full controls, then Sessions to review the pending request.";
  if (state === "RUNTIME_UNKNOWN") return "Inspect full controls and recorded events; the next runtime action cannot be confirmed.";
  if (state === "WAITING_RESOURCE" && wait) {
    if (input.schedulerEnabled === false) return "Scheduling is disabled; waits until an operator runs it now.";
    const at = new Date(wait.notBefore).toLocaleString();
    // The requirement outlives one condition, so a pool prerequisite is reported
    // whenever the task has one — not only when `kind` happens to be "resource".
    if (wait.kind === "resource" || input.resourceWait) return resourceNextStep(input.resourceWait);
    return wait.kind === "quota"
      ? `Wakes at ${at}, revalidates quota evidence, then re-routes from its checkpoint.`
      : `Scheduler wakes it at ${at} and dispatches once.`;
  }
  if (state === "WAITING_INPUT")
    return input.pauseKind === "approval_pending"
      ? "Waits for your approval; nothing runs until you decide."
      : "Waits for your decision; the scheduler will not wake it.";
  if (state === "LIMIT_PAUSED") return "Paused at a limit; inspect quota and recovery evidence for the next action.";
  if (state === "RUNNING") return `Executing on ${input.assistant ?? "the routed assistant"}; events stream in below.`;
  if (state === "ROUTING") return "The router is evaluating eligible assistants.";
  if (state === "HANDING_OFF") return "Control transfers to another execution environment.";
  if (state === "CREATED") return "Route it to preview which assistant it would run on.";
  if (state === "COMPLETED") return "Settled. History stays inspectable.";
  if (state === "FAILED") return "Settled in failure; inspect events and verification.";
  if (state === "CANCELLED") return "Retired without further execution.";
  return "Unknown state; no next step can be derived.";
}

/* ---------------------------------------------------------------------------
 * K13 model-candidate presentation model.
 *
 * The Orbital must represent MODELS (assistant + selector), not only
 * assistants: `fake-a` advertises `premium-max` and `swift-mini`, and K13's
 * recommendation is `fake-a/premium-max` — a distinct node from
 * `fake-a/swift-mini`. This is pure projection of the PERSISTED recommendation
 * (`modelRecommendation.candidates`); it never scores anything.
 * ------------------------------------------------------------------------- */

/** What Agentic OS is really executing / about to execute for the mission. */
export interface ActualExecution {
  /** Routed or running assistant, or null when neither is known. */
  assistantId: string | null;
  /** The selector execution actually carries, or null when none was requested
   *  (`ExecutionRequest.model = NULL`). Never invented. */
  modelSelector: string | null;
  /** A run is RUNNING now, versus merely routed and not yet started. */
  running: boolean;
  /** The mission's real lifecycle, so ACTUAL is truthful for terminal tasks and
   *  never implies future execution. Derived from canonical task/run state, not
   *  from visual state. */
  lifecycle: ActualLifecycle;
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

/** Truthful ACTUAL status line for the Orbital chip / node. Terminal states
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

/** Compact ACTUAL word for a dual ACTUAL+SHADOW badge on one node. */
export function actualStatusShort(lc: ActualLifecycle): string {
  const short: Record<ActualLifecycle, string> = {
    running: "executing",
    routed: "routed",
    "held-resource": "paused",
    "held-input": "held",
    completed: "completed",
    failed: "failed",
    cancelled: "cancelled",
    unknown: "runtime unknown",
  };
  return short[lc];
}

/**
 * Short, human exclusion reason for the Orbital hero, so a hard filter is
 * readable without opening the Inspector. Presentation only: the full technical
 * routing/filter string is unchanged and still carried in the node title and
 * the Inspector. It never alters the recorded hard-filter reason.
 */
export function shortFilterReason(failures: string[]): string {
  const first = failures[0];
  if (!first) return "Hard filter";
  const raw = first.toLowerCase();
  if (/quota exhausted/.test(raw)) return "Quota exhausted";
  if (/quota/.test(raw)) return "Quota blocked";
  if (/\bauth\b|authentication/.test(raw)) return "Authentication unavailable";
  if (/disabled/.test(raw)) return "Disabled";
  if (/context window/.test(raw)) return "Context window too small";
  if (/security|policy/.test(raw)) return "Blocked by policy";
  if (/override/.test(raw)) return "Operator override";
  if (/no configured assistant advertises/.test(raw)) return "Unknown model";
  return first;
}

export interface ModelNode {
  assistantId: string;
  selector: string;
  /** `assistant/selector` — how K13 names the candidate to a human. */
  label: string;
  eligible: boolean;
  filterFailures: string[];
  /** `candidate.total` — the blended score, absent when nothing could be scored. */
  score?: number;
  /** No dimension carried a prior/metric: eligible, but benchmark identity unproven. */
  priorMissing: boolean;
  /**
   * The persisted K13 SHADOW "would choose" — the winner's exact
   * assistant+selector, and ONLY in shadow mode. An excluded candidate can
   * never be the shadow winner.
   */
  shadow: boolean;
  /**
   * This node is (part of) actual execution: same assistant, and either the
   * requested selector matches or no selector was requested (then every
   * selector the assistant could serve is an equally-truthful "actual, model
   * unspecified"). Distinct from `shadow`; the two are shown together.
   */
  actual: boolean;
}

/** Project the persisted recommendation onto model nodes. Order is preserved;
 *  excluded candidates sink to the end so they read as a distinct band. */
export function modelNodes(
  rec: Pick<ModelRecommendation, "mode" | "recommended" | "candidates"> | undefined,
  actual: ActualExecution,
): ModelNode[] {
  if (!rec || rec.candidates.length === 0) return [];
  const nodes = rec.candidates.map((c): ModelNode => {
    const scored = c.total !== undefined;
    return {
      assistantId: c.assistantId,
      selector: c.selector,
      label: c.label,
      eligible: c.eligible,
      filterFailures: c.filterFailures,
      ...(scored ? { score: c.total } : {}),
      priorMissing: c.eligible && !scored,
      shadow: rec.mode === "shadow" && c.eligible && c.label === rec.recommended,
      actual:
        actual.assistantId === c.assistantId &&
        (actual.modelSelector === null || actual.modelSelector === c.selector),
    };
  });
  return nodes.sort((a, b) => Number(a.eligible === false) - Number(b.eligible === false));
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
