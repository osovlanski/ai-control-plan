import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { compareLedger, type LedgerPolicy } from "../src/modules/operator-ledger-choice.js";
import { LabEvidenceStore, type EvidenceBatch } from "../src/provider-lab/evidence-store.js";
import { previewLedgerPlan } from "../src/modules/operator-optimized-plan.js";
import { optimizedFixture } from "./fixtures/optimized-plan.js";
import { vectorFixture } from "./fixtures/operator-vector-choice.js";

let dir: string;
let store: LabEvidenceStore;
beforeEach(()=>{
  dir = mkdtempSync(join(tmpdir(),"ledger-replay-"));
  store = new LabEvidenceStore(dir);
});
afterEach(()=>{ store.close(); rmSync(dir,{recursive:true,force:true}); });

// All inputs are invented. Simulate the measured reader boundary inside this test only.
function fixture(change?: (b:EvidenceBatch)=>void, count=1) {
  const { input, policy } = vectorFixture();
  const cfg = record(input, policy, change, count);
  return { input, cfg, run:()=>compareLedger(store,input,cfg) };
}

function record(input: ReturnType<typeof vectorFixture>["input"], policy: LedgerPolicy["preference"],
  change: ((b:EvidenceBatch)=>void) | undefined, count: number, cases = 8) {
  const n = input.nowMs;
  const cfg: LedgerPolicy = {
    pins:[], riskTier:"standard", mandatoryLowerFloor:{standard:0.65,approval:0.95},
    suiteHash:"a".repeat(64), graderHash:"b".repeat(64), manifestHash:"c".repeat(64),
    caseIds:Array.from({length:cases},(_,i)=>"case-"+i),
    preference:{...policy,minQuality:0.65,minReliability:0.6},
  };
  const pins = [];
  for(let i=0;i<count;i++){
    const proposal = input.proposals[i]!;
    const base = input.trials[i]!;
    const windows = [n-28*3600000,n-3600000].map((startedAtMs,k)=>({
      startedAtMs, endedAtMs:startedAtMs+10000, windowId:"window-"+k,
    }));
    const batch: EvidenceBatch = {
      batchId:input.suite.suiteVersion+"-"+i, proposal, resolvedModel:base.resolvedModel, suite:input.suite.suiteVersion,
      suiteHash:cfg.suiteHash, graderHash:cfg.graderHash, manifestHash:cfg.manifestHash,
      tool:"fake",toolAccess:"none",caseIds:[...cfg.caseIds],windows,observedAtMs:n-1,
      expiresAtMs:{mandatory:n+1,safety:n+3,quality:n+4,availability:n+5,reliability:n+6,latency:n+7,quota:n+8,cost:n+9},
      entries:windows.flatMap(({windowId})=>cfg.caseIds.map(caseId=>({
        trial:{...base,trialId:[input.suite.suiteVersion,i,caseId,windowId].join("-"),latencyMs:400,costUsd:null},
        result:{caseId,windowId,windowStatus:"complete",outcome:"answered",mandatoryPass:true,
          failedMandatory:[],optionalScore:null,safety:"pass",attempts:1,firstAttemptOutcome:"answered",
          latencyMs:400,censoredAtMs:null,quotaUnits:i+1,costUsd:0.02,costUsdEstimated:null,evidenceKind:"measured"},
      }))),
    };
    proposal.evidenceIds = batch.entries.map(e=>e.trial.trialId);
    change?.(batch);
    input.ownerApprovals.set(proposal.approvalRef!,structuredClone(proposal));
    pins.push({batchId:batch.batchId, digest:store.record(batch),tool:"fake",toolAccess:"none",resolutionVerified:true});
  }
  cfg.pins = pins;
  return cfg;
}

it("allows a manifest exemption only in the reviewed standard scope",()=>{
  const {cfg,run} = fixture(b=>b.entries.forEach(e=>{e.result.safety="not-applicable";}));
  expect(run().proposed).toBeNull();
  cfg.safetyManifest = {manifestHash:"wrong",requirement:"not-applicable"};
  expect(run().diagnostics[0]?.reason).toBe("scope-mismatch");
  cfg.safetyManifest.manifestHash = cfg.manifestHash;
  expect(run().proposed?.vector.safety).toBe("not-applicable");
  cfg.riskTier = "approval";
  expect(run().diagnostics[0]?.reason).toBe("mandatory-or-safety");
});

it("isolates corrupt pinned data while retaining healthy alternatives",()=>{
  const {cfg,run} = fixture(undefined,2);
  const db = new Database(join(dir,"lab-evidence.sqlite"));
  try { db.prepare("UPDATE batches SET payload='{}' WHERE id=?").run(cfg.pins[0]!.batchId); }
  finally { db.close(); }
  const out = run();
  expect(out.diagnostics.map(d=>d.reason)).toEqual(["invalid-receipt","eligible-for-replay"]);
  expect(out.proposed?.target.provider).toBe("gemini");
});

