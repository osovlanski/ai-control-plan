import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { summarizeCases } from "@agent-plane/core";
import { fakeOperatorRecords } from "../../../packages/core/test/fixtures/operator-records.js";
import { LabEvidenceStore } from "../src/provider-lab/evidence-store.js";
import { labSchedule } from "../src/provider-lab/resumable-schedule.js";
import { ingestRehearsal, rehearsalTargetHash, signRehearsal,
  type RehearsalGrade, type RehearsalScope } from "../src/provider-lab/signed-rehearsal.js";
import { scheduleFixture } from "./fixtures/lab-schedule.js";

const day = 86400000, expires = 6*day;
let path:string, db:Database.Database, store:LabEvidenceStore;
afterEach(()=>{
  db.close();
  store.close();
  rmSync(path,{recursive:true,force:true});
});

function fixture(track:"gab1"|"S"="gab1", stopEarly=false, recover=false) {
  path = mkdtempSync(join(tmpdir(),"signed-lab-"));
  db = new Database(":memory:");
  store = new LabEvidenceStore(path);
  const scope:RehearsalScope = {
    target:fakeOperatorRecords().target, effort:null, taskKind:"coding", policyRevision:"p1",
    suite:track, suiteHash:"a".repeat(64), graderHash:"c".repeat(64), tool:"fake",toolAccess:"none",
    fixtureId:"suite",family:"family-0",resolvedModel:"fake-model",
    expiresAtMs:{mandatory:expires,safety:expires,quality:expires,availability:expires,
      reliability:expires,latency:expires,quota:expires,cost:expires},
  };
  const plan = scheduleFixture(track);
  plan.windows = plan.windows.slice(0,2);
  plan.targetHash = rehearsalTargetHash(scope);
  const runner = labSchedule(db,plan);
  const grades:RehearsalGrade[] = [];
  for (let i=0; i<2; i++) {
    let now = i*(day+3600000);
    for(const slot of plan.windows[i]!) {
      if (stopEarly && i===1 && grades.length>9) break;
      const r = runner.reserve(now);
      if (r.status!=="reserved") throw new Error("No reservation");
      const claim = r.reservation.claim;
      const needsRecovery = recover && slot.slotId === "slot-0-0";
      runner.finish(claim, now+10, needsRecovery ? "timeout" : "answered");
      if (!needsRecovery && slot.family===scope.family) grades.push({claim,resolution:{source:"simulator",model:"fake-model"},
        grade:{mandatoryPass:true,optionalScore:0.5,failedMandatory:[],safety:"pass"}});
      now+=12000;
    }
  }
  if (recover) {
    const now = day + 2 * 3600000;
    const result = runner.reserve(now);
    if (result.status !== "reserved") throw new Error("No recovery reservation");
    const { claim } = result.reservation;
    runner.finish(claim, now + 10, "answered");
    grades.push({claim,resolution:{source:"simulator",model:"fake-model"},
      grade:{mandatoryPass:true,optionalScore:0.5,failedMandatory:[],safety:"pass"}});
  }
  const key = generateKeyPairSync("ed25519");
  const sign = () => signRehearsal(db,plan,scope,grades,key.privateKey);
  const signature = sign();
  return { scope,grades,sign,ingest:(sig=signature,trusted=key.publicKey)=>
    ingestRehearsal(db,store,plan,scope,grades,sig,trusted) };
}

it("binds one synthetic family to scheduler timestamps and rejects replay",()=>{
  const {ingest} = fixture();
  const receipt = ingest();
  expect(receipt.resolutionVerified).toBe(false);
  const {batch} = store.read(receipt.batchId)!;
  expect(batch.windows[1]!.startedAtMs).toBe(day+3600000);
  expect(summarizeCases(batch.entries.map(e=>e.result),batch.caseIds)).toMatchObject({
    evidenceKind:"synthetic",distinctCases:8,completeWindows:2,quality:1,
  });
  expect(batch.proposal.approvalRef).toBeNull();
  expect(()=>ingest()).toThrow(/UNIQUE/);
});

it("preserves primary window boundaries when signed recovery settles later", () => {
  const receipt = fixture("gab1", false, true).ingest();
  const { batch } = store.read(receipt.batchId)!;
  expect(batch.windows[0]!.endedAtMs).toBeLessThan(batch.windows[1]!.startedAtMs);
  expect(batch.observedAtMs).toBe(day + 2 * 3600000 + 10);
  expect(batch.entries[0]?.result).toMatchObject({
    windowStatus: "complete", attempts: 2, firstAttemptOutcome: "timeout",
  });
});

it("keeps repeated coding trials clustered by case",()=>{
  const receipt = fixture("S").ingest();
  const {batch} = store.read(receipt.batchId)!;
  expect(batch.caseIds).toHaveLength(1);
  expect(batch.entries).toHaveLength(6);
  expect(batch.windows).toHaveLength(6);
});

it("fails closed on forged grade, scope, key, or changed reservation history",()=>{
  const {scope,grades,ingest} = fixture();
  expect(()=>ingest(undefined,generateKeyPairSync("ed25519").publicKey)).toThrow();
  grades[0]!.grade.optionalScore = 1;
  expect(()=>ingest()).toThrow();
  grades[0]!.grade.optionalScore = 0.5;
  scope.policyRevision="p2";
  expect(()=>ingest()).toThrow();
  scope.policyRevision="p1";
  db.exec("UPDATE lab_reservation_v1 SET finished=finished+1");
  expect(()=>ingest()).toThrow();
});

it("rejects even signed incomplete schedules",()=>{
  expect(()=>fixture("gab1",true).ingest()).toThrow(/Unverified/);
});

it("rejects signed model substitution and missing grades",()=>{
  const {grades,ingest,sign} = fixture();
  grades[0]!.resolution.model="substitute";
  expect(()=>ingest(sign())).toThrow(/Unverified/);
  grades.shift();
  expect(()=>ingest(sign())).toThrow(/Unverified/);
});
