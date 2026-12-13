import { compareSubtask } from "../src/modules/operator-vector-choice.js";
import { vectorFixture } from "./fixtures/operator-vector-choice.js";

const { input, vectors, policy } = vectorFixture();
for (const [scenario, limits] of Object.entries({
  background: policy,
  strict: { ...policy, minQuality: 1 },
  interactive: { ...policy, weights: { ...policy.weights, latency: 5 } },
  constrained: { ...policy, maxP95Ms: 500 },
})) {
  const { mode, proposed, exclusions } = compareSubtask(input, vectors, limits);
  console.log(JSON.stringify({ synthetic: true, scenario, mode, model: proposed?.target.selector ?? null,
    contributions: proposed?.contributions, exclusions: exclusions.map(e => e.reasons) }));
}
