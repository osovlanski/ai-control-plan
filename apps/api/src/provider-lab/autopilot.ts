import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { maxRequests, scheduledExperiment } from "./gemini-experiment.js";
import { assessRecommendation, renderReport, type LabRun, type Trial } from "./report.js";
import { atomicWrite, readRuns, writeRun } from "./results.js";
import { readLiveKey, runGemini } from "./run-gemini.js";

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
  const deferred = live.filter(run => run.trials.some(temporaryFailure));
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
    verdict, status, attempts: live.length, blockers,
    evidence: usable.map(run => run.id),
    deferred: deferred.map(run => run.id),
  };
}

const runtime = {
  now: () => new Date(),
  preflight: () => { readLiveKey(); },
  run: (protocol: ReturnType<typeof scheduledExperiment>) =>
    runGemini("live", maxRequests, protocol, temporaryFailure),
};

export async function runAutopilot(input: unknown, stateDir: string, preview: boolean, deps = runtime) {
  const policy = policyFrom(input);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const candidates = policy.approvedModels.map(model => {
    const protocol = scheduledExperiment(model);
    const dir = join(stateDir, model);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const runs = readRuns(dir, protocol);
    return { protocol, dir, runs, decision: assess(runs, protocol) };
  });
  const publish = () => {
    for (const { protocol, dir, runs, decision } of candidates) {
      const notes = decision.deferred.map(id => `- ${id}: provider failure deferred this window. It remains visible below.\n`);
      atomicWrite(join(dir, "report.md"), renderReport(runs, protocol, decision.blockers)
        + (notes.length ? "\n## Deferred windows\n\n" + notes.join("") : ""));
    }
    const decisions = candidates.map(({ protocol, decision, dir }) => ({
      model: protocol.model, ...decision, report: join(dir, "report.md"),
    }));
    atomicWrite(join(stateDir, "autopilot.json"), JSON.stringify({
      decisions,
      recommendations: decisions.filter(decision => decision.status === "recommend")
        .map(decision => ({ ...decision, operatorApproval: "required" })),
    }, null, 2) + "\n");
  };

  const next = candidates.filter(candidate => candidate.decision.status === "eligible")
    .sort((a, b) => a.decision.attempts - b.decision.attempts)[0];
  if (!preview) publish();
  if (policy.dailyRequestBudget < maxRequests || !next) {
    return policy.dailyRequestBudget < maxRequests ? "Insufficient daily request budget." : "No eligible approved models.";
  }
  if (preview) return `Would evaluate ${next.protocol.model} with up to ${maxRequests} requests.`;

  deps.preflight();
  const day = deps.now().toISOString().slice(0, 10);
  try {
    // Reserve before provider work. A crash still consumes this day's reservation.
    writeFileSync(join(stateDir, `day-${day}.claim`), next.protocol.model + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "UTC day already reserved.";
    throw error;
  }
  const run = await deps.run(next.protocol);
  writeRun(next.dir, run);
  next.runs.push(run);
  next.decision = assess(next.runs, next.protocol);
  const deferred = next.decision.deferred.includes(run.id);
  publish();
  return `${next.protocol.model}: ${deferred ? "deferred after provider failure" : next.decision.status} (${run.requests}/${maxRequests} requests).`;
}
