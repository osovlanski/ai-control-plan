import { describe, expect, it } from "vitest";
import type { CatalogModel } from "../api.js";
import { checkedTaskNote, clearTaskNote, currentScores, latestPrice, modelName, priceText, scoresByEffort, scoreText, sizeRows, splitCatalog } from "./model-catalog.js";

type Prior = NonNullable<CatalogModel["benchmarkPriors"]>[number];
const at = (observedAt: string) => ({ source: "manual", tier: "manual" as const, observedAt });
const model = (modelId: string, over: Partial<CatalogModel> = {}): CatalogModel => ({
  modelKey: `anthropic:${modelId}`, modelId, provider: "anthropic", aliases: [], availableVia: [], status: "unknown",
  freshness: "fresh", catalogRevision: "r", provenance: at("2026-12-23T00:00:00Z"), pricing: [], ...over,
});
const prior = (dimension: Prior["dimension"], value: number, effort?: string, over: Partial<Prior> & { metric?: string; readAt?: string } = {}): Prior => ({
  dimension, normalized: value / 100, raw: { metric: over.metric ?? dimension, value, unit: dimension === "coding" ? "percent-of-tasks" : "index-0-100" },
  sourceModelId: "x", normalizationVersion: "v", freshness: over.freshness ?? "fresh",
  provenance: { ...at(over.readAt ?? "2026-12-24T00:00:00Z"), benchmark: { release: "r", category: dimension, ...(effort ? { configuration: `harness=a; effort=${effort}` } : {}) } },
});

describe("model catalog view", () => {
  it("names a Claude model in words and leaves any other id alone", () => {
    expect(["claude-opus-5-6", "claude-opus-5", "claude-haiku-4-5-20251001", "gpt-5.6-sol"].map((id) => modelName(model(id))))
      .toEqual(["Claude Opus 5.6", "Claude Opus 5", "Claude Haiku 4.5 (2025-10-01)", "gpt-5.6-sol"]);
    expect(modelName(model("default", { provider: "openai" }))).toBe("openai default");
  });

  it("folds only superseded models that no agent lists and no recent run used", () => {
    const { current, earlier } = splitCatalog([
      model("claude-opus-5"), model("claude-opus-5-6"), model("claude-sonnet-4-5", { availableVia: ["claude"] }),
      model("claude-sonnet-5", { status: "available", freshness: "expired" }), model("claude-sonnet-5-5", { status: "available" }),
      model("claude-sonnet-5-6"), model("default", { provider: "openai" }),
    ]);
    expect(current.map((m) => m.modelId)).toEqual(["claude-opus-5-6", "claude-sonnet-4-5", "claude-sonnet-5-5", "claude-sonnet-5-6", "default"]);
    expect(earlier.map((m) => m.modelId)).toEqual(["claude-opus-5", "claude-sonnet-5"]);
  });

  it("shows the price read last, not the cheapest", () => {
    const price = (inputPerMtok: number, observedAt: string) => ({ inputPerMtok, outputPerMtok: 10, currency: "USD", pricingVersion: observedAt, freshness: "fresh", provenance: at(observedAt) });
    expect(priceText(latestPrice(model("claude-sonnet-5", { pricing: [price(2, "2026-10-30"), price(3, "2026-12-23")] }))!)).toBe("$3 / $10");
    expect(priceText({ ...price(0.5, "2026-12-23"), outputPerMtok: 0.125 })).toBe("$0.50 / $0.125");
    expect(latestPrice(model("claude-sonnet-5"))).toBeUndefined();
  });

  it("ranges over effort levels, without expired scores or a second benchmark", () => {
    const m = model("claude-opus-5-6", { benchmarkPriors: [
      prior("general", 65, "max"), prior("general", 58.6, "low"), prior("general", 20, "high", { freshness: "expired" }),
      prior("coding", 67.17, "high"), prior("coding", 12, "high", { metric: "older-benchmark", readAt: "2026-12-01T00:00:00Z" }),
    ] });
    expect(scoreText(currentScores(m, "general"))).toBe("59–65");
    expect(scoreText(currentScores(m, "coding"))).toBe("67%");
    expect(scoreText(currentScores(m, "speed"))).toBeNull();
    expect(scoresByEffort(m)).toEqual([
      { effort: "low", general: "59", coding: null, speed: null },
      { effort: "high", general: null, coding: "67%", speed: null },
      { effort: "max", general: "65", coding: null, speed: null },
    ]);
    expect(scoresByEffort(model("x", { benchmarkPriors: [prior("general", 40)] }))[0]!.effort).toBe("not stated");
  });
});

