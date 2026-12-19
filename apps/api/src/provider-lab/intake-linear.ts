import { TASK_KINDS, type TaskKind } from "@agent-plane/core";

export function normalizeGoal(goal: string) {
  return goal.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
}

// Word-local character n-grams preserve Hebrew affixes. Emphasize the
// opening verb because a goal often ends with a separate delivery instruction.
function features(goal: string) {
  const grams = new Map<string, number>();
  for (const [position, word] of normalizeGoal(goal).split(" ").filter(Boolean).entries()) {
    const text = "^" + word + "$";
    for (let n = 2; n <= 5; n++) {
      for (let i = 0; i + n <= text.length; i++) {
        const gram = text.slice(i, i + n);
        grams.set(gram, (grams.get(gram) ?? 0) + (position === 0 ? 2 : 1));
      }
    }
  }
  const norm = Math.hypot(...grams.values());
  return Array.from(grams, ([gram, value]) => [gram, value / norm] as const);
}

// Deterministic multiclass logistic regression. Only training grams get weights.
export function fitKinds(training: Record<TaskKind, readonly string[]>) {
  const weights = new Map<string, Float64Array>();
  const examples = TASK_KINDS.flatMap((kind, label) => training[kind].map(goal => {
    const vector = features(goal);
    for (const [gram] of vector) weights.set(gram, new Float64Array(TASK_KINDS.length));
    return { vector, label };
  }));

  function logits(vector: ReturnType<typeof features>) {
    const scores = TASK_KINDS.map(() => 0);
    for (const [gram, value] of vector) {
      const row = weights.get(gram);
      if (row) for (let k = 0; k < row.length; k++) scores[k] = scores[k]! + value * row[k]!;
    }
    return scores;
  }

  for (let epoch = 0; epoch < 30; epoch++) {
    for (const { vector, label } of examples) {
      const scores = logits(vector);
      const max = Math.max(...scores);
      const exp = scores.map(s => Math.exp(s - max));
      const sum = exp.reduce((a, b) => a + b, 0);
      const delta = exp.map((v, k) => 0.25 * (Number(k === label) - v / sum));
      for (const [gram, value] of vector) {
        const row = weights.get(gram)!;
        for (let k = 0; k < row.length; k++) row[k] = row[k]! + value * delta[k]!;
      }
    }
  }
  return {
    grams: weights.size,
    weightBytes: weights.size * TASK_KINDS.length * Float64Array.BYTES_PER_ELEMENT,
    predict(goal: string): TaskKind {
      const scores = logits(features(goal));
      const best = Math.max(...scores);
      return best === 0 || scores.indexOf(best) !== scores.lastIndexOf(best)
        ? "general" : TASK_KINDS[scores.indexOf(best)]!;
    },
  };
}
