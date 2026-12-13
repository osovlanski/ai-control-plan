import { decomposePrompt, phaseIntent } from "./operator-decomposition.js";
import type { JointRouteInput } from "./operator-joint-routing.js";
import { previewPromptPlan, type PlannerInput } from "./operator-planner.js";
import { profilePolicy, type OptimizationProfile } from "./operator-profiles.js";
import { compareSubtask, type LabVector, type SubtaskPolicy } from "./operator-vector-choice.js";

type Phase = "code" | "tests" | "review";
type Slot = "single" | Phase;
type Evidence = Pick<JointRouteInput, "suite" | "proposals" | "trials"> & {
  vectors: readonly LabVector[];
  baseline: SubtaskPolicy;
};

export interface OptimizedPlanInput extends Pick<PlannerInput, "runs" | "tasks" | "maxChildren"> {
  context: Omit<JointRouteInput, "suite" | "proposals" | "trials">;
  files?: Partial<Record<"code" | "tests", string>>;
  evidence: Partial<Record<Slot, Evidence>>;
  optimize?: OptimizationProfile;
  childProfiles?: Partial<Record<Phase, OptimizationProfile>>;
}

const defaults: Record<Slot, OptimizationProfile> = {
  single: "balanced", code: "balanced", tests: "background", review: "quality",
};

/** Advisory only. Child snapshots share the parent's pins, policy, clock,
 * approvals, observations and budget. Never accept replacement intents. */
export function previewOptimizedPlan(args: OptimizedPlanInput) {
  const { context, maxChildren, files, runs, tasks } = args;
  const { intent, workspace, runAs, observations, nowMs } = context;
  const { summary, steps } = decomposePrompt(intent.goal, maxChildren);
  const shadow: Record<string, ReturnType<typeof compareSubtask>> = {};
  function evaluate(id: Slot, goal: string) {
    const override = id === "single" ? undefined : args.childProfiles?.[id];
    const profile = args.optimize === "critical" ? "critical" : override ?? args.optimize ?? defaults[id];
    const batch = args.evidence[id];
    if (!batch) return { id, profile, reason: "missing-batch", comparison: null } as const;
    const { suite, trials, proposals, vectors, baseline } = batch;
    const policy = profilePolicy(profile, baseline);
    const comparison = compareSubtask({
      ...context, suite, trials, proposals, intent: { ...intent, goal },
    }, vectors, policy);
    shadow[id] = comparison;
    return { id, profile, policy, reason: comparison.proposed ? "ranked" : "no-eligible-vector", comparison } as const;
  }
  const decisions = [evaluate("single", summary),
    ...steps.map(step => evaluate(step.id, phaseIntent(step.id, step.goal)))];
  const plan = previewPromptPlan({
    prompt: intent.goal, maxChildren, workspace, runAs, nowMs, observations, shadow, runs, tasks, files,
  });
  return { mode: "shadow", decisions, plan } as const;
}
