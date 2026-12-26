import { describe, expect, it } from "vitest";
import type { Schedule, ScheduleDay, ScheduleOccurrence } from "@agent-plane/core";
import type { Mission } from "../board/execution.js";
import { clockPoint, dayRuns, marks, pastText, scheduleHeadline, untilText, whenWords, windowArcs, arcPath, recordedRun, wallHour } from "./day-clock.js";
import { partitionSchedules } from "./schedule-view.js";

/** The page works in the reader's own zone, so these build their instants from local times. */
const local = (hour: number, minute = 0, day = 26) => new Date(2026, 11, day, hour, minute).toISOString();
const NOW = Date.parse(local(14, 20));
const schedule = (id: string, over: Partial<Schedule> & { goal?: string } = {}): Schedule => {
  const { goal = id, ...rest } = over;
  return { schemaVersion: 1, scheduleId: id, kind: "user", intent: { goal } as Schedule["intent"], cron: "0 3 * * *", timezone: "UTC", enabled: true,
    overlap: "skip", catchUpWindowMinutes: 1440, createdAt: local(0), updatedAt: local(0), queuedCount: 0, ...rest };
};
const groups = (...rows: Schedule[]) => { const { active, paused } = partitionSchedules(rows); return [...active, ...paused]; };
const did = (scheduleId: string, occurrenceAt: string, outcome: ScheduleOccurrence["outcome"] = "created", taskId?: string): ScheduleOccurrence =>
  ({ scheduleId, occurrenceAt, firedAt: occurrenceAt, outcome, ...(taskId ? { taskId } : {}) });
const day = (...schedules: Array<Partial<ScheduleDay["schedules"][number]> & { scheduleId: string }>): ScheduleDay =>
  ({ day: "2026-12-26", from: local(0), to: local(0, 0, 27), schedules: schedules.map(s => ({ planned: [], recorded: [], more: false, ...s })) });
const tasks = [{ id: "ok", state: "COMPLETED" }, { id: "bad", state: "FAILED" }, { id: "ask", state: "WAITING_INPUT" }] as Mission[];

describe("the clock", () => {
  it("puts noon on top and midnight below, and goes clockwise", () => {
    expect(clockPoint(12, .4)).toEqual({ left: expect.closeTo(50), top: expect.closeTo(10) });
    expect(clockPoint(0, .4)).toEqual({ left: expect.closeTo(50), top: expect.closeTo(90) });
    expect(clockPoint(18, .4)).toEqual({ left: expect.closeTo(90), top: expect.closeTo(50) });
    expect(clockPoint(6, .4)).toEqual({ left: expect.closeTo(10), top: expect.closeTo(50) });
    expect(wallHour(local(13, 30))).toBe(13.5);
  });

  it("draws a window that crosses midnight as one arc, on both of its days", () => {
    const windows = [{ id: "w", opensAt: local(22), closesAt: local(1, 0, 27) }] as Parameters<typeof windowArcs>[1];
    expect(windowArcs(day(), windows)).toEqual([{ id: "w", from: 22, to: 25 }]);
    expect(windowArcs({ from: local(0, 0, 27), to: local(0, 0, 28) }, windows)).toHaveLength(1);
    expect(windowArcs({ from: local(0, 0, 28), to: local(0, 0, 29) }, windows)).toEqual([]);
    expect(arcPath(22, 25, .3)).toContain(" 0 0 1 ");
    expect(arcPath(2, 20, .3)).toContain(" 0 1 1 ");
  });
});