describe("models by task size", () => {
  const row = (size: "small" | "normal" | "hard", over: object = {}) => ({ size, selector: null, checkedModel: "claude-opus-5-6", recheck: [], unknown: [], ...over });
  it("puts the rows to recheck first, and says why or what is unknown", () => {
    const rows = sizeRows([{ harness: "claude-code", checkedOn: "2026-12-29", rows: [
      row("small"), row("normal", { unknown: ["newer-version", "still-offered"] }),
      row("hard", { recheck: [{ reason: "served-model-changed", model: "claude-opus-5-7" }, { reason: "check-too-old" }], unknown: ["newer-version"] }),
    ] }]);
    expect(rows.map((r) => [r.name, r.recheck, r.note])).toEqual([
      ["Claude Code, hard tasks", true, "It now runs claude-opus-5-7. That check is over 60 days old. Unknown: whether a newer version is out."],
      ["Claude Code, small tasks", false, "Nothing changed."],
      ["Claude Code, normal tasks", false, "Unknown: whether a newer version is out, whether the model is still offered."],
    ]);
  });
});

describe("the clear-task rule in one line", () => {
  const status = (more: object = {}, first: object = {}) => ({ on: true, version: "task-clear-v1", stopped: false,
    first: { of: 10, missions: 7, movedUp: 2, maxMovedUp: 3, withCodexReview: 1, ...first }, later: { missions: 0, movedUp: 0 }, ...more });
  it.each([
    ["an older plane", undefined, null],
    ["off and never used", status({ on: false }, { missions: 0, movedUp: 0, withCodexReview: 0 }), null],
    ["on, no task yet", status({}, { missions: 0, movedUp: 0, withCodexReview: 0 }), "On: Sonnet tries first. No task yet."],
    ["on", status(), "On: Sonnet tries first. 2 of the first 7 needed Opus. Codex reviewed 1 of them."],
    ["on, with effort off", status({ held: "effort-not-applied" }, { missions: 0 }), "On, but it chooses nothing: models.selection.applyEffort is off."],
    ["on, with the scheduler off", status({ held: "no-automatic-next-try" }, { missions: 0 }), "On, but it chooses nothing: the scheduler is off."],
    ["stopped", status({ stopped: true }, { movedUp: 4 }), "Stopped by itself: 4 of the first 7 needed Opus. New clear tasks run on the usual model. Codex reviewed 1 of them."],
    ["after the first ten", status({ on: false, later: { missions: 5, movedUp: 1 } }, { missions: 10 }), "Off. 2 of the first 10 needed Opus. Codex reviewed 1 of them. Later: 1 of 5."],
  ])("%s", (_what, value, note) => expect(clearTaskNote(value)).toBe(note));

  it("says the same apart for normal tasks in a project with checks", () => {
    expect(checkedTaskNote(status())).toBeNull();
    const { stopped, first, later } = status({ stopped: true }, { movedUp: 4 });
    expect(checkedTaskNote(status({ withChecks: { on: true, stopped, first, later } }))).toBe("Stopped by itself: 4 of the first 7 needed Opus. New normal tasks run on the usual model. Codex reviewed 1 of them.");
  });
});
