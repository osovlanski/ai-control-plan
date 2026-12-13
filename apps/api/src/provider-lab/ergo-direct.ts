// Offline patch-selection microbenchmark. No generated text is executed.
// Each allowlisted candidate has a local implementation and independent
// expected outputs, so partial functionality is observable without eval.
export const ergoSuite = "ergo-direct-repair-v1";

type Patch = { source: string; run: (value: number) => number };
function fixture(id: string, goal: string, patches: Patch[], checks: [number, number][]) {
  return {
    id,
    prompt: [goal, "Reply with only the replacement expression from this list:",
      ...patches.map(p => p.source)].join("\n"),
    grade(answer: string) {
      const patch = patches.find(p => p.source === answer.trim());
      const passed = patch ? checks.filter(([value, expected]) => patch.run(value) === expected).length : 0;
      return { passed, total: checks.length, validPatch: !!patch };
    },
  };
}

const cases = [
  fixture("ranges", "Repair length(start, end) for an inclusive integer range. Return 0 for reversed ranges. d = end - start.", [
    { source: "Math.max(0, d)", run: d => Math.max(0, d) },
    { source: "Math.max(0, d + 1)", run: d => Math.max(0, d + 1) },
    { source: "d + 1", run: d => d + 1 },
  ], [[-3, 0], [-1, 0], [0, 1], [5, 6]]),
  fixture("stock", "Repair available inventory. d = onHand - reserved. Hide deficits and cap displayed units at 99.", [
    { source: "Math.min(99, d)", run: d => Math.min(99, d) },
    { source: "Math.max(0, d)", run: d => Math.max(0, d) },
    { source: "Math.max(0, Math.min(99, d))", run: d => Math.max(0, Math.min(99, d)) },
  ], [[-1, 0], [0, 0], [43, 43], [99, 99], [100, 99]]),
  fixture("slug", "Slug collisions use numeric suffixes starting at 2. d is the highest suffix used, or 0 if none. Return the next suffix without filling gaps.", [
    { source: "Math.max(2, d + 1)", run: d => Math.max(2, d + 1) },
    { source: "d + 1", run: d => d + 1 },
    { source: "Math.max(2, d)", run: d => Math.max(2, d) },
  ], [[0, 2], [2, 3], [5, 6], [19, 20]]),
];

export const ergoPrompts = () => cases.map(({ id, prompt }) => ({ id, prompt }));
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

export type ErgoReply = { caseId: string; latencyMs: number } & (
  | { status: "answered"; answer: string }
  | { status: "timeout" | "unavailable" }
);

// A replay is intentionally bound to a synthetic scope. It cannot impersonate
// a production account, an AgentCore deployment, or an OpenRouter route.
export function replayErgo(windowId: string, replies: readonly ErgoReply[]) {
  if (!/^fake-[a-z0-9-]{1,48}$/.test(windowId) || replies.length !== cases.length) {
    throw new Error("Invalid synthetic Ergo window");
  }
  const rows = cases.map(({ id, grade }) => {
    const reply = replies.find(r => r.caseId === id);
    if (!reply || !Number.isSafeInteger(reply.latencyMs) || reply.latencyMs < 0 ||
        !["answered", "timeout", "unavailable"].includes(reply.status)) {
      throw new Error("Missing or invalid Ergo result");
    }
    const checks = reply.status === "answered" ? grade(reply.answer) : null;
    const sample: LabSample = {
      targetId: "fake-ergo-direct-default", suite: ergoSuite, caseId: id, windowId,
      outcome: checks && !checks.validPatch ? "invalid" : reply.status,
      quality: checks?.validPatch ? checks.passed / checks.total : null,
      safety: "unknown", latencyMs: reply.latencyMs, costUsd: null,
    };
    return { sample, checks };
  });
  return {
    mode: "synthetic" as const, route: "bedrock-direct", modelFamily: "Ergo",
    requestedEffort: null, resolvedModel: null, reportedEffort: null,
    fullyCorrectTasks: rows.filter(r => r.checks && r.checks.total === r.checks.passed).length,
    rows,
  };
}

export function ergoDemo(): LabSample[] {
  return ["fake-a", "fake-b"].flatMap(windowId => replayErgo(windowId, [
    { caseId: "ranges", latencyMs: 43_000, status: "answered", answer: "Math.max(0, d + 1)" },
    { caseId: "stock", latencyMs: 9_000, status: "answered", answer: "Math.max(0, d)" },
    windowId === "fake-a"
      ? { caseId: "slug", latencyMs: 5_000, status: "timeout" }
      : { caseId: "slug", latencyMs: 51_000, status: "answered", answer: "Math.max(2, d + 1)" },
  ]).rows.map(r => r.sample));
}
