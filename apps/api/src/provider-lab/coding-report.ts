type Measurement = {
  passed: boolean;
  elapsedMs: number;
  costUsd: number | null;
  costSource: "reported" | "estimated" | "unknown";
};

type Pair = {
  caseId: string;
  baseline: Measurement;
  bedrock: Measurement;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isMeasurement(value: unknown): value is Measurement {
  if (!isRecord(value)) return false;
  const { passed, elapsedMs, costUsd, costSource } = value;
  return typeof passed === "boolean"
    && typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs > 0
    && (costUsd === null
      ? costSource === "unknown"
      : typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0
        && (costSource === "reported" || costSource === "estimated"));
}

function isPair(value: unknown): value is Pair {
  return isRecord(value) && typeof value.caseId === "string" && /^[\w.-]+$/.test(value.caseId)
    && isMeasurement(value.baseline) && isMeasurement(value.bedrock);
}

function summarize(results: Measurement[]) {
  const passed = results.filter(result => result.passed).length;
  const totalMs = results.reduce((sum, result) => sum + result.elapsedMs, 0);
  const totalCost = results.some(result => result.costUsd === null)
    ? null
    : results.reduce((sum, result) => sum + (result.costUsd ?? 0), 0);
  return { passed, totalMs, totalCost,
    estimated: results.some(result => result.costSource === "estimated") };
}

export function renderCodingReport(evidence: unknown): string {
  if (!isRecord(evidence) || evidence.schemaVersion !== 1 || !Array.isArray(evidence.pairs)
    || !evidence.pairs.every(isPair)) {
    throw new Error("Invalid coding benchmark evidence.");
  }
  const pairs: Pair[] = evidence.pairs;
  if (new Set(pairs.map(pair => pair.caseId)).size !== pairs.length) {
    throw new Error("Coding benchmark case IDs must be unique.");
  }

  const baseline = summarize(pairs.map(pair => pair.baseline));
  const bedrock = summarize(pairs.map(pair => pair.bedrock));
  const costComparable = baseline.totalCost !== null && bedrock.totalCost !== null;
  const ready = pairs.length >= 3 && bedrock.passed === pairs.length
    && (baseline.passed < bedrock.passed || (bedrock.totalMs < baseline.totalMs
      && baseline.totalCost !== null && bedrock.totalCost !== null && bedrock.totalCost <= baseline.totalCost));
  const verdict = ready ? "Recommend a limited operator trial" : "Keep collecting evidence";

  function row(route: string, result: ReturnType<typeof summarize>): string {
    const cost = result.totalCost === null || !result.passed
      ? "Unknown"
      : `$${(result.totalCost / result.passed).toFixed(4)} (${result.estimated ? "includes estimates" : "reported"})`;
    return `| ${route} | ${result.passed}/${pairs.length} | ${(result.totalMs / 1000).toFixed(3)} s | ${cost} |`;
  }

  return [
    "# Ergo direct Bedrock coding benchmark",
    "",
    `**${verdict}**`,
    "",
    "| Route | Acceptance | Total wall time | Cost per accepted task |",
    "| --- | ---: | ---: | ---: |",
    row("Operator baseline", baseline),
    row("Ergo direct Bedrock", bedrock),
    "",
    `Distinct paired cases: ${pairs.length}.`,
    costComparable ? "" : "Some costs are unavailable. A speed-only advantage cannot qualify.",
    "",
  ].join("\n");
}
