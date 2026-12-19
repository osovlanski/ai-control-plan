import { createHash } from "node:crypto";
import { classifyTaskV1, TASK_KINDS } from "@agent-plane/core";
import { hasHebrewGeneralGoal, TASK_SHADOW_GOAL_LIMIT } from "../modules/task-shadow-eligibility.js";
import { checkSplit, cohorts } from "./intake-feasibility.js";
import { holdout } from "./intake-holdout.js";
import { fitKinds } from "./intake-linear.js";
import { training } from "./intake-training.js";

const sizes = { he: 10, mixed: 8, en: 7 } as const;
const languages = ["he", "mixed", "en"] as const;

export function validationCases() {
  const rows = languages.flatMap(language => TASK_KINDS.flatMap(expected => {
    const goals = holdout[language][expected];
    if (goals.length !== sizes[language]) throw new Error("Unexpected holdout cell size.");
    return goals.map((goal, index) => {
      const hebrew = /\p{Script=Hebrew}/u.test(goal);
      const latin = /\p{Script=Latin}/u.test(goal);
      if (hebrew !== (language !== "en") || latin !== (language !== "he")) {
        throw new Error("Holdout language mismatch.");
      }
      return { id: `${language}-${expected}-${index + 1}`, language, expected, goal };
    });
  }));
  checkSplit([...Object.values(training).flat(), ...cohorts.flatMap(c => c.items.map(i => i.goal))],
    rows.map(row => row.goal));
  return rows;
}

export function validateIntake() {
  const cases = validationCases();
  const model = fitKinds(training);
  return cases.map(({ id, language, expected, goal }) => {
    const rules = classifyTaskV1(goal);
    const linear = model.predict(goal);
    const eligible = goal.length <= TASK_SHADOW_GOAL_LIMIT && hasHebrewGeneralGoal(goal, rules);
    const fallback = eligible ? linear : rules;
    return { id, language, expected, rules, linear, eligible, fallback };
  });
}

type Prediction = ReturnType<typeof validateIntake>[number];

export function summary(rows: Prediction[]) {
  const correct = (field: "rules" | "linear" | "fallback") => rows.filter(r => r[field] === r.expected).length;
  return {
    total: rows.length, eligible: rows.filter(r => r.eligible).length,
    rules: correct("rules"), linear: correct("linear"), fallback: correct("fallback"),
    gains: rows.filter(r => r.fallback === r.expected && r.rules !== r.expected).length,
    losses: rows.filter(r => r.fallback !== r.expected && r.rules === r.expected).length,
  };
}

function tableRow(label: string, rows: Prediction[]) {
  const s = summary(rows);
  return `| ${label} | ${s.total} | ${s.eligible} | ${s.rules} | ${s.linear} | ${s.fallback} | ${s.gains} | ${s.losses} |`;
}

export function validationReport() {
  const rows = validateIntake();
  const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  return [
    "# Offline intake validation", "",
    "Correct task kinds per group. Gains and losses compare the Hebrew fallback with rules v1.",
    "Language and expected-kind rows are separate breakdowns of the same 100 goals.", "",
    "| Group | Goals | Eligible | Rules | Model | Fallback | Gains | Losses |",
    "|---|---|---|---|---|---|---|---|",
    tableRow("All", rows),
    tableRow("Eligible only", rows.filter(r => r.eligible)),
    ...languages.map(lang => tableRow(lang, rows.filter(r => r.language === lang))),
    ...TASK_KINDS.map(kind => tableRow(kind, rows.filter(r => r.expected === kind))),
    "", "## Fallback mistakes", "",
    "| Case | Expected | Rules | Fallback | Eligible |",
    "|---|---|---|---|---|",
    ...rows.filter(r => r.fallback !== r.expected).map(r =>
      `| ${r.id} | ${r.expected} | ${r.rules} | ${r.fallback} | ${r.eligible ? "yes" : "no"} |`),
    "", "Synthetic goals. No approval predictions or production decisions.",
    `Training SHA-256 ${digest(training)}`, `Holdout SHA-256 ${digest(holdout)}`, "",
  ].join("\n");
}
