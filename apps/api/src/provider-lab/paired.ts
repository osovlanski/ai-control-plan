import {
  isOperatorTarget, isOperatorTrial, operatorEvidence, sameOperatorTarget,
  type OperatorTarget, type OperatorTrial,
} from "@agent-plane/core";
import { discoverOperatorModels } from "../modules/operator-model-discovery.js";

interface Arm {
  selector: string;
  resolvedModel: string;
  // One chronological attempt list per fixture, including any retries.
  attempts: OperatorTrial[];
}
export interface Comparison {
  batch: unknown;
  baseline: Arm;
  challenger: Arm;
  target: OperatorTarget; // exact baseline scope
  effort: string;
  taskKind: string;
  suiteVersion: string;
  fixtures: string[];
  limits: { minimumPairs: number; minimumPassRate: number; maxP95Ms: number; maxRequests: number; maxUsd: number };
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid paired comparison");
}
const name = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(s);
const sum = (xs: number[]) => {
  const n = xs.reduce((a, b) => a + b, 0);
  check(Number.isFinite(n));
  return n;
};

/** Read-only retrospective. Never admits a live call, mints a trial or promotes a model. */
export function compareLab(input: Comparison, nowMs = Date.now()) {
  const { baseline, challenger, target, limits, fixtures, effort } = input;
  check(isOperatorTarget(target) && baseline.selector === target.selector && baseline.selector !== challenger.selector &&
    [input.taskKind, input.suiteVersion, effort].every(name) && Array.isArray(fixtures) &&
    fixtures.length > 0 && fixtures.every(name) && new Set(fixtures).size === fixtures.length);
  check(Number.isSafeInteger(limits.minimumPairs) && limits.minimumPairs > 0 &&
    Number.isSafeInteger(limits.maxRequests) && limits.maxRequests > 0 &&
    Number.isFinite(limits.maxUsd) && limits.maxUsd >= 0 && Number.isFinite(limits.maxP95Ms) && limits.maxP95Ms > 0 &&
    Number.isFinite(limits.minimumPassRate) && limits.minimumPassRate >= 0 && limits.minimumPassRate <= 1);
  const initial = discoverOperatorModels(input.batch);
  check(Date.parse(initial.asOf) <= nowMs);
  const scan = discoverOperatorModels({ ...input.batch as object, asOf: new Date(nowMs).toISOString() });
  const rows = [...scan.added, ...scan.unchanged];
  const ids = new Set<string>();
  const blockers = new Set<string>();
  function summarize(arm: Arm) {
    const exact = { ...target, selector: arm.selector };
    check(isOperatorTarget(exact) && name(arm.resolvedModel) && Array.isArray(arm.attempts));
    const row = rows.find(r => sameOperatorTarget(r.target, exact));
    const evidence = row ? operatorEvidence(exact, row.observations, nowMs, effort) : "absent";
    const block = (reason: string) => blockers.add(arm.selector + " " + reason);
    if (evidence !== "verified") block(evidence);
    const groups = new Map(fixtures.map(f => [f, [] as OperatorTrial[]]));
    for (const t of arm.attempts) {
      check(isOperatorTrial(t) && sameOperatorTarget(t.target, exact) && !ids.has(t.trialId) &&
        t.taskKind === input.taskKind && t.suiteVersion === input.suiteVersion &&
        t.requestedEffort === effort && groups.has(t.fixtureId));
      ids.add(t.trialId);
      const group = groups.get(t.fixtureId)!;
      check(!["passed", "denied", "skipped"].includes(group.at(-1)?.outcome ?? ""));
      group.push(t);
    }
    const latencies: number[] = [];
    const attempted = new Set<string>();
    let accepted = 0, blocked = 0, missing = 0;
    for (const [id, group] of groups) {
      if (!group.length) { missing++; continue; }
      if (group.some(t => t.outcome === "denied" || t.outcome === "skipped")) blocked++;
      const runs = group.filter(t => t.outcome !== "denied" && t.outcome !== "skipped");
      if (!runs.length) continue;
      attempted.add(id);
      if (runs.some(t => t.resolvedModel !== arm.resolvedModel || t.reportedEffort !== effort)) block("unconfirmed model or effort");
      if (runs.some(t => t.outcome === "passed")) accepted++;
      if (runs.every(t => t.latencyMs !== null)) latencies.push(sum(runs.map(t => t.latencyMs!)));
    }
    const tasks = attempted.size;
    const requests = arm.attempts.filter(t => t.outcome !== "skipped");
    const spend = target.accountKind === "api" && requests.length && requests.every(t => t.costUsd?.provenance === "measured")
      ? sum(requests.map(t => t.costUsd!.value)) : null;
    const p95Ms = tasks && latencies.length === tasks
      ? latencies.sort((a, b) => a - b)[Math.ceil(tasks * 0.95) - 1]! : null;
    const passRate = tasks ? accepted / tasks : null;
    if (blocked || missing) block("incomplete suite");
    if (passRate === null || passRate < limits.minimumPassRate) block("quality");
    if (p95Ms === null || p95Ms > limits.maxP95Ms) block("latency");
    return { attempted, result: { selector: arm.selector, evidence, tasks, accepted, blocked, missing,
      requests: requests.length, p95Ms, passRate, measuredUsd: spend,
      usdPerAccepted: spend !== null && accepted ? spend / accepted : null } };
  }
  const a = summarize(baseline), b = summarize(challenger);
  const pairs = [...a.attempted].filter(id => b.attempted.has(id)).length;
  if (pairs < limits.minimumPairs) blockers.add("insufficient pairs");
  if (a.result.requests + b.result.requests > limits.maxRequests) blockers.add("request limit");
  if (target.accountKind === "api") {
    if (a.result.measuredUsd === null || b.result.measuredUsd === null) blockers.add("unknown spend");
    else if (a.result.measuredUsd + b.result.measuredUsd > limits.maxUsd) blockers.add("spend limit");
  }
  return { mode: "offline-comparison", effort, pairs, billing: target.accountKind, baseline: a.result,
    challenger: b.result, comparable: !blockers.size, blockers: [...blockers] };
}

/** A complete scan may nominate new challengers. No grants or trial IDs are produced. */
export function comparisonQueue(batch: unknown, baseline: OperatorTarget, effort: string, nowMs = Date.now()) {
  const initial = discoverOperatorModels(batch);
  check(isOperatorTarget(baseline) && name(effort) && Date.parse(initial.asOf) <= nowMs);
  const scan = discoverOperatorModels({ ...batch as object, asOf: new Date(nowMs).toISOString() });
  const incumbent = [...scan.added, ...scan.unchanged].find(r => sameOperatorTarget(r.target, baseline));
  const status = incumbent ? operatorEvidence(baseline, incumbent.observations, nowMs, effort) : "absent";
  return { mode: "offline-queue", baseline: baseline.selector, evidence: status, effort,
    challengers: scan.added.filter(r => r.target.selector !== baseline.selector &&
      sameOperatorTarget({ ...r.target, selector: baseline.selector }, baseline)).map(r => ({
      selector: r.target.selector, evidence: operatorEvidence(r.target, r.observations, nowMs, effort),
    })) };
}
