import { describe, expect, it } from "vitest";
import { EFFORT_LADDERS, EFFORT_UNKNOWN, chooseEffort, effortLevelFor, isClaudeEffort, normalizeReportedEffort, plannedClaudeEffort, type SizedTask, type TaskSizeName } from "../src/index.js";

// P1-5: effort is identity per harness ladder, never a scale shared across vendors.
describe("effort (P1-5)", () => {
  it("keeps each harness's own ladder; the names are not one shared scale", () => {
    expect(EFFORT_LADDERS["claude-code"]).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(EFFORT_LADDERS.codex).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
    // `high` sits at a different position on each ladder: positions are never compared.
    expect(EFFORT_LADDERS["claude-code"].indexOf("high")).not.toBe(EFFORT_LADDERS.codex.indexOf("high"));
  });

  it("normalizes a provider report and drops anything that is not an effort token", () => {
    expect(normalizeReportedEffort(" XHigh ")).toBe("xhigh");
    for (const bad of [undefined, null, 3, "", "   ", "high; x", "a".repeat(40), EFFORT_UNKNOWN, "Unknown"]) {
      expect(normalizeReportedEffort(bad)).toBeUndefined();
    }
  });

  it("maps each profile to a level that is on both ladders", () => {
    const w = { weights: { coding: 0.5, speed: 0.25, cost: 0.25 } };
    const as = (size: TaskSizeName): SizedTask => ({ size, rule: "not-shown-small" });
    expect(effortLevelFor("best-quality", w, as("small")).level).toBe("high");
    for (const p of ["fastest", "lowest-tokens", "preserve-quota"] as const) expect(effortLevelFor(p, w, as("hard")).level).toBe("low");
    // The verb no longer decides: a strong coding weight alone stays at medium.
    const coding = { weights: { coding: 0.6, speed: 0.2, cost: 0.2 } };
    expect((["small", "normal", "hard"] as const).map((s) => effortLevelFor("auto", coding, as(s)).level)).toEqual(["medium", "medium", "high"]);
    const fast = { weights: { coding: 0.3, speed: 0.5, cost: 0.2 } };
    expect((["small", "normal", "hard"] as const).map((s) => effortLevelFor("auto", fast, as(s)).level)).toEqual(["low", "low", "high"]);
    for (const level of ["low", "medium", "high"]) {
      expect(EFFORT_LADDERS["claude-code"]).toContain(level);
      expect(EFFORT_LADDERS.codex).toContain(level);
    }
  });

  it("chooses on the assistant's ladder, reports a pin as a pin, and chooses nothing without a ladder", () => {
    expect(chooseEffort({ assistantId: "claude", ladder: "claude-code", level: "high" })).toMatchObject({ effort: "high", basis: "profile-rule" });
    expect(chooseEffort({ assistantId: "or", ladder: "codex", level: "low", pinned: "high" })).toMatchObject({ effort: "high", basis: "workspace-config" });
    const none = chooseEffort({ assistantId: "cursor", level: "high" });
    expect(none.basis).toBe("no-ladder");
    expect(none.effort).toBeUndefined();
  });
});

describe("plannedClaudeEffort (P1-5 follow-up)", () => {
  const plan = {
    choices: [
      chooseEffort({ assistantId: "claude", ladder: "claude-code", level: "medium" }),
      chooseEffort({ assistantId: "codex", ladder: "codex", level: "high" }),
      chooseEffort({ assistantId: "or", ladder: "codex", level: "low", pinned: "high" }),
      chooseEffort({ assistantId: "cursor", level: "high" }),
      { assistantId: "bad", ladder: "claude-code" as const, effort: "turbo", basis: "profile-rule" as const, reason: "x" },
    ],
  };
  it("hands only a profile-rule level on the Claude Code ladder", () => {
    expect(plannedClaudeEffort(plan, "claude")).toBe("medium");
    for (const id of ["codex", "or", "cursor", "bad", "missing"]) expect(plannedClaudeEffort(plan, id)).toBeUndefined();
    expect(plannedClaudeEffort(undefined, "claude")).toBeUndefined();
  });
  it("isClaudeEffort is exactly the Claude Code ladder", () => {
    for (const v of EFFORT_LADDERS["claude-code"]) expect(isClaudeEffort(v)).toBe(true);
    for (const v of ["minimal", "HIGH", "", undefined, 3, "ultra"]) expect(isClaudeEffort(v)).toBe(false);
  });
});
