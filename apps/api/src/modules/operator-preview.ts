import { classifyTask, effortLevelFor, redactSecrets, sizeOf, winnerClarity, type SizedTask, type TaskEffortLevel, type TaskIntent } from "@agent-plane/core";
import type { PreviewRecommender } from "./operator-preview-models.js";
import { PHASE_PROFILES, decomposePrompt, phaseIntent } from "./operator-decomposition.js";
import { previewPromptPlan } from "./operator-planner.js";

/** Longest goal the preview reads. Same bound as the CLI `/plan` and `decomposePrompt`. */
export const OPERATOR_PREVIEW_MAX_GOAL = 4096;

type Effort = TaskEffortLevel;
/** The level one assistant's own size table gives (`ownEffort`), where it differs from the plan's. */
export type AssistantEffort = (assistantId: string, profile: TaskIntent["profile"], task: SizedTask, level: Effort) => Effort;
type Phase = {
  /** The whole request, scored as one task. */
  id: "single" | "code" | "tests" | "review" | "docs";
  effort: Effort | null;
  modelStatus: "ranked" | "no-clear-winner" | "no-evidence" | "withheld-classification";
  proposal: { assistantId: string; model: string; effort: Effort | null } | null;
  /** Newest prior observation behind a ranked proposal. */
  evidenceAt?: string;
};

/**
 * Read-only projection of the Operator's shadow plan for one goal (API 2.40). It is the plane's own
 * answer: decomposition, effort hints and the single/split/none recommendation come from the same
 * functions `/plan` uses, and nothing here selects, ranks or reserves a model.
 *
 * Slice 2b: when the server passes a `recommend` function (operator-preview-models.ts), each part
 * that is not withheld is scored by K13 in shadow. `ranked` carries a proposal; `no-clear-winner`
 * means the leader's margin is under CLEAR_WINNER_MARGIN, so no proposal is made. Without it, every
 * part is `no-evidence`. The single/split recommendation still has no scoped snapshot, so it stays
 * `none / no-baseline-route`. Nothing here reads a task, calls a provider or writes. Goal text is
 * data: it is matched, never executed.
 */
export function operatorPreview(goal: string, nowMs: number, recommend?: PreviewRecommender, effortOn: AssistantEffort = (_id, _profile, _task, level) => level) {
  if (!goal.trim() || goal.length > OPERATOR_PREVIEW_MAX_GOAL) throw new Error("Invalid goal");
  const { summary, steps, reason: decomposition } = decomposePrompt(goal);
  // The legacy classifier can label a whole request "review" only because it ends in a review. Never
  // let that approve an edit: a model is withheld for any edit whose classification is not coding.
  const hint = (id: Phase["id"], text: string, edit: boolean, own = text): Phase => {
    // Each phase is scored under its own profile (PHASE_PROFILES); the whole request keeps `auto`.
    const intent: TaskIntent = { goal: text, profile: id === "single" ? "auto" : PHASE_PROFILES[id], constraints: [] };
    const classification = classifyTask(intent);
    // A docs phase writes text, so `general` is its honest kind; only a review label is never
    // allowed to cover an edit.
    const allowed = id === "docs" ? classification.taskKind !== "review" : classification.taskKind === "coding";
    if (edit && !allowed) return { id, effort: null, modelStatus: "withheld-classification", proposal: null };
    // The size is read from the part's own words, as at launch, not from the verb added for the classifier.
    const task = sizeOf({ ...intent, goal: own });
    const effort = effortLevelFor(intent.profile, classification, task).level;
    const rec = recommend?.(intent);
    if (!rec) return { id, effort, modelStatus: "no-evidence", proposal: null };
    // Speed and price say nothing about whether a model can do the work, so a coding or review part
    // needs quality evidence (the `coding` dimension, from a coding or a general index). A docs part, or another read-only request, does not.
    const needsCoding = id === "single" ? classification.taskKind === "coding" || classification.taskKind === "review" : id !== "docs";
    const clarity = winnerClarity(rec, { requires: needsCoding ? ["coding"] : [] });
    const winner = clarity.status === "ranked" ? rec.candidates.find(c => c.label === clarity.winner) : undefined;
    if (!winner) return { id, effort, modelStatus: clarity.status === "ranked" ? "no-evidence" : clarity.status, proposal: null };
    const seen = winner.dimensions.map(d => d.prior?.observedAt).filter((t): t is string => !!t).sort();
    return {
      id, effort, modelStatus: "ranked",
      proposal: { assistantId: String(winner.assistantId), model: winner.selector, effort: effortOn(String(winner.assistantId), intent.profile, task, effort) },
      ...(seen.length ? { evidenceAt: seen[seen.length - 1] } : {}),
    };
  };
  const hasEdit = steps.some(s => !s.readOnly);
  const single = hint("single", summary, hasEdit);
  const children = steps.map(s => ({ step: s, ...hint(s.id, phaseIntent(s.id, s.goal), !s.readOnly, s.goal) }));

  // No scoped snapshot: previewPromptPlan sees no observations and no shadow choices, so it can only
  // answer `none`. Using it keeps the recommendation vocabulary in one place.
  const plan = previewPromptPlan({ prompt: goal, nowMs, workspace: "preview", runAs: "plane", observations: [], shadow: {}, runs: [], tasks: [] });

  const row = (p: Phase) => ({ effort: p.effort, modelStatus: p.modelStatus, proposal: p.proposal });
  const evidence = [single, ...children].map(p => p.evidenceAt).filter((t): t is string => !!t).sort();
  return {
    mode: "shadow" as const,
    executes: false as const,
    evidenceAsOf: evidence.length ? evidence[evidence.length - 1]! : null,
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
