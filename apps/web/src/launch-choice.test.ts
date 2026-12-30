import { describe, expect, it } from "vitest";
import type { RoutingExplanation } from "./api.js";
import { launchChoice } from "./launch-choice.js";

const explain = (choice: object, observed?: string) => ({
  candidates: [], ruleFired: "auto", chosen: "personal-claude",
  modelRecommendation: {
    effortPlan: { choices: [{ assistantId: "personal-claude", ...choice }] },
    candidates: [{ assistantId: "personal-claude", selector: "opus", identity: { effort: observed ? { basis: "observed-effort", value: observed } : { basis: "unknown", value: "unknown" } } }],
  },
}) as unknown as RoutingExplanation;
const planned = { ladder: "claude-code", basis: "profile-rule", effort: "high", reason: "" };

describe("who would run it, before it starts", () => {
  it("names the model and the effort when the start fixes both, and adds no note", () => {
    expect(launchChoice(explain(planned), "personal-claude", "opus", true)).toEqual({ headline: "Claude · Opus · high effort", note: null });
  });
  it("says why a small task runs on a lighter model, and nothing when the model came from elsewhere", () => {
    const small = { ...explain(planned), taskSize: { small: true, rule: "text-only", selector: "sonnet" } };
    expect(launchChoice(small, "personal-claude", "sonnet", true)).toEqual({ headline: "Claude · Sonnet · high effort", note: "Small, low-risk task, so it runs on Sonnet." });
    expect(launchChoice(small, "personal-claude", "sonnet", false).note).toBe("Small, low-risk task, so it runs on Sonnet. Claude picks the effort when it starts.");
    expect(launchChoice(small, "personal-claude", "opus", true).note).toBeNull();
    const hard = { ...explain(planned), taskSize: { small: false, size: "hard" as const, rule: "hard-work", selector: "opus" } };
    expect(launchChoice(hard, "personal-claude", "opus", true).note).toBe("Hard task, so it runs on Opus.");
  });
  it("says that Sonnet tries a clear task first and that Opus is next, and what took over after the checks failed", () => {
    const clear = (choice: object) => ({ ...explain(planned), taskSize: { small: false, size: "hard" as const, rule: "checks-failed" }, taskClear: { clear: true, choice } }) as unknown as RoutingExplanation;
    const first = clear({ step: "first", selector: "sonnet", effort: "medium", next: { selector: "opus", effort: "medium" } });
    expect(launchChoice(first, "personal-claude", "sonnet", true)).toEqual({ headline: "Claude · Sonnet · medium effort", note: "Clear task, so Sonnet tries first. If the checks fail, Opus takes over." });
    expect(launchChoice(first, "personal-claude", "opus", true).note).toBeNull(); // another rule outranked it
    expect(launchChoice(clear({ step: "after-failed-checks", selector: "opus", effort: "medium" }), "personal-claude", "opus", true))
      .toEqual({ headline: "Claude · Opus · medium effort", note: "The checks failed on the first try, so Opus takes over." });
  });
  it("never shows a planned effort the plane does not hand over", () => {
    expect(launchChoice(explain(planned), "personal-claude", "opus", false)).toEqual({ headline: "Claude · Opus", note: "Claude picks the effort when it starts." });
    const codex = explain({ ...planned, ladder: "codex" });
    expect(launchChoice(codex, "personal-claude", "opus", true).headline).toBe("Claude · Opus");
  });
  it("shows a Codex level only with the model it belongs to", () => {
    const codex = { ...explain({ ...planned, ladder: "codex" }), taskSize: { small: true, size: "small" as const, rule: "text-only", selector: "gpt-6-luna", effort: "medium" } };
    expect(launchChoice(codex, "personal-claude", "gpt-6-luna", true)).toEqual({ headline: "Claude · gpt-6-luna · medium effort", note: "Small, low-risk task, so it runs on gpt-6-luna." });
    expect(launchChoice(codex, "personal-claude", "gpt-6-luna", false).headline).toBe("Claude · gpt-6-luna");
    expect(launchChoice(codex, "personal-claude", "default", true).headline).toBe("Claude · default");
  });
  it("offers what recent runs used as an expectation, for that model only", () => {
    expect(launchChoice(explain(planned, "medium"), "personal-claude", "opus", false).note)
      .toBe("Claude picks the effort when it starts. Its recent runs used medium effort.");
    expect(launchChoice(explain(planned, "medium"), "personal-claude", null, false))
      .toEqual({ headline: "Claude", note: "Claude picks the model and effort when it starts." });
  });
  it("shows a level the workspace pins, and copes with a decision that has no recommendation", () => {
    expect(launchChoice(explain({ basis: "workspace-config", effort: "low" }), "personal-claude", "opus", false).headline).toBe("Claude · Opus · low effort");
    expect(launchChoice({ candidates: [], ruleFired: "auto" }, "team-codex", "gpt-5.6", true)).toEqual({ headline: "Codex · gpt-5.6", note: "Codex picks the effort when it starts." });
  });
});
