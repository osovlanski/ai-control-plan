import { expect, test, type Page } from "@playwright/test";
import { boot, A, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => {
  h = await boot(4192, "navigation-home", { [A]: { provider: "fake" } }, undefined, config => {
    config.repoAllowlist = ["/srv/repos/agentic-os"];
  });
});
test.afterEach(async () => { await h.close(); });

const missionsHome = async (page: Page) => {
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "What are we working on?", level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Missions", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(main.getByRole("navigation", { name: "Mission views" }).getByRole("link", { name: "Conversations", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveTitle("Missions · Agentic OS");
};

test("Missions is home: a bare URL, #/ and #/missions open it; saved mission links keep working", async ({ context }) => {
  const mission = h.built.tasks.create({ goal: "Check the saved link still opens details" }).taskId;
  const page = await h.openApp(context);
  for (const path of ["/", "/#/", "/#/missions", "/#/shell"]) {
    await page.goto(`${h.origin}${path}`);
    await page.reload();
    await missionsHome(page);
  }
  // The MCP and the notifier send #/missions/<id>: it is still the mission's detail page.
  await page.goto(`${h.origin}/#/missions/${mission}`);
  await expect(page.locator(".task-detail").getByRole("heading", { name: mission, exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Missions", exact: true })).toHaveAttribute("aria-current", "page");
  // And #/shell/<id> is still the conversation.
  await page.goto(`${h.origin}/#/shell/${mission}`);
  await expect(page.getByRole("region", { name: "Mission workspace" }).getByRole("heading", { name: "Check the saved link still opens details", exact: true })).toBeVisible();
  expect(h.built.orchestrator.isActive(mission)).toBe(false);
});

test("Settings reads the workspace and links every page that left the rail, at 1440 and 390", async ({ context }, info) => {
  const page = await h.openApp(context);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("main").getByRole("region", { name: "Settings" });
    const workspace = settings.getByRole("region", { name: "Workspace" });
    await expect(workspace.getByText("/srv/repos/agentic-os", { exact: true })).toBeVisible();
    await expect(workspace.getByText("1 configured")).toBeVisible();
    await expect(workspace.getByText(/^Scheduler (armed|idle|disabled) · \d+ due · \d+ open$/)).toBeVisible();
    await expect(settings.getByRole("heading", { name: "Planned integration" })).toHaveCount(0);
    // Local mode: there is no session to sign out of.
    await expect(settings.getByRole("button", { name: "Sign out" })).toHaveCount(0);
    const more = settings.getByRole("region", { name: "More pages" });
    await expect(more.getByRole("link")).toHaveText(["Memory", "Routing", "Traces", "Tools", "About"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`settings-${width}.png`), fullPage: true });
  }
  expect(h.built.tasks.list()).toHaveLength(0);
});

test("the account block sits bottom-left of the rail on desktop and in the top bar on phones", async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => { window.location.hash = "#/shell"; });
  const rail = page.locator(".os-rail");
  const account = rail.getByRole("button", { name: /^Account: personal, Local workspace$/ });
  await expect(account).toBeVisible();
  // The workspace chip left the top bar; the account block replaces it.
  await expect(page.locator(".os-topbar").getByText("personal", { exact: true })).toHaveCount(0);
  const railBox = (await rail.boundingBox())!;
  const box = (await account.boundingBox())!;
  expect(box.y + box.height).toBeGreaterThan(railBox.y + railBox.height - 120);
  await account.click();
  const menu = page.getByRole("menu", { name: "Account" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Settings", "About Agentic OS"]); // local: no Sign out
  await expect(menu.getByRole("menuitem", { name: "Settings" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "About Agentic OS" })).toBeFocused();
  await page.screenshot({ path: info.outputPath("account-menu-1440.png") });
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(account).toBeFocused();
  await account.click();
  await page.getByRole("menu", { name: "Account" }).getByRole("menuitem", { name: "Settings" }).click();
  await expect(page.getByRole("main").getByRole("region", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("menu", { name: "Account" })).toHaveCount(0);

  // Phones: the rail is one row of four destinations; the account is an avatar at the end of the top bar.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.locator(".os-rail").getByRole("button", { name: /^Account:/ })).toBeHidden();
  const avatar = page.locator(".os-topbar").getByRole("button", { name: /^Account: personal, Local workspace$/ });
  await expect(avatar).toBeVisible();
  await expect(page.getByRole("navigation", { name: "System" }).getByRole("link")).toHaveCount(4);
  await avatar.click();
  const phoneMenu = page.getByRole("menu", { name: "Account" });
  await expect(phoneMenu).toBeVisible();
  const menuBox = (await phoneMenu.boundingBox())!;
  expect(menuBox.x).toBeGreaterThanOrEqual(0);
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(375);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("account-menu-375.png") });
  await page.mouse.click(10, 700);
  await expect(phoneMenu).toHaveCount(0);
});
