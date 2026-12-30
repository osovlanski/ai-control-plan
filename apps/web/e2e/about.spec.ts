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
  const title = main.getByRole("heading", { level: 1 });
  await expect(title).toHaveText("About Agentic OS. Four layers.");
  // Each sheet of glass is a button, also where the sheets lie over one another.
  const stack = main.getByRole("list", { name: "Agentic OS layers, top to bottom" });
  await expect(stack.getByRole("button")).toHaveText(["Shell", "Kernel", "Drivers", "Services"]);
  for (const layer of ["Services", "Drivers", "Shell"]) {
    await stack.getByRole("button", { name: layer }).locator("span").click();
    await expect(main.getByRole("region", { name: layer, exact: true })).toBeVisible();
  }
  // The parts say what is on in this workspace, and a press says what a part is.
  const shell = main.getByRole("region", { name: "Shell", exact: true });
  const ideas = shell.getByRole("button", { name: "Ideas, On" });
  await ideas.press("Enter");
  await expect(ideas).toHaveAttribute("aria-pressed", "true");
  await expect(shell.getByRole("status")).toHaveText("Ideas. A thought waits here until it is clear enough to start.");
  await main.getByRole("button", { name: "How a mission runs" }).click();
  await expect(title).toHaveText("About Agentic OS. From goal to proof.");
  const path = main.getByRole("list", { name: "From prompt to result" });
  await expect(path.getByRole("button")).toHaveText(["Prompt", "Routing", "Execution", "Verification", "Result"]);
  await path.getByRole("button", { name: "Result" }).click();
  await expect(main.getByRole("region", { name: /^Result: / })).toContainText("skipped checks are not passing checks");
  await main.getByRole("button", { name: "Why use it" }).click();
  await expect(title).toHaveText("About Agentic OS. Same agents, fewer handovers.");
  const ways = main.getByRole("list", { name: "One job, three ways" });
  await expect(ways.getByRole("button")).toHaveText(["One tool2 stops for you", "Two tools, by hand5 stops for you", "With Agentic OS3 stops for you"]);
  await expect(main.getByRole("region", { name: /^With Agentic OS: / })).toContainText("Merging stays with you.");
  await ways.getByRole("button", { name: /^One tool/ }).press("Enter");
  await expect(main.getByRole("region", { name: /^One tool: / })).toContainText("Enough for a question or a small change.");
  // The whole row takes the press, its pictures too.
  const box = (await ways.getByRole("list", { name: "Two tools, by hand, stop by stop" }).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(main.getByRole("region", { name: /^Two tools, by hand: / })).toBeVisible();
  await page.reload();
  await expect(title).toHaveText("About Agentic OS. Four layers.");
  await page.getByRole("navigation", { name: "System", exact: true }).getByRole("link", { name: "Agents", exact: true }).click();
  await expect(page).toHaveURL(`${h.origin}/#/agents`);
  await page.goBack();
  await expect(page).toHaveURL(`${h.origin}/#/about`);
  await expect(settings).toHaveAttribute("aria-current", "page");
  // Browser history restores its saved focus state; route focus is asserted
  // above on keyboard navigation, while this checks the history destination.
  await expect(title).toHaveText("About Agentic OS. Four layers.");
  await page.goForward();
  await expect(page).toHaveURL(`${h.origin}/#/agents`);
  expect(h.built.tasks.list()).toHaveLength(0);
});

