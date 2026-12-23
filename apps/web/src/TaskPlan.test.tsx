import { describe, expect, it } from "vitest";
import { partModel, planRefusal, planReviewer } from "./TaskPlan.js";

describe("TaskPlan wording", () => {
  it("names a model only when the plane proposed one", () => {
    expect(partModel({ modelStatus: "ranked", proposal: { assistantId: "claude", model: "opus" } })).toBe("opus on claude");
    for (const modelStatus of ["no-clear-winner", "no-evidence", "withheld-classification"] as const) {
      expect(partModel({ modelStatus, proposal: null })).toMatch(/Routed when it starts\.$/);
    }
  });
  it("names reviewers only for a forecast that has them, and never offers the author's vendor instead", () => {
    const r = { goal: "review the diff", after: ["code" as const], reviewers: [] };
    expect(planReviewer({ ...r, status: "expected", reviewers: ["codex"] })).toBe("codex, from a vendor that writes none of the parts");
    expect(planReviewer({ ...r, status: "no-eligible-reviewer" })).toMatch(/^No agent can review this independently now/);
    for (const status of ["no_repository", "agent_lane_unsupported", "composer_revision_required"] as const) expect(planReviewer({ ...r, status })).toMatch(/^Not available/);
  });
  it("a known refusal says nothing was created; an unknown failure does not claim it", () => {
    for (const r of ["plan_changed", "parent_started", "repo_not_allowed"]) expect(planRefusal(r, "x")).toContain("othing was created");
    expect(planRefusal(undefined, "network down")).toMatch(/not confirmed.*network down/);
  });
});
