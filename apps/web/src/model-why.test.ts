import { describe, expect, it } from "vitest";
import { MODEL_PRECEDENCE, type SizedTask } from "@agent-plane/core";
import type { ModelReadout, RoutingExplanation } from "./api.js";
import { modelWhy, runModelWhy } from "./model-why.js";

const C = "personal-claude";
const decided = (more: object = {}) => ({ candidates: [], ruleFired: "user-override", chosen: C, ...more }) as unknown as RoutingExplanation;
const picked = (source: ModelReadout["source"], selector = "opus", more: object = {}): ModelReadout => ({ selector, source, ...more });
const normal = { small: false, size: "normal", rule: "not-shown-small" };

describe("why a model was chosen", () => {
  it("has a reason for every rule that can choose a model, and none when the rule was not recorded", () => {
    for (const source of [...MODEL_PRECEDENCE, "cost-routing", "account-catalog"] as const) expect(modelWhy(C, picked(source), decided())?.short, source).toContain("Opus");
    expect(modelWhy(C, picked("unrecorded"), decided({ taskSize: normal }))).toBeNull();
    expect(modelWhy(C, undefined, decided())).toBeNull();
    expect(modelWhy(C, { selector: null, source: "default" }, undefined)?.short).toBe("No model was asked for, so Claude picks its own.");
  });
  it("explains each size rule in words", () => {
    const rules: Record<SizedTask["rule"], true> = { "says-small": true, "mechanical-edit": true, "text-only": true, "plain-question": true, "one-named-file": true, "quality-profile": true, "long-request": true, "high-risk": true, "sensitive-area": true, "wide-or-hard": true, "several-jobs": true, "not-shown-small": true, "hard-work": true, review: true, "checks-failed": true, "context-full": true, "review-asked": true, judged: true, "judged-high-stakes": true };
    for (const rule of Object.keys(rules)) expect(modelWhy(C, picked("default"), decided({ taskSize: { ...normal, rule } }))?.detail, rule).toMatch(/^[A-Z].+\.$/);
    expect(modelWhy(C, picked("default"), decided({ taskSize: { ...normal, rule: "a-later-rule" } }))?.detail).toBe("");
  });
  it("does not credit the size with a model that another rule chose", () => {
    const small = { small: true, size: "small", rule: "text-only", selector: "sonnet" };
    expect(modelWhy(C, picked("task-size", "sonnet"), decided({ taskSize: small }))).toEqual({ short: "Small, low-risk task, so it runs on Sonnet.", detail: "It changes only text." });
    expect(modelWhy(C, picked("task-override"), decided({ taskSize: small }))).toEqual({ short: "Opus was set for this mission.", detail: "" });
    // The decision is about another agent, so its size says nothing here.
    expect(modelWhy("team-codex", picked("default", "gpt-6.2-sol"), decided({ taskSize: small }))?.short).toBe("gpt-6.2-sol is Codex's default model.");
    expect(modelWhy(C, picked("default"), decided({ taskSize: { ...small, selector: undefined } }))?.detail).toContain("does not offer the lighter model");
  });
  it("names the observing comparison only when it disagrees", () => {
    expect(modelWhy(C, picked("default", "opus", { shadowSuggestion: `${C}/opus` }), undefined)?.detail).toBe("");
    expect(modelWhy(C, picked("default", "opus", { shadowSuggestion: `${C}/sonnet` }), undefined)?.detail).toBe("A comparison that only observes suggests Sonnet. It does not decide yet.");
  });
  it("reads a run with the decision that came before it, not a later one", () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 30, 13, 56, s)).toISOString();
    const identity = { requestedSelector: "opus", requestedSource: "default" as const, resolvedModelId: null, resolvedSource: "unknown", servingProvider: null };
    const run = { assistant_id: C, started_at: at(37), modelIdentity: identity };
    const routing = [{ chosen: C, at: at(36), explanation: decided({ taskSize: normal }) }, { chosen: C, at: at(50), explanation: decided({ taskSize: { ...normal, size: "hard", rule: "checks-failed" } }) }];
    expect(runModelWhy(run, routing)).toEqual({ short: "Normal task, so it stays on Claude's default model, Opus.", detail: "Nothing in the request shows that it is small." });
    const sameTime = routing.map((r, i) => ({ ...r, at: run.started_at, id: i + 1 }));
    expect(runModelWhy({ ...run, routingDecisionId: 1 }, sameTime)).toEqual(runModelWhy(run, routing));
    expect(runModelWhy({ ...run, routingDecisionId: null }, sameTime)).toEqual(runModelWhy(run, []));
    expect(runModelWhy(run, [])?.short).toBe("Opus is Claude's default model.");
    expect(runModelWhy({ ...run, modelIdentity: { ...identity, requestedSource: undefined } }, routing)).toBeNull();
    expect(runModelWhy(undefined, routing)).toBeNull();
    // A run that never said which model it used is not told as if the model asked for had run.
    const sized = [{ chosen: C, at: at(36), explanation: decided({ taskSize: { small: true, rule: "text-only", selector: "sonnet" } }) }], asked = { ...identity, requestedSelector: "sonnet", requestedSource: "task-size" as const };
    expect(runModelWhy({ ...run, modelIdentity: asked }, sized)?.short).toBe("Small, low-risk task, so Sonnet was asked for.");
    expect(runModelWhy({ ...run, modelIdentity: asked }, sized, "claude-sonnet-9")?.short).toBe("Small, low-risk task, so it runs on Sonnet.");
  });
});
