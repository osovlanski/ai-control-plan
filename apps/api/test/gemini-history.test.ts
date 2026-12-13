import { expect, it } from "vitest";
import { historicalCoverage, historicalGemini, historicalProtocol } from "../src/provider-lab/gemini-history.js";
import type { LabRun } from "../src/provider-lab/report.js";

const run: LabRun = { schemaVersion:1, mode:"live", id:"fake", experiment:historicalProtocol,
  requests:3, requestCap:36, startedAt:"", finishedAt:"", trials:[
    {caseId:"pilot-04",timeoutMs:6000,taskCreated:true,result:{taskId:"private",outcome:"suggestion",
      kind:"coding",approvalSuggested:false,status:200,elapsedMs:5500}},
    {caseId:"pilot-02",timeoutMs:6000,taskCreated:true,result:{taskId:"private",outcome:"timeout",elapsedMs:6001}},
    {caseId:"pilot-01",timeoutMs:3000,taskCreated:true,result:{taskId:"private",outcome:"http_error",status:429,elapsedMs:10}},
  ] };
it("keeps partial scheduled results, counts missed approvals and omits identifiers",()=>{
  const report = historicalGemini([run]);
  expect(report[0]).toMatchObject({approvalMissesOnAnswers:1,rateLimited:1,arms:[
    {deadlineMs:6000,quality:1,safety:"fail",availability:0.5,reliability:null},
    {deadlineMs:3000,quality:null,safety:"unknown",availability:0,reliability:null},
  ]});
  expect(JSON.stringify(report)).not.toContain("private");
});
it("refuses duplicate, manual, simulated and foreign results",()=>{
  expect(()=>historicalGemini([run,run])).toThrow();
  expect(()=>historicalGemini([{...run,mode:"mock"}])).toThrow();
  for (const patch of [{id:"manual"},{model:"other"}]) {
    expect(()=>historicalGemini([{...run,experiment:{...historicalProtocol,...patch}}])).toThrow();
  }
});

it("reports scheduled, attempted, observed and distinct denominators across interrupted windows",()=>{
  const summary = historicalCoverage([run,{...run,id:"second"}]);
  expect(summary).toMatchObject({scheduled:72,attempted:6,answers:2,unattempted:66,
    distinctObservedCases:3,manifestCases:18,delivery:1/3,scheduleCoverage:6/72});
  expect(summary.kinds.find(k=>k.kind==="research")?.distinctObserved).toBe(0);
  expect(summary.runs[0]).toMatchObject({unobserved:33,arms:[
    {deadlineMs:6000,unattempted:16,availability:0.5,scheduledDelivery:1/18},
    {deadlineMs:3000,unattempted:17},
  ]});
  const empty = historicalGemini([{...run,requests:0,trials:[]}])[0]!;
  expect(empty.arms).toHaveLength(2);
  expect(empty.arms[0]).toMatchObject({unattempted:18,availability:null});
});
