import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Mission } from "../board/execution.js";
import { historyView } from "./historyPrefs.js";
import { cleanUpPick, matchesMission, picksOf } from "./missionMenu.js";
import { MissionPicker } from "./MissionPicker.js";

const NOW = Date.parse("2026-12-29T10:00:00.000Z");
const task = (id: string, state: string, days: number, over: object = {}) => ({
  id, goal: `Goal ${id}`, state, phase: null, profile: "auto", repoPath: null,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: new Date(NOW - days * 86_400_000).toISOString(), ...over,
} as unknown as Mission);
const picks = (tasks: Mission[], over: { pinned?: string[]; archived?: string[] } = {}, inArchive = false) =>
  picksOf(historyView(tasks, { pinned: [], archived: [], seen: {}, ...over }, inArchive).groups.flatMap(g => g.rows), NOW);
const ids = (list: ReturnType<typeof picksOf>) => Object.fromEntries(list.map(p => [p.key, [...p.ids].sort()]));

describe("find a mission", () => {
  const m = { id: "AG-41", goal: "Rotate the staging deploy key" };
  it("takes words in any order, any case, or the mission's id", () => {
    expect(matchesMission(m, "  KEY rotate ")).toBe(true);
    expect(matchesMission(m, "ag-41")).toBe(true);
    expect(matchesMission(m, "rotate backup")).toBe(false);
  });
  it("ignores accents and Hebrew points", () => {
    expect(matchesMission({ id: "AG-1", goal: "לנקות את הלוגים הישנים" }, "לוֹגים")).toBe(true);
    expect(matchesMission({ id: "AG-2", goal: "Réserver la salle" }, "reserver")).toBe(true);
  });
});

describe("what one press ticks", () => {
  const running = task("run", "RUNNING", 200, { execution: { awaitingApproval: false, assistants: ["a"], verified: true } });
  const asks = task("ask", "RUNNING", 200, { execution: { awaitingApproval: true, assistants: ["a"], verified: true } });
  const tasks = [task("new", "COMPLETED", 1), task("week", "FAILED", 8), task("month", "COMPLETED", 31), task("old", "COMPLETED", 100), task("draft", "CREATED", 1), task("stop", "CANCELLED", 2), running, asks];

  it("never ticks a mission that runs or waits for you, however old it is", () => {
    for (const p of picks(tasks)) { expect(p.ids).not.toContain("run"); expect(p.ids).not.toContain("ask"); }
  });
  it("ticks by age, and never started or cancelled ones apart", () => {
    expect(ids(picks(tasks))).toEqual({
      all: ["draft", "month", "new", "old", "stop", "week"], 7: ["month", "old", "week"], 30: ["month", "old"], 90: ["old"], never: ["draft", "stop"],
    });
  });
  it("leaves a pinned mission out of every clean-up pick", () => {
    const got = ids(picks(tasks, { pinned: ["old", "draft"] }));
    expect(got).toMatchObject({ 7: ["month", "week"], 30: ["month"], never: ["stop"] });
    expect(got).not.toHaveProperty("90");
  });
  it("shows one age when two would tick the same rows, and none that is empty", () => {
    expect(picks([task("old", "COMPLETED", 100)]).map(p => p.key)).toEqual(["all", "90"]);
    expect(picks([task("new", "COMPLETED", 1)]).map(p => p.key)).toEqual(["all"]);
    expect(picks([running])).toEqual([]);
  });
  it("offers only All in the archive", () => {
    expect(ids(picks(tasks, { archived: ["old", "stop"] }, true))).toEqual({ all: ["old", "stop"] });
  });
  it("starts Clean up from a month and older, and has nothing to offer for a fresh list", () => {
    expect(cleanUpPick(picks(tasks))?.key).toBe("30");
    expect(cleanUpPick(picks([task("old", "COMPLETED", 100)]))?.key).toBe("90");
    expect(cleanUpPick(picks([task("week", "COMPLETED", 8), task("draft", "CREATED", 0)]))?.key).toBe("never");
    expect(cleanUpPick(picks([task("new", "COMPLETED", 1)]))).toBeUndefined();
  });

  const picker = (ticked: string[], inArchive = false) => renderToStaticMarkup(<MissionPicker ticked={ticked} picks={picks(tasks)} inArchive={inArchive} onPick={() => {}} onCancel={() => {}} onDone={() => {}} />);
  it("marks the press that matches the ticks, and says that nothing is deleted", () => {
    const html = picker(["old", "month"]);
    expect(html).toContain("2 selected");
    expect(html).toMatch(/aria-pressed="true" aria-label="Older than 30 days"/);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain("in this browser only. Nothing is deleted.");
  });
  it("does nothing with no ticks, and restores in the archive", () => {
    expect(picker([])).toMatch(/disabled="">Archive</);
    expect(picker(["old"], true)).toContain(">Restore</button>");
  });
});
