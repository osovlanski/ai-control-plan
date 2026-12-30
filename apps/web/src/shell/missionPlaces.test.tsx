import { describe, expect, it } from "vitest";
import type { Mission } from "../board/execution.js";
import { EMPTY_PREFS, historyView, unseenFinished } from "./historyPrefs.js";
import { joinPlaces } from "./missionPlaces.js";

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
});
