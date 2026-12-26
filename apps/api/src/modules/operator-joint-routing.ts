import {
  classifyTask, DIMENSION_K, effortLevelFor, isOperatorObservation, isOperatorProposal, isOperatorTarget, isOperatorTrial, sizeOf,
  jcs, normalizeBenchmark, operatorEvidence, sameOperatorTarget, telemetryWeight,
  type OperatorObservation, type OperatorProposal, type OperatorTarget, type OperatorTrial,
  type TaskClassification, type TaskDimension, type TaskIntent, type TaskKind,
} from "@agent-plane/core";
import { COST_SCALE_USD_PER_TASK } from "./model-selection.js";
import { route, type RouteCandidate, type RouteRequest } from "./router.js";

/** Sanitized, in-memory snapshot. The caller supplies the current inventory, the
 * complete evidence batch and an independent index of owner-approved records. */
export interface JointRouteInput {
  workspace: string;
  runAs: OperatorTarget["runAs"];
  nowMs: number;
  policyRevision: string;
  intent: TaskIntent;
  request: Omit<RouteRequest, "profile" | "needsRepo" | "needsAgentUser" | "userOverride">;
  assistants: RouteCandidate[];
  remainingUsd?: number | null;
  inventory: { target: OperatorTarget; resolvedModel: string | null; contextWindowTokens?: number }[];
  observations: OperatorObservation[];
  suite: { suiteVersion: string; fixtureId: string; latencyScaleMs: number };
  trials: OperatorTrial[];
  proposals: OperatorProposal[];
  ownerApprovals: Map<string, OperatorProposal>;
}

type Choice = Pick<OperatorProposal, "target" | "effort" | "reasons">;
type Ranked = Choice & { score: number; coverage: number; estimatedUsd: number | null };

function indexUnique<T>(rows: T[], key: (row: T) => string) {
  const index = new Map(rows.map(row => [key(row), row]));
  if (index.size !== rows.length) throw new Error("Ambiguous joint replay snapshot");
  return index;
}

// Use K13's profile weights, no-prior shrinkage and missing-dimension rule.
// Lab verification and latency are synthetic metrics, never production telemetry.
function scoreTrials(trials: OperatorTrial[], classification: TaskClassification, latencyScaleMs: number) {
  const n = trials.length;
  const passed = trials.filter(t => t.outcome === "passed").length;
  const reasons = [`${passed}/${n} verified trials`];
  let weighted = 0;
  let coverage = 0;
  function add(dimension: TaskDimension, value: number | undefined) {
    if (value === undefined) return;
    const weight = classification.weights[dimension];
    weighted += weight * telemetryWeight(n, DIMENSION_K[dimension]) * value;
    coverage += weight;
    reasons.push(`${dimension} ${value.toFixed(3)} × profile ${weight.toFixed(3)} × ${n}/${n + DIMENSION_K[dimension]}`);
  }
  add("coding", passed / n);
  if (trials.every(t => t.latencyMs !== null)) {
    const mean = trials.reduce((sum, t) => sum + t.latencyMs!, 0) / n;
    add("speed", normalizeBenchmark({ value: mean, direction: "lower", scaleMax: latencyScaleMs }));
  }
  if (trials.every(t => t.target.accountKind === "api" && t.costUsd?.provenance === "measured")) {
    const perPass = trials.reduce((sum, t) => sum + t.costUsd!.value, 0) / passed;
    add("cost", normalizeBenchmark({ value: perPass, direction: "lower", scaleMax: COST_SCALE_USD_PER_TASK }));
  }
  return { score: weighted / coverage, coverage, reasons };
}

/** Replay the same task twice. The incumbent is route()'s unmodified decision.
 * Only eligible target/effort pairs enter the independent shadow ranking. */
