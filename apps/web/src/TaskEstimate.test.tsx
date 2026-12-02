import { describe, expect, it } from "vitest";
import type { OverheadPart } from "@agent-plane/core";
import type { EstimateBreakdown } from "./api.js";
import { breakdownTotalsRows, overheadRow, spendRows } from "./TaskEstimate.js";

describe("spendRows (qcq-03)", () => {
  it("labels API spend, API-equivalent and subscription quota apart, and never shows API-equivalent as spend", () => {
    const rows = Object.fromEntries(spendRows({
      billing: "subscription", billingBasis: "provider default", apiUsd: null,
      apiEquivalentUsd: { low: 0.5, typical: 1.25, high: 3 },
      subscriptionQuota: { bucket: "five_hour", usedPercent: 82, resetsAt: null, observedAt: "2030-01-06T08:00:00Z", perRunShare: "unknown" },
    }));
    expect(rows["API spend"]).toBe("n/a (not API-billed)");
    expect(rows["API-equivalent (not spend)"]).toBe("$0.5000 / $1.25 / $3.00");
    expect(rows["Subscription quota"]).toBe("five_hour at 82%; per-run share unknown");
  });

  it("an API-billed runtime shows spend and no API-equivalent; missing evidence stays unknown", () => {
    const rows = Object.fromEntries(spendRows({ billing: "api", billingBasis: "provider default", apiUsd: null, apiEquivalentUsd: null, subscriptionQuota: null }));
    expect(rows["API spend"]).toBe("unknown");
    expect(rows["API-equivalent (not spend)"]).toBe("n/a (not subscription-billed)");
    expect(rows["Subscription quota"]).toBe("no fresh observation");
  });
});

describe("approvalText (qcq-03)", () => {
  it("shows the wait range only when comparable runs waited", async () => {
    const { approvalText } = await import("./TaskEstimate.js");
    expect(approvalText({ pending: 0, required: false, historicalShare: 0, historicalMs: null })).toBe("0 pending · no comparable run waited");
    expect(approvalText({ pending: 1, required: true, historicalShare: 0.5, historicalMs: { low: 60_000, typical: 120_000, high: 600_000 } }))
      .toBe("1 pending · one required before start · 50% of comparable runs waited 1 min / 2 min / 10 min");
    expect(approvalText({ pending: 0, required: false, historicalShare: null, historicalMs: null })).toBe("0 pending");
  });
});

describe("breakdownTotalsRows and overheadRow (qcq-06)", () => {
  const part = (over: Partial<OverheadPart>): OverheadPart => ({
    status: "observed", method: "extra-runs-per-task/1", confidence: "medium", expectedCount: { mean: 0.5, share: null },
    durationMs: { low: 0, typical: 60_000, high: 600_000 }, tokens: { input: { low: 0, typical: 1000, high: 20_000 }, output: { low: 0, typical: 100, high: 2000 } },
    costUsd: null, sampleSize: 8, evidence: { taskIds: [], runIds: [] }, missing: [], ...over,
  });
  const totals = (over: Partial<EstimateBreakdown["totals"]> = {}): EstimateBreakdown => ({
    estimatorVersion: "parent-estimate/1", advisory: true, asOf: "2030-01-06T08:00:00.000Z", parentTaskId: "P", children: [],
    overhead: { planning: part({}), handoff: part({}), retry: part({}), verification: part({}) },
    totals: { tokens: { input: null, output: null }, spend: { apiUsd: null, apiEquivalentUsd: { low: 0.5, typical: 1.25, high: 3 } },
      durationMs: { serial: { low: 60_000, typical: 120_000, high: 300_000 }, criticalPath: null, order: "none" }, confidence: "low", missing: [], ...over },
    warnings: [],
  });

  it("prints served ranges, keeps API-equivalent apart from spend, and never turns a null total into zero", () => {
    const rows = Object.fromEntries(breakdownTotalsRows(totals()));
    expect(rows["Duration, serial (upper bound)"]).toBe("1 min / 2 min / 5 min");
    expect(rows["Duration, critical path"]).toBe("n/a (no dependency waits declared)");
    expect(rows["Tokens in"]).toBe("unknown");
    expect(rows["API spend"]).toBe("unknown");
    expect(rows["API-equivalent (not spend)"]).toBe("$0.5000 / $1.25 / $3.00");
    expect(rows["Confidence"]).toBe("low");
  });

  it("a critical path is shown only when the children declared dependency waits", () => {
    const rows = Object.fromEntries(breakdownTotalsRows(totals({ durationMs: { serial: { low: 1, typical: 2, high: 3 }, criticalPath: { low: 60_000, typical: 90_000, high: 120_000 }, order: "dependency-waits" } })));
    expect(rows["Duration, critical path"]).toBe("1 min / 2 min / 2 min");
    const unknown = Object.fromEntries(breakdownTotalsRows(totals({ durationMs: { serial: null, criticalPath: null, order: "dependency-waits" } })));
    expect(unknown["Duration, critical path"]).toBe("unknown");
  });

  it("an overhead row says not applicable, no evidence, or the measured figures with the sample size", () => {
    expect(overheadRow("planning", part({ status: "not-applicable", missing: ["operator-authored decomposition: planning time and tokens are not observed"] }))[1])
      .toBe("not applicable (operator-authored decomposition: planning time and tokens are not observed)");
    expect(overheadRow("retry", part({ status: "no-evidence", missing: ["child C: retry: no comparable ended tasks"] }))[1])
      .toBe("no evidence (child C: retry: no comparable ended tasks)");
    expect(overheadRow("handoff", part({}))[1]).toBe("medium · duration 0s / 1 min / 10 min · tokens in 0 / 1000 / 20k / out 0 / 100 / 2000 · 8 sample(s) · 0.50 extra run(s) per task");
  });
});
