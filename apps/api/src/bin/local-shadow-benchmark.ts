import { intakePlan } from "../provider-lab/intake.js";

if (process.argv.length !== 2) throw new Error("Offline only. This command takes no arguments.");
const plan = intakePlan();
const before = process.memoryUsage();
const start = performance.now();
const { createLocalTaskShadow, fitLocalModel, LOCAL_TRAINING_DIGEST, LOCAL_MARGIN } =
  await import("../modules/local-task-shadow.js");
const model = fitLocalModel();
const startupMs = performance.now() - start;
const fitted = process.memoryUsage();
const times: number[] = [];
const counts = { suggestion: 0, agreement: 0, abstained: 0 };
const shadow = createLocalTaskShadow({
  info(record: unknown) {
    const { outcome } = record as { outcome: keyof typeof counts };
    if (Object.hasOwn(counts, outcome)) counts[outcome]++;
  },
}, model);
for (const { caseId, goal } of plan.trials) {
  const t = performance.now();
  await shadow.observe(caseId, goal, "general");
  times.push(performance.now() - t);
}
shadow.close();
if (Object.values(counts).reduce((a, b) => a + b, 0) !== plan.trials.length) {
  throw new Error("Incomplete local shadow benchmark.");
}
times.sort((a, b) => a - b);
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch,
  trainingDigest: LOCAL_TRAINING_DIGEST, minimumMargin: LOCAL_MARGIN, startupMs,
  numericWeightBytes: model.weightBytes, rssBeforeBytes: before.rss, rssFittedBytes: fitted.rss,
  heapBeforeBytes: before.heapUsed, heapFittedBytes: fitted.heapUsed,
  peakProcessRssKiB: process.resourceUsage().maxRSS, observations: times.length, counts,
  p50Ms: times[Math.ceil(times.length * .5) - 1], p95Ms: times[Math.ceil(times.length * .95) - 1],
}, null, 2));
