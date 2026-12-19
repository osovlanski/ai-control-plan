import { assess, devCases, predictions, selectThreshold } from "../provider-lab/intake-abstention.js";
import { checkSplit, cohorts } from "../provider-lab/intake-feasibility.js";
import { training } from "../provider-lab/intake-training.js";
import { validationCases } from "../provider-lab/intake-validation.js";

if (process.argv.length !== 2) throw new Error("Offline only. This command takes no arguments.");
const regression = validationCases();
checkSplit([...Object.values(training).flat(), ...cohorts.flatMap(c => c.items.map(i => i.goal)),
  ...regression.map(r => r.goal)], devCases.map(r => r.goal));

const { selected, sweep } = selectThreshold();
const rows = predictions(regression);
const before = assess(rows, 0);
const after = assess(rows, selected.minimum);
console.log("# Offline task-kind abstention\n");
console.log(`Selected logit margin ${selected.minimum}. Scores are uncalibrated. Approval is unmeasured.\n`);
console.log("| Data | Margin | Rules correct | Eligible | Overrides | Withheld | Gains | Losses | Correct |");
console.log("|---|---|---|---|---|---|---|---|---|");
function print(label: string, s: ReturnType<typeof assess>) {
  console.log(`| ${label} | ${s.minimum} | ${s.baseline} | ${s.eligible} | ${s.overrides} | ${s.withheld} | ${s.gains.length} | ${s.losses.length} | ${s.correct}/${s.total} |`);
}
print("Development", sweep[0]!);
print("Development", selected);
print("Regression", before);
print("Regression", after);
console.log("\nRegressions retained", after.losses.join(", ") || "none");
console.log("Regressions prevented", before.losses.filter(id => !after.losses.includes(id)).join(", ") || "none");
console.log("Corrections lost", before.gains.filter(id => !after.gains.includes(id)).join(", ") || "none");
