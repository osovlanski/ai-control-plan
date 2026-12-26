/**
 * P1-5: reasoning effort as part of an execution's identity, and the effort a
 * routing profile would choose for a task.
 *
 * Effort is identity, not a knob shared across vendors (auto-copilot plan
 * §D.4). Each harness has its own ladder, and a level is only ever compared
 * with the same level on the same ladder: Claude `high` and Codex `high` are
 * never treated as equal. A run's effort is what the PROVIDER reported on its
 * own `run.started` event; a run that reported none has effort
 * {@link EFFORT_UNKNOWN}, which is its own cohort value and never matches an
 * effort-specific cohort or an effort-tagged benchmark row.
 *
 * Pure: no I/O, no clock.
 */
import type { RoutingProfile } from "./task.js";
import type { TaskClassification } from "./model-selection.js";
import type { SizedTask } from "./task-size.js";

/** The cohort value of a run whose provider reported no effort. Never a wildcard. */
export const EFFORT_UNKNOWN = "unknown";

/** Version of the profile → effort rule below. Bump on any change to it or to a ladder. */
export const EFFORT_CHOICE_VERSION = "effort-choice-v2";

/** The levels the plane picks by itself. The ones above are a person's own choice. */
export const TASK_EFFORT_LEVELS = ["low", "medium", "high"] as const;
export type TaskEffortLevel = (typeof TASK_EFFORT_LEVELS)[number];

/** Ladder ids, one per harness that has an effort setting. */
export type EffortLadderId = "claude-code" | "codex";

/**
 * Each harness's own effort vocabulary, lowest first. Names are the harness's,
 * not a shared scale: positions on two ladders are not comparable.
 */
export const EFFORT_LADDERS: Readonly<Record<EffortLadderId, readonly string[]>> = Object.freeze({
  "claude-code": Object.freeze(["low", "medium", "high", "xhigh", "max"]),
  codex: Object.freeze(["minimal", "low", "medium", "high", "xhigh"]),
});

/**
 * A provider-reported effort, normalized for storage: trimmed, lower-case, a
 * short token. Anything else is not evidence and is dropped (the run keeps
 * effort unknown rather than holding a guess).
 */
export function normalizeReportedEffort(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(v) || v === EFFORT_UNKNOWN) return undefined;
  return v;
}

/** What one assistant would run this task at, and why. Shadow: nothing passes it to a provider. */
export interface EffortChoice {
  assistantId: string;
  /** The ladder the level belongs to. Absent when the assistant's harness has none. */
  ladder?: EffortLadderId;
  /** The chosen level on `ladder`. Absent when nothing can be chosen. */
  effort?: string;
  /** How the level was reached: the profile's rule, a workspace pin, or none. */
  basis: "profile-rule" | "workspace-config" | "no-ladder";
  reason: string;
}

export interface EffortPlan {
  version: typeof EFFORT_CHOICE_VERSION;
  /**
   * Always `shadow`: no adapter is handed an effort by the plane from this plan.
   * It is recorded so an audit can compare what the profile would choose with
   * what each run reported.
   */
  mode: "shadow";
  profile: RoutingProfile;
  /** The level name the profile rule picked before it was placed on each ladder. */
  level: TaskEffortLevel;
  rule: string;
  choices: EffortChoice[];
}

/**
 * The profile → level rule, `effort-choice-v2`. Every level it can name is on
 * both ladders, so placing it never needs a cross-ladder equivalence.
 *
 *  - `best-quality` → high
 *  - `fastest`, `lowest-tokens`, `preserve-quota` → low
 *  - `auto` → from the task's size: hard → high, small and normal → medium. A request that asks for
 *    speed or low cost itself → low, unless it is hard. Until v2 this read the coding weight, so a typo
 *    fix ran at high and an architecture question at medium.
 */
export function effortLevelFor(
  profile: RoutingProfile,
  classification: Pick<TaskClassification, "weights">,
  task: SizedTask,
): { level: EffortPlan["level"]; rule: string } {
  switch (profile) {
    case "best-quality":
      return { level: "high", rule: "profile best-quality → high" };
    case "fastest":
    case "lowest-tokens":
    case "preserve-quota":
      return { level: "low", rule: `profile ${profile} → low` };
    default: {
      const w = classification.weights;
      if (task.size === "hard") return { level: "high", rule: `profile auto, hard task (${task.rule}) → high` };
      if (w.speed > w.coding || w.cost > w.coding) {
        return { level: "low", rule: `profile auto, ${w.speed >= w.cost ? "speed" : "cost"} outweighs coding → low` };
      }
      return { level: "medium", rule: `profile auto, ${task.size} task (${task.rule}) → medium` };
    }
  }
}

/**
 * The effort one assistant would get. `pinned` is a level the workspace config
 * already hands that assistant's adapter (OpenRouter's `reasoningEffort`): the
 * plan reports the pin and does not pretend a profile could move it.
 */
export function chooseEffort(input: {
  assistantId: string;
  ladder?: EffortLadderId;
  level: EffortPlan["level"];
  pinned?: string;
}): EffortChoice {
  if (input.pinned !== undefined) {
    return {
      assistantId: input.assistantId,
      ...(input.ladder ? { ladder: input.ladder } : {}),
      effort: input.pinned,
      basis: "workspace-config",
      reason: `the workspace config pins this assistant's effort to ${input.pinned}; a profile does not move it`,
    };
  }
  if (!input.ladder) {
    return {
      assistantId: input.assistantId,
      basis: "no-ladder",
      reason: "this assistant's harness has no effort ladder the plane knows, so no effort is chosen",
    };
  }
  const ladder = EFFORT_LADDERS[input.ladder];
  if (!ladder.includes(input.level)) {
    return {
      assistantId: input.assistantId,
      ladder: input.ladder,
      basis: "no-ladder",
      reason: `level ${input.level} is not on the ${input.ladder} ladder`,
    };
  }
  return {
    assistantId: input.assistantId,
    ladder: input.ladder,
    effort: input.level,
    basis: "profile-rule",
    reason: `${input.level} on the ${input.ladder} ladder (${ladder.join(" < ")})`,
  };
}

/**
 * The effort a plan hands a Claude Code assistant at launch (P1-5 follow-up, opt-in). Only a
 * `profile-rule` choice on the `claude-code` ladder qualifies: a workspace pin is already applied
 * by its own adapter, a Codex level travels only with its model (`TaskSizeDecision.effort`), and a
 * value off the ladder is never passed on.
 */
export function plannedClaudeEffort(plan: Pick<EffortPlan, "choices"> | undefined, assistantId: string): string | undefined {
  const choice = plan?.choices?.find((c) => c.assistantId === assistantId);
  if (!choice || choice.ladder !== "claude-code" || choice.basis !== "profile-rule") return undefined;
  return isClaudeEffort(choice.effort) ? choice.effort : undefined;
}

/** A level on the Codex ladder (`model_reasoning_effort`). */
export function isCodexEffort(value: unknown): value is string {
  return typeof value === "string" && EFFORT_LADDERS.codex.includes(value);
}

/** A level on the Claude Code ladder (`--effort low|medium|high|xhigh|max`). */
export function isClaudeEffort(value: unknown): value is string {
  return typeof value === "string" && EFFORT_LADDERS["claude-code"].includes(value);
}
