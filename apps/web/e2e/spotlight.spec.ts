import { expect, test } from "@playwright/test";
import { boot, A, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => {
  h = await boot(4193, "conversational-shell", { [A]: { provider: "fake" } });
});
test.afterEach(async () => { await h.close(); });

test("Spotlight searches destinations, navigates by keyboard and restores focus on close", async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const trigger = page.getByRole("button", { name: /Search/ });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Spotlight" });
  const search = dialog.getByRole("searchbox", { name: "Search destinations" });
  await expect(dialog).toBeVisible();
  await expect(search).toBeFocused();
  await search.fill("routing");
  const options = dialog.getByRole("option");
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText("Routing");
  await page.screenshot({ path: info.outputPath("spotlight-desktop.png"), fullPage: true });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${h.origin}/#/routing`);
  await expect(page.getByRole("heading", { name: "Routing", exact: true })).toBeVisible();
  await expect(dialog).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  const searchTrigger = page.getByRole("button", { name: /Search/ });
  await searchTrigger.click();
  const phoneDialog = page.getByRole("dialog", { name: "Spotlight" });
  await expect(phoneDialog).toBeVisible();
  // Sixteen destinations plus New mission and the one configured agent, read live from the board.
  await expect(phoneDialog.getByRole("option", { name: /New mission/ })).toBeVisible();
  await expect(phoneDialog.getByRole("option")).toHaveCount(18);
  // Missions (home) leads the fixed destinations; the pages that left the rail follow under System.
  await expect(phoneDialog.getByRole("option")).toHaveText([/New mission/, /fake-a/, /^Missions$/, /^Apps$/, /^Overview$/, /^Mission ideas$/,
    /^Scheduled missions$/, /^Agents$/, /^Settings$/, /^Memory$/, /^Routing$/, /^Traces$/, /^Tools$/, /^Discover$/, /^Instructions$/, /^Usage$/, /^Health$/, /^About$/]);
  await page.screenshot({ path: info.outputPath("spotlight-phone.png"), fullPage: true });
  await page.keyboard.press("Escape");
  await expect(phoneDialog).toHaveCount(0);
  await expect(searchTrigger).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
