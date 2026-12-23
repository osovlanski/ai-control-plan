import type { LabEvidenceStore } from "../provider-lab/evidence-store.js";
import { compareLedger, type LedgerPolicy } from "./operator-ledger-choice.js";
import { decomposePrompt, phaseIntent } from "./operator-decomposition.js";
import type { JointRouteInput } from "./operator-joint-routing.js";
import { previewPromptPlan, type PlannerInput } from "./operator-planner.js";
import { profilePolicy, type OptimizationProfile } from "./operator-profiles.js";
import { compareSubtask, type LabVector, type SubtaskPolicy } from "./operator-vector-choice.js";

type Phase = "code" | "tests" | "review" | "docs";
type Slot = "single" | Phase;
type Evidence = Pick<JointRouteInput, "suite" | "proposals" | "trials"> & {
  vectors: readonly LabVector[];
  baseline: SubtaskPolicy;
};

interface PlanInput<B> extends Pick<PlannerInput, "runs" | "tasks" | "maxChildren"> {
  context: Omit<JointRouteInput, "suite" | "proposals" | "trials">;
  files?: Partial<Record<"code" | "tests" | "docs", string>>;
  evidence: Partial<Record<Slot, B>>;
  optimize?: OptimizationProfile;
  childProfiles?: Partial<Record<Phase, OptimizationProfile>>;
}

export type OptimizedPlanInput = PlanInput<Evidence>;
export type LedgerPlanInput = PlanInput<{ suite: JointRouteInput["suite"]; policy: LedgerPolicy }>;

export function previewOptimizedPlan(args: OptimizedPlanInput) {
  return preview(args, (context, { suite, trials, proposals, vectors, baseline }, profile) => {
    const policy = profilePolicy(profile, baseline);
    return { policy, comparison: compareSubtask({ ...context, suite, trials, proposals }, vectors, policy) };
  });
}

/** Scope the receipt set to the slot. Only the parent supplies authority and routing context. */
export function previewLedgerPlan(args: LedgerPlanInput, store: LabEvidenceStore) {
  return preview(args, (context, { suite, policy: pins }, profile) => {
    const policy = profilePolicy(profile, pins.preference);
    return { policy, comparison: compareLedger(store, { ...context, suite }, { ...pins, preference: policy }) };
  });
}

const defaults: Record<Slot, OptimizationProfile> = {
  single: "balanced", code: "balanced", tests: "background", review: "quality", docs: "economy",
};

/** Advisory only. Child snapshots share the parent's pins, policy, clock,
 * approvals, observations and budget. Never accept replacement intents. */
function preview<B, C extends ReturnType<typeof compareSubtask> & { reason?: string }>(
  args: PlanInput<B>,
  compare: (context: PlanInput<B>["context"], batch: B, profile: OptimizationProfile) =>
    { policy: SubtaskPolicy; comparison: C },
) {
  const { context, maxChildren, files, runs, tasks } = args;
  const { intent, workspace, runAs, observations, nowMs } = context;
  const { summary, steps } = decomposePrompt(intent.goal, maxChildren);
  const shadow: Record<string, ReturnType<typeof compareSubtask>> = {};
  function evaluate(id: Slot, goal: string) {
    const override = id === "single" ? undefined : args.childProfiles?.[id];
    const profile = args.optimize === "critical" ? "critical" : override ?? args.optimize ?? defaults[id];
    const batch = args.evidence[id];
    if (!batch) return { id, profile, reason: "missing-batch", comparison: null } as const;
    const { policy, comparison } = compare({ ...context, intent: { ...intent, goal } }, batch, profile);
    shadow[id] = comparison;
    return { id, profile, policy, comparison, reason: comparison.proposed ? "ranked"
      : comparison.reason === "no-clear-winner" ? "no-clear-winner" : "no-eligible-vector" } as const;
  }
  const decisions = [evaluate("single", summary),
    ...steps.map(step => evaluate(step.id, phaseIntent(step.id, step.goal)))];
  const plan = previewPromptPlan({
    prompt: intent.goal, maxChildren, workspace, runAs, nowMs, observations, shadow, runs, tasks, files,
  });
  return { mode: "shadow", decisions, plan } as const;
}
