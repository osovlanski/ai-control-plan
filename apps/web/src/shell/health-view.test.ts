import { describe, expect, it } from "vitest";
import type { CockpitHealth, ToolRegistry } from "../api.js";
import { firstPart, healthHeadline, healthParts, ringSpot, type Asked } from "./health-view.js";

const NOW = Date.parse("2026-12-30T08:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const list = (over: Partial<ToolRegistry> = {}): ToolRegistry => ({ enabled: true, observedAt: ago(1), stale: false, lastFailure: null, assets: [], ...over });
const job = (name: string, over = {}) => ({ name, installed: true, failed: false, lastRunAt: ago(6), ...over });
const good: CockpitHealth = {
  checkedAt: ago(0), jobs: [job("ai-trends-scan"), job("proposals-archive"), job("context-check"), job("ai-sync")],
  search: { logErrors: false, emptyInARow: 0, waiting: 1 }, sources: [{ id: "github", state: "ok" }, { id: "youtube", state: "off" }],
  memory: { findings: { stale: 2, ghost: 1, duplicate: 0 } }, usage: { on: true, waiting: 0, lastSentAt: ago(1), stopped: false },
};
const parts = (health: Asked, view = list()) => healthParts(view, health, NOW);
const part = (id: string, health: Asked, view = list()) => parts(health, view).find(p => p.id === id)!;
const headline = (health: Asked, view = list()) => healthHeadline(view, health, parts(health, view), false);

describe("the parts around Cockpit", () => {
  it("all work, and notes to tidy do not make Memory look broken", () => {
    expect(parts(good).map(p => [p.id, p.state])).toEqual([["tools", "ok"], ["memory", "ok"], ["usage", "ok"], ["search", "ok"], ["sources", "ok"], ["jobs", "ok"]]);
    expect(headline(good)).toBe("Everything works.");
    expect(part("memory", good)).toMatchObject({ text: "The notes are read. 3 things to tidy.", rows: [{ name: "Not touched for months", words: "2" }, { name: "Linked, but nobody wrote it", words: "1" }] });
    expect(part("search", good).text).toBe("Ran 6 h ago. 1 find waits for you in Cockpit.");
    expect(part("sources", good).text).toBe("1 of 2 places to search have a key.");
  });
  it("says what stopped before what needs a look, and opens it", () => {
    const bad: CockpitHealth = { ...good, jobs: [job("ai-trends-scan", { failed: true }), job("ai-sync", { installed: false })], sources: [{ id: "reddit", state: "limited" }] };
    expect(headline(bad)).toBe("One part stopped.");
    expect(firstPart(parts(bad))).toMatchObject({ id: "search", state: "stopped", text: "Failed, 6 h ago. 1 find waits for you in Cockpit." });
    expect(part("jobs", bad)).toMatchObject({ state: "off", text: "No daily job runs on this server." });
    expect(headline({ ...bad, jobs: good.jobs })).toBe("One part needs a look.");
  });
  it("looks at a search whose log names an error, or that finds nothing three times in a row", () => {
    expect(part("search", { ...good, search: { logErrors: true, emptyInARow: 0, waiting: 0 } })).toMatchObject({ state: "look", text: "Ran 6 h ago. Its log names an error." });
    expect(part("search", { ...good, search: { logErrors: false, emptyInARow: 3, waiting: 0 } }).state).toBe("look");
    // An error code that was never followed by a run on record is not a failed run.
    expect(part("search", { ...good, jobs: [job("ai-trends-scan", { lastRunAt: null })], search: null })).toMatchObject({ state: "look", text: "Has not run yet." });
  });
  it("counts what is off as off", () => {
    const off: CockpitHealth = { ...good, usage: { on: false, waiting: 9, lastSentAt: null, stopped: true }, memory: { findings: null } };
    expect([part("usage", off).state, part("memory", off).state]).toEqual(["off", "off"]);
    expect(headline(off)).toBe("Everything that is on works.");
  });
});

describe("no answer", () => {
  it("is never fine", () => {
    expect(headline({ ...good, usage: null, sources: [] })).toBe("Two parts did not answer.");
    expect(part("usage", { ...good, usage: null })).toMatchObject({ state: "unknown", text: "Cockpit did not say." });
    expect(headline(null)).toBe("Cockpit does not answer.");
    expect(part("jobs", null)).toMatchObject({ state: "unknown", text: "Cockpit did not answer." });
    expect(headline(undefined)).toBe("Asking Cockpit");
    expect(headline(undefined, list({ enabled: false }))).toBe("The link to Cockpit is off.");
    expect(healthHeadline(undefined, undefined, [], true)).toBe("Health can’t be read.");
  });
  it("keeps what the plane itself knows about the tool list", () => {
    expect(part("tools", null, list({ lastFailure: "unreachable" }))).toMatchObject({ state: "stopped", text: "Cockpit did not answer. The last list has 0 tools, read 60 min ago." });
    expect(part("tools", null, list({ stale: true })).state).toBe("look");
  });
});

it("puts the first part on top and keeps all six inside the picture", () => {
  expect(ringSpot(0, 6, 38)).toEqual({ x: 50, y: 10 });
  for (let i = 0; i < 6; i++) { const { x, y } = ringSpot(i, 6, 38); expect(Math.min(x, y, 100 - x, 100 - y)).toBeGreaterThan(9); }
});
