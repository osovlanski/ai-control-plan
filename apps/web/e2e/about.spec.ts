import { expect, test } from "@playwright/test";
import { A, boot, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => { h = await boot(4198, "about-page", { [A]: { provider: "fake" } }); });
test.afterEach(async () => { await h.close(); });

test("About supports keyboard navigation, history and direct reload without starting work", async ({ context }) => {
  const page = await h.openApp(context);
  // About is off the rail: Settings lists it, and the rail keeps Settings marked while it is open.
  const settings = page.getByRole("navigation", { name: "System", exact: true }).getByRole("link", { name: "Settings", exact: true });
  await settings.click();
  const about = page.getByRole("main").getByRole("region", { name: "More pages" }).getByRole("link", { name: "About", exact: true });
  await about.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${h.origin}/#/about`);
  await expect(page).toHaveTitle("About · Agentic OS");
  await expect(settings).toHaveAttribute("aria-current", "page");
  const main = page.getByRole("main");
  await expect(main).toBeFocused();
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("About Agentic OS");
  await expect(main.getByText("One workspace to coordinate work across AI assistants, stay in control as it runs, and inspect the evidence behind the result.")).toBeVisible();
  const pillars = main.locator(".about-pillars");
  await expect(pillars.getByRole("heading", { level: 3 })).toHaveText(["Choose where work runs", "Stay in control", "Inspect the result"]);
  const architecture = main.locator("details.about-architecture");
  await expect(architecture).not.toHaveAttribute("open");
  const architectureToggle = architecture.locator("summary");
  await expect(architectureToggle).toContainText("Show architecture");
  await architectureToggle.click();
  // The live charts add their own data table once the shared board read lands, so name the one meant.
  await expect(main.getByRole("table", { name: "Linux concepts and their Agentic OS counterparts" })).toBeVisible();
  await expect(architectureToggle).toContainText("Hide architecture");
  await expect(main.locator("ol.about-lifecycle").getByRole("heading", { level: 3 })).toHaveText(["Prompt", "Routing", "Execution", "Verification", "Result"]);
  await page.reload();
  await expect(main.getByRole("heading", { name: "About Agentic OS", exact: true })).toBeVisible();
  await main.getByRole("navigation", { name: "Explore Agentic OS" }).getByRole("link", { name: "Inspect agents", exact: true }).click();
  await expect(page).toHaveURL(`${h.origin}/#/agents`);
  await page.goBack();
  await expect(page).toHaveURL(`${h.origin}/#/about`);
  await expect(settings).toHaveAttribute("aria-current", "page");
  // Browser history restores its saved focus state; route focus is asserted
  // above on keyboard navigation, while this checks the history destination.
  await expect(main.getByRole("heading", { name: "About Agentic OS", exact: true })).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(`${h.origin}/#/agents`);
  expect(h.built.tasks.list()).toHaveLength(0);
});

test("About keeps capability limits readable across desktop and mobile", async ({ context }, info) => {
  const errors: string[] = [];
  context.on("page", page => {
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  });
  const page = await h.openApp(context);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${h.origin}/#/about`);
  const article = page.getByRole("article", { name: "About Agentic OS" });
  for (const [name, status] of [
    ["Automatic model selection", "Shadow by default · activation gated"],
    ["Automatic subtasks", "Planned"],
    ["Agent plugins", "Partly implemented · broader support planned"],
    ["Codex fallback", "Implemented · conditional"],
  ]) {
    await expect(article.getByRole("region", { name, exact: true })).toContainText(status!);
  }
  for (const width of [1440, 900, 390, 375, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect(article.getByRole("heading", { level: 1 })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const nav = page.getByRole("navigation", { name: "System", exact: true });
    // About lives behind Settings: the rail marks Settings, on screen at every width.
    await expect(nav.getByRole("link", { name: "About", exact: true })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Settings", exact: true })).toBeInViewport();
    await expect(nav.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute("aria-current", "page");
    await page.screenshot({ path: info.outputPath(`about-${width}.png`), fullPage: true });
  }
  expect(errors).toEqual([]);
});

test("About V2 charts the live workspace from the board read, with text alternatives", async ({ context }) => {
  const day = 86_400_000;
  for (const [state, ago] of [["COMPLETED", 0], ["COMPLETED", 1], ["FAILED", 1], ["LIMIT_PAUSED", 0], ["CREATED", 20]] as const) {
    const id = h.built.tasks.create({ goal: `${state} chart seed` }).taskId;
    if (state !== "CREATED") {
      h.built.tasks.transition(id, "ROUTING");
      h.built.tasks.transition(id, "RUNNING");
      h.built.tasks.transition(id, state);
    }
    // The page clock is the harness clock: date the seed against it, not the wall clock.
    const created = new Date(h.clock.current.getTime() - ago * day - 3_600_000).toISOString();
    h.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(created, created, id);
  }
  const page = await h.openApp(context);
  await page.evaluate(() => { window.location.hash = "#/about"; });
  const article = page.getByRole("article", { name: "About Agentic OS" });
  const live = article.getByRole("region", { name: "What is happening in this workspace" });
  const states = live.getByRole("region", { name: "Missions by state" });
  await expect(states.getByRole("img")).toHaveAccessibleName("5 missions: 1 needs you, 1 not started, 2 completed, 1 failed");
  await expect(states.getByRole("listitem").filter({ hasText: "Completed" })).toContainText("2");
  const daily = live.getByRole("region", { name: "Missions created per day" });
  await expect(daily.getByRole("img")).toHaveAccessibleName(/^4 missions created in the last 14 days; busiest day .+ with 2\.$/);
  await expect(daily).toContainText("1 older mission is outside the window.");
  await expect(daily.getByRole("table")).toHaveAccessibleName("Missions created per day by current state");
  const quota = live.getByRole("region", { name: "Agent quota" });
  await expect(quota.getByRole("listitem").filter({ hasText: "fake-a" })).toContainText("Not reported by this adapter.");
  // No run finished, so the telemetry has nothing to rate: an empty state, not 0%.
  await expect(live.getByRole("region", { name: "Routing outcomes" })).toContainText("No finished runs in the last 30 days.");
  await expect(live.getByRole("region", { name: "Scheduler" })).toContainText(/State\s*On · (not )?armed/);
  await expect(live.getByRole("region", { name: "Not charted yet" })).toContainText("Cost and tokens across missions.");
  const map = article.getByRole("list", { name: "Agentic OS layers, top to bottom" });
  await expect(map.getByRole("heading", { level: 3 })).toHaveText(["Shell", "Kernel", "Drivers", "Services"]);
  const scope = article.getByRole("region", { name: "Implemented, gated and planned" });
  await expect(scope.getByRole("img")).toHaveAccessibleName(/^15 areas: /);
  expect(h.built.tasks.list()).toHaveLength(5);
});
