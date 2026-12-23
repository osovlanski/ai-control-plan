import {
  classifyTaskV1, criticalPath, estimateParent, estimateRun, isOperatorObservation, isOperatorTarget,
  operatorEvidence, selectCohort, type HistoricalRun, type HistoricalTask, type OperatorTarget, type TaskKind,
} from "@agent-plane/core";
import { decomposePrompt, phaseIntent } from "./operator-decomposition.js";
import { DEFAULT_MAX_SUBTASKS } from "./subtasks.js";

// Structural projection of a shadow result. Routing owns selection and all policy exclusions.
interface ShadowChoice {
  mode: "shadow";
  taskKind: TaskKind;
  proposed: { target: OperatorTarget; effort: string | null } | null;
}

export interface PlannerInput {
  prompt: string;
  maxChildren?: number;
  workspace: string;
  runAs: OperatorTarget["runAs"];
  nowMs: number;
  observations: readonly unknown[];
  /** "single" for the summary, then one per checklist ID. */
  shadow: Readonly<Record<string, ShadowChoice>>;
  /** Sanitized history from this workspace and lane, as supplied to the existing estimators. */
  runs: readonly HistoricalRun[];
  tasks: readonly HistoricalTask[];
}

function checkWrite(file: string, writes: string[]) {
  // Only literal, canonical repository-relative files. Fail closed on case and file/directory aliases.
  if (!file.split("/").every(p => /^[a-zA-Z0-9_.-]+$/.test(p) && !p.endsWith("."))) {
    throw new Error("Invalid file path");
  }
  const path = file.toLowerCase();
  if (writes.some(w => w === path || w.startsWith(path + "/") || path.startsWith(w + "/"))) {
    throw new Error("Conflicting writes");
  }
  writes.push(path);
}

function checklist(prompt: string, cap = DEFAULT_MAX_SUBTASKS) {
  if (!Number.isInteger(cap) || cap < 1 || cap > 100) throw new Error("Invalid child cap");
  const [summary, header, ...lines] = prompt.trim().split(/\r?\n/);
  if (!summary?.trim() || (header !== undefined && (header !== "Checklist:" || !lines.length))) {
    throw new Error("Expected a summary and optional Checklist:");
  }
  if (lines.length > cap) throw new Error("Child cap exceeded");
  const ids = new Set<string>();
  const writes: string[] = [];
  const steps = lines.map(line => {
    if (!line.startsWith("- ")) throw new Error("Expected a flat checklist without nesting");
    const [id, goal, file, dependencies, verification, extra] = line.slice(2).split("|").map(s => s.trim());
    if (!id || !goal || !file || !dependencies || !verification || extra !== undefined ||
        !/^[a-z][a-z0-9-]*$/.test(id) || id === "single" || ids.has(id)) {
      throw new Error("Invalid step or duplicate ID");
    }
    ids.add(id);
    checkWrite(file, writes);
    const dependsOn = dependencies === "-" ? [] : dependencies.split(",").map(d => d.trim());
    return { id, goal, file, dependsOn, verification };
  });
  for (const { id, dependsOn } of steps) {
    if (dependsOn.includes(id)) throw new Error("Dependency cycle");
    if (dependsOn.some(d => !ids.has(d)) || new Set(dependsOn).size !== dependsOn.length) {
      throw new Error("Invalid sibling dependency");
    }
  }
  // Validate topology before estimation. criticalPath skips cycle checks when a weight is unknown.
  const weight = { low: 0, typical: 0, high: 0 };
  if (criticalPath(steps.map(step => ({ ...step, weight }))).cycle) throw new Error("Dependency cycle");
  return { summary: summary.trim(), steps };
}

/** Advisory only. No planner run, task creation, scheduling, reservation or approval. */
export function previewPlan(input: PlannerInput) {
  const { summary, steps } = checklist(input.prompt, input.maxChildren);
  return assessPlan(input, summary, steps);
}

/** Inspect a prose proposal even when the caller cannot establish the write set yet. */
export function previewPromptPlan(input: PlannerInput & { files?: Partial<Record<"code" | "tests" | "docs", string>> }) {
  const { summary, steps, reason } = decomposePrompt(input.prompt, input.maxChildren);
  const writes: string[] = [];
  const prepared = steps.map(step => {
    const file = step.id === "review" ? null : input.files?.[step.id] ?? null;
    if (file !== null) checkWrite(file, writes);
    return { ...step, file };
  });
  const missing = prepared.some(s => !s.readOnly && s.file === null);
  return { decomposition: reason, ...assessPlan(input, summary, prepared, missing, step => phaseIntent(step.id, step.goal)) };
}

