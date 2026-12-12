// pnpm --filter @agent-plane/api exec node --import tsx src/bin/operator-planner.ts
import { plannerExample } from "../modules/operator-planner-example.js";
import { previewPlan } from "../modules/operator-planner.js";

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
