import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { maxRequests, scheduledExperiment } from "./gemini-experiment.js";
import { assessRecommendation, renderReport, type LabRun, type Trial } from "./report.js";
import { atomicWrite, readRuns, writeRun } from "./results.js";
import { readLiveKey, runGemini } from "./run-gemini.js";
import { batchLimitMs, retryAfter, retryInterval, scheduledV2, type RetryOptions } from "./scheduled-retry.js";

const maxWindowsPerModel = 6;

interface Policy {
  enabled: true;
  freeTierProjectWithoutBilling: true;
  dailyRequestBudget: number;
  approvedModels: string[];
}

function policyFrom(input: unknown): Policy {
  const policy = input as Partial<Policy> | null;
  if (policy?.enabled !== true || policy.freeTierProjectWithoutBilling !== true
    || !Number.isInteger(policy.dailyRequestBudget) || policy.dailyRequestBudget! < 0
    || policy.dailyRequestBudget! > maxRequests || !Array.isArray(policy.approvedModels)
    || !policy.approvedModels.every(model => typeof model === "string" && /^gemini-[a-z0-9][a-z0-9.-]{0,78}$/.test(model))
    || new Set(policy.approvedModels).size !== policy.approvedModels.length) {
    throw new Error("Provider lab requires explicit opt-in, an approved Gemini model list, a daily request budget of 0–36, and a Google project with billing disabled.");
  }
  return policy as Policy;
}

function temporaryFailure({ result }: Trial) {
  return result.outcome === "connection_error"
    || (result.outcome === "http_error" && (result.status === 429 || (result.status ?? 0) >= 500));
}

function assess(runs: LabRun[], protocol: ReturnType<typeof scheduledExperiment>) {
  const live = runs.filter(run => run.mode === "live");
  const deferred = live.filter(run => run.batchStopped === "deadline" || run.trials.some(temporaryFailure));
  const usable = live.filter(run => !deferred.includes(run));
  const { blockers, runBlocked } = assessRecommendation(usable, protocol);
  const status = blockers.length === 0 ? "recommend"
    : runBlocked || live.length >= maxWindowsPerModel ? "concluded" : "eligible";
  const throttled = deferred.filter(run => run.trials.some(({ result }) =>
    result.outcome === "http_error" && result.status === 429)).length;
  const verdict = status === "recommend" ? "recommend"
    : runBlocked ? "acceptance_blocked"
    : status === "eligible" ? "pending"
    : throttled === live.length ? "inconclusive_provider_throttled"
    : "inconclusive";
  if (verdict === "inconclusive_provider_throttled" || verdict === "inconclusive") {
    blockers.unshift(`Inconclusive. ${usable.length} of ${live.length} attempts usable. Provider throttled ${throttled} (HTTP 429).`);
  }
  return {
    ...(protocol.id === scheduledV2 && status === "eligible" ? { retryNotBefore: retryAfter(live) } : {}),
    verdict, status, attempts: live.length, blockers,
    evidence: usable.map(run => run.id),
    deferred: deferred.map(run => run.id),
  };
}

const runtime = {
  now: () => new Date(),
  preflight: () => { readLiveKey(); },
  run: (protocol: ReturnType<typeof scheduledExperiment>, deadline?: number) =>
    runGemini("live", maxRequests, protocol, temporaryFailure, deadline),
};

export async function runAutopilot(input: unknown, stateDir: string, preview: boolean, deps = runtime, retry?: RetryOptions) {
  const policy = policyFrom(input);
  if (retry) retryInterval(retry);
  const output = retry ? join(stateDir, scheduledV2) : stateDir;
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const candidates = policy.approvedModels.map(model => {
    const protocol = scheduledExperiment(model, retry);
    const dir = join(output, model);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const runs = readRuns(dir, protocol);
    if (retry && runs.some(run => !("minimumRequestIntervalMs" in run.experiment)
      || run.experiment.minimumRequestIntervalMs !== protocol.minimumRequestIntervalMs)) {
      throw new Error("Cannot change pacing within an existing scheduled V2 experiment.");
    }
    return { protocol, dir, runs, decision: assess(runs, protocol) };
  });
  const publish = () => {
    for (const { protocol, dir, runs, decision } of candidates) {
      const notes = decision.deferred.map(id => {
        const reason = runs.find(run => run.id === id)?.batchStopped === "deadline" ? "batch deadline" : "provider failure";
        return `- ${id}: ${reason} deferred this window. It remains visible below.\n`;
      });
      if (decision.retryNotBefore) notes.push(`- Next batch no earlier than ${decision.retryNotBefore}. The shared UTC reservation still applies.\n`);
      atomicWrite(join(dir, "report.md"), renderReport(runs, protocol, decision.blockers)
        + (notes.length ? "\n## Deferred windows\n\n" + notes.join("") : ""));
    }
    const decisions = candidates.map(({ protocol, decision, dir }) => ({
      model: protocol.model, ...decision, report: join(dir, "report.md"),
    }));
    atomicWrite(join(output, "autopilot.json"), JSON.stringify({
      decisions,
      recommendations: decisions.filter(decision => decision.status === "recommend")
        .map(decision => ({ ...decision, operatorApproval: "required" })),
    }, null, 2) + "\n");
  };

  const now = deps.now();
  const eligible = candidates.filter(candidate => candidate.decision.status === "eligible");
  const next = eligible.filter(({ decision }) => !decision.retryNotBefore || Date.parse(decision.retryNotBefore) <= now.getTime())
    .sort((a, b) => a.decision.attempts - b.decision.attempts)[0];
  if (!preview) publish();
  if (!next && eligible.length) return "Provider backoff active. No batch reserved.";
  if (policy.dailyRequestBudget < maxRequests || !next) {
    return policy.dailyRequestBudget < maxRequests ? "Insufficient daily request budget." : "No eligible approved models.";
  }
  const day = now.toISOString().slice(0, 10);
  if (retry && new Date(now.getTime() + batchLimitMs).toISOString().slice(0, 10) !== day) {
    return "Insufficient time before UTC day rollover. No batch reserved.";
  }
  if (preview) return `Would evaluate ${next.protocol.model}${retry ? ` (${scheduledV2}, ${next.protocol.minimumRequestIntervalMs / 1000}s spacing)` : ""} with up to ${maxRequests} requests.`;

  deps.preflight();
  try {
    // Reserve before provider work. A crash still consumes this day's reservation.
    writeFileSync(join(stateDir, `day-${day}.claim`), next.protocol.model + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "UTC day already reserved.";
    throw error;
  }
  const run = await deps.run(next.protocol, retry ? now.getTime() + batchLimitMs : undefined);
  writeRun(next.dir, run);
  next.runs.push(run);
  next.decision = assess(next.runs, next.protocol);
  const deferred = next.decision.deferred.includes(run.id);
  publish();
  return `${next.protocol.model}: ${run.batchStopped ? "deferred after batch deadline" : deferred ? "deferred after provider failure" : next.decision.status} (${run.requests}/${maxRequests} requests).`;
}
