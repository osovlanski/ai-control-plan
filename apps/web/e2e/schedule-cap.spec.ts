import { expect, test } from "@playwright/test";
import { A, boot, openHistory } from "./harness.js";

/**
 * C6 daily cap (API 2.43): `schedules.maxFiresPerDay: 2` across two user schedules, driven on the
 * injected clock across the operator's day boundary. The personal workspace counts days in
 * Asia/Jerusalem (UTC+3 in September), so the day turns over at 21:00Z.
 */
test("Scheduled missions: a run past the daily cap is recorded and shown as skipped", async ({ context }, testInfo) => {
  const harness = await boot(4397, "schedule-cap", { [A]: { provider: "fake" } }, undefined, config => {
    config.schedules = { maxFiresPerDay: 2 };
  });
  try {
    const api = await harness.privileged();
    harness.clock.current = new Date("2026-09-07T19:30:00.000Z");
    const make = async (goal: string) => {
      const r = await api.post("/api/schedules", { data: { goal, cron: "0 * * * *", timezone: "UTC" } });
      expect(r.status()).toBe(201);
      return ((await r.json()) as { scheduleId: string }).scheduleId;
    };
    const a = await make("Hourly retro A");
    const b = await make("Hourly retro B");
    const finishAll = () => harness.db.prepare("UPDATE tasks SET state = 'COMPLETED' WHERE state NOT IN ('COMPLETED','FAILED','CANCELLED')").run();
    for (const at of ["2026-09-07T20:00:00.000Z", "2026-09-07T21:00:00.000Z"]) {
      harness.clock.current = new Date(at);
      await harness.built.scheduler.tick();
      finishAll();
    }
    // 20:00Z is still 7 September in Jerusalem: both run (2 of 2). 21:00Z is 00:00 on 8 September:
    // a new day, both run again. Then 22:00Z: the cap for 8 September is used, both are skipped.
    harness.clock.current = new Date("2026-09-07T22:00:00.000Z");
    await harness.built.scheduler.tick();

    const history: Record<string, Array<[string, string]>> = {};
    for (const [name, id] of [["A", a], ["B", b]] as const) {
      const r = await api.get(`/api/schedules/${id}`);
      expect(r.status()).toBe(200);
      const body = (await r.json()) as { occurrences: Array<{ occurrenceAt: string; outcome: string; taskId?: string }> };
      history[name] = body.occurrences.map(o => [o.occurrenceAt, o.outcome] as [string, string]).reverse();
      expect(body.occurrences.find(o => o.outcome === "skipped-cap")?.taskId).toBeUndefined();
    }
    console.log(`API_VERSION ${((await (await api.get("/api/meta")).json()) as { apiVersion: string }).apiVersion}`);
    console.log(`OCCURRENCES ${JSON.stringify(history)}`);
    for (const name of ["A", "B"]) {
      expect(history[name]).toEqual([
        ["2026-09-07T20:00:00.000Z", "created"],
        ["2026-09-07T21:00:00.000Z", "created"],
        ["2026-09-07T22:00:00.000Z", "skipped-cap"],
      ]);
    }
    expect(harness.built.tasks.list()).toHaveLength(4);

    const page = await harness.openApp(context);
    await page.setViewportSize({ width: 1440, height: 900 });
    const main = page.getByRole("main");
    await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Missions", exact: true }).click();
    await openHistory(page);
    await main.getByRole("navigation", { name: "Mission views" }).getByRole("link", { name: "Scheduled", exact: true }).click();
    // Hourly is too often to press each run, so the schedule is one row under the clock.
    await main.getByRole("listitem").getByRole("button", { name: /Hourly retro A/ }).first().click();
    const panel = main.locator(".schedule-panel");
    await expect(panel.getByRole("heading", { name: "Hourly retro A" })).toBeVisible();
    await panel.getByRole("button", { name: "History" }).click();
    const rows = panel.locator("#schedule-history").getByRole("listitem");
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: "Skipped: daily cap reached" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Started a mission" })).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath("schedule-cap-history.png") });
  } finally {
    await harness.close();
  }
});
