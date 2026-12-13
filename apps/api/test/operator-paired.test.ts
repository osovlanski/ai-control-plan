import { expect, it } from "vitest";
import { fakeOperatorRecords } from "../../../packages/core/test/fixtures/operator-records.js";
import { compareLab, comparisonQueue } from "../src/provider-lab/paired.js";

const { advertised, trial, verified } = fakeOperatorRecords();
const now = Date.parse(verified.observedAt);
function sample(api = false) {
  const targets = ["gpt-6.2-sol", "gpt-6.3-astra"].map(selector =>
    ({ ...advertised.target, accountKind: api ? "api" as const : "subscription" as const, selector }));
  const advertisements = targets.map(target => ({ ...advertised, target }));
  const observations = targets.map(target => ({ ...verified, target, supportedEfforts: ["low"], effortSource: "runtime" }));
  const arms = targets.map(target => ({
    selector: target.selector, resolvedModel: target.selector,
    attempts: ["a", "b"].map(fixtureId => ({ ...trial, target, fixtureId, trialId: target.selector + fixtureId,
      requestedEffort: "low", reportedEffort: "low", resolvedModel: target.selector,
      costUsd: { provenance: "measured" as const, value: 0.01 } })),
  }));
  return { batch: { asOf: verified.observedAt, previous: [targets[0]], fixtures: [{ provider: "openai", advertisements }], observations },
    baseline: arms[0]!, challenger: arms[1]!, target: targets[0]!, fixtures: ["a", "b"], effort: "low",
    taskKind: trial.taskKind, suiteVersion: trial.suiteVersion,
    limits: { minimumPairs: 2, minimumPassRate: 1, maxP95Ms: 110, maxRequests: 5, maxUsd: 0.05 } };
}

it("nominates only new exact-scope selectors and never treats a listing as launch evidence", () => {
  const x = sample();
  x.batch.observations = [];
  const queue = () => comparisonQueue(x.batch, x.target, "low", now);
  expect(queue().challengers).toEqual([{ selector: "gpt-6.3-astra", evidence: "unknown" }]);
  expect(compareLab(x, now).comparable).toBe(false);
  x.challenger.attempts[0]!.target.loginRevision = "other";
  expect(queue().challengers).toEqual([]);
});

it("reports a matched low effort pair without pricing a subscription", () => {
  expect(compareLab(sample(), now)).toMatchObject({ pairs: 2, comparable: true,
    challenger: { tasks: 2, accepted: 2, measuredUsd: null, p95Ms: 50 } });
});

it("counts retries once per task and charges all attempts", () => {
  const x = sample(true);
  x.baseline.attempts.unshift({ ...x.baseline.attempts[0]!, trialId: "retry", outcome: "failed", verification: "failed" });
  expect(compareLab(x, now)).toMatchObject({ comparable: true, baseline: {
    accepted: 2, requests: 3, p95Ms: 100, usdPerAccepted: 0.015 } });
  x.limits.maxRequests = 4;
  x.limits.maxUsd = 0.04;
  expect(compareLab(x, now).blockers).toEqual(["request limit", "spend limit"]);
});

it.each(["reportedEffort", "resolvedModel", "latencyMs", "costUsd"] as const)("blocks missing %s", field => {
  const x = sample(true);
  Object.assign(x.challenger.attempts[0]!, { [field]: null });
  expect(compareLab(x, now).comparable).toBe(false);
});

it("keeps denials and missing tasks out of the denominator", () => {
  const x = sample();
  x.challenger.attempts.pop();
  Object.assign(x.challenger.attempts[0]!, { outcome: "denied", verification: "unknown" });
  expect(compareLab(x, now)).toMatchObject({ pairs: 0, comparable: false,
    challenger: { missing: 1, blocked: 1, passRate: null, usdPerAccepted: null } });
});

it("rejects cross-lane, duplicate, stale and incomplete evidence", () => {
  const x = sample();
  expect(compareLab(x, Date.parse(verified.expiresAt)).comparable).toBe(false);
  expect(() => compareLab({ ...x, batch: null }, now)).toThrow();
  const first = x.challenger.attempts[0]!;
  first.target = { ...x.target, runAs: "agent" };
  expect(() => compareLab(x, now)).toThrow();
  const y = sample();
  y.challenger.attempts[0]!.trialId = y.baseline.attempts[0]!.trialId;
  expect(() => compareLab(y, now)).toThrow();
});
