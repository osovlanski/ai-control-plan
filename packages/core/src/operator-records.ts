/** Internal Operator V2 records. Only sanitized JSON crosses this boundary.
 * Producers supply local identifiers, never account emails, token hashes or raw provider output.
 * Validation describes evidence. It grants no permission to dispatch or spend.
 */
type Check<T> = (value: unknown) => value is T;
type Checked<C> = C extends Check<infer T> ? T : never;

// Closed shapes keep provider metadata out of nested records as well.
function shape<S extends Record<string, Check<unknown>>>(fields: S) {
  return (value: unknown): value is { [K in keyof S]: Checked<S[K]> } => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    return Object.keys(value).length === Object.keys(fields).length &&
      Object.entries(fields).every(([key, check]) =>
        Object.hasOwn(value, key) && check((value as Record<string, unknown>)[key]));
  };
}

function oneOf<const T extends (string | number)[]>(...values: T): Check<T[number]> {
  return (v): v is T[number] => values.some(item => item === v);
}

function optionalValue<T>(check: Check<T>): Check<T | null> {
  return (v): v is T | null => v === null || check(v);
}

function unique<T>(check: Check<T>, min = 0, max = 64): Check<T[]> {
  return (v): v is T[] => Array.isArray(v) && v.length >= min && v.length <= max &&
    new Set(v).size === v.length && Array.from(v).every(check);
}

const id: Check<string> = (v): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(v);
const selector: Check<string> = (v): v is string =>
  typeof v === "string" && v.split("/").length <= 4 && v.split("/").every(id);
const instant: Check<string> = (v): v is string =>
  typeof v === "string" && v.length === 24 && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const amount: Check<number> = (v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const count: Check<number> = (v): v is number => amount(v) && Number.isSafeInteger(v);
const version = oneOf(1);

// A context suffix belongs to the exact requested target. It is never a resolved model ID.
export function isClaudeInventorySelector(value: unknown): value is string {
  return typeof value === "string" &&
    /^(?:haiku|opusplan|default|(?:opus|sonnet|fable|claude-[a-z]{2,16}(?:-[a-z0-9]{1,12}){1,5})(?:\[1m\])?)$/.test(value);
}

const targetFields = {
  version, workspace: id, provider: id, assistantId: id, accountGroup: id,
  accountKind: oneOf("subscription", "api"), runAs: oneOf("plane", "agent"),
  selector: (v: unknown): v is string => selector(v) || isClaudeInventorySelector(v), loginRevision: id, runtimeRevision: id,
};
const targetShape = shape(targetFields);
export type OperatorTarget = Checked<typeof targetShape>;
export function isOperatorTarget(value: unknown): value is OperatorTarget {
  return targetShape(value) && (value.provider === "anthropic" || selector(value.selector));
}

export function sameOperatorTarget(a: OperatorTarget, b: OperatorTarget): boolean {
  return (Object.keys(targetFields) as (keyof OperatorTarget)[]).every(key => a[key] === b[key]);
}

const observation = shape({
  version, target: isOperatorTarget, evidenceId: id, observedAt: instant, expiresAt: instant,
  source: oneOf("cli-cache", "catalog", "manifest", "same-login-run", "owner-attestation", "provider-denial"),
  access: oneOf("verified", "denied", "unknown"),
  launch: oneOf("supported", "blocked", "unknown"),
  blockers: unique(oneOf("approval-mode", "partial-profile", "agent-user", "auth", "network", "unsupported")),
  supportedEfforts: unique(id), effortSource: oneOf("unknown", "advertised", "runtime", "owner-attestation"),
});
export type OperatorObservation = Checked<typeof observation>;

export function isOperatorObservation(v: unknown): v is OperatorObservation {
  if (!observation(v) || v.observedAt >= v.expiresAt ||
      (v.launch === "blocked") !== (v.blockers.length > 0) ||
      (v.effortSource === "unknown") !== (v.supportedEfforts.length === 0)) return false;
  switch (v.source) {
    case "owner-attestation": return true;
    case "same-login-run": return v.access === "verified";
    case "provider-denial": return v.access === "denied";
    default: return v.access === "unknown";
  }
}

/** Evaluate one exact scope at the caller's clock. Any current denial takes precedence.
 * A conflicting launch block also wins. Never assemble a positive from separate partial records.
 */
export function operatorEvidence(target: OperatorTarget, records: readonly unknown[], nowMs: number, effort: string | null) {
  if (!isOperatorTarget(target) || !Number.isFinite(nowMs)) return "unknown";
  const current = records.filter(isOperatorObservation).filter(o => sameOperatorTarget(target, o.target) &&
    Date.parse(o.observedAt) <= nowMs && nowMs < Date.parse(o.expiresAt));
  if (current.some(o => o.access === "denied")) return "denied";
  if (current.some(o => o.launch === "blocked")) return "blocked";
  const ready = current.filter(o => o.access === "verified" && o.launch === "supported");
  if (!ready.length) return "unknown";
  if (effort !== null && !ready.some(o => (o.effortSource === "runtime" || o.effortSource === "owner-attestation")
    && o.supportedEfforts.includes(effort))) return "effort-unverified";
  return "verified";
}

const measurement = shape({ value: amount, provenance: oneOf("measured", "reported", "estimated") });
const trial = shape({
  version, target: isOperatorTarget, trialId: id, resolvedModel: optionalValue(selector),
  requestedEffort: optionalValue(id), reportedEffort: optionalValue(id),
  taskKind: id, suiteVersion: id, fixtureId: id,
  outcome: oneOf("passed", "failed", "denied", "skipped", "timed-out"),
  verification: oneOf("passed", "failed", "unknown"),
  latencyMs: optionalValue(amount), tokens: optionalValue(count),
  quotaUsedPercent: optionalValue(measurement), costUsd: optionalValue(measurement),
});
export type OperatorTrial = Checked<typeof trial>;
export function isOperatorTrial(v: unknown): v is OperatorTrial {
  return trial(v) && (v.quotaUsedPercent === null || v.quotaUsedPercent.value <= 100) &&
    (v.outcome === "passed") === (v.verification === "passed");
}

const choice = shape({ target: isOperatorTarget, effort: optionalValue(id) });
const proposal = shape({
  version, target: isOperatorTarget, effort: optionalValue(id), taskKind: id,
  // Larger certification manifests still need one reference per case and window.
  evidenceIds: unique(id, 1, 512), policyRevision: id, reasons: unique(id, 1),
  alternatives: (v: unknown): v is Checked<typeof choice>[] =>
    Array.isArray(v) && v.length <= 64 && Array.from(v).every(choice),
  expiresAt: instant, state: oneOf("proposed", "approved"), approvalRef: optionalValue(id),
});
export type OperatorProposal = Checked<typeof proposal>;
export function isOperatorProposal(v: unknown): v is OperatorProposal {
  return proposal(v) && (v.state === "approved") === (v.approvalRef !== null) &&
    v.alternatives.every(a => a.target.workspace === v.target.workspace && a.target.runAs === v.target.runAs);
}
