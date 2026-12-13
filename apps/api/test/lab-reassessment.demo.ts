import { reassessLab } from "../src/provider-lab/reassessment.js";
import { reassessmentFixture } from "./fixtures/lab-reassessment.js";

const { item, verified, now, recovery } = reassessmentFixture("outage");
for (const snapshot of [item, { ...item, recovery }, { ...item, resolvedModel:"fake-opus-v2" }]) {
  const { status, triggers, verdict } = reassessLab([snapshot], [verified], now)[0]!;
  console.log(JSON.stringify({status, triggers, verdict}));
}
