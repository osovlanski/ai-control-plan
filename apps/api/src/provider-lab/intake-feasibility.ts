import { createHash } from "node:crypto";
import { classifyTaskV1, TASK_KINDS, type TaskKind } from "@agent-plane/core";
import { hasHebrewGeneralGoal, TASK_SHADOW_GOAL_LIMIT } from "../modules/task-shadow-eligibility.js";
import { cases, timeouts } from "./gemini-experiment.js";
import { intakePlan } from "./intake.js";
import { fitKinds, normalizeGoal } from "./intake-linear.js";
import { training } from "./intake-training.js";
import { ollamaCases } from "./run-ollama.js";

const english: Record<TaskKind, string[]> = {
  coding: [
    "Add validation to the webhook receiver", "Fix rounding in the cart",
    "Write tests for timezone conversion", "Implement a dark theme",
  ],
  review: [
    "Review the caching strategy", "Audit the server permissions",
    "Critique my deployment proposal", "Check this diff for concurrency bugs",
  ],
  research: [
    "Compare two scheduling libraries", "Explain why the build hung",
    "Investigate missing events", "Find out what caused the crash",
  ],
  general: [
    "Publish the release notes", "Draft a message about the outage",
    "Schedule the weekly meeting", "Translate this article into French",
  ],
};

export const cohorts = [
  { name: "Shared Hebrew and mixed", items: cases },
  { name: "Additional Hebrew", items: ollamaCases.slice(cases.length) },
  { name: "English controls", items: TASK_KINDS.flatMap(kind => english[kind].map((goal, i) =>
    ({ id: `en-${kind}-${i + 1}`, kind, goal }))) },
];

export function checkSplit(train: string[], evaluation: string[]) {
  const all = [...train, ...evaluation].map(normalizeGoal);
  if (all.includes("") || new Set(all).size !== all.length) throw new Error("Empty or repeated intake example.");
}

export function evaluateKinds() {
  const train = Object.values(training).flat();
  checkSplit(train, cohorts.flatMap(group => group.items.map(item => item.goal)));
  const start = performance.now();
  const model = fitKinds(training);
  const fitMs = performance.now() - start;
  const plan = intakePlan();
  const observations = plan.trials.map(({ goal, timeoutMs, caseId }) => {
    const before = performance.now();
    const prediction = model.predict(goal);
    return { caseId, timeoutMs, prediction, elapsedMs: performance.now() - before };
  });
  const times = observations.map(o => o.elapsedMs).sort((a, b) => a - b);
  const results = cohorts.map(({ name, items }) => {
    const rows = items.map(({ id, kind, goal }) => {
      const baseline = classifyTaskV1(goal);
      const predicted = model.predict(goal);
      const eligible = goal.length <= TASK_SHADOW_GOAL_LIMIT && hasHebrewGeneralGoal(goal, baseline);
      return { id, kind, baseline, predicted, scoped: eligible ? predicted : baseline };
    });
    return {
      name, total: rows.length,
      rules: rows.filter(r => r.baseline === r.kind).length,
      linear: rows.filter(r => r.predicted === r.kind).length,
      scoped: rows.filter(r => r.scoped === r.kind).length,
      gains: rows.filter(r => r.predicted === r.kind && r.baseline !== r.kind).map(r => r.id),
      losses: rows.filter(r => r.predicted !== r.kind && r.baseline === r.kind).map(r => r.id),
      misses: rows.filter(r => r.predicted !== r.kind).map(r => `${r.id} (${r.kind} → ${r.predicted})`),
    };
  });
  return {
    results, trainingCount: train.length,
    trainingDigest: createHash("sha256").update(JSON.stringify(training)).digest("hex"),
    corpusDigest: plan.experiment.casesDigest,
    grams: model.grams, weightBytes: model.weightBytes, fitMs,
    p50: times[Math.ceil(times.length * .5) - 1]!, p95: times[Math.ceil(times.length * .95) - 1]!,
    observations,
  };
}

export function feasibilityReport() {
  const run = evaluateKinds();
  return [
    "# Offline task-kind feasibility", "",
    "Task kind only. Approval suggestions are unmeasured. No routing decision.", "",
    "| Corpus | Rules v1 | Character model | Model gains | Model regressions | Hebrew fallback |",
    "|---|---|---|---|---|---|",
    ...run.results.map(r => `| ${r.name} | ${r.rules}/${r.total} | ${r.linear}/${r.total} | ${r.gains.length} | ${r.losses.join(", ") || "None"} | ${r.scoped}/${r.total} |`),
    "", "Exploratory fallback uses the model only on eligible Hebrew goals labeled general by rules v1.",
    "", ...run.results.map(r => `- ${r.name} misses — ${r.misses.join(", ") || "None"}`),
    "", `Training on ${run.trainingCount} synthetic examples took ${run.fitMs.toFixed(2)} ms.`,
    `The ${run.grams} features use ${run.weightBytes} bytes of numeric weights, excluding keys, maps and the Node runtime.`,
    `Shared plan · ${run.observations.length} in-process predictions · p50 ${run.p50.toFixed(3)} ms · p95 ${run.p95.toFixed(3)} ms.`,
    ...timeouts.map(deadline => {
      const arm = run.observations.filter(o => o.timeoutMs === deadline);
      return `- ${deadline / 1000}s · ${arm.filter(o => o.elapsedMs > deadline).length}/${arm.length} over deadline`;
    }),
    "", `Training SHA-256 ${run.trainingDigest}`, `Shared corpus SHA-256 ${run.corpusDigest}`, "",
  ].join("\n");
}
