import { describe, expect, it } from "vitest";
import type { Mission } from "../board/execution.js";
import type { ProcessDetail } from "./model.js";
import { axisWords, hoursShown, missionSpans, placeSpan, processesHeadline, tubeOf } from "./tubes.js";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const mission = (o: Partial<Mission> = {}): Mission =>
  ({ id: "AG-1", goal: "g", state: "RUNNING", phase: null, profile: "", repoPath: null, createdAt: ago(60), updatedAt: ago(1), ...o }) as Mission;
const detail = (runs: Array<[number, number | null]>, asked?: number): ProcessDetail => ({
  detail: { runs: runs.map(([from, to], i) => ({ id: `r${i}`, assistant_id: "claude", state: "", usage: null, started_at: ago(from), ended_at: to === null ? null : ago(to) })) } as unknown as ProcessDetail["detail"],
  budget: "off", ...(asked === undefined ? {} : { attention: { approvals: [{ requestId: "a", tool: null, at: ago(asked) }], restartOffered: false } }),
});
const read = (task: Mission, p?: ProcessDetail) => missionSpans(task, p, NOW).spans.map(s => [s.kind, (NOW - s.from) / 60_000, (NOW - s.to) / 60_000]);

describe("a mission in time", () => {
  it("runs up to now, counts parallel runs once and shows the gap between two runs", () => {
    expect(read(mission(), detail([[33, null]]))).toEqual([["running", 33, 0]]);
    expect(read(mission(), detail([[50, 40], [45, 30], [10, null]]))).toEqual([["running", 50, 30], ["waiting", 30, 10], ["running", 10, 0]]);
  });
  it("runs up to now before its runs are read, and when the plane's clock is ahead of this one", () => {
    expect(read(mission())).toEqual([["running", 60, 0]]);
    expect(read(mission(), detail([[-2, null]]))).toEqual([["running", 0, 0]]);
  });
  it("needs you from when the approval was asked, not from when it was read", () => {
    const task = mission({ execution: { awaitingApproval: true, assistants: [], verified: true } });
    expect(read(task, detail([[52, null]], 14))).toEqual([["running", 52, 14], ["needs", 14, 0]]);
  });
  it("needs you from the end of the last run when nothing else says when", () => {
    expect(read(mission({ state: "LIMIT_PAUSED" }), detail([[40, 25]]))).toEqual([["running", 40, 25], ["needs", 25, 0]]);
  });
  it("waits from its last run, or from the start when it never ran", () => {
    expect(read(mission({ state: "WAITING_RESOURCE" }), detail([[40, 25]]))).toEqual([["running", 40, 25], ["waiting", 25, 0]]);
    expect(read(mission({ state: "WAITING_RESOURCE" }))).toEqual([["waiting", 60, 0]]);
  });
  it("says it is over before its runs are read, and draws nothing for a mission that never started", () => {
    expect(read(mission({ state: "COMPLETED", updatedAt: ago(20) }))).toEqual([["over", 60, 20]]);
    expect(read(mission({ state: "CREATED" }))).toEqual([]);
  });
});

describe("the time shown", () => {
  const running = (minutes: number) => [mission({ createdAt: ago(minutes) })];
  it("is the shortest that holds the start of what runs, and never more than a day", () => {
    expect(hoursShown(running(59), {}, NOW)).toBe(1);
    expect(hoursShown(running(61), {}, NOW)).toBe(2);
    expect(hoursShown(running(500), {}, NOW)).toBe(12);
    expect(hoursShown(running(9000), {}, NOW)).toBe(24);
    expect(hoursShown([], {}, NOW)).toBe(24);
  });
  it("with nothing running holds the last thing that happened", () => {
    expect(hoursShown([mission({ state: "COMPLETED", updatedAt: ago(200) }), mission({ state: "FAILED", updatedAt: ago(4000) })], {}, NOW)).toBe(6);
  });
  it("cuts what began earlier and says when what ended earlier did", () => {
    expect(placeSpan({ kind: "running", from: NOW - 90 * 60_000, to: NOW - 30 * 60_000 }, NOW, 1)).toEqual({ right: 50, width: 50, cut: true });
    const old = tubeOf(mission({ state: "COMPLETED", createdAt: ago(3000), updatedAt: ago(2950) }), undefined, NOW, 1);
    expect(old.spans).toEqual([]);
    expect(old.words).toBe("Done 2d ago");
  });
  it("names both ends of the axis", () => {
    expect(axisWords(1)).toEqual(["1 hour ago", "30 min"]);
    expect(axisWords(6)).toEqual(["6 hours ago", "3 hours"]);
  });
});

describe("the Processes title", () => {
  it("puts what needs you first, and says nothing it does not know", () => {
    expect(processesHeadline([], false)).toBeNull();
    expect(processesHeadline([], true)).toBe("Nothing is running.");
    expect(processesHeadline([mission(), mission()], true)).toBe("Two running.");
    expect(processesHeadline([mission(), mission({ state: "WAITING_INPUT" })], true)).toBe("One needs you.");
    expect(processesHeadline([mission({ state: "WAITING_INPUT" }), mission({ state: "LIMIT_PAUSED" })], true)).toBe("Two need you.");
  });
});
