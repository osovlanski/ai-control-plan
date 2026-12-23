import { describe, expect, it } from "vitest";
import { parseReviewReport, reviewVerdict, REVIEW_REPORT_LIMITS, type ReviewCriterion, type ReviewReport } from "../src/index.js";

const criteria: ReviewCriterion[] = [{ id: "C1", text: "does what was asked" }, { id: "C2", text: "keeps the API" }];
const finding = (over: object = {}) => ({ id: "F1", severity: "blocking", file: "src/a.ts", line: 3, claim: "off by one", failureScenario: "an empty list throws", evidence: "reasoned", ...over });
const report = (over: object = {}) => ({
  schema: "review-report/1", summary: "Looks right.", findings: [] as unknown[], coverage: ["src/a.ts"], limitations: [] as unknown[], score: 9,
  criteria: [{ id: "C1", status: "met", note: "yes" }, { id: "C2", status: "met", note: "yes" }], ...over,
});
const wrap = (body: unknown) => `Done.\n\n\`\`\`review-report\n${typeof body === "string" ? body : JSON.stringify(body, null, 1)}\n\`\`\`\n`;
const parse = (body: unknown) => parseReviewReport(wrap(body), criteria);
const parsed = (over: object = {}): ReviewReport => {
  const r = parse(report(over));
  if (!r.ok) throw new Error(r.reason);
  return r.report;
};

describe("review-report/1", () => {
  it("reads a full report", () => {
    expect(parsed({ findings: [finding(), finding({ id: "F2", severity: "minor", file: null, line: null })] }))
      .toMatchObject({ score: 9, findings: [{ id: "F1", line: 3 }, { id: "F2", file: null, line: null }] });
  });

  it.each([
    ["no message", null, /no final message/],
    ["no block", "All good, approve it.", /no review-report block/],
    ["two blocks", wrap(report()) + wrap(report()), /exactly one/],
    ["broken JSON", wrap("{ nope"), /not valid JSON/],
    ["another schema", wrap(report({ schema: "review-report/2" })), /schema/],
    ["empty coverage", wrap(report({ coverage: [] })), /coverage is empty/],
    ["no limitations field", wrap(report({ limitations: undefined })), /limitations must be a list/],
    ["a finding with no failure scenario", wrap(report({ findings: [finding({ failureScenario: " " })] })), /failureScenario/],
    ["an unknown severity", wrap(report({ findings: [finding({ severity: "high" })] })), /severity/],
    ["a repeated finding id", wrap(report({ findings: [finding(), finding()] })), /twice/],
    ["a criterion nobody asked", wrap(report({ criteria: [{ id: "C9", status: "met", note: "" }] })), /not asked/],
    ["a score out of range", wrap(report({ score: 11 })), /score/],
    ["too many findings", wrap(report({ findings: Array.from({ length: REVIEW_REPORT_LIMITS.findings + 1 }, (_, i) => finding({ id: `F${i}` })) })), /limit/],
  ])("refuses %s", (_name, message, why) => {
    const r = parseReviewReport(message, criteria);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(why) as unknown });
  });
});

describe("the plane's verdict", () => {
  const verdict = (over: object, checks: "passed" | "failed" | "none" = "passed") =>
    reviewVerdict({ state: "completed", reason: null, report: parsed(over), criteria, checks });

  it("passes only with no blocking finding, every criterion met and passed checks", () => {
    expect(verdict({})).toEqual({ status: "pass", reasons: [] });
    expect(verdict({ findings: [finding({ severity: "major" })] }).status).toBe("pass");
  });

  it("never reads the score", () => {
    expect(verdict({ score: 10, findings: [finding()] })).toEqual({ status: "changes_requested", reasons: ["blocking findings: F1"] });
    expect(verdict({ score: 0 }).status).toBe("pass");
  });

  it("missing evidence is incomplete, never a pass", () => {
    expect(verdict({}, "none").status).toBe("incomplete");
    expect(verdict({ criteria: [{ id: "C1", status: "met", note: "" }] })).toEqual({ status: "incomplete", reasons: ["criteria not checked: C2"] });
    expect(verdict({ criteria: [{ id: "C1", status: "met" }, { id: "C2", status: "not_checked" }] }).status).toBe("incomplete");
  });

  it("failed checks and unmet criteria ask for changes", () => {
    expect(verdict({}, "failed").status).toBe("changes_requested");
    expect(verdict({ criteria: [{ id: "C1", status: "not_met" }] }).reasons).toEqual(["criteria not met: C1", "criteria not checked: C2"]);
  });

  it("a review that did not complete is pending or invalid", () => {
    const at = (state: "running" | "invalid" | "failed", reason: string | null = null) => reviewVerdict({ state, reason, report: null, criteria, checks: "passed" });
    expect(at("running").status).toBe("pending");
    expect(at("invalid", "why")).toEqual({ status: "invalid", reasons: ["why"] });
    expect(at("failed").status).toBe("invalid");
  });
});
