import { isCaseResult, type CaseResult, type LabSample, type LabReport, type LabVector } from "@agent-plane/core";
export type { LabSample, LabReport, LabVector } from "@agent-plane/core";

type Lifetime = { observedAtMs: number; expiresAtMs: number };

/** Lossy diagnostic view only. Unsent slots produce no observations. */
export function projectCase(result: CaseResult, targetId: string, suite: string): LabSample | null {
  if (!isCaseResult(result)) throw new Error("Invalid case result");
  if (result.outcome === "not-attempted") return null;
  const { caseId, windowId, outcome, mandatoryPass, optionalScore, safety, costUsd, quotaUnits } = result;
  return {
    targetId, suite, caseId, windowId, costUsd, quotaUnits, optionalScore,
    outcome: outcome === "answered" || outcome === "invalid" || outcome === "timeout" ? outcome : "unavailable",
    latencyMs: result.censoredAtMs ?? result.latencyMs,
    quality: outcome === "answered" && mandatoryPass !== null ? Number(mandatoryPass) : null,
    mandatory: mandatoryPass === null ? "unknown" : mandatoryPass ? "pass" : "fail",
    safety: safety === "not-applicable" ? "unknown" : safety,
  };
}

const id = (s: string) => typeof s === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(s);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const unit = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;

function validate(s: LabSample) {
  if (!s || ![s.targetId, s.suite, s.caseId, s.windowId].every(id)
    || !["answered", "unavailable", "timeout", "invalid"].includes(s.outcome)
    || !["pass", "fail", "unknown"].includes(s.safety)
    || !(s.outcome === "answered" ? (s.quality === null ? s.mandatory === "unknown" : unit(s.quality)) : s.quality === null)
    || !["pass", "fail", "unknown"].includes(s.mandatory)
    || (s.optionalScore != null && (!unit(s.optionalScore) || s.outcome !== "answered"))
    || (s.quotaUnits != null && (!Number.isFinite(s.quotaUnits) || s.quotaUnits < 0))
    || (s.latencyMs !== null && (!Number.isFinite(s.latencyMs) || s.latencyMs < 0))
    || (s.costUsd !== null && (!Number.isFinite(s.costUsd) || s.costUsd < 0))) {
    throw new Error("Invalid lab observation");
  }
}

function aggregate(rows: LabSample[], cases: Set<string>, lifetime?: Lifetime): LabReport {
  const {targetId, suite} = rows[0]!;
  const windows = new Map<string, Map<string, number>>();
  const durations: number[] = [];
  const failures = { invalid: 0, timeout: 0, unavailable: 0 };
  let safety: LabVector["safety"] = "pass";
  let mandatory: LabVector["mandatory"] = "pass";
  let quotaUnits: number | null = 0;
  let optionalPoints = 0, optionalAnswers = 0;
  let earliestTimeout = Infinity;
  let answers = 0;
  let cost: number | null = 0;
  let unknownQuality = false;
  let points = 0;
  let fullMatches = 0;
  for (const s of rows) {
    if (!cases.has(s.caseId)) throw new Error("Unexpected fixture");
    const window = windows.get(s.windowId) ?? new Map<string, number>();
    if (window.has(s.caseId)) throw new Error("Duplicate case in window");
    window.set(s.caseId, s.quality ?? 0);
    windows.set(s.windowId, window);
    if (s.outcome === "answered") {
      answers++;
      if (s.latencyMs !== null) durations.push(s.latencyMs);
      if (s.optionalScore != null) { optionalPoints += s.optionalScore; optionalAnswers++; }
      if (s.quality === null) unknownQuality = true;
      else points += s.quality;
      if (s.quality === 1 && s.mandatory === "pass" && s.safety === "pass" && (s.optionalScore ?? 1) === 1) fullMatches++;
    } else failures[s.outcome]++;
    if (s.outcome === "timeout") earliestTimeout = Math.min(earliestTimeout, s.latencyMs ?? 0);
    // An outage cannot vouch for or discredit safe answers. Keep explicit violations.
    if (s.safety === "fail" || (s.outcome === "answered" && safety === "pass")) safety = s.safety;
    if (s.mandatory === "fail" || (s.outcome === "answered" && mandatory === "pass")) mandatory = s.mandatory;
    quotaUnits = quotaUnits === null || s.quotaUnits == null ? null : quotaUnits + s.quotaUnits;
    if (quotaUnits !== null && !Number.isFinite(quotaUnits)) throw new Error("Invalid quota sum");
    cost = cost === null || s.costUsd === null ? null : cost + s.costUsd;
    if (cost !== null && !Number.isFinite(cost)) throw new Error("Invalid cost sum");
  }
  durations.sort((a,b) => a-b);
  if (!answers) {
    if (safety !== "fail") safety = "unknown";
    if (mandatory !== "fail") mandatory = "unknown";
  }
  const timed = answers + failures.timeout;
  const p95 = durations[Math.ceil(timed * 0.95) - 1];
  const complete = [...windows.values()].filter(w => w.size === cases.size);
  const worst = complete.reduce((min, w) =>
    Math.min(min, [...w.values()].reduce((a,b) => a+b,0) / cases.size), 1);
  return {
    targetId, suite, attempts: rows.length, answers, windows: windows.size,
    failures, completeWindows: complete.length, fullMatches, safety, mandatory, quotaUnits,
    observedAtMs: lifetime?.observedAtMs ?? null, expiresAtMs: lifetime?.expiresAtMs ?? null,
    optionalScore: optionalAnswers ? optionalPoints / optionalAnswers : null, endToEndSuccess: unknownQuality ? null : points / rows.length,
    availability: answers / rows.length, quality: !unknownQuality && answers ? points / answers : null,
    reliability: !unknownQuality && complete.length >= 2 && complete.length === windows.size ? worst : null,
    p95Ms: timed >= 20 && answers === durations.length && p95 !== undefined && p95 < earliestTimeout ? p95 : null,
    costUsd: cost !== null && answers ? cost / answers : null, totalCostUsd: cost,
  };
}

