import { expect, test, type Page } from "@playwright/test";
import { boot, A, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => {
  h = await boot(4192, "navigation-home", { [A]: { provider: "fake" } }, undefined, config => {
    config.repoAllowlist = ["/srv/repos/agentic-os"];
  });
});
test.afterEach(async () => { await h.close(); });

const isHome = async (page: Page) => {
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "All clear.", level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Missions", exact: true })).toHaveAttribute("aria-current", "page");
  // The home shows no list until you ask for it, and no way home either: you are there.
  await expect(page.getByRole("complementary", { name: "Mission history" })).toBeHidden();
  await expect(page.getByRole("button", { name: "All missions", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Missions home" })).toHaveCount(0);
  await expect(page).toHaveTitle("Missions · Agentic OS");
};

test("Missions is home: a bare URL, #/ and #/missions open it; saved mission links keep working", async ({ context }) => {
  const mission = h.built.tasks.create({ goal: "Check the saved link still opens details" }).taskId;
  const page = await h.openApp(context);
  for (const path of ["/", "/#/", "/#/missions", "/#/shell"]) {
    await page.goto(`${h.origin}${path}`);
    await page.reload();
    await isHome(page);
  }
  // The MCP and the notifier send #/missions/<id>: it is still the mission's detail page.
  await page.goto(`${h.origin}/#/missions/${mission}`);
  await expect(page.locator(".task-detail-id")).toHaveText(mission);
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
    // Each configured agent stands in its glass, as on its own page.
    const agents = settings.getByRole("region", { name: "Agents" });
    await expect(agents.getByRole("listitem")).toHaveCount(1);
    await expect(agents.getByRole("link", { name: "Open Agents" })).toHaveAttribute("href", "#/agents");
    const scheduler = settings.getByRole("region", { name: "Scheduler" });
    await expect(scheduler.getByText(/^(On|Idle|Off)$/)).toBeVisible();
    await expect(scheduler.getByText(/^\d+ due · \d+ open$/)).toBeVisible();
    await expect(settings.getByRole("heading", { name: "Planned integration" })).toHaveCount(0);
    // Local mode: there is no session to sign out of.
    await expect(settings.getByRole("button", { name: "Sign out" })).toHaveCount(0);
    const more = settings.getByRole("region", { name: "More pages" });
    await expect(more.getByRole("link")).toHaveText(["About", "Memory", "Usage", "Health"]);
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
  const account = rail.getByRole("button", { name: /^Account: personal$/ });
  await expect(account).toBeVisible();
  // The workspace chip left the top bar; the account block replaces it.
  await expect(page.locator(".os-topbar").getByText("personal", { exact: true })).toHaveCount(0);
  const railBox = (await rail.boundingBox())!;
  const box = (await account.boundingBox())!;
  expect(box.y + box.height).toBeGreaterThan(railBox.y + railBox.height - 120);
  await account.click();
  const menu = page.getByRole("menu", { name: "Account" });
  await expect(menu.getByRole("menuitem")).toHaveText([/^Version /, "Settings", "About Agentic OS"]); // local: no Sign out
  await expect(menu.getByRole("menuitem", { name: /^Version / })).toBeFocused();
  await page.keyboard.press("ArrowDown");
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

  // Phones: the rail is one row of five destinations; the account is an avatar at the end of the top bar.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.locator(".os-rail").getByRole("button", { name: /^Account:/ })).toBeHidden();
  const avatar = page.locator(".os-topbar").getByRole("button", { name: /^Account: personal$/ });
  await expect(avatar).toBeVisible();
  await expect(page.getByRole("navigation", { name: "System" }).getByRole("link")).toHaveCount(5);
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

test("on phones the menu is a bar at the foot of the screen, and nothing ends under it", async ({ context }, info) => {
  await h.privileged().then(async api => {
    for (let i = 0; i < 3; i++) await api.post("/api/tasks", { data: { goal: `Review the release plan, part ${i + 1}` } });
  });
  const page = await h.openApp(context);
  const bar = page.locator(".os-rail");
  const nav = page.getByRole("navigation", { name: "System" });
  // The top edge of the bar, after a check that it still ends where the screen ends.
  const top = async () => {
    const box = (await bar.boundingBox())!;
    expect(box.y + box.height).toBeCloseTo(page.viewportSize()!.height, 0);
    return box.y;
  };
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 700 });
    for (const [name, hash] of [["Missions", "#/shell"], ["Apps", "#/apps"], ["Overview", "#/overview"], ["Agents", "#/agents"], ["Settings", "#/settings"]] as const) {
      await nav.getByRole("link", { name, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${hash}$`));
      await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
      await top();
      // At the end of the page its last button or link stands above the bar. A page still loading grows, so ask again.
      const y = await top();
      await expect.poll(() => page.evaluate(() => {
        scrollTo(0, document.documentElement.scrollHeight);
        const ends = [...document.querySelectorAll("main :is(a, button, input, select, textarea)")]
          .map(el => ({ r: el.getBoundingClientRect(), el })).filter(({ r, el }) => r.width && r.height && el.checkVisibility({ visibilityProperty: true }));
        const last = ends.sort((l, r) => r.r.bottom - l.r.bottom)[0];
        return last ? `${Math.ceil(last.r.bottom)} ${last.el.outerHTML.slice(0, 120)}` : "0";
      }).then(end => parseInt(end) <= y ? "above the bar" : end), { message: `${name} at ${width}` }).toBe("above the bar");
      await top();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`bar-${name.toLowerCase()}-${width}.png`) });
    }
    // The composer sticks above the bar, and the history covers it.
    await nav.getByRole("link", { name: "Missions", exact: true }).click();
    const composer = page.locator(".shell-dock");
    await expect(composer).toBeVisible();
    const box = (await composer.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(await top());
    await page.getByRole("button", { name: "All missions", exact: true }).click();
    await expect(page.getByRole("complementary", { name: "Mission history" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Apps", exact: true }).click({ trial: true, timeout: 1000 })).rejects.toThrow();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("complementary", { name: "Mission history" })).toBeHidden();
  }
  // On a desktop it is the side menu, as before.
  await page.setViewportSize({ width: 1440, height: 1000 });
  expect((await bar.boundingBox())!.x).toBe(0);
  expect((await bar.boundingBox())!.height).toBe(1000);
});

test("a colour theme changes the screen at once, on every page, and survives a reload", async ({ context }, info) => {
  await h.privileged().then(api => api.post("/api/tasks", { data: { goal: "Review the release plan" } }));
  const page = await h.openApp(context);
  const html = page.locator("html"), body = page.locator("body");
  const shot = (name: string) => page.screenshot({ path: info.outputPath(`theme-${name}.png`) });
  const go = async (hash: string) => { await page.evaluate(to => { window.location.hash = to; }, hash); };
  await page.setViewportSize({ width: 1440, height: 1000 });
  await go("#/settings");
  const themes = page.getByRole("group", { name: "Colour theme" });
  await expect(themes.getByRole("radio")).toHaveCount(5);
  // Nothing chosen yet: the device decides, and the page follows it live.
  await expect(themes.getByRole("radio", { name: "Match device" })).toBeChecked();
  await page.emulateMedia({ colorScheme: "light" });
  await expect(html).toHaveAttribute("data-theme", "mist");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(html).toHaveAttribute("data-theme", "abyss");

  for (const [name, background] of [["Abyss", "rgb(6, 25, 30)"], ["Ember", "rgb(40, 16, 14)"], ["Dawn", "rgb(242, 228, 234)"], ["Mist", "rgb(220, 235, 231)"]] as const) {
    const key = name.toLowerCase();
    await page.setViewportSize({ width: 1440, height: 1000 });
    await go("#/settings");
    await themes.locator("label", { hasText: name }).click();
    await expect(body).toHaveCSS("background-color", background);
    await shot(`${key}-settings-1440`);
    await page.reload();
    await expect(html).toHaveAttribute("data-theme", key);
    await expect(themes.getByRole("radio", { name })).toBeChecked();
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", /^#[0-9a-f]{6}$/);
    for (const [hash, ready] of [["#/shell", "All clear."], ["#/overview", "Overview"], ["#/agents", /ready\.$/], ["#/about", "About Agentic OS. Four layers."]] as const) {
      await go(hash);
      await expect(page.getByRole("main").getByRole("heading", { name: ready, level: 1, exact: true })).toBeVisible();
      await expect(body).toHaveCSS("background-color", background);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await shot(`${key}-${hash.slice(2)}-${width}`);
      }
    }
  }
  // The keyboard moves the choice like any radio group, and it applies straight away.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await go("#/settings");
  await themes.getByRole("radio", { name: "Mist" }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(html).toHaveAttribute("data-theme", "dawn");
});
