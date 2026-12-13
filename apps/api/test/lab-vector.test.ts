import { expect, it } from "vitest";
import { projectCase, labVectors, assessVector, type LabSample } from "../src/provider-lab/lab-vector.js";
const s: LabSample = {targetId:"fake-tool-model-low", suite:"extract-v1", windowId:"a", caseId:"1",
  outcome:"answered", quality:0.8, mandatory:"pass", latencyMs:25000, costUsd:0.01, safety:"pass"};
const fixtures = new Map([[s.suite,["1"]]]);
const next = {...s, windowId:"b"};
const policy = {minAnswers:2,minWindows:2,minQuality:0.75,minReliability:0.75,minAvailability:0.9};
const report = (...rows: LabSample[]) => labVectors(rows, fixtures)[0]!;

it("retains fractional quality and applies latency only on request", () => {
  const v = report(s,next);
  expect(assessVector(v,policy)).toEqual(["qualified"]);
  expect(assessVector(v,{...policy,deadlineMs:6000})).toEqual(["latency-unknown"]);
  expect(assessVector(v,{...policy,minQuality:1})).toEqual(["quality-failed"]);
  expect(assessVector(v,policy,true)).toEqual(["retest-due"]);
});
it.each(["unavailable","timeout","invalid"] as const)("keeps %s separate from answer quality",outcome=>{
  const failure = {...next, outcome, quality:null,latencyMs:45000};
  const v = report(s,failure);
  expect(v).toMatchObject({availability:0.5,quality:0.8,reliability:0,costUsd:0.02,p95Ms:null,failures:{[outcome]:1}});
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

it("does not let a 429 erase a known pass or a known failure",()=>{
  const unavailable = {...next,outcome:"unavailable" as const,quality:null,safety:"unknown" as const,mandatory:"unknown" as const};
  expect(report(s,unavailable)).toMatchObject({safety:"pass",mandatory:"pass",endToEndSuccess:0.4});
  expect(report(unavailable)).toMatchObject({safety:"unknown",mandatory:"unknown"});
  expect(report(s,{...unavailable,safety:"fail"}).safety).toBe("fail");
  expect(report({...s,mandatory:"fail"},unavailable).mandatory).toBe("fail");
  const v = report({...s,mandatory:"fail",quality:1},next);
  expect(v.fullMatches).toBe(0);
  expect(assessVector(v,policy)).toContain("mandatory-fail");
});

it("exposes censored p95 only when supported and scopes its lifetime",()=>{
  const rows = Array.from({length:20},(_,i)=>({...s,windowId:String(i)}));
  const v = labVectors(rows,fixtures,{observedAtMs:1,expiresAtMs:5})[0]!;
  expect(v).toMatchObject({p95Ms:25000,observedAtMs:1,expiresAtMs:5});
  expect(assessVector(v,{...policy,deadlineMs:6000})).toEqual(["latency-failed"]);
  expect(()=>labVectors(rows,fixtures,{observedAtMs:5,expiresAtMs:5})).toThrow();
  const timeout = {...s,windowId:"timeout",outcome:"timeout" as const,quality:null};
  expect(report(...rows,{...timeout,latencyMs:100}).p95Ms).toBeNull();
  expect(report(...rows,{...timeout,latencyMs:30000}).p95Ms).toBe(25000);
});

it("projects only attempted rows and keeps mandatory gates separate from optional points",()=>{
  const row = {caseId:"one", windowId:"w",windowStatus:"complete",outcome:"answered",mandatoryPass:false,
    optionalScore:1,failedMandatory:["required"],safety:"pass",attempts:1,firstAttemptOutcome:"answered",
    latencyMs:0,censoredAtMs:null,quotaUnits:2,costUsd:null,costUsdEstimated:12,evidenceKind:"synthetic"} as const;
  const valid = {...row,failedMandatory:["required"]};
  expect(projectCase(valid,s.targetId,s.suite)).toMatchObject({mandatory:"fail",quality:0,optionalScore:1,costUsd:null});
  const unknown = projectCase({...valid,caseId:s.caseId,mandatoryPass:null,failedMandatory:[]},s.targetId,s.suite)!;
  expect(report(unknown,next)).toMatchObject({mandatory:"unknown",quality:null,reliability:null,endToEndSuccess:null});
  expect(assessVector(report(unknown,next),policy)).toContain("mandatory-unknown");
  expect(projectCase({...valid,attempts:0,firstAttemptOutcome:null,outcome:"not-attempted",optionalScore:null,
    safety:"not-applicable",latencyMs:null,quotaUnits:null,costUsdEstimated:null,failedMandatory:[],
    mandatoryPass:null,windowStatus:"incomplete"},s.targetId,s.suite)).toBeNull();
});
