import { expect, test } from "@playwright/test";
import { A, boot, openHistory } from "./harness.js";

test("Scheduled missions: the day as a clock, the week, duplicates and paused schedules, read-only", async ({ context }) => {
  const harness = await boot(4392, "scheduled-missions", { [A]: { provider: "fake" } });
  try {
    const api = await harness.privileged();
    const make = async (goal: string, cron: string, timezone: string, enabled = true) => {
      const r = await api.post("/api/schedules", { data: { goal, cron, timezone, enabled } });
      expect(r.status()).toBe(201);
      return (await r.json()) as { scheduleId: string };
    };
    await make("Post the nightly ops digest", "0 2 * * *", "Asia/Jerusalem");
    await make("Weekly dependency audit", "30 9 * * 1", "UTC");
    await make("Summarize merged PRs", "0 7 * * 1-5", "UTC");
    await make("Summarize merged PRs", "0 7 * * 1-5", "UTC");
    for (let i = 0; i < 3; i++) await make("nightly retro", "0 3 * * *", "UTC", false);
    // Monday 12:00 UTC: the daily, weekday and Monday schedules each fire once.
    harness.clock.current = new Date("2026-09-07T12:00:00.000Z");
    await harness.built.scheduler.tick();
    const digest = harness.built.scheduler.schedules.list().find(s => s.intent.goal === "Post the nightly ops digest")!;
    expect(digest.lastTaskId).toBeTruthy();

    const page = await harness.openApp(context);
    const reads: string[] = [];
    page.on("request", r => { if (/\/api\/schedules(\/|$)/.test(new URL(r.url()).pathname) && r.method() === "GET") reads.push(new URL(r.url()).pathname); });
    const writes: string[] = [];
    page.on("request", r => { if (r.url().includes("/api/schedules") && r.method() !== "GET") writes.push(r.url()); });
    await page.setViewportSize({ width: 1440, height: 900 });
    const main = page.getByRole("main");
    const system = page.getByRole("navigation", { name: "System" });
    await system.getByRole("link", { name: "Missions", exact: true }).click();
    await openHistory(page);
    const views = main.getByRole("navigation", { name: "Mission views" });
    await views.getByRole("link", { name: "Scheduled", exact: true }).click();
    await expect(page).toHaveURL(/#\/missions\/board\/scheduled$/);
    const title = main.getByRole("heading", { name: /^Scheduled missions/, level: 1 });
    await expect(title).toContainText("Next");
    await expect(views.getByRole("link", { name: "Scheduled", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(system.getByRole("link", { name: "Missions", exact: true })).toHaveAttribute("aria-current", "page");

    // The page opens on what runs next, and on today.
    const goal = main.locator("#schedule-goal");
    const panel = main.locator(".schedule-panel");
    const clock = main.getByRole("group", { name: "The day as a clock" });
    const week = main.getByRole("group", { name: "Day", exact: true });
    await expect(goal).toHaveText("Post the nightly ops digest");
    await expect(panel).toContainText("Every day at 02:00");
    await expect(panel).toContainText("Asia/Jerusalem time");
    await expect(week.getByRole("button")).toHaveCount(7);
    await expect(week.getByRole("button", { name: /^Today, / })).toHaveAttribute("aria-pressed", "true");

    // Today holds the three schedules that ran and the digest that is still to come, where the reader's day has it.
    const digestToday = clock.getByRole("button", { name: /Post the nightly ops digest/ });
    await expect(digestToday.first()).toHaveAttribute("aria-pressed", "true");
    const audit = clock.getByRole("button", { name: /Weekly dependency audit/ });
    await audit.click();
    await expect(goal).toHaveText("Weekly dependency audit");
    await expect(panel).toContainText("Every Monday at 09:30");

    // Identical copies are one mark with their number, and the panel says what that means.
    await clock.getByRole("button", { name: /Summarize merged PRs.*2 copies/ }).click();
    await expect(panel).toContainText("Weekdays at 07:00");
    await expect(panel).toContainText("2 active copies: runs 2 times");

    // Another day: what the plane plans there. The weekly one is not on Tuesday.
    await week.getByRole("button").nth(1).click();
    await expect(title).toContainText("runs on Tuesday");
    await expect(clock.getByRole("button", { name: /Summarize merged PRs.*Planned, 2 copies/ })).toHaveCount(1);
    await expect(clock.getByRole("button", { name: /Weekly dependency audit/ })).toHaveCount(0);
    await week.getByRole("button").first().click();
    await expect(goal).toHaveText("Post the nightly ops digest");

    // Paused schedules wait behind their button and are grouped: three copies, one row.
    await expect(main.getByText("nightly retro")).toHaveCount(0);
    const pausedButton = main.getByRole("button", { name: "3 paused" });
    await pausedButton.click();
    const paused = main.getByRole("region", { name: "Paused" });
    await expect(paused.getByRole("listitem")).toHaveCount(1);
    await expect(paused.getByRole("listitem")).toContainText("nightly retro");
    await expect(paused.getByRole("listitem")).toContainText("3 copies");
    await pausedButton.click();
    await expect(goal).toHaveText("Post the nightly ops digest");

    // The history column lists them too; picking one opens it in the panel.
    const list = main.getByRole("navigation", { name: "Schedules list" });
    await expect(list.getByRole("link")).toHaveCount(3);
    await list.getByRole("link", { name: /^Weekly dependency audit/ }).click();
    await expect(goal).toHaveText("Weekly dependency audit");
    await expect(list.getByRole("link", { name: /^Weekly dependency audit/ })).toHaveAttribute("aria-current", "page");

    // The list and the week's runs, and no per-schedule reads until a history is opened.
    const shared = ["/api/schedules", "/api/schedules/runs"];
    expect(new Set(reads)).toEqual(new Set(shared));
    await digestToday.first().click();
    const historyButton = panel.getByRole("button", { name: "History" });
    await historyButton.click();
    const history = panel.locator("#schedule-history");
    await expect(history.getByRole("listitem")).toHaveCount(1);
    await expect(history.getByRole("listitem")).toContainText("Started a mission");
    await expect(history).toContainText("0 2 * * *");
    expect(reads.filter(p => !shared.includes(p))).toEqual([`/api/schedules/${digest.scheduleId}`]);

    // Recent runs link to the mission the schedule started, and so does the panel.
    await expect(panel.getByRole("link", { name: "Open last run" })).toHaveAttribute("href", `#/shell/${digest.lastTaskId}`);
    await main.getByRole("button", { name: "Recent runs" }).click();
    const recent = main.getByRole("region", { name: "Recent runs" });
    await expect(recent.getByRole("listitem")).toHaveCount(4);
    const run = recent.getByRole("listitem").filter({ hasText: "Post the nightly ops digest" });
    await run.getByRole("link", { name: /Open mission/ }).click();
    await expect(page).toHaveURL(new RegExp(`#/shell/${digest.lastTaskId}$`));
    await page.goBack();
    await expect(title).toBeVisible();

    // Autopilot windows have their own button; nothing on this page writes.
    await main.getByRole("button", { name: /^Autopilot/ }).click();
    await expect(main.getByRole("region", { name: "Autopilot windows" })).toContainText("No windows booked.");
    expect(writes).toEqual([]);

    // Every width keeps the whole clock on the page, with the history open beside it or not.
    for (const [width, height] of [[1440, 900], [1024, 768], [768, 1024], [390, 844], [375, 812]] as const) {
      await page.setViewportSize({ width, height });
      await expect(clock).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width}`).toBe(true);
      const box = (await clock.boundingBox())!;
      expect(box.x, `the clock starts on the page at ${width}`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `the clock ends on the page at ${width}`).toBeLessThanOrEqual(width);
      expect(Math.abs(box.width - box.height)).toBeLessThan(1);
      expect(box.width, `the clock is large enough to press at ${width}`).toBeGreaterThan(300);
    }
  } finally {
    await harness.close();
  }
});
