// pnpm --filter @agent-plane/api exec node --import tsx src/bin/operator-planner.ts
import { mobilePlannerExample, plannerExample } from "../modules/operator-planner-example.js";
import { previewPlan, previewPromptPlan } from "../modules/operator-planner.js";

const fixture = plannerExample();
for (const prompt of ["Fix one typo in the parser.", fixture.prompt]) {
  const { mode, recommendation, reason, comparisonMetric, single, children, split } = previewPlan({ ...fixture, prompt });
  console.log(JSON.stringify({
    mode, prompt, recommendation, reason, comparisonMetric,
    single: { proposed: single.proposed, spend: single.estimate?.spend },
    children: children.map(({ id, goal, file, dependsOn, verification, proposed, estimate }) =>
      ({ id, goal, file, dependsOn, verification, proposed, spend: estimate?.spend })),
    overhead: split?.overhead, totals: split?.totals, warnings: split?.warnings,
  }, null, 2));
}

for (const language of ["en", "he"] as const) {
  const input = mobilePlannerExample(language);
  const { recommendation, reason, children, split } = previewPromptPlan(input);
  console.log(JSON.stringify({
    prompt: input.prompt, recommendation, reason,
    children: children.map(({ id, goal, file, readOnly, dependsOn, verification, proposed }) =>
      ({ id, goal, file, readOnly, dependsOn, verification, proposed })),
    totals: split?.totals,
  }, null, 2));
}