describe("the runs of a day", () => {
  it("shows what each run did, and what is still planned, in order", () => {
    const g = groups(schedule("a"), schedule("b"));
    const d = dayRuns(day({ scheduleId: "a", recorded: [did("a", local(2), "created", "ok"), did("a", local(8), "created", "bad")], planned: [local(20)] },
      { scheduleId: "b", recorded: [did("b", local(3), "skipped-overlap")], planned: [local(14, 19)] }), g, tasks, NOW);
    expect(d.runs.map(r => [r.group.goal, r.bead, r.words, r.planned])).toEqual([
      ["a", "done", "Completed", false], ["b", "cancelled", "Skipped: the previous run was still going", false], ["a", "failed", "Failed", false],
      ["b", "waiting", "Due now", true], ["a", "waiting", "Planned", true]]);
    expect(d).toMatchObject({ count: 5, more: false, often: [] });
  });

  it("does not guess about a mission the board no longer holds", () => {
    expect(recordedRun(did("a", local(2), "created", "gone"), tasks)).toEqual({ bead: "ready", words: "Started a mission" });
    expect(recordedRun(did("a", local(2), "queued"), tasks).bead).toBe("waiting");
  });

  it("draws identical copies once, with their number and the worst of what they did", () => {
    const g = groups(schedule("a", { goal: "Digest" }), schedule("b", { goal: "digest " }));
    const { runs, count } = dayRuns(day({ scheduleId: "a", recorded: [did("a", local(2), "created", "ok")] }, { scheduleId: "b", recorded: [did("b", local(2), "created", "bad")] }), g, tasks, NOW);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ copies: 2, bead: "failed", words: "Failed" });
    expect(count).toBe(2);
  });

  it("keeps a schedule that runs all day off the marks, and says when there are more runs than it was given", () => {
    const hourly = Array.from({ length: 24 }, (_, h) => local(h));
    const d = dayRuns(day({ scheduleId: "h", planned: hourly }, { scheduleId: "m", planned: hourly.slice(0, 3), more: true }, { scheduleId: "a", planned: [local(20)] }),
      groups(schedule("h"), schedule("m"), schedule("a")), [], NOW);
    expect(d.runs.map(r => r.group.goal)).toEqual(["a"]);
    expect(d.often.map(o => [o.group.goal, o.more])).toEqual([["h", false], ["m", true]]);
    expect(d.more).toBe(true);
  });

  it("skips a schedule the list does not hold yet", () => {
    expect(dayRuns(day({ scheduleId: "new", planned: [local(20)] }), groups(schedule("a")), [], NOW).count).toBe(0);
  });
});

describe("the marks", () => {
  const at = (...times: Array<[number, number]>) => dayRuns(day(...times.map(([h, m], i) => ({ scheduleId: `s${i}`, planned: [local(h, m)] }))),
    groups(...times.map((_, i) => schedule(`s${i}`))), [], NOW).runs;

  it("joins runs that would lie on top of each other, and no more than those", () => {
    expect(marks(at([2, 0], [2, 20], [2, 40], [3, 0], [9, 0])).map(m => [m.hour, m.runs.length])).toEqual([[2, 3], [3, 1], [9, 1]]);
  });

  it("makes room between just before midnight and just after it", () => {
    const [first, last] = marks(at([0, 0], [23, 50]));
    expect(first!.hour).toBe(0);
    expect(last!.hour).toBe(23.25);
    expect(marks(at([0, 0], [12, 0]))[1]!.hour).toBe(12);
  });
});

describe("the words", () => {
  const next = (iso?: string) => scheduleHeadline({ groups: 2, enabled: 2, now: NOW, ...(iso ? { next: iso } : {}) });
  it("titles the page with the next run", () => {
    const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    expect(next(local(16, 30))).toBe(`Next at ${time(local(16, 30))}.`);
    expect(next(local(2, 0, 27))).toBe(`Next tomorrow at ${time(local(2))}.`);
    expect(next(local(9, 30, 28))).toBe(`Next on Monday at ${time(local(9, 30))}.`);
    expect(next(local(14, 20))).toBe("A run is due now.");
    expect(next()).toBe("Nothing is planned.");
    expect(scheduleHeadline({ groups: 0, enabled: 0, now: NOW })).toBe("Nothing repeats yet.");
    expect(scheduleHeadline({ groups: 3, enabled: 0, now: NOW })).toBe("Every schedule is paused.");
    expect(whenWords(local(23, 0, 25), NOW)).toBe(`yesterday at ${time(local(23))}`);
  });
  it("titles another day with its number of runs", () => {
    const on = (count: number, more = false) => scheduleHeadline({ groups: 2, enabled: 2, now: NOW, next: local(16), day: { name: "Sunday", count, more } });
    expect([on(0), on(1), on(9), on(96, true)]).toEqual(["Nothing on Sunday.", "1 run on Sunday.", "9 runs on Sunday.", "More than 96 runs on Sunday."]);
  });
  it("counts down in hours and minutes", () => {
    expect([local(14, 20), local(14, 21), local(15), local(16, 30), local(17, 20)].map(t => untilText(t, NOW))).toEqual(["due now", "in 1 minute", "in 40 minutes", "in 2 h 10 min", "in 3 h"]);
  });
  it("sums up the last runs without hiding a bad one", () => {
    expect(pastText([])).toBe("Not run yet");
    expect(pastText(["done", "done"])).toBe("All of the last 2 runs worked");
    expect(pastText(["done", "failed", "cancelled"])).toBe("1 of the last 3 runs failed");
    expect(pastText(["failed"])).toBe("The last run failed");
    expect(pastText(["done", "ready"])).toBe("No recent run failed");
  });
});