function assessPlan<T extends { id: string; goal: string; dependsOn: string[] }>(
  input: PlannerInput, summary: string, steps: T[], missingWrites = false,
  classificationGoal: (step: T) => string = step => step.goal,
) {
  const { nowMs, observations, shadow, workspace, runAs } = input;
  const asOf = new Date(nowMs).toISOString();
  if (!Array.isArray(observations) || !Array.from(observations).every(o =>
    isOperatorObservation(o) && o.target.workspace === workspace && o.target.runAs === runAs)) {
    throw new Error("Invalid or out-of-scope observation batch");
  }

  function assess(id: string, goal: string) {
    const taskKind = classifyTaskV1(goal);
    const choice = Object.hasOwn(shadow, id) ? shadow[id] : undefined;
    if (choice && (choice.mode !== "shadow" || choice.taskKind !== taskKind)) {
      throw new Error("Invalid shadow result");
    }
    const unavailable = { taskKind, proposed: null, estimate: null, comparable: false };
    if (!choice?.proposed) return { ...unavailable, evidence: "no-candidate" };
    const { target, effort } = choice.proposed;
    if (!isOperatorTarget(target) || target.workspace !== workspace || target.runAs !== runAs) {
      throw new Error("Invalid or out-of-scope shadow target");
    }
    const evidence = operatorEvidence(target, observations, nowMs, effort);
    if (evidence !== "verified") return { ...unavailable, evidence };
    const { assistantId, provider, selector: model } = target;
    const subject = { assistantId, provider, model, taskKind, effort, modelSource: "shadow", effortSource: "shadow" };
    const history = input.runs.filter(r => r.provider === provider);
    const estimate = estimateRun(subject, history, {
      now: asOf, quota: { blockers: [], current: null }, capacity: { account: null, activeRuns: 0, limit: null },
      waitCondition: null, pendingApprovals: 0, approvalRequired: false,
    });
    // A run estimate may have high confidence from tokens but a price based on only one run.
    const comparable = estimate.confidence === "high" && estimate.spend.billing === target.accountKind &&
      selectCohort(subject, history, asOf).runs.every(r => r.costMethod !== "unknown" &&
        r.costUsd !== null && Number.isFinite(r.costUsd) && r.costUsd >= 0);
    return { taskKind, proposed: { target, effort }, evidence, estimate, comparable };
  }

  const single = assess("single", summary);
  const children = steps.map(step => ({ ...step, ...assess(step.id, classificationGoal(step)) }));
  // An absent child has no billing bucket. Never display a partial bucket as the split total.
  const split = missingWrites || children.length < 2 || children.some(c => !c.proposed) ? null : estimateParent(children.map(c => ({
    taskId: c.id, state: "preview", assistantId: c.proposed?.target.assistantId ?? null,
    taskKind: c.taskKind, dependsOn: c.dependsOn, estimate: c.estimate, actual: null, harness: true,
  })), input.tasks, { asOf, parentTaskId: "single" });

  const billing = single.estimate?.spend.billing;
  const metric = billing === "api" ? "apiUsd" : "apiEquivalentUsd";
  const baseline = single.estimate?.spend[metric];
  const total = split?.totals.spend[metric];
  function compare() {
    if (!single.proposed) return "no-baseline-route";
    if (missingWrites) return "unknown-writes";
    if (!split) return children.length < 2 ? "no-split" : "missing-route";
    if (children.some(c => c.estimate?.spend.billing !== billing)) return "mixed-billing";
    if (!single.comparable || children.some(c => !c.comparable) || split.totals.confidence !== "high" ||
        split.overhead.handoff.missing.length || split.overhead.retry.missing.length ||
        !baseline || !total) return "insufficient-evidence";
    return total.high < baseline.low ? "lower-cost-after-overhead" : "no-clear-saving";
  }
  const reason = compare();
  return {
    mode: "preview",
    recommendation: !single.proposed ? "none" : reason === "lower-cost-after-overhead" ? "split" : "single",
    reason, comparisonMetric: reason === "lower-cost-after-overhead" || reason === "no-clear-saving" ? metric : null,
    single, children,
    // Preserve overhead diagnostics without publishing an unsupported price.
    split: split && reason !== "lower-cost-after-overhead" && reason !== "no-clear-saving"
      ? { ...split, totals: null } : split,
  } as const;
}
