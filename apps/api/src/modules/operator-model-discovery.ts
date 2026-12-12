import {
  isOperatorObservation,
  isOperatorTarget,
  jcs,
  operatorEvidence,
  type OperatorObservation,
  type OperatorTarget,
} from "@agent-plane/core";

// Offline fixture adapters use provider-specific advertisement sources. Run and
// denial records arrive separately as sanitized evidence of the exact target.
const adapters = new Map<string, readonly OperatorObservation["source"][]>([
  ["openai", ["cli-cache", "manifest"]], // Codex
  ["anthropic", ["manifest"]], // Claude Code
]);
const advertisementSources = ["cli-cache", "manifest", "catalog"] as const;

interface DiscoveredModel {
  target: OperatorTarget;
  evidence: ReturnType<typeof operatorEvidence>;
  observations: OperatorObservation[];
}

interface DiscoveryReport {
  mode: "offline-dry-run";
  asOf: string;
  added: DiscoveredModel[];
  removed: OperatorTarget[];
  unchanged: DiscoveredModel[];
  unsupportedProviders: string[];
}

function hasFields<K extends string>(value: unknown, fields: readonly K[]): value is Record<K, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function readRows<T>(value: unknown, isRow: (row: unknown) => row is T, field: string): T[] {
  if (!Array.isArray(value) || !Array.from(value).every(isRow)) {
    throw new Error(`Invalid discovery ${field}`);
  }
  return value;
}

function readFixtures(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Invalid discovery fixtures");
  const advertisements: OperatorObservation[] = [];
  const unsupported = new Set<string>();
  for (const fixture of value) {
    if (!hasFields(fixture, ["provider", "advertisements"]) ||
        typeof fixture.provider !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(fixture.provider)) {
      throw new Error("Invalid discovery provider fixture");
    }
    const sources = adapters.get(fixture.provider);
    const rows = readRows(fixture.advertisements, isOperatorObservation, "advertisements");
    if (!rows.every(row => row.target.provider === fixture.provider &&
        (sources ?? advertisementSources).some(source => row.source === source))) {
      throw new Error("Discovery advertisement does not match its provider adapter");
    }
    if (sources) {
      for (const row of rows) advertisements.push(row);
    } else {
      unsupported.add(fixture.provider);
    }
  }
  return { advertisements, unsupportedProviders: [...unsupported].sort() };
}

function indexObservations(observations: OperatorObservation[]) {
  const byTarget = new Map<string, Map<string, OperatorObservation>>();
  for (const observation of observations) {
    const key = jcs(observation.target);
    const byId = byTarget.get(key) ?? new Map<string, OperatorObservation>();
    const prior = byId.get(observation.evidenceId);
    if (prior && jcs(prior) !== jcs(observation)) {
      throw new Error("Conflicting discovery observations for one target and evidence ID");
    }
    byId.set(observation.evidenceId, observation);
    byTarget.set(key, byId);
  }
  return byTarget;
}

/** Diff exact targets from current sanitized advertisements. Retained targets carry current evidence. */
export function discoverOperatorModels(input: unknown): DiscoveryReport {
  if (!hasFields(input, ["asOf", "previous", "fixtures", "observations"]) || typeof input.asOf !== "string") {
    throw new Error("Invalid discovery input");
  }
  const { asOf } = input;
  const nowMs = Date.parse(asOf);
  if (asOf.length !== 24 || !Number.isFinite(nowMs) || new Date(nowMs).toISOString() !== asOf) {
    throw new Error("Discovery asOf must be a UTC timestamp with milliseconds");
  }
  const previous = readRows(input.previous, isOperatorTarget, "previous targets");
  const evidence = readRows(input.observations, isOperatorObservation, "observations");
  const { advertisements, unsupportedProviders } = readFixtures(input.fixtures);
  const isCurrent = (row: OperatorObservation) => row.observedAt <= asOf && asOf < row.expiresAt;
  const priorTargets = new Map(previous.map(target => [jcs(target), target]));
  const currentTargets = new Map(advertisements.filter(isCurrent).map(row => [jcs(row.target), row.target]));
  const observationsByTarget = indexObservations([...advertisements, ...evidence]);

  const report: DiscoveryReport = { mode: "offline-dry-run", asOf, added: [], removed: [], unchanged: [], unsupportedProviders };
  for (const key of [...currentTargets.keys()].sort()) {
    const target = currentTargets.get(key)!;
    const byId = observationsByTarget.get(key)!;
    const observations = [...byId.keys()].sort().map(id => byId.get(id)!).filter(isCurrent);
    const entry: DiscoveredModel = { target, evidence: operatorEvidence(target, observations, nowMs, null), observations };
    (priorTargets.has(key) ? report.unchanged : report.added).push(entry);
  }
  for (const key of [...priorTargets.keys()].sort()) {
    if (!currentTargets.has(key)) report.removed.push(priorTargets.get(key)!);
  }
  return report;
}
