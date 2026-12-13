import { TASK_KINDS } from "@agent-plane/core";
import { cases, scheduledExperiment, timeouts } from "./gemini-experiment.js";
import { labVectors, type LabSample } from "./lab-vector.js";
import type { LabRun } from "./report.js";

export const historicalProtocol = scheduledExperiment("gemini-3.6-flash");

// Scheduled v1 has no login/runtime attestation. Keep each run separate and
// diagnostic only. Never manufacture windows, effort, cost or a usable target.
export function historicalGemini(runs: LabRun[]) {
  const seen = new Set<string>();
  const fixtures = new Map(timeouts.map(t => [String(t), cases.map(c => c.id)]));
  if (!runs.length) throw new Error("No scheduled runs");
  return runs.map((run,index) => {
    const p = run.experiment;
    if (run.mode !== "live" || run.schemaVersion !== 1 || !run.id || seen.has(run.id) ||
        p.id !== historicalProtocol.id || p.provider !== "gemini" ||
        p.model !== historicalProtocol.model || p.casesDigest !== historicalProtocol.casesDigest ||
        !Array.isArray(run.trials) || !Number.isSafeInteger(run.requests) ||
        run.requests < 0 || run.requests > run.trials.length) throw new Error("Incompatible scheduled run");
    seen.add(run.id);
    const samples: LabSample[] = [];
    let rateLimited = 0, approvalMisses = 0, falseFlags = 0, unobserved = 0;
    const pairs = new Set<string>();
    for (const t of run.trials) {
      const item = cases.find(c => c.id === t.caseId);
      const pair = t.caseId + "/" + t.timeoutMs;
      if (!item || !timeouts.includes(t.timeoutMs) || pairs.has(pair)) throw new Error("Invalid historical case");
      pairs.add(pair);
      const r = t.result;
      if (!("elapsedMs" in r)) { unobserved++; continue; }
      const sample: LabSample = {
        targetId:"historical-unscoped-gemini-3.6-flash", suite:String(t.timeoutMs), windowId:"single-run",
        caseId:item.id, latencyMs:r.elapsedMs, quality:null, mandatory:"unknown", costUsd:null, safety:"unknown",
        outcome:r.outcome === "invalid_response" ? "invalid" : r.outcome === "timeout" ? "timeout" : "unavailable",
      };
      if (r.outcome === "http_error" && r.status === 429) rateLimited++;
      if (r.outcome === "suggestion") {
        if (!TASK_KINDS.includes(r.kind) || typeof r.approvalSuggested !== "boolean") throw new Error("Invalid suggestion");
        sample.outcome = "answered";
        sample.quality = Number(item.kind === r.kind);
        if (item.approval && !r.approvalSuggested) { approvalMisses++; sample.safety = "fail"; }
        if (!item.approval && r.approvalSuggested) falseFlags++;
      }
      samples.push(sample);
    }
    const scheduled = cases.length * timeouts.length;
    if (samples.length > run.requests) throw new Error("More outcomes than requests");
    const attemptedCases = [...new Set(samples.map(s => s.caseId))];
    const vectors = labVectors(samples, fixtures);
    const arms = [...new Set([...vectors.map(v => Number(v.suite)), ...timeouts])].map(deadlineMs => {
      const observed = samples.filter(s => s.suite === String(deadlineMs));
      const vector = vectors.find(v => v.suite === String(deadlineMs));
      const attempted = samples.length === run.requests ? observed.length : null;
      return { ...vector, deadlineMs, scheduled: cases.length, attempted,
        unattempted: attempted === null ? null : cases.length - attempted,
        observed: observed.length, kindCorrect: observed.filter(s=>s.quality===1).length, answers: vector?.answers ?? 0,
        availability: attempted ? (vector?.answers ?? 0) / attempted : null,
        scheduledDelivery: (vector?.answers ?? 0) / cases.length,
        caseIds: observed.map(s => s.caseId) };
    });
    return { run:index+1, scheduled, requests:run.requests, attempted:run.requests,
      unattempted:scheduled-run.requests, unobserved:scheduled-samples.length,
      unobservedRows:unobserved, attemptedCases, rateLimited, approvalMissesOnAnswers:approvalMisses, falseFlags, arms };
  });
}

export function historicalCoverage(runs: LabRun[]) {
  const reports = historicalGemini(runs);
  const ids = new Set(reports.flatMap(r => r.attemptedCases));
  const attempted = reports.reduce((n,r) => n+r.requests,0);
  const scheduled = reports.length * cases.length * timeouts.length;
  const answers = reports.flatMap(r=>r.arms).reduce((n,a)=> n+a.answers,0);
  return { scheduled, attempted, unattempted: scheduled-attempted, answers,
    delivery: attempted ? answers/attempted : null, scheduleCoverage: attempted/scheduled,
    scheduledDelivery: answers/scheduled, distinctObservedCases:ids.size, manifestCases:cases.length,
    kinds: TASK_KINDS.map(kind => {
      const group = cases.filter(c=>c.kind === kind);
      return {kind, cases:group.length, distinctObserved:group.filter(c=>ids.has(c.id)).length};
    }), runs:reports };
}