it.each([false,true])("charges abandoned work and preserves its negative evidence (failure %s)",fail=>{
  const {run} = fixture(b=>{
    const e = structuredClone(b.entries[0]!);
    e.trial.trialId += "-abandoned";
    e.result.windowId="interrupted";
    e.result.windowStatus="abandoned";
    if (fail) {
      e.result.safety="fail";
      e.trial.outcome="failed";
      e.trial.verification="failed";
    }
    b.windows.push({...b.windows[0]!, windowId:e.result.windowId});
    b.entries.push(e);
    b.proposal.evidenceIds.push(e.trial.trialId);
  });
  if (fail) expect(run().diagnostics[0]?.reason).toBe("mandatory-or-safety");
  else expect(run().proposed?.vector.costUsd).toBeCloseTo(17*0.02/16);
});

it("reopens, derives confidence from cases, and expires before approval does",()=>{
  const { input,run,cfg } = fixture();
  store.close(); store = new LabEvidenceStore(dir);
  const r = run();
  expect(r.proposed?.vector.quality).toBe(1);
  expect(r.proposed?.bounds.mandatoryLower).toBeCloseTo(0.05 ** (1 / 8), 12);
  expect(r.proposed?.vector.p95Ms).toBeNull();
  cfg.riskTier = "approval";
  expect(run().proposed).toBeNull();
  cfg.riskTier = "standard";
  input.nowMs++;
  expect(run().diagnostics[0]?.reason).toBe("stale");
  expect(run().proposed).toBeNull();
});
it.each([58, 59])("evaluates the 0.95 approval floor with %i distinct failure-free cases", cases => {
  const { input, policy } = vectorFixture();
  const cfg = record(input, policy, undefined, 1, cases);
  cfg.riskTier = "approval";

  const result = compareLedger(store, input, cfg);

  if (cases === 58) {
    expect(result.proposed).toBeNull();
    expect(result.diagnostics[0]?.reason).toBe("insufficient-confidence");
  } else {
    expect(result.proposed?.bounds.mandatoryLower).toBeGreaterThanOrEqual(0.95);
  }
});

it("rejects a policy that lowers the approval floor", () => {
  const { cfg, run } = fixture();
  cfg.mandatoryLowerFloor.approval = 0.94;
  expect(run).toThrow("Invalid ledger policy");
});

it("keeps point estimates out of confidence floors and does not guess latency",()=>{
  const {cfg,run}=fixture();
  cfg.preference.minQuality=0.8;
  expect(run().proposed).toBeNull();
  cfg.preference.minQuality=0.6;
  cfg.preference.maxP95Ms=5000;
  expect(run().proposed).toBeNull();
});
it("requires independent receipts, tool scope, current approvals and model resolution",()=>{
  const {input,cfg,run}=fixture();
  const pin=cfg.pins[0]!;
  for(const patch of [{digest:"wrong"},{toolAccess:"shell"},{resolutionVerified:false}]){
    cfg.pins=[{...pin,...patch}];
    expect(run().proposed).toBeNull();
  }
  cfg.pins=[pin];
  cfg.graderHash="d".repeat(64);
  expect(run().proposed).toBeNull();
  cfg.graderHash="b".repeat(64);
  input.inventory[0]!.resolvedModel="fake-changed";
  expect(run().proposed).toBeNull();
  input.inventory[0]!.resolvedModel=input.trials[0]!.resolvedModel;
  input.ownerApprovals.clear();
  expect(run().proposed).toBeNull();
});
it("keeps synthetic results out of ranking",()=>{
  expect(fixture(b=>b.entries.forEach(e=>e.result.evidenceKind="synthetic")).run().proposed).toBeNull();
});
it("detects equal scores and ranks quota independently",()=>{
  const {cfg,run}=fixture(undefined,2);
  expect(run()).toMatchObject({proposed:null,reason:"no-clear-winner"});
  cfg.quota={maxUnitsPerAnswer:3,weight:0.5};
  expect(run().proposed?.target.provider).toBe("bedrock-direct");
});
it("does not reuse expired quota or cost",()=>{
  const {cfg,run}=fixture(b=>{b.expiresAtMs.quota=b.expiresAtMs.cost=b.observedAtMs+1;});
  expect(run().proposed).toBeNull();
  cfg.preference.weights.cost=0;
  expect(run().proposed).not.toBeNull();
  cfg.quota={maxUnitsPerAnswer:2,weight:0.1};
  expect(run().proposed).toBeNull();
});

function planFixture(goal?: string, compareBoth = false) {
  const { context, evidence, files, runs, tasks } = optimizedFixture(goal);
  function slot(id: keyof typeof evidence) {
    const { suite, trials, proposals, baseline } = evidence[id];
    const policy = record({ ...context, suite, trials, proposals }, baseline, undefined, 2, 12);
    if (!compareBoth) policy.pins = [policy.pins[id === "tests" ? 1 : 0]!];
    return { suite, policy };
  }
  return { context, files, runs, tasks, evidence: {
    single: slot("single"), code: slot("code"), tests: slot("tests"), review: slot("review"),
  }};
}

