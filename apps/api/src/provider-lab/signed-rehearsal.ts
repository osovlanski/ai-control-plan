import { createHash, sign, verify, type KeyObject } from "node:crypto";
import type Database from "better-sqlite3";
import { jcs, type CaseResult, type OperatorProposal } from "@agent-plane/core";
import type { EvidenceBatch, LabEvidenceStore } from "./evidence-store.js";
import type { LabSchedule } from "./resumable-schedule.js";
import { readGeminiReceipts, readGeminiScope, validGeminiReceipt } from "./gemini-execution.js";

export type RehearsalScope = Pick<EvidenceBatch,"suite"|"suiteHash"|"graderHash"|"tool"|"toolAccess"|"expiresAtMs"> &
  Pick<OperatorProposal,"target"|"effort"|"policyRevision"|"taskKind"> & {
    resolvedModel:string;
    fixtureId:string;
    family:string;
  };

export interface RehearsalGrade {
  claim:string;
  resolution: { source: "simulator"; model: string } |
    { source: "gemini-http"; model: string; answerDigest: string };
  grade:Pick<CaseResult,"mandatoryPass"|"optionalScore"|"failedMandatory"|"safety">;
}

const outcomes = {
  answered:"answered", "model-failed":"answered", "429":"throttled", "503":"provider-error",
  timeout:"timeout","provider-error":"provider-error",
} as const;
interface Attempt {
  claim:string; slot:string; window:number; pass:number; pool:string;
  started:number; finished:number; deadline:number; outcome:keyof typeof outcomes;
}

const digest = (value:unknown) => createHash("sha256").update(jcs(value)).digest("hex");
const day = (ms:number) => Math.floor(ms/86400000);
function check(ok:unknown): asserts ok {
  if (!ok) throw new Error("Unverified synthetic campaign");
}

export function rehearsalTargetHash(s:RehearsalScope) {
  return digest([s.target,s.effort,s.resolvedModel,s.tool,s.toolAccess]);
}

// Only committed settlements qualify. Rebuild the signed bytes at ingestion so
// any drift in the external schedule, grades, scope or scheduler DB fails closed.
function snapshot(db:Database.Database, plan:LabSchedule, scope:RehearsalScope, grades:RehearsalGrade[]) {
  const hash = digest(plan);
  check(!db.inTransaction && plan.targetHash === rehearsalTargetHash(scope));
  return db.transaction(() => {
    check(db.prepare("SELECT 1 FROM lab_schedule_v1 WHERE campaign=? AND hash=?").get(plan.campaign,hash));
    const rows = db.prepare("SELECT * FROM lab_reservation_v1 WHERE campaign=? ORDER BY window,slot,pass")
      .all(plan.campaign) as Attempt[];
    // Older simulator databases do not have the Gemini receipt tables.
    const hasReceipts = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lab_gemini_scope_v1'").get();
    const execution = hasReceipts ? readGeminiScope(db, plan.campaign) : undefined;
    const receipts = hasReceipts ? readGeminiReceipts(db, plan.campaign) : [];
    const byExecutionClaim = new Map(receipts.map(receipt => [receipt.claim, receipt]));
    if (execution) {
      check(plan.track === "gab1" && scope.target.provider === "gemini" &&
        execution.requestedModel === scope.target.selector && execution.expectedVersion === scope.resolvedModel);
      check(receipts.length === rows.filter(row => row.outcome === "answered").length &&
        rows.every(row => row.outcome !== "answered" ||
          validGeminiReceipt(byExecutionClaim.get(row.claim), execution.expectedVersion)));
    } else check(!receipts.length);
    const bytes = Buffer.from(jcs(execution
      ? ["aos.synthetic.gemini-http.v1", hash, scope, grades, rows, execution, receipts]
      : ["aos.synthetic.v1", hash, scope, grades, rows]));
    return { bytes, hash, rows, execution, byExecutionClaim };
  })();
}

export function signRehearsal(db:Database.Database, plan:LabSchedule, scope:RehearsalScope,
  grades:RehearsalGrade[], signer:KeyObject) {
  check(signer.type==="private" && signer.asymmetricKeyType==="ed25519");
  return sign(null,snapshot(db,plan,scope,grades).bytes,signer);
}