test("About reads what is on from the plane, and stays readable across desktop and mobile", async ({ context }, info) => {
  const errors: string[] = [];
  context.on("page", page => {
    page.on("pageerror", error => errors.push(error.message));
    // The plane answers 503 for a list of apps it has no link to: the browser logs it, the page says "Off here".
    page.on("console", message => { if (message.type() === "error" && !message.location().url.endsWith("/api/installed-agents")) errors.push(message.text()); });
  });
  const page = await h.openApp(context);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${h.origin}/#/about`);
  const article = page.getByRole("article", { name: /^About Agentic OS/ });
  const stack = article.getByRole("list", { name: "Agentic OS layers, top to bottom" });
  const parts = async (layer: string) => {
    await stack.getByRole("button", { name: layer }).locator("span").click();
    return article.getByRole("region", { name: layer, exact: true });
  };
  const kernel = await parts("Kernel");
  await expect(kernel.getByRole("button", { name: "Composer, Off here" })).toBeVisible();
  await expect(kernel.getByRole("button", { name: "Autopilot, Off here" })).toBeVisible();
  await expect(kernel.getByRole("button", { name: "Model by scores, Only watches" })).toBeVisible();
  const drivers = await parts("Drivers");
  // This plane runs only a test agent: no real one is set up.
  await drivers.getByRole("button", { name: "Claude Code, Off here" }).click();
  await expect(drivers.getByRole("status")).toHaveText("Claude Code. It is not set up here.");
  await expect((await parts("Shell")).getByRole("button", { name: "Apps, Off here" })).toBeVisible();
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
  await article.getByRole("button", { name: "Why use it" }).click();
  const hands = article.getByRole("region", { name: "Off your hands" });
  await expect(hands.getByRole("list", { name: "Who does it here" }).getByRole("button")).toHaveCount(6);
  await hands.getByRole("button", { name: /^Kernel/ }).click();
  await hands.getByRole("button", { name: "Second reader, Off here" }).click();
  await expect(hands.getByRole("status")).toContainText("It needs Claude Code and Codex");
  // This plane has no Composer and no running Autopilot, and their signs say so.
  await expect(hands.getByRole("button", { name: /^Autopilot.*Off here/ })).toBeVisible();
  await hands.getByRole("button", { name: /^Composer.*Off here/ }).click();
  await expect(hands.getByRole("button", { name: "Fitting skills, Off here" })).toBeVisible();
  for (const width of [1440, 900, 760, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`about-why-${width}.png`), fullPage: true });
  }
  expect(errors).toEqual([]);
});

test("About never shows a failed read as on or off", async ({ context }) => {
  // Before the app opens, like every outage in these specs: a later route misses reads of a page its service worker already controls.
  await context.route("**/api/workspace", route => route.fulfill({ status: 503, json: { error: "Fixture outage" } }));
  await context.route("**/api/autopilot/state", route => route.fulfill({ status: 503, json: { error: "Fixture outage" } }));
  const page = await h.openApp(context);
  await page.evaluate(() => { window.location.hash = "#/about"; });
  const kernel = page.getByRole("region", { name: "Kernel", exact: true });
  await expect(kernel.getByRole("button", { name: "Composer, Can't be read" })).toBeVisible();
  await expect(kernel.getByRole("button", { name: "Autopilot, Can't be read" })).toBeVisible();
  await expect(kernel.getByRole("button", { name: "Approvals, On" })).toBeVisible();
});

// TEMPORARY, not for merge: prints pictures of the new view into the log of this branch's own run.
test("TEMP pictures", async ({ browser }) => {
  for (const [name, width, height, scale, scheme, way] of [["desktop", 1440, 1250, 1, "dark", "Kernel"], ["phone", 390, 1900, 2, "dark", "Harness"], ["tablet", 760, 1500, 1, "light", "Kernel"], ["narrow", 320, 2100, 1, "light", "Autopilot"], ["default", 1100, 1250, 1, "light", ""]] as const) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: scheme });
    const page = await h.openApp(context);
    await page.evaluate(s => { localStorage.setItem("agentic-os.theme", "device"); window.location.hash = "#/about"; void s; }, scheme);
    await page.reload();
    await page.getByRole("button", { name: "Why use it" }).click();
    const signs = page.getByRole("list", { name: "Who does it here" });
    if (way) await signs.getByRole("button", { name: new RegExp("^" + way) }).click();
    const first = page.locator("#about-helper .about-parts button").first();
    if (way) await first.click();
    await page.waitForTimeout(700);
    const b = (await page.screenshot({ fullPage: true, type: "jpeg", quality: 78 })).toString("base64");
    for (let i = 0; i * 6000 < b.length; i++) console.log(`SHOT|${name}|${i}|${b.slice(i * 6000, (i + 1) * 6000)}|`);
    await context.close();
  }
});
