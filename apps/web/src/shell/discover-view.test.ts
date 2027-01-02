import { expect, it } from "vitest";
import { ApiError, type CockpitFinds } from "../api.js";
import { canLook, findKind, findsHeadline, findsTrouble, fitsWord, localDay, newest, nextStep, scoreWords, starWords, type Find } from "./discover-view.js";

const find = (name: string, over: Partial<Find> = {}): Find => ({ id: `2026-12-29:claude-skills:${name}`, name, kind: "skill", assistant: "claude", score: 11, stars: 40, foundOn: "2026-12-29", url: null, ...over });
const view = (n: number, more = 0): CockpitFinds => ({ checkedAt: "2026-12-30T08:00:00Z", finds: Array.from({ length: n }, (_, i) => find(`f${i}`)), more });

it("counts the finds it does not show too", () => {
  expect(findsHeadline(view(1), undefined)).toBe("One tool may fit you.");
  expect(findsHeadline(view(6), undefined)).toBe("Six tools may fit you.");
  expect(findsHeadline(view(200, 3), undefined)).toBe("203 tools may fit you.");
  expect(findsHeadline(view(0), undefined)).toBe("Nothing new to try.");
  expect(findsHeadline(undefined, new ApiError("no answer", 502, undefined, null))).toBe("Cockpit does not answer.");
  expect(findsTrouble(new ApiError("registry.read required", 403, undefined, null))).toContain("Add registry.read to its grants");
});

it("says when the search went quiet", () => {
  const on = (foundOn: string) => newest([find("old", { foundOn: "2026-11-01" }), find("a", { foundOn })], "2026-12-30");
  expect(on("2026-12-30")).toEqual({ text: "The newest came today.", quiet: false });
  expect(on("2026-12-29")!.text).toBe("The newest came yesterday.");
  expect(on("2026-12-23")!.quiet).toBe(false);
  expect(on("2026-12-20")).toEqual({ text: "The newest came on 20 Dec.", quiet: true });
  expect(newest([], "2026-12-30")).toBeNull();
  expect(localDay(new Date(2026, 0, 5, 23, 59).getTime())).toBe("2026-01-05");
});

it("finds by a word of the name or the kind, and never calls a find safe", () => {
  const plugin = find("agent-browser", { kind: "plugin", score: null });
  expect(["browser", "agent browser", "PLUGIN", "claude code"].map(w => fitsWord(plugin, w))).toEqual([true, true, true, true]);
  expect(fitsWord(plugin, "cursor")).toBe(false);
  expect(findKind(plugin)).toBe("Plugin for Claude Code");
  expect([scoreWords(plugin), scoreWords(find("x"))]).toEqual(["No score", "11 of 15"]);
  expect([starWords(1), starWords(1638), starWords(85_400)]).toEqual(["1 star", "1638 stars", "85k stars"]);
  expect([nextStep(plugin, true), nextStep(find("x"), false), nextStep(find("x", { kind: "hook" }), true)].every(t => t.startsWith("Not checked for safety."))).toBe(true);
  // Only a skill with a page can be installed from here.
  expect([...[{}, { kind: "plugin" as const }, { url: null }, { kind: "rule" as const, assistant: "cursor" as const }].map(over => canLook(find("x", { url: "https://github.com/a/x", ...over })))]).toEqual([true, false, false, false]);
});
