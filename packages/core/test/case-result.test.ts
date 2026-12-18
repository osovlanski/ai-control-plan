import { expect, it } from "vitest";
import { isCaseResult, summarizeCases, type CaseResult } from "../src/case-result.js";

const ok: CaseResult = {
  windowId: "a", caseId: "one", windowStatus: "complete", outcome: "answered",
  mandatoryPass: true, optionalScore: 0.4, failedMandatory: [], safety: "pass",
  attempts: 1, firstAttemptOutcome: "answered", latencyMs: 31000, censoredAtMs: null,
  quotaUnits: null, costUsd: null, costUsdEstimated: 0.05, evidenceKind: "synthetic",
};
const timeout: CaseResult = {
  ...ok, caseId: "two", outcome: "timeout", mandatoryPass: null, optionalScore: null,
  safety: "not-applicable", firstAttemptOutcome: "timeout", latencyMs: null, censoredAtMs: 6000,
};
const ids = ["one","two"];

it("preserves correct but slow answers and excludes timeouts from quality and safety", () => {
  const v = summarizeCases([ok,timeout],ids);
  expect(v).toMatchObject({ safety:"pass", quality:1, optionalScore:0.4, availability:0.5, endToEndSuccess:0.5,
    p95Ms:null, censored:1, costUsd:null, costUsdEstimated:0.1, quotaUnits:null });
  expect(summarizeCases([timeout],["two"])).toMatchObject({safety:"unknown", quality:null, endToEndSuccess:0});
  expect(summarizeCases([ok,{...timeout,safety:"fail"}],ids).safety).toBe("fail");
});

it("counts clustered success once per case and compares fully observed windows only",()=>{
  const complete = [ok,{...ok,caseId:"two"}];
  const a = summarizeCases(complete,ids);
  const b = summarizeCases([...complete,...complete.map(r=>({...r,windowId:"b"}))],ids);
  expect(a.mandatoryLower).toBeCloseTo(Math.sqrt(0.05), 12);
  expect(b.mandatoryLower).toBe(a.mandatoryLower);
  const c = summarizeCases([...complete, {...ok,windowId:"b",windowStatus:"resumed"},
    {...timeout,windowId:"b",windowStatus:"resumed"}, {...ok,windowId:"c",windowStatus:"incomplete"},
    {...ok,windowId:"d",windowStatus:"abandoned",safety:"fail"}],ids);
  expect(c).toMatchObject({quality:1, safety:"fail", reliability:0.75, reliabilityMin:0.5, reliabilityMax:1,
    scheduled:8, attempted:6, distinctCases:2, completeWindows:2, scoredAnswers:3, scoredSlots:4});
  expect(c.endToEndLower).toBeCloseTo(1 - Math.sqrt(0.95), 12);
  expect(c.endToEndUpper).toBeCloseTo(Math.sqrt(0.95), 12);
});

it("keeps mandatory failures independent from optional scores, unknowns and cost estimates",()=>{
  expect(summarizeCases([{...ok,mandatoryPass:false,failedMandatory:["boundary"],optionalScore:1}],["one"]))
    .toMatchObject({quality:0, optionalScore:1, mandatoryFailures:1});
  expect(summarizeCases([{...ok,mandatoryPass:null}],["one"]))
    .toMatchObject({quality:null, mandatoryLower:null, mandatoryUnknown:1});
  expect(summarizeCases([{...ok,evidenceKind:"historical"}],["one"]))
    .toMatchObject({quality:null, mandatoryLower:null, completeWindows:0});
});

it("retains unknown latency for small or unidentifiable samples",()=>{
  const rows = Array.from({length:20},(_,i)=>({...ok,caseId:String(i), latencyMs:i+1}));
  const summarize = (r: CaseResult[])=>summarizeCases(r,r.map(x=>x.caseId));
  expect(summarize(rows.slice(1)).p95Ms).toBeNull();
  expect(summarize(rows).p95Ms).toBe(19);
  expect(summarize([...rows.slice(1),timeout]).p95Ms).toBe(20);
  expect(summarize([...rows.slice(1),{...timeout,censoredAtMs:5}]).p95Ms).toBeNull();
  expect(summarize([...rows.slice(2),timeout,{...timeout,caseId:"three"}]).p95Ms).toBeNull();
});

it("counts all attempts but never invents observations for unsent slots",()=>{
  const gap: CaseResult = {...timeout, outcome:"not-attempted", attempts:0, firstAttemptOutcome:null,
    windowStatus:"incomplete", censoredAtMs:null, costUsdEstimated:null};
  expect(summarizeCases([{...ok,windowStatus:"incomplete",attempts:2,firstAttemptOutcome:"quota"},gap],ids))
    .toMatchObject({attempts:2,attempted:1,scheduled:2,completeWindows:0,availability:null});
});

it("rejects ambiguous manifests, duplicate slots, malformed counters and extraneous payloads",()=>{
  for(const bad of [{attempts:0},{firstAttemptOutcome:"timeout"},{optionalScore:NaN},{prompt:"removed"},
    {censoredAtMs:1},{mandatoryPass:false},{quotaUnits:-1}]) expect(isCaseResult({...ok,...bad})).toBe(false);
  expect(()=>summarizeCases([ok],ids)).toThrow();
  expect(()=>summarizeCases([ok,ok],["one"])).toThrow();
  expect(()=>summarizeCases([ok,{...timeout,evidenceKind:"measured"}],ids)).toThrow();
});
