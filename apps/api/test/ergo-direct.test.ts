import { expect, it } from "vitest";
import { ergoDemo, ergoPrompts, replayErgo, type ErgoReply } from "../src/provider-lab/ergo-direct.js";

const perfect: ErgoReply[] = [
  { caseId: "slug", latencyMs: 200, status: "answered", answer: "Math.max(2, d + 1)" },
  { caseId: "ranges", latencyMs: 200_000, status: "answered", answer: "Math.max(0, d + 1)" },
  { caseId: "stock", latencyMs: 300, status: "answered", answer: "Math.max(0, Math.min(99, d))" },
];

it("scores each case once, preserving a slow correct answer and distinguishing checks from tasks", () => {
  const report = replayErgo("fake-one", perfect);
  expect(report).toMatchObject({ mode: "synthetic", route: "bedrock-direct", fullyCorrectTasks: 3,
    resolvedModel: null, reportedEffort: null, requestedEffort: null });
  expect(report.rows.map(r => r.checks?.passed)).toEqual([4, 5, 4]);
  expect(report.rows[0]?.sample).toMatchObject({ quality: 1, latencyMs: 200_000, costUsd: null, safety: "unknown" });
  for (const reply of perfect) {
    if (reply.status === "answered") expect(ergoPrompts().find(p => p.id === reply.caseId)?.prompt).toContain(reply.answer);
  }
});

it("separates partial functionality from unavailable, invalid and timed out replies", () => {
  const report = replayErgo("fake-two", [
    { caseId: "stock", latencyMs: 20, status: "answered", answer: "Math.max(0, d)" },
    { caseId: "ranges", latencyMs: 0, status: "unavailable" },
    { caseId: "slug", latencyMs: 50, status: "answered", answer: "throw Error('untrusted')" },
  ]);
  expect(report.fullyCorrectTasks).toBe(0);
  expect(report.rows[1]).toMatchObject({checks:{passed:4,total:5},sample:{mandatory:"fail", safety:"unknown"}});
  expect(report.rows.map(r => [r.sample.outcome, r.sample.quality])).toEqual([
    ["unavailable", null], ["answered", 0], ["invalid", null],
  ]);
  expect(JSON.stringify(report)).not.toContain("untrusted");
  expect(ergoDemo().find(s => s.outcome === "timeout")?.quality).toBeNull();
});

it("refuses ambiguous coverage and invalid timing", () => {
  expect(() => replayErgo("fake-one", perfect.slice(1))).toThrow();
  expect(() => replayErgo("fake-one", [perfect[0]!, ...perfect.slice(0, 2)])).toThrow();
  expect(() => replayErgo("fake-one", perfect.map(r => ({ ...r, latencyMs: NaN })))).toThrow();
  expect(() => replayErgo("live", perfect)).toThrow();
});

it("produces one deterministic sample per case and window", () => {
  const samples = ergoDemo();
  expect(new Set(samples.map(s => [s.windowId, s.caseId].join("/"))).size).toBe(6);
  expect(samples).toEqual(ergoDemo());
});
