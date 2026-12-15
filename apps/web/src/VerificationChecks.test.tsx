import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { VerificationChecks, VerificationChip, VerificationVerdict } from "./VerificationChecks.js";

describe("verification checks", () => {
  it("renders skipped with its reason, blocked with its install command, and a legacy check as passed/failed", () => {
    const html = renderToStaticMarkup(
      <VerificationChecks verification={{ passed: false, checks: [
        { checkId: "project:test", name: "project test", required: false, status: "skipped", passed: false, summary: "project verification skipped: the run changed nothing" },
        { checkId: "project:lint", name: "project lint", required: true, status: "blocked", passed: false, summary: "blocked: run `npm ci` in the worktree" },
        { name: "build", required: true, passed: false, summary: "exit 1" },
      ] }} />,
    );
    expect(html).toContain('data-status="skipped"');
    expect(html).toContain("the run changed nothing");
    expect(html).toContain("not required");
    expect(html).toContain('data-status="blocked"');
    expect(html).toContain("run `npm ci` in the worktree");
    expect(html).toContain('data-status="failed"');
    expect(renderToStaticMarkup(<VerificationChecks verification={{ passed: true, checks: [] }} />)).toBe("");
  });

  it("the verdict names blocked and counts skipped", () => {
    const blocked = renderToStaticMarkup(<VerificationVerdict verification={{ passed: false, checks: [
      { name: "t", required: true, status: "blocked", passed: false, summary: "" },
      { name: "s", required: false, status: "skipped", passed: false, summary: "" },
    ] }} />);
    expect(blocked).toContain(">blocked</strong>");
    expect(blocked).toContain("(1 skipped)");
    const passed = renderToStaticMarkup(<VerificationVerdict verification={{ passed: true, checks: [{ name: "b", required: true, passed: true, summary: "ok" }] }} />);
    expect(passed).toContain(">passed</strong>");
    expect(passed).not.toContain("(");
  });

  it("the header chip names passed, failed, blocked, and not run distinctly", () => {
    const chip = (props: Parameters<typeof VerificationChip>[0]) => renderToStaticMarkup(<VerificationChip {...props} />);
    const noop = () => {};
    const passed = chip({ verification: { passed: true, checks: [{ name: "b", required: true, passed: true, summary: "" }] }, summary: null, onOpen: noop });
    const failed = chip({ verification: { passed: false, checks: [{ name: "t", required: true, status: "failed", passed: false, summary: "" }] }, summary: null, onOpen: noop });
    const blocked = chip({ verification: { passed: false, checks: [{ name: "l", required: true, status: "blocked", passed: false, summary: "" }] }, summary: null, onOpen: noop });
    const notRun = chip({ verification: null, summary: undefined, onOpen: noop });
    expect(passed).toContain('data-verification="passed"');
    expect(passed).toContain("tone-complete");
    expect(failed).toContain('data-verification="failed"');
    expect(failed).toContain("tone-failed");
    expect(blocked).toContain('data-verification="blocked"');
    expect(blocked).toContain("tone-human");
    expect(notRun).toContain('data-verification="not run"');
    expect(notRun).toContain("tone-neutral");
    expect(notRun).toContain('aria-label="Verification not run. Open Runs &amp; results"');
    // The chip never reuses the Runs & results verdict id, so that locator stays unique.
    for (const html of [passed, failed, blocked, notRun]) expect(html).not.toContain('data-testid="verification-verdict"');
  });

  it("the chip falls back to the plane's summary when no event carries the checks", () => {
    const html = renderToStaticMarkup(<VerificationChip verification={null} onOpen={() => {}} summary={{
      sessionId: "es_1", verificationRunId: "vr_1", runState: "completed", passed: false, checks: { passed: 0, failed: 0, skipped: 0, blocked: 2 },
    }} />);
    expect(html).toContain('data-verification="blocked"');
  });
});
