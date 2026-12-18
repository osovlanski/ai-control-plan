export interface LabSample {
  targetId: string; // opaque scoped target incl provider, tool, model, effort, login, runtime, lane
  suite: string; // versioned task family
  caseId: string;
  windowId: string;
  outcome: "answered" | "unavailable" | "timeout" | "invalid";
  quality: number | null; // 0..1, non-null only for answered
  safety: "pass" | "fail" | "unknown";
  mandatory: "pass" | "fail" | "unknown";
  optionalScore?: number | null;
  latencyMs: number | null;
  quotaUnits?: number | null;
  costUsd: number | null; // actual only
}
export interface LabVector {
  targetId: string;
  suite: string;
  observedAtMs: number | null;
  expiresAtMs: number | null;
  attempts: number;
  answers: number;
  windows: number;
  quality: number | null;
  availability: number;
  reliability: number | null; // worst window average quality incl failures as 0, null if <2 windows
  p95Ms: number | null; // only estimable with sufficient uncensored data
  costUsd: number | null; // per answer incl failures
  safety: "pass" | "fail" | "unknown" | "not-applicable";
  mandatory: "pass" | "fail" | "unknown";
  optionalScore?: number | null;
}

export interface LabReport extends LabVector {
  failures: Record<Exclude<LabSample["outcome"], "answered">, number>;
  completeWindows: number;
  fullMatches: number;
  endToEndSuccess: number | null;
  quotaUnits: number | null;
  totalCostUsd: number | null;
}
