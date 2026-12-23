import { describe, expect, it } from "vitest";
import { partModel, planRefusal } from "./TaskPlan.js";

describe("TaskPlan wording", () => {
  it("names a model only when the plane proposed one", () => {
    expect(partModel({ modelStatus: "ranked", proposal: { assistantId: "claude", model: "opus" } })).toBe("opus on claude");
    for (const modelStatus of ["no-clear-winner", "no-evidence", "withheld-classification"] as const) {
      expect(partModel({ modelStatus, proposal: null })).toMatch(/Routed when it starts\.$/);
    }
  });
  it("a known refusal says nothing was created; an unknown failure does not claim it", () => {
    for (const r of ["plan_changed", "parent_started", "repo_not_allowed"]) expect(planRefusal(r, "x")).toContain("othing was created");
    expect(planRefusal(undefined, "network down")).toMatch(/not confirmed.*network down/);
  });
});
