import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TaskDetail, VerificationView } from "../api.js";
import { DecisionCard, PauseNote } from "./DecisionCard.js";
import { missionDecision, type FinishedResult, type Pause } from "./mission-decision.js";

const run = (over: object = {}) => ({ id: "s1", assistant_id: "personal-claude", state: "COMPLETED", usage: null, started_at: "2026-12-31T09:00:00Z", ended_at: "2026-12-31T09:05:00Z", ...over }) as TaskDetail["runs"][number];
const waits = (pause_kind: string | null, more: object = {}, checks: VerificationView | null = null) =>
  missionDecision({ state: "WAITING_INPUT", pause_kind, runs: [run()], ...more }, checks);
const check = (name: string, status: "passed" | "failed" | "blocked" | "skipped", required = true) => ({ name, status, passed: status === "passed", required, summary: `${name}: said\nand more` });
const KINDS = ["limit", "provider_unavailable", "no_candidate", "harness_error", "window_replan", "dependency_failed", "dependency_unchanged", "comparison_pending", "handoff_requested",
  "budget_exhausted", "continuation_evidence_missing", "continuation_limit_reached", "continuation_no_progress", "successor_immediately_critical", "intervention_required", "unknown"];

describe("what a mission that stopped waits for", () => {
  it("offers a saved start instead of handing off a held mission", () => {
    const pause = waits("intervention_required", { retryStart: true }) as Pause;
    expect(pause.step).toBe("retry");
    const html = renderToStaticMarkup(<PauseNote task={{ id: "AG-1", runs: [run()] }} pause={pause} href="#/missions/AG-1" onChanged={() => {}} />);
    expect(html).toContain("Try again");
    expect(html).not.toContain("another agent");
  });
  it("is a decision only where a finished result came back with checks that did not pass", () => {
    const checks = { passed: false, checks: [check("types", "passed"), check("tests", "failed"), check("lint", "failed", false), check("e2e", "skipped")] };
    expect(waits("verification_failed", {}, checks)).toEqual({ kind: "result", runId: "s1", assistantId: "personal-claude",
      title: "The work is finished, but its checks did not pass", checks: [{ name: "tests", said: "tests: said" }] });
    expect(waits("verification_failed", {}, { passed: false, checks: [check("tests", "blocked")] })).toMatchObject({ title: "The work is finished, but its checks could not run" });
    // The checks could not be read: it still says that they did not pass, and names none.
    expect(waits("verification_failed")).toMatchObject({ kind: "result", checks: [] });
  });
  it("leaves no other pause without a reason and a next step, and offers Accept on none of them", () => {
    for (const kind of KINDS) {
      const pause = waits(kind) as Pause;
      expect([kind, pause.kind, pause.lead.length > 0, pause.rest.length > 0, pause.step !== null]).toEqual([kind, "pause", true, true, true]);
      const html = renderToStaticMarkup(<PauseNote task={{ id: "AG-1", runs: [run()] }} pause={pause} href="#/missions/AG-1" onChanged={() => {}} />);
      expect(html).toMatch(/<(?:button|a) /);
      expect(html).not.toContain("Accept");
    }
  });
  it("restarts only what the plane still holds, and starts a part that never ran", () => {
    expect(waits("harness_error")).toMatchObject({ step: "again" });
    expect(waits("harness_error", { runs: [run({ ended_at: null })] })).toMatchObject({ step: "restart" });
    const never = waits("dependency_failed", { runs: [] }) as Pause;
    expect(renderToStaticMarkup(<PauseNote task={{ id: "AG-1", runs: [] }} pause={never} href="#" onChanged={() => {}} />)).toContain("Start it anyway");
  });
  it("is silent while it runs, once it is done, and while an approval has its own card", () => {
    for (const state of ["RUNNING", "COMPLETED", "FAILED", "CANCELLED", "WAITING_RESOURCE"]) expect(waits("verification_failed", { state })).toBeNull();
    expect(waits("approval_pending")).toBeNull();
    expect(waits(null)).toBeNull();
  });
});

describe("the card of a finished result", () => {
  const result = waits("verification_failed", {}, { passed: false, checks: [check("project test", "failed")] }) as FinishedResult;
  const html = renderToStaticMarkup(<DecisionCard taskId="AG-1" result={result} reply={<p>I added the test.</p>} onChanged={() => {}} />);
  it("says why first, then what the agent said, then the two answers, and what Accept keeps", () => {
    const at = ["its checks did not pass", "project test", "I added the test.", "Something to fix?", ">Accept<", ">Ask for a fix<", "keeps a note that its checks did not pass"].map(t => html.indexOf(t));
    expect(at.every(i => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
  it("asks for words before a fix can be sent", () => {
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Ask for a fix/);
    expect(html).not.toMatch(/<button type="button"[^>]*disabled/);
  });
});
