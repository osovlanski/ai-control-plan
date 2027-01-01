import { describe, expect, it } from "vitest";
import { partAfter, partAgent, partEffort, partModel, planRefusal, planReviewer, proposesLoop } from "./TaskPlan.js";

describe("TaskPlan wording", () => {
  it("names a model only when the plane proposed one", () => {
    expect(partModel({ modelStatus: "ranked", proposal: { assistantId: "claude", model: "opus" } })).toBe("Opus on claude");
    for (const modelStatus of ["no-clear-winner", "no-evidence", "withheld-classification"] as const) {
      expect(partModel({ modelStatus, proposal: null })).toMatch(/Routed when it starts\.$/);
    }
  });
  it("names the default model of a part that nothing separates, and says why it is the default", () => {
    const expected = { assistantId: "personal-claude", model: "opus" };
    expect(partModel({ modelStatus: "no-clear-winner", proposal: null, expected })).toBe("Opus on personal-claude (default, too close to call)");
    expect(partModel({ modelStatus: "no-evidence", proposal: null, expected })).toBe("Opus on personal-claude (default, nothing to compare)");
    expect(partModel({ modelStatus: "no-evidence", proposal: null, expected: { assistantId: "personal-claude", model: "sonnet", because: "task-size" } })).toBe("Sonnet on personal-claude (small, low-risk part)");
    expect(partModel({ modelStatus: "no-evidence", proposal: null, expected: { assistantId: "personal-claude", model: "sonnet", because: "task-size", size: "hard" } })).toBe("Sonnet on personal-claude (hard part)");
    expect(partModel({ modelStatus: "ranked", proposal: { assistantId: "personal-claude", model: "sonnet" }, expected: null })).toBe("Sonnet on personal-claude");
  });
  it("says who does a part the same way for every agent, and leaves the reason for the list behind it", () => {
    const at = (assistantId: string, model: string) => ({ proposal: null, expected: { assistantId, model }, effort: "high" as const });
    expect(partAgent(at("personal-claude", "opus"), true)).toBe("Claude, Opus, high effort");
    expect(partAgent(at("personal-codex", "gpt-6.2-sol"), true)).toMatch(/^Codex, .*, high effort$/);
    expect(partAgent(at("personal-claude", "opus"), false)).toBe("Claude, Opus"); // an effort that is not applied is no promise
    expect(partAgent({ proposal: null, expected: null, effort: "high" }, true)).toBe("Its agent is chosen when it starts");
  });
  it("says what a part waits for only where it is not the part above it", () => {
    const parts = [{ id: "code" as const, dependsOn: [] }, { id: "tests" as const, dependsOn: ["code" as const] }, { id: "docs" as const, dependsOn: ["code" as const, "tests" as const] }, { id: "review" as const, dependsOn: [] }];
    expect(parts.map((_, i) => partAfter(parts, i))).toEqual(["", "", "After code and tests", "Waits for no other part"]);
  });
  it("promises an effort only when the plane applies it", () => {
    expect(partEffort("high", true)).toBe(" · high effort");
    expect(partEffort("high", false)).toBe(" · suggested effort high (not applied)");
    expect(partEffort(null, true)).toBe("");
  });
  it("names reviewers only for a forecast that has them, and never offers the author's vendor instead", () => {
    const r = { goal: "review the diff", after: ["code" as const], reviewers: [] };
    expect(planReviewer({ ...r, status: "expected", reviewers: ["codex"] })).toBe("Codex, from another vendor");
    expect(planReviewer({ ...r, status: "no-eligible-reviewer" })).toMatch(/^No agent can review this independently now/);
    for (const status of ["no_repository", "agent_lane_unsupported"] as const) expect(planReviewer({ ...r, status })).toMatch(/^Not available/);
  });
  it("a known refusal says nothing was created; an unknown failure does not claim it", () => {
    for (const r of ["plan_changed", "parent_started", "repo_not_allowed"]) expect(planRefusal(r, "x")).toContain("othing was created");
    expect(planRefusal(undefined, "network down")).toMatch(/not confirmed.*network down/);
  });
});

describe("the proposed team", () => {
  const team = { tier: "pair" as const, because: ["sensitive_area" as const], review: { status: "undecided" as const, reviewers: [] }, loop: { maxRounds: 3, blockedBy: null, taskId: null } };
  it("offers the loop only when the plane would take it and somebody could review", () => {
    expect(proposesLoop(team)).toBe(true);
    expect(proposesLoop(undefined)).toBe(false); // a plane older than 2.53
    expect(proposesLoop({ ...team, tier: "solo" })).toBe(false);
    expect(proposesLoop({ ...team, review: { status: "no-eligible-reviewer", reviewers: [] } })).toBe(false);
    expect(proposesLoop({ ...team, loop: { ...team.loop, blockedBy: "no_plane_checks" } })).toBe(false);
    expect(proposesLoop({ ...team, loop: { ...team.loop, taskId: "t" } })).toBe(false);
  });
});
