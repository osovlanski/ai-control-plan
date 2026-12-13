import { classifyTaskV1, type TaskKind } from "@agent-plane/core";
import type { OptimizedPlanInput } from "../../src/modules/operator-optimized-plan.js";
import { vectorTargetId } from "../../src/modules/operator-vector-choice.js";
import { vectorFixture } from "./operator-vector-choice.js";

export function optimizedFixture(goal = "Fix parser, add tests, review implementation") {
  const { input } = vectorFixture();
  input.intent.goal = goal;
  input.ownerApprovals.clear();
  function batch(id: string, kind: TaskKind) {
    const { input: b, policy, vectors } = vectorFixture();
    b.suite.suiteVersion = "suite-" + id;
    b.trials.forEach((t,i) => {
      const p = b.proposals[i]!;
      p.taskKind = t.taskKind = kind;
      t.suiteVersion = b.suite.suiteVersion;
      t.trialId = id + "-" + t.trialId;
      p.evidenceIds = [t.trialId];
      p.approvalRef = "owner-" + t.trialId;
      input.ownerApprovals.set(p.approvalRef, structuredClone(p));
      vectors[i]!.targetId = vectorTargetId(p, t.resolvedModel!);
      vectors[i]!.suite = t.suiteVersion;
    });
    return { suite: b.suite, proposals: b.proposals, trials: b.trials, vectors, baseline: policy };
  }
  return { context: input, files: {code:"src/parser.ts",tests:"test/parser.ts"}, runs: [], tasks: [],
    evidence: { single: batch("single", classifyTaskV1(goal)), code: batch("code","coding"),
      tests: batch("tests","coding"), review: batch("review","review") },
  } satisfies OptimizedPlanInput;
}