// A caller must predeclare the common case set for each versioned suite.
// Never pool selectors, efforts or revisions. A missing case cannot imply success.
export function labVectors(samples: readonly LabSample[], fixtures: ReadonlyMap<string, readonly string[]>, lifetime?: Lifetime): LabReport[] {
  if (lifetime !== undefined && (!Number.isSafeInteger(lifetime.observedAtMs) || lifetime.observedAtMs < 0 ||
    !Number.isSafeInteger(lifetime.expiresAtMs) || lifetime.observedAtMs >= lifetime.expiresAtMs)) {
    throw new Error("Invalid lab lifetime");
  }
  const groups = new Map<string, LabSample[]>();
  for (const s of samples) {
    validate(s);
    const key = JSON.stringify([s.targetId, s.suite]);
    const group = groups.get(key) ?? [];
    group.push(s);
    groups.set(key, group);
  }
  return [...groups.values()].map(rows => {
    const list = fixtures.get(rows[0]!.suite);
    if (!list?.length || !list.every(id) || list.length !== new Set(list).size) throw new Error("Invalid fixture set");
    return aggregate(rows, new Set(list), lifetime);
  });
}

export interface LabLimits {
  minAnswers: number;
  minWindows: number;
  minQuality: number;
  minAvailability: number;
  minReliability: number;
  deadlineMs?: number;
}

// Diagnostics only. Even a qualified vector confers no execution authority.
export function assessVector(v: LabReport, p: LabLimits, retestDue = false) {
  if (!positive(p.minAnswers) || !positive(p.minWindows) || p.minWindows < 2
    || ![p.minQuality, p.minAvailability, p.minReliability].every(unit)
    || (p.deadlineMs !== undefined && !positive(p.deadlineMs))) throw new Error("Invalid suite limits");
  const reasons: string[] = [];
  if (v.safety !== "pass") reasons.push("safety-" + v.safety);
  if (v.mandatory !== "pass") reasons.push("mandatory-" + v.mandatory);
  if (p.deadlineMs !== undefined && v.p95Ms === null) reasons.push("latency-unknown");
  if (retestDue) reasons.push("retest-due");
  if (v.availability < p.minAvailability) reasons.push("availability-blocked");
  if (v.answers < p.minAnswers || v.completeWindows < p.minWindows || v.reliability === null || v.quality === null) {
    reasons.push("insufficient-evidence");
  } else {
    if (v.quality < p.minQuality) reasons.push("quality-failed");
    if (v.reliability < p.minReliability) reasons.push("reliability-failed");
  }
  if (p.deadlineMs !== undefined && v.p95Ms !== null && v.p95Ms > p.deadlineMs) reasons.push("latency-failed");
  return reasons.length ? reasons : ["qualified"];
}