export function replayJointRoute(input: JointRouteInput) {
  const { intent, nowMs, runAs, suite } = input;
  if (!Number.isFinite(nowMs) || !Number.isFinite(suite.latencyScaleMs) || suite.latencyScaleMs <= 0 ||
      !Array.from(input.observations).every(isOperatorObservation) || !Array.from(input.trials).every(isOperatorTrial) ||
      !Array.from(input.proposals).every(isOperatorProposal) || ![...input.ownerApprovals.values()].every(isOperatorProposal) ||
      !input.inventory.every(row => isOperatorTarget(row.target))) {
    throw new Error("Invalid joint replay evidence");
  }
  const inventory = indexUnique(input.inventory, row => jcs(row.target));
  const trials = indexUnique(input.trials, t => t.trialId);
  const assistants = indexUnique(input.assistants, a => a.id);
  const proposals = indexUnique(input.proposals, p => jcs([p.target, p.effort]));
  const incumbent = route({
    ...input.request, profile: intent.profile, needsRepo: !!intent.repository,
    needsAgentUser: runAs === "agent", userOverride: intent.overrides?.assistantId,
  }, input.assistants);
  const classification = classifyTask(intent);
  const taskKind = classification.taskKind as TaskKind;
  const exclusions: Choice[] = [];
  const ranked: Ranked[] = [];

  for (const key of [...proposals.keys()].sort()) {
    const proposal = proposals.get(key)!;
    const { target, effort, approvalRef } = proposal;
    const { assistantId, provider, selector } = target;
    const current = inventory.get(jcs(target));
    const manifest = assistants.get(assistantId)?.manifest;
    const verdict = incumbent.candidates.find(c => c.assistantId === assistantId);
    const reasons = [...(verdict?.filterFailures ?? ["assistant unavailable"])];
    if (target.workspace !== input.workspace || target.runAs !== runAs || !current) reasons.push("outside current scope");
    if (manifest?.assistantId !== assistantId || manifest.provider !== provider ||
        !manifest.core.models.some(m => m.id === selector)) reasons.push("selector unavailable");
    const modelFailure = verdict?.excludedModels?.[selector];
    if (typeof modelFailure === "string") reasons.push(modelFailure);
    if (intent.overrides?.assistantId && intent.overrides.assistantId !== assistantId) reasons.push("assistant override");
    if (intent.overrides?.model && intent.overrides.model !== selector) reasons.push("model override");
    const minimum = intent.requirements?.minContextTokens;
    const capacity = current?.contextWindowTokens;
    if (minimum !== undefined && (capacity === undefined || !Number.isSafeInteger(capacity) || capacity < minimum)) {
      reasons.push("context insufficient");
    }

    const quote = target.accountKind === "api" && verdict?.cost?.selector === selector
      ? verdict.cost.estimate : undefined;
    const estimate = quote && Number.isFinite(quote.typicalUsd) && Number.isFinite(quote.highUsd) &&
      quote.typicalUsd >= 0 && quote.highUsd >= quote.typicalUsd ? quote : undefined;
    const cap = input.remainingUsd;
    if (verdict?.cost?.budgetRefusal || (cap !== undefined &&
        (cap === null || !Number.isFinite(cap) || !estimate || estimate.highUsd > cap))) reasons.push("budget refused");

    const evidence = operatorEvidence(target, input.observations, nowMs, effort);
    if (evidence !== "verified") reasons.push(evidence);
    const approved = approvalRef === null ? undefined : input.ownerApprovals.get(approvalRef);
    if (!approved || proposal.state !== "approved" || jcs(approved) !== jcs(proposal) ||
        proposal.policyRevision !== input.policyRevision || proposal.taskKind !== taskKind ||
        Date.parse(proposal.expiresAt) <= nowMs) reasons.push("not approved for current scope");

    const rows = proposal.evidenceIds.map(id => trials.get(id)).filter((t): t is OperatorTrial => !!t);
    if (effort !== null && rows.some(t => t.reportedEffort === null)) reasons.push("effort unreported");
    if (rows.length !== proposal.evidenceIds.length || !rows.some(t => t.outcome === "passed") ||
        rows.some(t => !sameOperatorTarget(t.target, target) || t.taskKind !== taskKind ||
          t.fixtureId !== suite.fixtureId || t.suiteVersion !== suite.suiteVersion ||
          t.requestedEffort !== effort || t.reportedEffort !== effort ||
          !t.resolvedModel || t.resolvedModel !== current?.resolvedModel ||
          t.outcome === "denied" || t.outcome === "skipped")) reasons.push("unqualified trials");

    if (reasons.length) {
      exclusions.push({ target, effort, reasons });
      continue;
    }
    const scored = scoreTrials(rows, classification, suite.latencyScaleMs);
    ranked.push({ target, effort, ...scored, estimatedUsd: estimate?.typicalUsd ?? null,
      reasons: ["verified access and launch", "owner approved", ...scored.reasons,
        ...(input.request.preferLowerCost && estimate ? ["prefer lower estimated USD"] : [])] });
  }

  // Stable sort preserves canonical target/effort order on exact ties.
  ranked.sort((a, b) => (input.request.preferLowerCost
    ? (a.estimatedUsd ?? Infinity) - (b.estimatedUsd ?? Infinity) : 0) ||
    b.score - a.score || b.coverage - a.coverage);
  const [proposed = null, ...alternatives] = ranked;
  // A family to evaluate is not a routable target. Derive this hint only after
  // ranking, from current-scope inventory, without projecting alias evidence.
  const fable = input.inventory.filter(({ target, resolvedModel }) =>
    target.workspace === input.workspace && target.runAs === runAs && target.provider === "anthropic" &&
    [target.selector, resolvedModel].some(id => id && /^(?:fable|claude-fable-\d+(?:-\d+)*)(?:\[1m\])?$/.test(id)));
  const inFamily = ({ target }: Choice) => fable.some(row => sameOperatorTarget(row.target, target));
  const futureCandidates = ranked.some(inFamily) ? [] : [{
    family: "claude-fable" as const,
    purpose: "quality-evaluation" as const,
    priority: effortLevelFor(intent.profile, classification, sizeOf(intent)).level === "high" ? "high" : "normal",
    state: !fable.length ? "not-in-inventory" :
      fable.every(row => exclusions.some(choice => sameOperatorTarget(choice.target, row.target)))
        ? "excluded" : "awaiting-qualification",
  }];
  return { mode: "shadow" as const, taskKind, incumbent, proposed, alternatives, exclusions, futureCandidates };
}
