import { expect, test } from "@playwright/test";
import { A, boot } from "./harness.js";

test("Mission Ideas are accessible from Shell and leave the draft and task list intact", async ({ context }, info) => {
  const harness = await boot(4298, "mission-ideas", { [A]: { provider: "fake" } });
  try {
    const page = await harness.openApp(context);
    await page.setViewportSize({ width: 1440, height: 900 });
    const system = page.getByRole("navigation", { name: "System" });
    const main = page.getByRole("main");
    await system.getByRole("link", { name: "Missions", exact: true }).click();
    const goal = main.getByRole("region", { name: "Mission workspace" })
      .getByRole("textbox", { name: "What should Agentic OS do?" });
    await goal.fill("Keep my unsent goal");
    const views = main.getByRole("navigation", { name: "Mission views" });
    await views.getByRole("link", { name: "Ideas", exact: true }).press("Enter");
    await expect(main.getByRole("heading", { name: "Mission ideas" })).toBeVisible();
    await expect(system.getByRole("link", { name: "Missions", exact: true })).toHaveAttribute("aria-current", "page");
    for (const name of ["Ideas", "Needs clarification", "Ready to plan"]) {
      await expect(main.getByRole("region", { name, exact: true })).toBeVisible();
    }
    const card = main.locator("summary").filter({ hasText: "Compare running now" });
    await card.press("Space");
    await expect(main.getByText("Should weekends follow the same rules as weeknights?")).toBeVisible();
    await card.press("Space");
    await expect(main.getByText("Should weekends follow the same rules as weeknights?")).toBeHidden();

    await page.screenshot({ path: info.outputPath("missions-ideas-desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await card.click();
    await expect(main.getByText("Should weekends follow the same rules as weeknights?")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath("missions-ideas-mobile.png"), fullPage: true });

    await views.getByRole("link", { name: "Shell", exact: true }).click();
    await expect(goal).toHaveValue("Keep my unsent goal");
    expect(harness.built.tasks.list()).toHaveLength(0);
  } finally {
    await harness.close();
  }
});
