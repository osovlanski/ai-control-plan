import { describe, expect, it } from "vitest";
import type { Schedule, ScheduleOccurrence } from "@agent-plane/core";
import { describeCron, localTime, occurrenceText, partitionSchedules, recentRuns, relativeTime } from "./schedule-view.js";

let n = 0;
const schedule = (over: Partial<Schedule> & { goal?: string } = {}): Schedule => {
  const { goal = "nightly retro", ...rest } = over;
  return {
    schemaVersion: 1, scheduleId: `s${++n}`, kind: "user", intent: { goal } as Schedule["intent"], cron: "0 3 * * *",
    timezone: "UTC", enabled: true, overlap: "skip", catchUpWindowMinutes: 1440, createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z", queuedCount: 0, ...rest,
  };
};

describe("describeCron", () => {
  it.each([
    ["* * * * *", "Every minute"],
    ["*/15 * * * *", "Every 15 minutes"],
    ["5 * * * *", "Every hour at :05"],
    ["0 */6 * * *", "Every 6 hours at :00"],
    ["0 2 * * *", "Every day at 02:00"],
    ["30 9,17 * * *", "Every day at 09:30 and 17:30"],
    ["0 7 * * 1-5", "Weekdays at 07:00"],
    ["0 10 * * 0,6", "Weekends at 10:00"],
    ["30 9 * * 1", "Every Monday at 09:30"],
    ["0 8 * * 1,4", "Every Monday and Thursday at 08:00"],
    ["0 8 * * 7", "Every Sunday at 08:00"],
    ["0 6 1 * *", "Monthly on the 1st at 06:00"],
    ["0 6 22 * *", "Monthly on the 22nd at 06:00"],
    ["0 6 13 * *", "Monthly on the 13th at 06:00"],
  ])("words %s", (cron, text) => expect(describeCron(cron)).toBe(text));

  it("returns null for shapes it does not word, so the page shows the expression", () => {
    for (const cron of ["0 2 * 1 *", "0 2 1 * 1", "0 2-4 * * *", "0 2 * * MON", "61 2 * * *", "0 2 * *", "0 25 * * *"]) {
      expect(describeCron(cron)).toBeNull();
    }
  });
});

describe("partitionSchedules", () => {
  it("groups identical schedules, sorts upcoming by the plane's next run and hides a paused schedule's stale next run", () => {
    const rows = [
      schedule({ goal: "Weekly audit", cron: "30 9 * * 1", nextFireAt: "2026-09-14T09:30:00.000Z" }),
      schedule({ goal: "Digest", nextFireAt: "2026-09-08T02:00:00.000Z", lastFiredAt: "2026-09-07T02:00:00.000Z", lastTaskId: "AG-1" }),
      schedule({ goal: "digest ", nextFireAt: "2026-09-08T02:00:00.000Z", lastFiredAt: "2026-09-06T02:00:00.000Z", activeTaskId: "AG-2", queuedCount: 2 }),
      ...Array.from({ length: 17 }, () => schedule({ enabled: false, nextFireAt: "2026-09-07T03:00:00.000Z" })),
      schedule({ goal: "Other paused", enabled: false }),
    ];
    const { active, paused } = partitionSchedules(rows);
    expect(active.map(g => [g.goal, g.members.length])).toEqual([["Digest", 2], ["Weekly audit", 1]]);
    expect(active[0]).toMatchObject({ nextFireAt: "2026-09-08T02:00:00.000Z", activeTaskIds: ["AG-2"], queued: 2 });
    expect(active[0]!.last?.lastTaskId).toBe("AG-1");
    expect(paused.map(g => [g.goal, g.members.length])).toEqual([["nightly retro", 17], ["Other paused", 1]]);
    expect(paused[0]!.nextFireAt).toBeUndefined();
  });

  it("keeps different cadences of the same goal apart", () => {
    const { active } = partitionSchedules([schedule(), schedule({ cron: "0 4 * * *" }), schedule({ timezone: "Asia/Jerusalem" })]);
    expect(active).toHaveLength(3);
  });
});

describe("recentRuns", () => {
  it("lists each schedule's last run newest first, with its mission", () => {
    const runs = recentRuns([
      schedule({ goal: "a", lastFiredAt: "2026-09-06T02:00:00.000Z", lastTaskId: "AG-1" }),
      schedule({ goal: "b" }),
      schedule({ goal: "c", lastFiredAt: "2026-09-07T02:00:00.000Z" }),
    ]);
    expect(runs.map(r => [r.schedule.intent.goal, r.taskId])).toEqual([["c", undefined], ["a", "AG-1"]]);
  });
});

describe("occurrenceText", () => {
  const o = (over: Partial<ScheduleOccurrence>): ScheduleOccurrence =>
    ({ scheduleId: "s", occurrenceAt: "2026-09-07T02:00:00.000Z", firedAt: "2026-09-07T02:00:00.000Z", outcome: "created", ...over });
  it("words every outcome", () => {
    expect(occurrenceText(o({ taskId: "AG-1" }))).toBe("Started a mission");
    expect(occurrenceText(o({ taskId: "AG-1", queuedAt: "x", promotedAt: "y" }))).toBe("Started a mission after waiting in the queue");
    expect(occurrenceText(o({ outcome: "queued", queuePosition: 2 }))).toBe("Queued behind the previous run (position 2)");
    expect(occurrenceText(o({ outcome: "skipped-overlap" }))).toBe("Skipped: the previous run was still going");
    expect(occurrenceText(o({ outcome: "skipped-catch-up" }))).toBe("Skipped: missed while the plane was off");
    expect(occurrenceText(o({ outcome: "skipped-disabled" }))).toBe("Skipped: the schedule was paused");
    expect(occurrenceText(o({ outcome: "skipped-cap" }))).toBe("Skipped: daily cap reached");
  });
});

describe("time formatting", () => {
  const now = Date.parse("2026-09-07T12:00:00.000Z");
  it("says how far away a run is", () => {
    expect(relativeTime("2026-09-08T02:00:00.000Z", now, "en")).toBe("in 14 hours");
    expect(relativeTime("2026-09-07T12:20:00.000Z", now, "en")).toBe("in 20 minutes");
    expect(relativeTime("2026-09-14T09:30:00.000Z", now, "en")).toBe("in 7 days");
    expect(relativeTime("2026-09-06T12:00:00.000Z", now, "en")).toBe("yesterday");
  });
  it("shows the plane's UTC instant in the viewer's zone", () => {
    expect(localTime("2026-09-07T23:00:00.000Z", "en-GB", "Asia/Jerusalem")).toBe("Tue 8 Sept, 02:00");
  });
});
