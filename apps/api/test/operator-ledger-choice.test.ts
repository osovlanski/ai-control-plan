import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { compareLedger, type LedgerPolicy } from "../src/modules/operator-ledger-choice.js";
import { LabEvidenceStore, type EvidenceBatch } from "../src/provider-lab/evidence-store.js";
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
  const n = input.nowMs;
  const cfg: LedgerPolicy = {
    pins:[], riskTier:"standard", mandatoryLowerFloor:{standard:0.65,approval:0.95},
    suiteHash:"a".repeat(64), graderHash:"b".repeat(64), manifestHash:"c".repeat(64),
    caseIds:Array.from({length:8},(_,i)=>"case-"+i),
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
      batchId:"batch-"+i, proposal, resolvedModel:base.resolvedModel, suite:input.suite.suiteVersion,
      suiteHash:cfg.suiteHash, graderHash:cfg.graderHash, manifestHash:cfg.manifestHash,
      tool:"fake",toolAccess:"none",caseIds:[...cfg.caseIds],windows,observedAtMs:n-1,
      expiresAtMs:{mandatory:n+1,safety:n+3,quality:n+4,availability:n+5,reliability:n+6,latency:n+7,quota:n+8,cost:n+9},
      entries:windows.flatMap(({windowId})=>cfg.caseIds.map(caseId=>({
        trial:{...base,trialId:[i,caseId,windowId].join("-"),latencyMs:400,costUsd:null},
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
  return { input, cfg, run:()=>compareLedger(store,input,cfg) };
}

it("reopens, derives confidence from cases, and expires before approval does",()=>{
  const { input,run,cfg } = fixture();
  store.close(); store = new LabEvidenceStore(dir);
  const r = run();
  expect(r.proposed?.vector.quality).toBeCloseTo(0.676,2);
  expect(r.proposed?.vector.p95Ms).toBeNull();
  cfg.riskTier = "approval";
  expect(run().proposed).toBeNull();
  cfg.riskTier = "standard";
  input.nowMs++;
  expect(run().diagnostics[0]?.reason).toBe("stale");
  expect(run().proposed).toBeNull();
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
