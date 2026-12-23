import { classifyTask, effortLevelFor, redactSecrets, type TaskIntent } from "@agent-plane/core";
import { PHASE_PROFILES, decomposePrompt, phaseIntent } from "./operator-decomposition.js";
import { previewPromptPlan } from "./operator-planner.js";

/** Longest goal the preview reads. Same bound as the CLI `/plan` and `decomposePrompt`. */
export const OPERATOR_PREVIEW_MAX_GOAL = 4096;

type Effort = "low" | "medium" | "high";
type Phase = {
  /** The whole request, scored as one task. */
  id: "single" | "code" | "tests" | "review" | "docs";
  effort: Effort | null;
  modelStatus: "no-evidence" | "withheld-classification";
};

/**
 * Read-only projection of the Operator's shadow plan for one goal (API 2.40). It is the plane's own
 * answer: decomposition, effort hints and the single/split/none recommendation come from the same
 * functions `/plan` uses, and nothing here selects, ranks or reserves a model.
 *
 * No live evidence source exists yet (no scoped snapshot generator), so no phase has a proposal and
 * the recommendation is `none / no-baseline-route`. Phase 1 never reads a snapshot, a task, the
 * database or a provider, and never writes. Goal text is data: it is matched, never executed.
 */
export function operatorPreview(goal: string, nowMs: number) {
  if (!goal.trim() || goal.length > OPERATOR_PREVIEW_MAX_GOAL) throw new Error("Invalid goal");
  const { summary, steps, reason: decomposition } = decomposePrompt(goal);
  // The legacy classifier can label a whole request "review" only because it ends in a review. Never
  // let that approve an edit: a model is withheld for any edit whose classification is not coding.
  const hint = (id: Phase["id"], text: string, edit: boolean): Phase => {
    // Each phase is scored under its own profile (PHASE_PROFILES); the whole request keeps `auto`.
    const intent: TaskIntent = { goal: text, profile: id === "single" ? "auto" : PHASE_PROFILES[id], constraints: [] };
    const classification = classifyTask(intent);
    // A docs phase writes text, so `general` is its honest kind; only a review label is never
    // allowed to cover an edit.
    const allowed = id === "docs" ? classification.taskKind !== "review" : classification.taskKind === "coding";
    return edit && !allowed
      ? { id, effort: null, modelStatus: "withheld-classification" }
      : { id, effort: effortLevelFor(intent.profile, classification).level, modelStatus: "no-evidence" };
  };
  const hasEdit = steps.some(s => !s.readOnly);
  const single = hint("single", summary, hasEdit);
  const children = steps.map(s => ({ step: s, ...hint(s.id, phaseIntent(s.id, s.goal), !s.readOnly) }));

  // No scoped snapshot: previewPromptPlan sees no observations and no shadow choices, so it can only
  // answer `none`. Using it keeps the recommendation vocabulary in one place.
  const plan = previewPromptPlan({ prompt: goal, nowMs, workspace: "preview", runAs: "plane", observations: [], shadow: {}, runs: [], tasks: [] });

  const row = (p: Phase) => ({ effort: p.effort, modelStatus: p.modelStatus, proposal: null });
  return {
    mode: "shadow" as const,
    executes: false as const,
    evidenceAsOf: null,
    decomposition,
    recommendation: plan.recommendation,
    reason: plan.reason,
    single: row(single),
    phases: children.map(c => ({
      id: c.id as "code" | "tests" | "review" | "docs",
      goal: redactSecrets(c.step.goal).slice(0, 500),
      readOnly: c.step.readOnly,
      dependsOn: c.step.dependsOn as string[],
      check: c.step.verification,
      ...row(c),
    })),
  };
}
