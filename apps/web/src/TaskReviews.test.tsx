import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReviewFinding, ReviewLoop, TaskReview, TaskReviews } from "@agent-plane/core";
import { bySeverity, nameable, reviewsProblem, ReviewsView } from "./TaskReviews.js";

const finding = (id: string, severity: ReviewFinding["severity"]): ReviewFinding =>
  ({ id, severity, file: "src/a.ts", line: 4, claim: `claim ${id}`, failureScenario: "it breaks", evidence: "reasoned" });
function review(over: Partial<TaskReview> = {}): TaskReview {
  return {
    id: "rev_1", targetTaskId: "t1", reviewTaskId: "t2", baseSha: "b".repeat(40), reviewedSha: "a".repeat(40), round: 1, state: "completed", reason: null,
    createdAt: "2030-01-01T10:00:00.000Z", completedAt: "2030-01-01T10:05:00.000Z", implementers: ["claude"], requested: { assistantId: "codex", model: null, effort: null },
    observed: { assistantIds: ["codex"], model: null }, independent: true, freshness: "current", diffTruncated: false,
    criteria: [{ id: "C1", text: "does it" }, { id: "C2", text: "documents it" }], checks: "passed",
    report: {
      schema: "review-report/1", summary: "Mostly right.", findings: [finding("F1", "minor"), finding("F2", "blocking")],
      criteria: [{ id: "C1", status: "met", note: "" }], coverage: ["src/a.ts"], limitations: [], score: 10,
    },
    verdict: { status: "changes_requested", reasons: ["blocking findings: F2"] }, fix: null, canFix: true, ...over,
  };
}
const body = (...reviews: TaskReview[]): TaskReviews => ({ taskId: "t1", reviewOf: null, fixOf: null, loop: null, reviews });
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

  it("offers a start only where the plane says one is possible", () => {
    const act = (b: TaskReviews, stopped = true) => renderToStaticMarkup(<ReviewsView body={b} stopped={stopped} onStarted={() => undefined} />);
    expect(act(body())).toContain("Review once");
    expect(act(body(), false)).not.toContain("Review once");
    expect(act({ ...body(), reviewOf: "t0" })).not.toContain("Review once");
    expect(act(body(review()))).toMatch(/Fix the findings.*Review once more/s);
    expect(act(body(review({ canFix: false, state: "running" })))).not.toContain("<button");
    const fixed = act(body(review({ canFix: false, fix: { taskId: "t3", state: "RUNNING" } })));
    expect(fixed).toContain('href="#/missions/t3"');
    expect(fixed).not.toContain("Fix the findings");
    expect(act({ ...body(), fixOf: { taskId: "t0", round: 2 } })).toContain("This mission fixes what round 2 found in");
    expect(html(body(review()))).not.toContain("<button"); // the read-only view
  });

  it("shows a loop in one line, and leaves every start to it while it runs", () => {
    const loop: ReviewLoop = { id: "loop_1", taskId: "t1", tipTaskId: "t1", state: "running", reason: null, detail: null, rounds: 1, maxRounds: 3, tokens: { used: 0, limit: null }, createdAt: "2026-12-24T00:00:00.000Z", completedAt: null };
    const act = (over: Partial<ReviewLoop>, ...reviews: TaskReview[]) => renderToStaticMarkup(<ReviewsView body={{ ...body(...reviews), loop: { ...loop, ...over } }} stopped onStarted={() => undefined} />);
    const running = act({}, review());
    expect(running).toContain("1 of 3 reviews started");
    expect(running).toContain("Stop after this step");
    expect(running).not.toMatch(/Fix the findings|Review once|>Review until/);
    const ended = act({ state: "stopped", reason: "no_progress", tipTaskId: "t5" }, review());
    expect(ended).toContain("Stopped: a fix left as many blocking findings as before");
    expect(ended).toContain('href="#/missions/t5"');
    expect(ended).toMatch(/Review until it passes.*Review once more/s);
    expect(act({ state: "passed" }, review({ verdict: { status: "pass", reasons: [] } }))).not.toContain("Review until it passes");
    const older = { ...body() } as Partial<TaskReviews>;
    delete older.loop;
    expect(renderToStaticMarkup(<ReviewsView body={older as TaskReviews} stopped onStarted={() => undefined} />)).not.toContain("Review until it passes");
    expect(reviewsProblem({ ...body(), loop: { state: "odd" } }, "t1")).toMatch(/loop/);
  });

  it("names only agents that independence alone kept out", () => {
    const c = (assistantId: string, ...filterFailures: string[]) => ({ assistantId, filterFailures });
    expect(nameable({ candidates: [c("a", "not independent of the reviewed work: anthropic models did the work"), c("b", "quota exhausted"), c("d")] })).toEqual(["a", "d"]);
    expect(nameable({ error: "x" })).toEqual([]);
  });

  it("escapes the reviewer's text", () => {
    const r = review();
    expect(html(body({ ...r, report: { ...r.report!, summary: "<img src=x onerror=alert(1)>" } }))).not.toContain("<img src=x");
  });

  it("refuses a body of another shape", () => {
    expect(reviewsProblem(body(review()), "t1")).toBeNull();
    expect(reviewsProblem(body(review()), "t9")).toMatch(/taskId/);
    expect(reviewsProblem({ error: "not found" }, "t1")).toMatch(/taskId/);
    expect(reviewsProblem(body(review({ verdict: { status: "approved" as never, reasons: [] } })), "t1")).toMatch(/verdict/);
    expect(reviewsProblem(body(review({ report: {} as never })), "t1")).toMatch(/malformed report/);
  });

  it("names the model the plane asked for when the provider reported none", () => {
    expect(html(body(review({ requested: { assistantId: "codex", model: "gpt-6.2-sol", effort: "medium" } })))).toContain("asked for gpt-6.2-sol, medium effort");
    expect(html(body(review({})))).toContain("model not reported");
  });
});
