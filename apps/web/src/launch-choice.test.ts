import { describe, expect, it } from "vitest";
import type { RoutingExplanation } from "./api.js";
import { launchChoice, routeSelector } from "./launch-choice.js";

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
    expect(launchChoice(explain(planned), "personal-claude", "opus", true)).toMatchObject({ headline: "Claude · Opus · high effort", note: null });
  });
  it("says why a small task runs on a lighter model, and nothing when the model came from elsewhere", () => {
    const small = { ...explain(planned), taskSize: { small: true, rule: "text-only", selector: "sonnet" } };
    expect(launchChoice(small, "personal-claude", "sonnet", true)).toMatchObject({ headline: "Claude · Sonnet · high effort", note: "Small, low-risk task, so it runs on Sonnet." });
    expect(launchChoice(small, "personal-claude", "sonnet", false).note).toBe("Small, low-risk task, so it runs on Sonnet. Claude picks the effort when it starts.");
    expect(launchChoice(small, "personal-claude", "opus", true).note).toBeNull();
    const hard = { ...explain(planned), taskSize: { small: false, size: "hard" as const, rule: "hard-work", selector: "opus" } };
    expect(launchChoice(hard, "personal-claude", "opus", true).note).toBe("Hard task, so it runs on Opus.");
  });
  it("says that Sonnet tries a clear task first and that Opus is next, and what took over after the checks failed", () => {
    const clear = (choice: object) => ({ ...explain(planned), taskSize: { small: false, size: "hard" as const, rule: "checks-failed" }, taskClear: { clear: true, choice } }) as unknown as RoutingExplanation;
    const first = clear({ step: "first", selector: "sonnet", effort: "medium", next: { selector: "opus", effort: "medium" } });
    expect(launchChoice(first, "personal-claude", "sonnet", true)).toMatchObject({ headline: "Claude · Sonnet · medium effort", note: "Clear task, so Sonnet tries first. If the checks fail, Opus takes over." });
    const k13 = { ...first, modelSelection: { selector: "opus", source: "k13-applied" as const } };
    expect(routeSelector(k13, "personal-claude")).toBe("opus");
    expect(routeSelector(k13, "personal-codex")).toBeNull();
    expect(routeSelector({ ...first, modelSelection: { selector: "opus", source: "default" } }, "personal-claude")).toBeNull();
    expect(routeSelector({ ...first, modelSelection: { selector: "sonnet", source: "task-size" } }, "personal-claude")).toBe("sonnet");
    const checked = clear({ basis: "project-checks", step: "first", selector: "sonnet", effort: "medium", next: { selector: "opus", effort: "medium" } });
    expect(launchChoice(checked, "personal-claude", "sonnet", true).note).toBe("This project has checks, so Sonnet tries first. If the checks fail, Opus takes over.");
    expect(launchChoice(first, "personal-claude", "opus", true).note).toBeNull(); // another rule outranked it
    expect(launchChoice(clear({ step: "after-failed-checks", selector: "opus", effort: "medium" }), "personal-claude", "opus", true))
      .toMatchObject({ headline: "Claude · Opus · medium effort", note: "The checks failed on the first try, so Opus takes over." });
  });
  it("says why a normal task stays on the default model, from the rule the plane recorded", () => {
    const normal = { ...explain({ ...planned, effort: "medium" }), taskSize: { small: false, size: "normal" as const, rule: "not-shown-small" } } as RoutingExplanation;
    Object.assign(normal.modelRecommendation!.effortPlan!, { profile: "auto", rule: "profile auto, normal task (not-shown-small) → medium" });
    expect(launchChoice(normal, "personal-claude", "opus", true, { selector: "opus", source: "default", shadowSuggestion: "personal-claude/sonnet" })).toEqual({
      headline: "Claude · Opus · medium effort", note: "Normal task, so it stays on Claude's default model, Opus.",
      why: "Normal task, so it stays on Claude's default model, Opus. Nothing in the request shows that it is small. A comparison that only observes suggests Sonnet. It does not decide yet. The effort follows the size of the task.",
    });
    expect(launchChoice(normal, "personal-claude", "opus", true, { selector: "opus", source: "task-override" }).note).toBe("Opus was set for this mission.");
  });
  it("never shows a planned effort the plane does not hand over", () => {
    expect(launchChoice(explain(planned), "personal-claude", "opus", false)).toMatchObject({ headline: "Claude · Opus", note: "Claude picks the effort when it starts." });
    const codex = explain({ ...planned, ladder: "codex" });
    expect(launchChoice(codex, "personal-claude", "opus", true).headline).toBe("Claude · Opus");
  });
  it("shows a Codex level only with the model it belongs to", () => {
    const codex = { ...explain({ ...planned, ladder: "codex" }), taskSize: { small: true, size: "small" as const, rule: "text-only", selector: "gpt-6-luna", effort: "medium" } };
    expect(launchChoice(codex, "personal-claude", "gpt-6-luna", true)).toMatchObject({ headline: "Claude · gpt-6-luna · medium effort", note: "Small, low-risk task, so it runs on gpt-6-luna." });
    expect(launchChoice(codex, "personal-claude", "gpt-6-luna", false).headline).toBe("Claude · gpt-6-luna");
    expect(launchChoice(codex, "personal-claude", "default", true).headline).toBe("Claude · default");
  });
  it("offers what recent runs used as an expectation, for that model only", () => {
    expect(launchChoice(explain(planned, "medium"), "personal-claude", "opus", false).note)
      .toBe("Claude picks the effort when it starts. Its recent runs used medium effort.");
    expect(launchChoice(explain(planned, "medium"), "personal-claude", null, false))
      .toMatchObject({ headline: "Claude", note: "Claude picks the model and effort when it starts." });
  });
  it("shows a level the workspace pins, and copes with a decision that has no recommendation", () => {
    expect(launchChoice(explain({ basis: "workspace-config", effort: "low" }), "personal-claude", "opus", false).headline).toBe("Claude · Opus · low effort");
    expect(launchChoice({ candidates: [], ruleFired: "auto" }, "team-codex", "gpt-5.6", true)).toMatchObject({ headline: "Codex · gpt-5.6", note: "Codex picks the effort when it starts." });
  });
});
