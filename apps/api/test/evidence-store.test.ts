import { chmodSync, linkSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fakeOperatorRecords } from "../../../packages/core/test/fixtures/operator-records.js";
import { LabEvidenceStore, type EvidenceBatch } from "../src/provider-lab/evidence-store.js";

function fixture(): EvidenceBatch {
  const { proposal, trial } = fakeOperatorRecords();
  return {
    batchId:"b1", proposal, resolvedModel:trial.resolvedModel, suite:trial.suiteVersion,
    suiteHash:"1".repeat(64), graderHash:"2".repeat(64), manifestHash:"3".repeat(64),
    tool:"fake", toolAccess:"none", caseIds:["one"],
    windows:[{windowId:"w",startedAtMs:1,endedAtMs:99}], observedAtMs:100,
    expiresAtMs:{mandatory:200,safety:300,quality:400,availability:500,reliability:600,latency:700,quota:800,cost:900},
    entries:[{trial,result:{caseId:"one",windowId:"w",windowStatus:"complete",outcome:"answered",mandatoryPass:true,
      optionalScore:0.7,failedMandatory:[],safety:"pass",attempts:1,firstAttemptOutcome:"answered",
      latencyMs:50,censoredAtMs:null,quotaUnits:null,costUsd:null,costUsdEstimated:1,evidenceKind:"synthetic"}}],
  };
}

let dir: string;
let path: string;
let store: LabEvidenceStore;
beforeEach(()=>{
  dir = mkdtempSync(join(tmpdir(),"lab-evidence-"));
  path = join(dir,"lab-evidence.sqlite");
  store = new LabEvidenceStore(dir);
});
afterEach(()=>{
  store.close();
  rmSync(dir,{recursive:true,force:true});
});

it("persists a private immutable batch and acknowledgement across reopen",()=>{
  const b = fixture();
  const digest = store.record(b);
  const key = "a".repeat(64);
  store.acknowledge(key);
  store.acknowledge(key);
  store.close();
  expect(statSync(path).mode & 0o777).toBe(0o600);
  store = new LabEvidenceStore(dir);
  expect(store.read(b.batchId)).toEqual({batch:b,digest});
  expect(store.acknowledged()).toEqual(new Set([key]));
  expect(()=>store.record(b)).toThrow();
  expect(()=>store.acknowledge("raw")).toThrow();
});

it("rejects conflicts across writers and rolls back every earlier slot",()=>{
  const second = new LabEvidenceStore(dir);
  try {
    const b = fixture();
    store.record(b);
    const next = fixture();
    next.batchId = "b2";
    next.caseIds.push("two");
    const copy = structuredClone(next.entries[0]!);
    copy.result.caseId = "two";
    copy.trial.trialId = "trial-2";
    next.entries.unshift(copy);
    next.proposal.evidenceIds.unshift("trial-2");
    expect(()=>second.record(next)).toThrow(/UNIQUE/);
    expect(store.read("b2")).toBeNull();
    next.entries[1]!.trial.trialId = next.proposal.evidenceIds[1] = "trial-3";
    const digest = store.record(next);
    expect(second.read("b2")?.digest).toEqual(digest);
  } finally { second.close(); }
});

it("refuses foreign, unsafe and linked SQLite files",()=>{
  chmodSync(dir,0o750);
  expect(()=>new LabEvidenceStore(dir)).toThrow();
  chmodSync(dir,0o700);
  store.close();
  linkSync(path,join(dir,"other"));
  expect(()=>new LabEvidenceStore(dir)).toThrow();
  rmSync(path);
  symlinkSync(join(dir,"other"),path);
  expect(()=>new LabEvidenceStore(dir)).toThrow();
  rmSync(path);
  const foreign = new Database(path);
  foreign.exec("CREATE TABLE existing(x)");
  foreign.close();
  chmodSync(path,0o600);
  expect(()=>new LabEvidenceStore(dir)).toThrow(/Foreign/);
});

it("detects corrupted payloads",()=>{
  store.record(fixture());
  const db = new Database(path);
  db.exec("UPDATE batches SET payload='{}'");
  db.close();
  expect(()=>store.read("b1")).toThrow(/digest/);
});

it("refuses out-of-scope or non-case evidence before persistence",()=>{
  const changes: ((b: EvidenceBatch)=>void)[] = [
    b=>b.proposal.evidenceIds[0]="unrelated",
    b=>b.entries[0]!.trial.target = {...b.proposal.target, loginRevision:"foreign"},
    b=>b.resolvedModel="foreign",
    b=>b.entries[0]!.trial.requestedEffort="high",
    b=>b.entries[0]!.result.evidenceKind="historical",
    b=>b.entries[0]!.result.safety="fail",
    b=>b.expiresAtMs.cost=100,
    b=>b.windows[0]!.endedAtMs=101,
    b=>b.manifestHash="bad",
    b=>Object.assign(b.entries[0]!,{prompt:"forbidden"}),
  ];
  for (const change of changes) {
    const b = fixture();
    change(b);
    expect(()=>store.record(b)).toThrow();
    expect(store.read("b1")).toBeNull();
  }
});
