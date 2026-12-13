import { validateSubtaskPolicy, type SubtaskPolicy } from "./operator-vector-choice.js";

// Soft weights for offline comparisons. The suite supplies evidence requirements,
// service limits and the price scale. No preset can authorize a new capability.
const weights = {
  economy:    { quality: 2, availability: 1, reliability: 1, cost: 8, latency: 1 },
  balanced:   { quality: 4, availability: 2, reliability: 2, cost: 1, latency: 1 },
  quality:    { quality: 8, availability: 1, reliability: 3, cost: 1, latency: 1 },
  fast:       { quality: 2, availability: 2, reliability: 1, cost: 1, latency: 8 },
  background: { quality: 3, availability: 1, reliability: 3, cost: 4, latency: 0 },
  critical:   { quality: 4, availability: 3, reliability: 4, cost: 1, latency: 1 },
} satisfies Record<string, SubtaskPolicy["weights"]>;

export type OptimizationProfile = keyof typeof weights;

export function profilePolicy(name: OptimizationProfile, baseline: SubtaskPolicy): SubtaskPolicy {
  if (typeof name !== "string" || !Object.hasOwn(weights, name)) throw new Error("Unknown optimization profile");
  validateSubtaskPolicy(baseline);
  const selected = { ...weights[name] };
  // Subscription-only comparisons may have no measured USD spend.
  if (baseline.weights.cost === 0) selected.cost = 0;
  return {
    ...baseline,
    ...(name === "critical" ? { minQuality: 1, minAvailability: 1, minReliability: 1 } : {}),
    weights: selected,
  };
}
