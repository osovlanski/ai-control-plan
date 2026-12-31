import { describe, expect, it } from "vitest";
import type { Mission } from "../board/execution.js";
import { EMPTY_PREFS, historyView, unseenFinished } from "./historyPrefs.js";
import { joinPlaces } from "./missionPlaces.js";
import { needsYouCounts } from "./NeedsYouBadge.js";

const task = (id: string, place?: Mission["place"]) => ({ id, goal: id, state: "COMPLETED", updatedAt: "2026-12-30T10:00:00.000Z", ...(place ? { place } : {}) } as Mission);

describe("the plane's places and this browser's own copy", () => {
  it("shows both as one list, and the plane's pins in the order they were made", () => {
    const tasks = [task("late", { pinnedAt: "2026-12-30T09:00:00.000Z" }), task("early", { pinnedAt: "2026-12-30T08:00:00.000Z" }), task("mine"), task("gone", { doneAt: "2026-12-30T08:00:00.000Z" }), task("kept")];
    const joined = joinPlaces(tasks, { ...EMPTY_PREFS, pinned: ["mine", "early"], archived: ["kept"] });
    expect(joined).toMatchObject({ pinned: ["mine", "early", "late"], archived: ["kept", "gone"] });
    expect(historyView(tasks, joined, false).groups.map(g => [g.key, g.rows.map(r => r.task.id)])).toEqual([["pinned", ["late", "early", "mine"]]]);
    expect(historyView(tasks, joined, true).archivedCount).toBe(2);
  });
  it("counts a mission as opened when it was opened on another device", () => {
    const since = "2026-12-01T00:00:00.000Z";
    const tasks = [task("there", { seenAt: "2026-12-30T10:00:00.000Z" }), task("here"), task("new"), task("again", { seenAt: "2026-12-29T10:00:00.000Z" })];
    const joined = joinPlaces(tasks, { ...EMPTY_PREFS, since, seen: { here: "2026-12-30T10:00:00.000Z", there: "2026-12-02T10:00:00.000Z" } });
    expect(unseenFinished(tasks, joined).map(t => t.id)).toEqual(["new", "again"]);
  });
  it("folds what was put off at the bottom whatever its state, the next to return first, and counts none of it", () => {
    const later = (at: string) => ({ laterUntil: at });
    const tasks = [{ ...task("asks", later("2027-01-02T06:00:00.000Z")), state: "AWAITING_APPROVAL" }, { ...task("runs", later("2027-01-01T06:00:00.000Z")), state: "RUNNING" }, task("pinned", { pinnedAt: "2026-12-30T08:00:00.000Z", laterUntil: "2027-01-03T06:00:00.000Z" }), task("plain")];
    const joined = joinPlaces(tasks, { ...EMPTY_PREFS, since: "2026-12-01T00:00:00.000Z" });
    const groups = historyView(tasks, joined, false).groups;
    expect(groups.at(-1)).toMatchObject({ key: "later", rows: [{ task: { id: "runs" } }, { task: { id: "asks" } }, { task: { id: "pinned" } }] });
    expect(groups.flatMap(g => g.rows)).toHaveLength(4);
    expect(unseenFinished(tasks, joined).map(t => t.id)).toEqual(["plain"]);
    expect(needsYouCounts(tasks).needsYou).toEqual([]);
    expect(needsYouCounts([{ ...tasks[0]!, place: {} }]).needsYou).toHaveLength(1);
  });
  it("shows a mission that came back as new, today, also when it was opened before", () => {
    const now = new Date("2027-01-02T09:00:00.000Z"), seenAt = "2026-12-30T10:00:00.000Z";
    const tasks = [task("back", { seenAt, backAt: "2027-01-02T06:00:00.000Z" }), task("old", { seenAt })];
    const joined = joinPlaces(tasks, { ...EMPTY_PREFS, since: "2026-12-01T00:00:00.000Z" });
    expect(unseenFinished(tasks, joined).map(t => t.id)).toEqual(["back"]);
    expect(historyView(tasks, joined, false, now).groups.map(g => [g.key, g.rows.map(r => r.task.id)])).toEqual([["today", ["back"]], ["earlier", ["old"]]]);
  });
  it("does not call a mission new once it is done, and does again when it finished anew", () => {
    const prefs = { ...EMPTY_PREFS, since: "2026-12-01T00:00:00.000Z" };
    const tasks = [task("done", { doneAt: "2026-12-30T11:00:00.000Z" }), task("again", { doneAt: "2026-12-30T09:00:00.000Z" })];
    expect(unseenFinished(tasks, joinPlaces(tasks, prefs)).map(t => t.id)).toEqual(["again"]);
  });
});