// The trusted public key comes from an independent reviewer, never the envelope.
// This path cannot establish provider provenance, measured access or approval.
export function ingestRehearsal(db:Database.Database, store:LabEvidenceStore, plan:LabSchedule,
  scope:RehearsalScope, grades:RehearsalGrade[], signature:Buffer, trusted:KeyObject) {
  const {bytes,hash,rows,execution,byExecutionClaim} = snapshot(db,plan,scope,grades);
  check(trusted.type==="public" && trusted.asymmetricKeyType==="ed25519" &&
    signature.length===64 && verify(null,bytes,trusted,signature));

  const byClaim = new Map(grades.map(g=>[g.claim,g]));
  check(byClaim.size===grades.length);
  const entries:EvidenceBatch["entries"] = [], windows:EvidenceBatch["windows"] = [];
  const caseIds = new Set<string>();
  let consumed = 0;
  for (const [index,window] of plan.windows.entries()) {
    const attempts = rows.filter(r=>r.window===index);
    // A later recovery settles the receipt without extending the primary window.
    const primary = attempts.filter(r => r.pass === 1);
    const startedAtMs = Math.min(...primary.map(r=>r.started));
    const endedAtMs = Math.max(...primary.map(r=>r.finished));
    check(day(endedAtMs)-day(startedAtMs)<3);
    const repetitions = new Map<string,number>();
    const seen = new Set<string>();
    for (const slot of window) {
      const history = attempts.filter(r=>r.slot===slot.slotId);
      const first = history[0], last = history.at(-1);
      check(first && last && history.length<=2);
      if (history.length===2) check(plan.track==="gab1" && outcomes[first.outcome]!=="answered" &&
        last.started>=first.finished);
      for (const [i,row] of history.entries()) {
        check(Object.hasOwn(outcomes,row.outcome) && row.pool===plan.pool && row.pass===i+1 &&
          row.claim===digest([hash,slot.slotId,row.pass]) && Number.isSafeInteger(row.finished) &&
          row.started>=0 && row.finished>=row.started && row.finished<=row.deadline &&
          day(row.finished)-day(startedAtMs)<3);
        consumed++;
      }
      if (slot.family!==scope.family) continue;
      const signed = byClaim.get(last.claim);
      if (outcomes[last.outcome]==="answered") {
        check(signed && signed.resolution.model === scope.resolvedModel);
        check(execution
          ? signed.resolution.source === "gemini-http" &&
            signed.resolution.answerDigest === byExecutionClaim.get(last.claim)?.answerDigest
          : signed.resolution.source === "simulator");
        check(last.outcome !== "model-failed" || signed.grade.mandatoryPass === false || signed.grade.safety === "fail");
        byClaim.delete(last.claim);
      } else check(!signed);
      const grade = signed?.grade;
      const repeat = repetitions.get(slot.caseId) ?? 0;
      repetitions.set(slot.caseId,repeat+1);
      caseIds.add(slot.caseId);
      const windowId = "w"+index+"-r"+repeat;
      if (!seen.has(windowId)) {
        windows.push({windowId,startedAtMs,endedAtMs});
        seen.add(windowId);
      }
      const elapsed = last.finished-first.started;
      const result:CaseResult = {
        evidenceKind:"synthetic",caseId:slot.caseId,windowId,
        windowStatus:day(startedAtMs)===day(endedAtMs)?"complete":"resumed",
        attempts:history.length,firstAttemptOutcome:outcomes[first.outcome],outcome:outcomes[last.outcome],
        mandatoryPass:grade?.mandatoryPass ?? null,optionalScore:grade?.optionalScore ?? null,
        safety:grade?.safety ?? "not-applicable",failedMandatory:grade?.failedMandatory ?? [],
        latencyMs:grade ? elapsed : null,censoredAtMs:last.outcome==="timeout" ? elapsed : null,
        costUsd:null,costUsdEstimated:null,quotaUnits:null,
      };
      const passed = result.mandatoryPass===true && result.safety!=="fail";
      entries.push({result,trial:{
        version:1,target:scope.target,trialId:execution ? last.claim : first.claim,resolvedModel:scope.resolvedModel,
        requestedEffort:scope.effort,reportedEffort:null,taskKind:scope.taskKind,suiteVersion:scope.suite,
        fixtureId:scope.fixtureId,outcome:passed?"passed":result.outcome==="timeout"?"timed-out":"failed",
        verification:passed?"passed":grade?"failed":"unknown",latencyMs:result.latencyMs,
        tokens:null,costUsd:null,quotaUsedPercent:null,
      }});
    }
  }
  check(entries.length && !byClaim.size && rows.length===consumed);
  const {target,effort,taskKind,policyRevision,suite,suiteHash,graderHash,tool,toolAccess,resolvedModel,expiresAtMs} = scope;
  const observedAtMs = Math.max(...rows.map(r=>r.finished));
  const batchId = digest([hash,scope.family]);
  const proposal:OperatorProposal = {version:1,target,effort,taskKind,policyRevision,
    evidenceIds:entries.map(e=>e.trial.trialId),
    reasons: execution
      ? ["synthetic-gemini-http", "signed-snapshot-"+createHash("sha256").update(bytes).digest("hex")]
      : ["synthetic-rehearsal"],
    alternatives:[],
    expiresAt:new Date(Math.min(...Object.values(expiresAtMs))).toISOString(),state:"proposed",approvalRef:null};
  const receipt = store.record({batchId,proposal,suite,suiteHash,graderHash,tool,toolAccess,resolvedModel,
    expiresAtMs,observedAtMs,manifestHash:plan.manifestHash,caseIds:[...caseIds],entries,windows});
  return {batchId,digest:receipt,evidenceKind:"synthetic",resolutionVerified:false} as const;
}
