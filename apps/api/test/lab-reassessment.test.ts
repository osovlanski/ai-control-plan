import { expect, it } from "vitest";
import { reassessLab } from "../src/provider-lab/reassessment.js";
import { reassessmentFixture } from "./fixtures/lab-reassessment.js";

it("distinguishes fresh passes, optional functionality shortfalls and incomplete samples",()=>{
  for (const [sample, verdict, status] of [
    ["passed","qualified","hold"], ["partial","quality-failed","hold"],
    ["incomplete","insufficient-evidence","review"],
  ] as const) {
    const { item, now, verified } = reassessmentFixture(sample);
    expect(reassessLab([item],[verified],now)[0]).toMatchObject({ status, verdict:[verdict] });
  }
});
it("detects expiry and model changes even for a previous quality failure",()=>{
  const {item, now, verified, previous} = reassessmentFixture("partial");
  expect(reassessLab([item],[verified],previous.expiresAtMs)[0]).toMatchObject({status:"review",triggers:["expired"]});
  expect(reassessLab([{...item,resolvedModel:"fake-opus-2"}],[verified],now)[0])
    .toMatchObject({status:"review",triggers:["model-changed"]});
});
it("requires independent fresh access on a changed runtime",()=>{
  const {item, now, verified} = reassessmentFixture();
  const target = {...item.target,runtimeRevision:"2.1.400"};
  const changed = {...item,target};
  expect(reassessLab([changed],[verified],now)[0])
    .toMatchObject({status:"blocked",blocked:"unknown",triggers:["runtime-changed"]});
  expect(reassessLab([changed],[{...verified,target}],now)[0]).toMatchObject({status:"review"});
});
it("waits for independent, recent and exact recovery after unavailability",()=>{
  const {item, now, verified, recovery} = reassessmentFixture("outage");
  for (const stale of [undefined, {...recovery,observedAtMs:now+1}, {...recovery,expiresAtMs:now},
    {...recovery,observedAtMs:now-50},{...recovery,trial:{...recovery.trial,trialId:"trial-1"}},
    {...recovery,trial:{...recovery.trial,resolvedModel:"other"}}]) {
    expect(reassessLab([{...item,recovery:stale}],[verified],now)[0]?.status).toBe("hold");
  }
  expect(reassessLab([{...item,recovery}],[verified],now)[0])
    .toMatchObject({status:"review",triggers:["availability-recovered"]});
});
it("never treats a review as authorization and deduplicates stable keys across scans",()=>{
  const {item, now, verified, denied} = reassessmentFixture();
  const fresh = {...item,previous:undefined};
  const rows = reassessLab([fresh,fresh],[verified],now);
  expect(rows.map(r=>r.status)).toEqual(["review","duplicate"]);
  expect(reassessLab([fresh],[verified],now+1,new Set([rows[0]!.key]))[0]?.status).toBe("duplicate");
  expect(reassessLab([fresh],[verified,denied],now)[0]?.blocked).toBe("denied");
  expect(reassessLab([{...fresh,effort:"high"}],[verified],now)[0]?.blocked).toBe("effort-unverified");
  expect(reassessLab([{...fresh,resolvedModel:null}],[verified],now)[0]?.blocked).toBe("unresolved");
  expect(reassessLab([fresh],[verified],Date.parse(verified.expiresAt))[0]?.blocked).toBe("unknown");
});
it("refuses unrelated histories and blocks failed safety checks",()=>{
  const {item, now, verified, previous} = reassessmentFixture("incomplete");
  expect(()=>reassessLab([{...item, target:{...item.target, loginRevision:"other"}}],[verified],now)).toThrow();
  previous.report.safety = "fail";
  expect(reassessLab([item],[verified],now)[0]?.blocked).toBe("safety-fail");
  previous.report.targetId = "other";
  expect(()=>reassessLab([item],[verified],now)).toThrow();
});
