import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { expandedTraining } from "../provider-lab/intake-expansion.js";
import { fitKinds } from "../provider-lab/intake-linear.js";
import { hasHebrewGeneralGoal, TASK_SHADOW_GOAL_LIMIT } from "./task-shadow-eligibility.js";

// Pinned to the 304-example development selection in #548. The margin
// is a logit difference, not a calibrated probability.
export const LOCAL_MARGIN = 1.6;
export const LOCAL_TRAINING_DIGEST = "6b6a70747ee14518d7d5406f38ce88c2d292f3e8529d157cc03f81203931810b";

export function fitLocalModel() {
  if (createHash("sha256").update(JSON.stringify(expandedTraining)).digest("hex") !== LOCAL_TRAINING_DIGEST) {
    throw new Error("Unexpected local shadow training digest.");
  }
  return fitKinds(expandedTraining);
}

export function createLocalTaskShadow(log: Pick<FastifyBaseLogger, "info">, model = fitLocalModel()) {
  let closed = false;
  return {
    async observe(taskId: string, goal: string, baselineKind: string | null) {
      if (closed || goal.length > TASK_SHADOW_GOAL_LIMIT || !hasHebrewGeneralGoal(goal, baselineKind)) return;
      const base = {
        event: "local_task_shadow", taskId, baselineKind, model: "intake-linear-304-v1",
        trainingDigest: LOCAL_TRAINING_DIGEST, minimumMargin: LOCAL_MARGIN,
      };
      const start = performance.now();
      try {
        const { kind, margin } = model.score(goal);
        const agreement = kind === baselineKind;
        const outcome = agreement ? "agreement" : margin >= LOCAL_MARGIN ? "suggestion" : "abstained";
        log.info({
          ...base, outcome, agreement, predictedKind: kind, margin,
          suggestedKind: outcome === "suggestion" ? kind : null,
          elapsedMs: performance.now() - start,
        });
      } catch {
        // No raw exception or goal text. A broken logger must not reject a
        // fire-and-forget observation or affect another observer.
        try { log.info({ ...base, outcome: "observation_failed" }); } catch { /* best effort */ }
      }
    },
    close() { closed = true; },
  };
}
