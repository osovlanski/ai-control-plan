import test from "node:test";
import assert from "node:assert/strict";
import { JOURNEYS, makeReport, STATUSES, SUITES, validateReport } from "./runner.mjs";

test("initial report carries eight journeys and seven NOT RUN days without converting operational evidence", () => {
  const report = makeReport({ generatedAt: "2026-12-08T10:00:00.000Z", releaseSha: "abcdef1" });
  assert.equal(report.journeys.length, 8);
  assert.deepEqual(report.journeys.map((journey) => journey.status), Array(8).fill("NOT RUN"));
  assert.deepEqual(report.trial.days.map((day) => day.status), Array(7).fill("NOT RUN"));
  assert.equal(report.evidenceClasses.operational.g15, "BLOCKED");
  assert.equal(report.evidenceClasses.operational.g17, "PASS");
  assert.equal(report.evidenceClasses.operational.g18, "PASS");
  assert.deepEqual(validateReport(report), []);
});

test("report validation rejects invalid states and missing journeys", () => {
  const report = makeReport();
  report.journeys = report.journeys.filter((journey) => journey.id !== "respond-approval");
  report.trial.days[2].status = "GREEN";
  const errors = validateReport(report);
  assert.ok(errors.some((error) => error.includes("missing respond-approval")));
  assert.ok(errors.some((error) => error.includes("trial.days[2].status")));
});

test("all eight measurable journeys map to the existing deterministic suite inventory and browser proof is included", () => {
  assert.equal(JOURNEYS.length, 8);
  assert.ok(JOURNEYS.every((journey) => journey.suite));
  assert.ok(SUITES.some((suite) => suite.id === "gateway-browser" && suite.kind === "browser" && suite.files.includes("test/browser.e2e.ts")));
  assert.deepEqual(STATUSES, ["PASS", "FAIL", "BLOCKED", "SKIPPED", "NOT RUN"]);
});
