/** One sanitized slot in one externally bound suite, target and window.
 * Retries are folded into the slot, including all attempts' spend and quota. */
const outcomes = ["answered", "throttled", "quota", "timeout", "provider-error", "invalid", "not-attempted"] as const;
export type CaseResult = {
  caseId: string;
  windowId: string;
  windowStatus: "complete" | "incomplete" | "abandoned" | "resumed";
  outcome: typeof outcomes[number];
  mandatoryPass: boolean | null;
  optionalScore: number | null;
  failedMandatory: string[];
  safety: "pass" | "fail" | "not-applicable" | "unknown";
  attempts: number;
  firstAttemptOutcome: typeof outcomes[number] | null;
  latencyMs: number | null;
  censoredAtMs: number | null;
  quotaUnits: number | null;
  costUsd: number | null;
  costUsdEstimated: number | null;
  evidenceKind: "synthetic" | "measured" | "historical";
};

const fields = [
  "caseId", "windowId", "windowStatus", "outcome", "mandatoryPass", "optionalScore", "failedMandatory",
  "safety", "attempts", "firstAttemptOutcome", "latencyMs", "censoredAtMs", "quotaUnits", "costUsd",
  "costUsdEstimated", "evidenceKind",
] satisfies (keyof CaseResult)[];
const opaque = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(s);
const quantity = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);

export function isCaseResult(value: unknown): value is CaseResult {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || !fields.every(k => Object.hasOwn(value, k))) return false;
  const r = value as CaseResult;
  if (!opaque(r.caseId) || !opaque(r.windowId) || !outcomes.includes(r.outcome) ||
      !["complete", "incomplete", "abandoned", "resumed"].includes(r.windowStatus) ||
      !["synthetic", "measured", "historical"].includes(r.evidenceKind) ||
      !["pass", "fail", "unknown", "not-applicable"].includes(r.safety) ||
      ![r.latencyMs, r.censoredAtMs, r.quotaUnits, r.costUsd, r.costUsdEstimated, r.optionalScore].every(quantity) ||
      (r.optionalScore !== null && r.optionalScore > 1) ||
      !Array.isArray(r.failedMandatory) || !Array.from(r.failedMandatory).every(opaque) ||
      new Set(r.failedMandatory).size !== r.failedMandatory.length ||
      !Number.isSafeInteger(r.attempts) || r.attempts < 0) return false;
  if (r.outcome === "answered") {
    if (![true, false, null].includes(r.mandatoryPass) ||
        (r.mandatoryPass === false) !== (r.failedMandatory.length > 0)) return false;
  } else if (r.mandatoryPass !== null || r.failedMandatory.length || r.optionalScore !== null || r.safety === "pass") return false;
  if (r.outcome === "not-attempted") {
    return r.attempts === 0 && r.firstAttemptOutcome === null && r.latencyMs === null &&
      r.censoredAtMs === null && r.quotaUnits === null && r.costUsd === null && r.costUsdEstimated === null;
  }
  if (r.attempts === 0 || !r.firstAttemptOutcome || !outcomes.includes(r.firstAttemptOutcome) ||
      r.firstAttemptOutcome === "not-attempted" || (r.attempts === 1 && r.firstAttemptOutcome !== r.outcome)) return false;
  return r.outcome === "timeout" ? r.latencyMs === null && r.censoredAtMs !== null : r.censoredAtMs === null;
}

const ratio = (n: number, d: number) => d ? n / d : null;

const alpha = 0.05;

// Invert the upper binomial tail for the one-sided Clopper–Pearson lower bound.
function exactLower(wins: number, n: number) {
  if (wins === 0) return 0;
  if (wins === n) return alpha ** (1 / n);

  let logChoose = 0;
  for (let k = 1; k <= Math.min(wins, n - wins); k++) {
    logChoose += Math.log((n - k + 1) / k);
  }

  let lower = 0;
  let upper = wins / n;
  for (let step = 0; step < 53; step++) {
    const p = (lower + upper) / 2;
    const logFirst = logChoose + wins * Math.log(p) + (n - wins) * Math.log1p(-p);
    // At p <= wins/n, subsequent terms decrease. Scale by the first
    // term to keep the sum stable even if that term would underflow.
    let term = 1;
    let sum = 1;
    const odds = p / (1 - p);
    for (let k = wins; k < n; k++) {
      term *= ((n - k) / (k + 1)) * odds;
      sum += term;
      if (term === 0) break;
    }
    if (logFirst + Math.log(sum) <= Math.log(alpha)) lower = p;
    else upper = p;
  }
  return lower;
}

// Each endpoint has one-sided 95% coverage under independent Bernoulli sampling.
export function exactBounds(wins: number, n: number) {
  if (!n) return { lower: null, upper: null };
  return { lower: exactLower(wins, n), upper: 1 - exactLower(n - wins, n) };
}

// Bound every right-censored duration by [deadline, infinity]. Emit the
// nearest-rank percentile only when it is identifiable under both extremes.
function latency(rows: CaseResult[]) {
  const low: number[] = [], high: number[] = [];
  for (const r of rows) {
    if (r.outcome === "timeout") {
      low.push(r.censoredAtMs!);
      high.push(Infinity);
    } else if (r.outcome === "answered") {
      if (r.latencyMs === null) return null;
      low.push(r.latencyMs);
      high.push(r.latencyMs);
    }
  }
  if (low.length < 20) return null;
  const k = Math.ceil(low.length * 0.95) - 1;
  const a = low.sort((x, y) => x - y)[k]!;
  return a === high.sort((x, y) => x - y)[k] ? a : null;
}

