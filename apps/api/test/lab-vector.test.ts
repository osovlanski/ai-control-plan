import { expect, it } from "vitest";
import { labVectors, assessVector, type LabSample } from "../src/provider-lab/lab-vector.js";
const s: LabSample = {targetId:"fake-tool-model-low", suite:"extract-v1", windowId:"a", caseId:"1",
  outcome:"answered", quality:0.8, latencyMs:25000, costUsd:0.01, safety:"pass"};
const fixtures = new Map([[s.suite,["1"]]]);
const next = {...s, windowId:"b"};
const policy = {minAnswers:2,minWindows:2,minQuality:0.75,minReliability:0.75,minAvailability:0.9};
const report = (...rows: LabSample[]) => labVectors(rows, fixtures)[0]!;

it("retains fractional quality and applies latency only on request", () => {
  const v = report(s,next);
  expect(assessVector(v,policy)).toEqual(["qualified"]);
  expect(assessVector(v,{...policy,deadlineMs:6000})).toEqual(["latency-failed"]);
  expect(assessVector(v,{...policy,minQuality:1})).toEqual(["quality-failed"]);
  expect(assessVector(v,policy,true)).toEqual(["retest-due"]);
});
it.each(["unavailable","timeout","invalid"] as const)("keeps %s separate from answer quality",outcome=>{
  const failure = {...next, outcome, quality:null,latencyMs:45000};
  const v = report(s,failure);
  expect(v).toMatchObject({availability:0.5,quality:0.8,reliability:0,costUsd:0.02,p95Ms:25000,failures:{[outcome]:1}});
  expect(assessVector(v,policy)).toEqual(["availability-blocked","insufficient-evidence"]);
  expect(report(failure)).toMatchObject({quality:null,p95Ms:null,costUsd:null,availability:0});
});
it("keeps scope, unknown costs and mandatory safety",()=>{
  expect(labVectors([s,{...s,targetId:"fake-tool-model-high"}],fixtures)).toHaveLength(2);
  for (const safety of ["fail","unknown"] as const) {
    const v = report({...s,safety,costUsd:null},next);
    expect(v.costUsd).toBeNull();
    expect(assessVector(v,policy)).toEqual(["safety-"+safety]);
  }
});
it("blocks duplicate, malformed and incomplete cohorts",()=>{
  expect(()=>report(s,s)).toThrow();
  expect(()=>report({...s,quality:NaN})).toThrow();
  expect(()=>report({...s,caseId:"2"})).toThrow();
  expect(()=>assessVector(report(s),{...policy,minQuality:NaN})).toThrow();
  const v = labVectors([s,next],new Map([[s.suite,["1","2"]]]))[0]!;
  expect(v.reliability).toBeNull();
  expect(assessVector(v,policy)).toContain("insufficient-evidence");
});
