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
        caseId:item.id, latencyMs:r.elapsedMs, quality:null, costUsd:null, safety:"unknown",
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
    return { run:index+1, requests:run.requests, rateLimited, unobserved, approvalMissesOnAnswers:approvalMisses, falseFlags,
      arms:labVectors(samples,fixtures).map(v=>({ ...v, deadlineMs:Number(v.suite) })) };
  });
}