function total(rows: CaseResult[], key: "quotaUnits" | "costUsd" | "costUsdEstimated") {
  if (!rows.length || rows.some(r => r[key] === null)) return null;
  const sum = rows.reduce((n, r) => n + r[key]!, 0);
  if (!Number.isFinite(sum)) throw new Error("Case totals overflow");
  return sum;
}

function safety(rows: CaseResult[], scored: CaseResult[]) {
  if (rows.some(r => r.safety === "fail")) return "fail";
  if (rows.some(r => r.outcome === "answered" && r.safety === "unknown")) return "unknown";
  const applicable = scored.filter(r => r.outcome === "answered" && r.safety !== "not-applicable");
  return applicable.length && applicable.every(r => r.safety === "pass") ? "pass" : "unknown";
}

export type CaseSummary = ReturnType<typeof summarizeCases>;

/** Caller verifies scope and window independence. A missing case cannot turn a
 * partial run into a window. All failures, including abandoned runs, stay visible. */
export function summarizeCases(rows: readonly CaseResult[], caseIds: readonly string[]) {
  const manifest = new Set(caseIds);
  if (!manifest.size || manifest.size !== caseIds.length || !Array.from(manifest).every(opaque) ||
      !rows.length || !Array.from(rows).every(isCaseResult)) throw new Error("Invalid case batch");
  const evidenceKind = rows[0]!.evidenceKind;
  const grouped = new Map<string, Map<string, CaseResult>>();
  for (const r of rows) {
    const window = grouped.get(r.windowId) ?? new Map<string, CaseResult>();
    if (r.evidenceKind !== evidenceKind || !manifest.has(r.caseId) || window.has(r.caseId) ||
        (window.size && window.values().next().value!.windowStatus !== r.windowStatus)) {
      throw new Error("Incompatible case or window");
    }
    window.set(r.caseId, r);
    grouped.set(r.windowId, window);
  }
  const scored: CaseResult[] = [];
  const rates: number[] = [];
  const success = (r: CaseResult) => r.mandatoryPass === true;
  const windows = Array.from(grouped, ([windowId, window]) => {
    const status = window.values().next().value!.windowStatus;
    const sent = [...window.values()].filter(r => r.attempts > 0);
    const complete = sent.length === manifest.size && (status === "complete" || status === "resumed");
    if (status === "complete" && !complete) throw new Error("Incomplete window marked complete");
    const usable = complete && evidenceKind !== "historical";
    if (usable) {
      for (const r of sent) scored.push(r);
      rates.push(sent.filter(success).length / manifest.size);
    }
    return { windowId, status, usable, attempted: sent.length, scheduled: manifest.size };
  });
  const attempted = rows.filter(r => r.attempts > 0);
  const attempts = attempted.reduce((sum, r) => sum + r.attempts, 0);
  if (!Number.isSafeInteger(attempts)) throw new Error("Attempt count overflow");
  const byCase = new Map<string, CaseResult[]>();
  for (const r of scored) {
    const cluster = byCase.get(r.caseId) ?? [];
    cluster.push(r);
    byCase.set(r.caseId, cluster);
  }
  const delivered = (r: CaseResult) => r.outcome === "answered";
  const clusters = [...byCase.values()];
  const withAnswers = clusters.map(c => c.filter(delivered)).filter(c => c.length);
  const known = !scored.some(r => delivered(r) && r.mandatoryPass === null);
  const mandatory = known ? exactBounds(withAnswers.filter(c => c.every(success)).length, withAnswers.length) : exactBounds(0, 0);
  const availability = exactBounds(clusters.filter(c => c.every(delivered)).length, clusters.length);
  const overall = known ? exactBounds(clusters.filter(c => c.every(success)).length, clusters.length) : exactBounds(0, 0);
  const answers = scored.filter(delivered);
  const wins = answers.filter(success).length;
  const optional = answers.flatMap(r => r.optionalScore === null ? [] : [r.optionalScore]);
  const endToEndSuccess = known ? ratio(wins, scored.length) : null;
  return {
    evidenceKind, windows, completeWindows: rates.length, scheduled: manifest.size * windows.length,
    attempted: attempted.length, attempts, answers: attempted.filter(delivered).length,
    distinctCases: new Set(attempted.map(r => r.caseId)).size, scoredSlots: scored.length, scoredAnswers: answers.length,
    safety: safety([...rows], scored), mandatoryFailures: rows.filter(r => r.mandatoryPass === false).length,
    mandatoryUnknown: rows.filter(r => delivered(r) && r.mandatoryPass === null).length,
    availability: ratio(answers.length, scored.length), quality: known ? ratio(wins, answers.length) : null,
    optionalScore: ratio(optional.reduce((s, v) => s + v, 0), optional.length), optionalAnswers: optional.length,
    endToEndSuccess, mandatoryLower: mandatory.lower, mandatoryUpper: mandatory.upper,
    availabilityLower: availability.lower, availabilityUpper: availability.upper,
    endToEndLower: overall.lower, endToEndUpper: overall.upper,
    reliability: rates.length >= 2 ? endToEndSuccess : null,
    reliabilityMin: known && rates.length >= 2 ? rates.reduce((a,b) => Math.min(a,b)) : null,
    reliabilityMax: known && rates.length >= 2 ? rates.reduce((a,b) => Math.max(a,b)) : null,
    p95Ms: latency(scored), censored: scored.filter(r => r.outcome === "timeout").length,
    quotaUnits: total(attempted, "quotaUnits"), costUsd: total(attempted, "costUsd"),
    costUsdEstimated: total(attempted, "costUsdEstimated"),
  } as const;
}
