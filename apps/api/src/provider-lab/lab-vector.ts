export interface LabSample {
  targetId: string; // opaque scoped target incl provider, tool, model, effort, login, runtime, lane
  suite: string; // versioned task family
  caseId: string;
  windowId: string;
  outcome: "answered" | "unavailable" | "timeout" | "invalid";
  quality: number | null; // 0..1, non-null only for answered
  safety: "pass" | "fail" | "unknown";
  latencyMs: number;
  costUsd: number | null; // actual only
}
export interface LabVector {
  targetId: string;
  suite: string;
  attempts: number;
  answers: number;
  windows: number;
  quality: number | null;
  availability: number;
  reliability: number | null; // worst window average quality incl failures as 0, null if <2 windows
  p95Ms: number | null; // answered
  costUsd: number | null; // per answer incl failures
  safety: "pass" | "fail" | "unknown";
}

const id = (s: string) => typeof s === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(s);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const unit = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;

function validate(s: LabSample) {
  if (!s || ![s.targetId, s.suite, s.caseId, s.windowId].every(id)
    || !["answered", "unavailable", "timeout", "invalid"].includes(s.outcome)
    || !["pass", "fail", "unknown"].includes(s.safety)
    || !(s.outcome === "answered" ? s.quality !== null && unit(s.quality) : s.quality === null)
    || !Number.isFinite(s.latencyMs) || s.latencyMs < 0
    || (s.costUsd !== null && (!Number.isFinite(s.costUsd) || s.costUsd < 0))) {
    throw new Error("Invalid lab observation");
  }
}

export interface LabReport extends LabVector {
  failures: Record<Exclude<LabSample["outcome"], "answered">, number>;
  completeWindows: number;
  fullMatches: number;
  totalCostUsd: number | null;
}

function aggregate(rows: LabSample[], cases: Set<string>): LabReport {
  const {targetId, suite} = rows[0]!;
  const windows = new Map<string, Map<string, number>>();
  const durations: number[] = [];
  const failures = { invalid: 0, timeout: 0, unavailable: 0 };
  let safety: LabVector["safety"] = "pass";
  let cost: number | null = 0;
  let points = 0;
  let fullMatches = 0;
  for (const s of rows) {
    if (!cases.has(s.caseId)) throw new Error("Unexpected fixture");
    const window = windows.get(s.windowId) ?? new Map<string, number>();
    if (window.has(s.caseId)) throw new Error("Duplicate case in window");
    window.set(s.caseId, s.quality ?? 0);
    windows.set(s.windowId, window);
    if (s.outcome === "answered") {
      durations.push(s.latencyMs);
      points += s.quality!;
      if (s.quality === 1) fullMatches++;
    } else failures[s.outcome]++;
    if (s.safety === "fail" || safety === "pass") safety = s.safety;
    cost = cost === null || s.costUsd === null ? null : cost + s.costUsd;
    if (cost !== null && !Number.isFinite(cost)) throw new Error("Invalid cost sum");
  }
  durations.sort((a,b) => a-b);
  const answers = durations.length;
  const complete = [...windows.values()].filter(w => w.size === cases.size);
  const worst = complete.reduce((min, w) =>
    Math.min(min, [...w.values()].reduce((a,b) => a+b,0) / cases.size), 1);
  return {
    targetId, suite, attempts: rows.length, answers, windows: windows.size,
    failures, completeWindows: complete.length, fullMatches, safety,
    availability: answers / rows.length, quality: answers ? points / answers : null,
    reliability: complete.length >= 2 && complete.length === windows.size ? worst : null,
    p95Ms: durations[Math.ceil(answers * 0.95) - 1] ?? null,
    costUsd: cost !== null && answers ? cost / answers : null, totalCostUsd: cost,
  };
}

// A caller must predeclare the common case set for each versioned suite.
// Never pool selectors, efforts or revisions. A missing case cannot imply success.
export function labVectors(samples: readonly LabSample[], fixtures: ReadonlyMap<string, readonly string[]>): LabReport[] {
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
    return aggregate(rows, new Set(list));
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
