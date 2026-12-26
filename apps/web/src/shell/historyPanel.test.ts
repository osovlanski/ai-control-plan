import { describe, expect, it } from "vitest";
import { DEFAULT_PANEL, readPanel } from "./historyPanel.js";
import { listedSchedules } from "./missionLists.js";
import { readRoute } from "./routes.js";

const kept = (value: string | null) => readPanel({ getItem: () => value });

describe("history panel", () => {
  it("starts closed on the home and open beside a mission", () => {
    expect(DEFAULT_PANEL).toEqual({ home: false, work: true });
    expect(kept(null)).toEqual(DEFAULT_PANEL);
  });

  it("keeps each place apart and falls back on anything unreadable", () => {
    expect(kept('{"home":true}')).toEqual({ home: true, work: true });
    expect(kept('{"home":true,"work":false}')).toEqual({ home: true, work: false });
    expect(kept('{"home":"yes"}')).toEqual(DEFAULT_PANEL);
    expect(kept("not json")).toEqual(DEFAULT_PANEL);
    expect(readPanel({ getItem: () => { throw new Error("blocked"); } })).toEqual(DEFAULT_PANEL);
  });

  it("opens one schedule from the list by its address", () => {
    expect(readRoute("#/missions/board/scheduled/sched_1")).toEqual({ screen: "scheduled", scheduleId: "sched_1", key: "missions/board/scheduled/sched_1" });
    expect(readRoute("#/missions/board/scheduled/%E0")).not.toHaveProperty("scheduleId");
    expect(listedSchedules([])).toEqual([]);
  });
});
