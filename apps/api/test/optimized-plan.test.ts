import { expect, it } from "vitest";
import { previewOptimizedPlan } from "../src/modules/operator-optimized-plan.js";
import { vectorTargetId } from "../src/modules/operator-vector-choice.js";
import { optimizedFixture } from "./fixtures/optimized-plan.js";

it.each(["Fix parser, add tests, review implementation","תקן את הקוד, הוסף בדיקות, סקור את המימוש"])(
  "compares actual phases of %s without inventing savings", goal => {
    const args = optimizedFixture(goal);
    const original = structuredClone(args);
    const {plan,decisions} = previewOptimizedPlan(args);
    expect(decisions.map(d=>d.profile)).toEqual(["balanced","balanced","background","quality"]);
    expect(plan.children.map(c=>c.proposed?.target.provider)).toEqual(["bedrock-direct","gemini","bedrock-direct"]);
    expect(plan.children[2]).toMatchObject({readOnly:true,file:null,dependsOn:["tests"]});
    expect(plan).toMatchObject({recommendation:"single",reason:"insufficient-evidence",split:{totals:null}});
    expect(args).toEqual(original);
  });

it("honors explicit child profiles and preserves critical requirements",()=>{
  const args = optimizedFixture();
  const childProfiles = {code:"economy", tests:"fast"} as const;
  const result = previewOptimizedPlan({...args,childProfiles});
  expect(result.plan.children.map(c=>c.proposed?.target.provider)).toEqual(["gemini","bedrock-direct","bedrock-direct"]);
  const strict = previewOptimizedPlan({...args,childProfiles,optimize:"critical"});
  expect(strict.decisions.every(d=>d.profile==="critical" && d.policy?.minQuality===1)).toBe(true);
});

it("keeps pins, approvals and missing evidence fail closed",()=>{
  const args = optimizedFixture();
  args.context.intent.overrides = {model:args.context.inventory[0]!.target.selector};
  expect(previewOptimizedPlan(args).plan.children[1]?.proposed?.target.provider).toBe("bedrock-direct");
  const missing = previewOptimizedPlan({...args,evidence:{single:args.evidence.single}});
  expect(missing.plan.reason).toBe("missing-route");
  expect(missing.decisions[1]?.reason).toBe("missing-batch");
  args.context.ownerApprovals.clear();
  expect(previewOptimizedPlan(args).plan.recommendation).toBe("none");
});

it("selects a distinct verified effort and rejects it when no longer reported",()=>{
  const args = optimizedFixture();
  const {trials, proposals, vectors} = args.evidence.tests;
  const p = proposals[1]!, t = trials[1]!, o = args.context.observations[1]!;
  p.effort = t.requestedEffort = t.reportedEffort = "high";
  o.supportedEfforts = ["high"];
  o.effortSource = "runtime";
  args.context.ownerApprovals.set(p.approvalRef!,structuredClone(p));
  vectors[1]!.targetId = vectorTargetId(p,t.resolvedModel!);
  expect(previewOptimizedPlan(args).plan.children.map(c=>c.proposed?.effort)).toEqual([null,"high",null]);
  t.reportedEffort = null;
  expect(previewOptimizedPlan(args).plan.children[1]?.proposed?.target.provider).toBe("bedrock-direct");
});

it("does not split negated prompts or assume write paths",()=>{
  expect(previewOptimizedPlan(optimizedFixture("Fix parser, do not add tests")).decisions).toHaveLength(1);
  expect(previewOptimizedPlan({...optimizedFixture(),files:{}}).plan.reason).toBe("unknown-writes");
});
