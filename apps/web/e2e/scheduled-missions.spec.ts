import { expect, test } from "@playwright/test";
import { A, boot, openHistory } from "./harness.js";

test("Scheduled missions: upcoming runs, last mission, duplicates and paused schedules, read-only", async ({ context }) => {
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
    await expect(main.getByRole("heading", { name: "Scheduled missions", level: 1 })).toBeVisible();
    await expect(views.getByRole("link", { name: "Scheduled", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(system.getByRole("link", { name: "Missions", exact: true })).toHaveAttribute("aria-current", "page");

    // Coming up: enabled schedules soonest first, identical copies as one card that says so.
    const upcoming = main.getByRole("region", { name: /Coming up/ });
    const cards = upcoming.getByRole("listitem").filter({ has: page.getByRole("heading", { level: 3 }) });
    await expect(cards.getByRole("heading", { level: 3 })).toHaveText(["Post the nightly ops digest", "Summarize merged PRs", "Weekly dependency audit"]);
    const nightly = cards.nth(0);
    await expect(nightly).toContainText("Every day at 02:00");
    await expect(nightly).toContainText("Asia/Jerusalem");
    await expect(nightly).toContainText("in 11 hours");
    await expect(cards.nth(1)).toContainText("Weekdays at 07:00");
    await expect(cards.nth(1)).toContainText("2 active copies: runs 2 times");
    await expect(cards.nth(2)).toContainText("Every Monday at 09:30");
    await expect(cards.nth(2)).toContainText("in 7 days");

    // Paused schedules are collapsed and grouped: three copies, one row.
    const paused = main.locator("details.schedule-paused");
    await expect(paused).not.toHaveAttribute("open", "");
    await expect(paused.locator("summary")).toContainText(/Paused\s*3/);
    await paused.locator("summary").click();
    await expect(paused.getByRole("listitem")).toHaveCount(1);
    await expect(paused.getByRole("listitem")).toContainText("nightly retro");
    await expect(paused.getByRole("listitem")).toContainText("3 copies");

    // The history column lists them too; picking one marks its card.
    const list = main.getByRole("navigation", { name: "Schedules list" });
    await expect(list.getByRole("link")).toHaveCount(3);
    await list.getByRole("link", { name: /^Weekly dependency audit/ }).click();
    await expect(main.locator(".schedule-card.is-linked")).toContainText("Weekly dependency audit");
    await expect(list.getByRole("link", { name: /^Weekly dependency audit/ })).toHaveAttribute("aria-current", "page");

    // List reads only, no per-schedule reads until a history is opened.
    expect(reads.filter(p => p !== "/api/schedules")).toEqual([]);
    await nightly.locator("summary", { hasText: "History" }).click();
    const history = nightly.locator("details.schedule-history");
    await expect(history.getByRole("listitem")).toHaveCount(1);
    await expect(history.getByRole("listitem")).toContainText("Started a mission");
    expect(reads.filter(p => p !== "/api/schedules")).toEqual([`/api/schedules/${digest.scheduleId}`]);

    // Recent runs link to the mission the schedule started.
    const recent = main.getByRole("region", { name: "Recent runs" });
    await expect(recent.getByRole("listitem")).toHaveCount(4);
    const run = recent.getByRole("listitem").filter({ hasText: "Post the nightly ops digest" });
    await run.getByRole("link", { name: /Open mission/ }).click();
    await expect(page).toHaveURL(new RegExp(`#/shell/${digest.lastTaskId}$`));
    await page.goBack();
    await expect(main.getByRole("heading", { name: "Scheduled missions", level: 1 })).toBeVisible();

    // Autopilot windows have their own section; nothing on this page writes.
    await expect(main.getByRole("region", { name: "Autopilot windows" })).toContainText("No windows booked.");
    expect(writes).toEqual([]);

    await page.setViewportSize({ width: 375, height: 812 });
    await expect(cards.nth(0)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await harness.close();
  }
});