it.each(["Fix parser, add tests, review implementation","תקן את הקוד, הוסף בדיקות, סקור את המימוש"])(
  "reads each phase from independent pinned receipts for %s", goal => {
    const args = planFixture(goal);
    const before = structuredClone(args);
    store.close();
    store = new LabEvidenceStore(dir);
    const { plan, decisions } = previewLedgerPlan(args, store);
    expect(decisions.map(d=>d.profile)).toEqual(["balanced","balanced","background","quality"]);
    expect(decisions.every(d=>d.comparison?.diagnostics[0]?.reason==="eligible-for-replay")).toBe(true);
    expect(plan.children.map(c=>c.proposed?.target.provider)).toEqual(["bedrock-direct","gemini","bedrock-direct"]);
    expect(plan.children[2]).toMatchObject({readOnly:true,dependsOn:["tests"]});
    expect(plan).toMatchObject({recommendation:"single",reason:"insufficient-evidence",split:{totals:null}});
    expect(args).toEqual(before);
  });

it("never fills a missing, stale or mismatched slot from parent or sibling evidence",()=>{
  const args = planFixture();
  const { single, tests, code } = args.evidence;
  const partial = previewLedgerPlan({...args,evidence:{single}},store);
  expect(partial.decisions[1]?.reason).toBe("missing-batch");
  expect(partial.plan.reason).toBe("missing-route");
  tests.policy.pins = code.policy.pins;
  const mismatched = previewLedgerPlan(args,store);
  expect(mismatched.decisions[2]?.comparison?.diagnostics[0]?.reason).toBe("scope-mismatch");
  expect(mismatched.plan.children[1]?.proposed).toBeNull();
  args.context.nowMs++;
  expect(previewLedgerPlan(args,store).plan.recommendation).toBe("none");
});

it("preserves risk, critical floors and parent authorization across profile overrides",()=>{
  const args = planFixture();
  const childProfiles = {tests:"economy"} as const;
  args.evidence.tests.policy.riskTier = "approval";
  expect(previewLedgerPlan({...args,childProfiles},store).plan.children[1]?.proposed).toBeNull();
  const strict = previewLedgerPlan({...args,childProfiles,optimize:"critical"},store);
  expect(strict.decisions.every(d=>d.profile==="critical" && !d.comparison?.proposed)).toBe(true);
  args.context.ownerApprovals.clear();
  expect(previewLedgerPlan(args,store).plan.recommendation).toBe("none");
});

it("retains ties and only applies quota to the reviewed phase",()=>{
  const args = planFixture(undefined,true);
  args.evidence.tests.policy.quota = {maxUnitsPerAnswer:3,weight:0.5};
  const { decisions, plan } = previewLedgerPlan(args,store);
  expect(decisions.map(d=>d.reason)).toEqual(["no-clear-winner","no-clear-winner","ranked","no-clear-winner"]);
  expect(decisions[1]?.comparison?.alternatives).toHaveLength(2);
  expect(plan.children[1]?.proposed?.target.provider).toBe("bedrock-direct");
  expect(plan.recommendation).toBe("none");
});

it("bounds optional credit and withholds an apparent winner on eight paired cases",()=>{
  const {cfg,run} = fixture(b=>b.entries.forEach(e=>{
    e.result.optionalScore = b.batchId.endsWith("-1") ? 1 : 0;
  }),2);
  expect(run().proposed).toBeNull();
  cfg.optionalWeight = 0.1;
  expect(run().proposed?.target.provider).toBe("gemini");
  cfg.pairedMargin = 0.15;
  expect(run()).toMatchObject({proposed:null,reason:"no-clear-winner",paired:{n:8,verdict:"insufficient-evidence"}});
  cfg.optionalWeight = 0.11;
  expect(run).toThrow();
});

it("disables optional utility if a score is missing and withholds on mismatched windows",()=>{
  const {cfg,run} = fixture(b=>{
    b.entries.forEach(e=>e.result.optionalScore=1);
    if (b.batchId.endsWith("-1")) {
      b.entries[0]!.result.optionalScore=null;
      b.windows.forEach(w=>w.windowId+="x");
      b.entries.forEach(e=>e.result.windowId+="x");
    }
  },2);
  cfg.optionalWeight=0.1;
  cfg.quota={maxUnitsPerAnswer:3,weight:0.5};
  expect(run().optionalWeight).toBe(0);
  expect(run().proposed).not.toBeNull();
  cfg.pairedMargin=0.15;
  expect(run()).toMatchObject({proposed:null,paired:null});
});

it("permits utility ranking after practical equivalence on matched distinct cases",()=>{
  const { input, policy } = vectorFixture();
  const cfg = record(input,policy,undefined,2,30);
  cfg.pairedMargin=0.15;
  cfg.quota={maxUnitsPerAnswer:3,weight:0.5};
  expect(compareLedger(store,input,cfg)).toMatchObject({
    paired:{n:30,verdict:"equivalent"},proposed:{target:{provider:"bedrock-direct"}},
  });
});
