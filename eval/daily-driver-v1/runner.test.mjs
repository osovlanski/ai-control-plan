import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { JOURNEYS, makeReport, STATUSES, SUITES, validateReport } from "./runner.mjs";

test("initial report carries eight journeys and seven NOT RUN days without converting operational evidence", () => {
  const report = makeReport({ generatedAt: "2026-12-08T10:00:00.000Z", releaseSha: "abcdef1" });
  assert.equal(report.journeys.length, 8);
  assert.deepEqual(report.journeys.map((journey) => journey.status), Array(8).fill("NOT RUN"));
  assert.deepEqual(report.trial.days.map((day) => day.status), Array(7).fill("NOT RUN"));
  assert.equal(report.evidenceClasses.implementation.status, "PASS");
  assert.equal(report.evidenceClasses.synthetic.status, "NOT RUN");
  assert.equal(report.evidenceClasses.disposableHost.status, "BLOCKED");
  assert.equal(report.evidenceClasses.operational.status, "FAIL");
  assert.equal(report.evidenceClasses.operational.g15, "PASS");
  assert.deepEqual(report.ownerApprovedExclusions, []);
  assert.equal(report.trial.canaryApproval, null);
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


test("the checked-in template matches the runner baseline", () => {
  const template = JSON.parse(readFileSync(new URL("./report-template.json", import.meta.url), "utf8"));
  assert.deepEqual(template, makeReport({ generatedAt: template.generatedAt }));
  assert.deepEqual(validateReport(template), []);
});

test("read-only authorization and proposed exclusions do not satisfy the full trial", () => {
  const report = makeReport();
  report.evidenceClasses.synthetic.status = "PASS";
  report.trial.startDate = "2026-12-09";
  report.trial.canaryApproval = {
    scope: "public-read-only", approvedBy: "owner", approvedOn: "2026-12-09",
    reason: "Read-only canary", reference: "owner-decision-1",
  };
  report.trial.status = "PASS";
  report.trial.ownerGoNoGo = "PASS";
  report.ownerApprovedExclusions = [{ id: "g16", scope: "private-v1", reason: "Proposed" }];
  const errors = validateReport(report);
  assert.ok(errors.some((error) => error.includes("must authorize the full trial scope")));
  assert.ok(errors.some((error) => error.includes("all seven days must pass")));
  assert.ok(errors.some((error) => error.includes("cleared release blockers")));
  assert.ok(errors.some((error) => error.includes("ownerApprovedExclusions[0].reference")));
  assert.equal(report.evidenceClasses.operational.status, "FAIL");
});
