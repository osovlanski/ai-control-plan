import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReviewFinding, TaskReview, TaskReviews } from "@agent-plane/core";
import { bySeverity, reviewsProblem, ReviewsView } from "./TaskReviews.js";

const finding = (id: string, severity: ReviewFinding["severity"]): ReviewFinding =>
  ({ id, severity, file: "src/a.ts", line: 4, claim: `claim ${id}`, failureScenario: "it breaks", evidence: "reasoned" });
function review(over: Partial<TaskReview> = {}): TaskReview {
  return {
    id: "rev_1", targetTaskId: "t1", reviewTaskId: "t2", baseSha: "b".repeat(40), reviewedSha: "a".repeat(40), round: 1, state: "completed", reason: null,
    createdAt: "2030-01-01T10:00:00.000Z", completedAt: "2030-01-01T10:05:00.000Z", implementers: ["claude"], requested: { assistantId: "codex" },
    observed: { assistantIds: ["codex"], model: null }, independent: true, freshness: "current", diffTruncated: false,
    criteria: [{ id: "C1", text: "does it" }, { id: "C2", text: "documents it" }], checks: "passed",
    report: {
      schema: "review-report/1", summary: "Mostly right.", findings: [finding("F1", "minor"), finding("F2", "blocking")],
      criteria: [{ id: "C1", status: "met", note: "" }], coverage: ["src/a.ts"], limitations: [], score: 10,
    },
    verdict: { status: "changes_requested", reasons: ["blocking findings: F2"] }, ...over,
  };
}
const body = (...reviews: TaskReview[]): TaskReviews => ({ taskId: "t1", reviewOf: null, reviews });
const html = (b: TaskReviews) => renderToStaticMarkup(<ReviewsView body={b} />);

describe("mission reviews (API 2.48)", () => {
  it("shows the plane's verdict and reasons, blocking findings first, and the score as a trend only", () => {
    const out = html(body(review()));
    expect(out).toContain('data-verdict="changes_requested"');
    expect(out).toContain("blocking findings: F2");
    expect(out.indexOf("claim F2")).toBeLessThan(out.indexOf("claim F1"));
    expect(out).toContain("10 of 10 (trend only, not part of the verdict)");
    expect(out).toContain("C2 · Not checked");
    expect(bySeverity([finding("a", "major"), finding("b", "major")]).map((f) => f.id)).toEqual(["a", "b"]);
  });

  it("says when a review is stale, not independent, or has not run", () => {
    const out = html(body(review({ freshness: "stale", independent: false, report: null, observed: { assistantIds: [], model: null }, verdict: { status: "pending", reasons: [] } })));
    expect(out).toContain("STALE");
    expect(out).toContain("Not shown to be");
    expect(out).toContain("codex (asked; has not run)");
    expect(out).toContain("C1 · No answer");
  });

  it("escapes the reviewer's text", () => {
    const r = review();
    expect(html(body({ ...r, report: { ...r.report!, summary: "<img src=x onerror=alert(1)>" } }))).not.toContain("<img");
  });

  it("refuses a body of another shape", () => {
    expect(reviewsProblem(body(review()), "t1")).toBeNull();
    expect(reviewsProblem(body(review()), "t9")).toMatch(/taskId/);
    expect(reviewsProblem({ error: "not found" }, "t1")).toMatch(/taskId/);
    expect(reviewsProblem(body(review({ verdict: { status: "approved" as never, reasons: [] } })), "t1")).toMatch(/verdict/);
    expect(reviewsProblem(body(review({ report: {} as never })), "t1")).toMatch(/malformed report/);
  });
});
