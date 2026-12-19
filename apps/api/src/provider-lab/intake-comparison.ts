import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { TASK_KINDS } from "@agent-plane/core";
import { assess, devCases, predictions, selectThreshold } from "./intake-abstention.js";
import { expandedTraining } from "./intake-expansion.js";
import { checkSplit, cohorts } from "./intake-feasibility.js";
import { fitKinds } from "./intake-linear.js";
import { training } from "./intake-training.js";
import { validationCases } from "./intake-validation.js";

// Existing labels from the separate Ollama workstream. Never invoke its
// runner or forward approval labels to the task-kind model.
function frozenCases(file: string, digest: string) {
  const bytes = readFileSync(new URL(`./fixtures/ollama-hebrew/${file}.json`, import.meta.url));
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("Changed evaluation fixture");
  const data = JSON.parse(bytes.toString("utf8")) as { cases: { id: string; goal: string; kind: string }[] };
  return data.cases.map(({ id, goal, kind }) => {
    const expected = TASK_KINDS.find(k => k === kind);
    if (!expected) throw new Error("Unknown fixture kind");
    return { id, goal, expected };
  });
}

export function comparisonSets() {
  const original = frozenCases("fixtures", "ff23ac329dfb102c4871a292eaa9e848a758b2904f1479071299ba6d47344a29");
  const pairs = frozenCases("protocol", "fa1a917a6d3bc1a4bab4bdbc178dea8d7b7d9c30461f3ef96a2243f09576ca08");
  const regression = validationCases();
  const evaluation = [...original, ...pairs];
  checkSplit(Object.values(expandedTraining).flat(), [
    ...cohorts.flatMap(c => c.items.map(i => i.goal)),
    ...[...devCases, ...regression, ...evaluation].map(c => c.goal),
  ]);
  return { regression, original, pairs, evaluation };
}

export function compareTraining() {
  const sets = comparisonSets();
  return [training, expandedTraining].map(examples => {
    const model = fitKinds(examples);
    const { selected } = selectThreshold(model);
    const groups = Object.entries(sets).map(([name, cases]) => {
      const rows = predictions(cases, model);
      const thresholds = [...new Set([0, 1.5, selected.minimum])];
      return { name, scores: thresholds.map(t => assess(rows, t)) };
    });
    return {
      count: Object.values(examples).flat().length, weightBytes: model.weightBytes,
      digest: createHash("sha256").update(JSON.stringify(examples)).digest("hex"),
      selected, groups,
    };
  });
}

export function comparisonReport() {
  const lines = ["# Offline task-kind comparison", "",
    "Evaluation combines original and pairs. Regression replays the 100 known goals.",
    "Margins are uncalibrated. Approval and routing are outside this experiment.", ""];
  for (const { count, digest, selected, groups, weightBytes } of compareTraining()) {
    lines.push(`## ${count} training goals`, "",
      `Development cutoff ${selected.minimum} · ${selected.correct}/${selected.total} correct · ${weightBytes} numeric weight bytes`,
      `Training SHA-256 ${digest}`, "",
      "| Set | Margin | Rules correct | Overrides | Withheld | Gains | Losses | Correct |",
      "|---|---|---|---|---|---|---|---|");
    for (const { name, scores } of groups) {
      for (const s of scores) {
        lines.push(`| ${name} | ${s.minimum} | ${s.baseline} | ${s.overrides} | ${s.withheld} | ${s.gains.length} | ${s.losses.length} | ${s.correct}/${s.total} |`);
      }
    }
    lines.push("");
    for (const { name, scores } of groups.filter(g => g.name === "evaluation" || g.name === "regression")) {
      for (const s of scores) {
        lines.push(`- ${name} regressions at ${s.minimum} — ${s.losses.join(", ") || "none"}`);
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}
