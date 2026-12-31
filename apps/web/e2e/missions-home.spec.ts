import { expect, test, type Page } from "@playwright/test";
import { FakeAdapter } from "@agent-plane/adapters";
import { boot, A, B, missionsHome, openHistory, openMissions, type Harness } from "./harness.js";

const ANSWER = "The trial ends on Friday.\n\n1. Two of the three pilot teams want to stay.\n2. The third one waits for single sign-on.\n3. Nobody hit the usage limit.\n\nThe next step is a price for the two teams.\n\nThe notes from the three calls are in the release folder, one file for each team, with the open questions at the top.\n\nNothing in them changes the plan.";
let h: Harness;
test.beforeEach(async () => {
  h = await boot(4351, "missions-home", { [A]: { provider: "fake" }, [B]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
    config.repoAllowlist = ["/srv/repos/agentic-os"];
  }, new Map([[B, new FakeAdapter(B, { ok: true, events: [{ type: "message", summary: ANSWER, payload: { text: ANSWER } }] })]]));
});
test.afterEach(async () => { await h.close(); });

/** The fake agent reads its script from the goal; the name on the screen is then the plain one. */
async function ask(goal: string, script = "[FAKE:APPROVAL]") {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: `${goal} ${script}` } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  await expect.poll(async () => (await (await api.get(`/api/tasks/${id}/sessions`)).json())[0]?.sessionState).toBe("AWAITING_APPROVAL");
  h.db.prepare("UPDATE tasks SET goal = ? WHERE id = ?").run(goal, id);
  await api.dispose();
  return id;
}
async function finish(goal: string) {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: B } });
  await h.waitForState(id, "COMPLETED");
  await api.dispose();
  return id;
}
const history = (page: Page) => page.getByRole("complementary", { name: "Mission history" });
const allMissions = (page: Page) => page.getByRole("button", { name: /^All missions/ });
const card = (page: Page) => page.getByRole("region", { name: "Needs you" });
const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
const sizes = [["desktop", 1440, 900], ["phone", 390, 844]] as const;

test("the home shows one thing at a time: a request is answered on its card, the next one follows, then all is clear", async ({ context }, info) => {
  await finish("Summarize the pilot calls");
  const second = await ask("Publish the nightly digest");
  const first = await ask("Clean the build folder before the release");
  const page = await h.openApp(context);
  await openMissions(page);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  for (const [name, width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await expect(missionsHome(page)).toHaveText("Two things need you.");
    await expect(card(page).getByRole("button", { name: "Approve", exact: true })).toBeInViewport({ ratio: 0.9 });
    await expect(page.getByRole("textbox", { name: "What should Agentic OS do?" })).toBeInViewport();
    await fits(page);
    await page.screenshot({ path: info.outputPath(`needs-you-${name}.png`) });
  }
  // "Then" shows what waits after it, and comes round again.
  const then = page.getByRole("button", { name: /^Then:/ });
  const shown = await card(page).getByRole("heading", { level: 2 }).textContent();
  const next = (await then.textContent())!.replace(/^Then:\s*/, "");
  await then.click();
  await expect(card(page).getByRole("heading", { level: 2 })).toHaveText(next);
  await then.click();
  await expect(card(page).getByRole("heading", { level: 2 })).toHaveText(shown!);

  await page.setViewportSize({ width: 1440, height: 900 });
  await card(page).getByRole("button", { name: "Approve", exact: true }).click();
  await expect(missionsHome(page)).toHaveText("One thing needs you.");
  await expect(missionsHome(page)).toBeFocused();
  await expect(card(page).getByRole("heading", { level: 2 })).toHaveText(next);
  await expect(then).toHaveCount(0);
  await card(page).getByRole("button", { name: "Deny", exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  const byName = (goal: string) => goal === "Publish the nightly digest" ? second : first;
  await h.waitForState(byName(shown!), "COMPLETED");
  await h.waitForState(byName(next), "FAILED");
  // Both finished on this page, so they come back as results to look at, one at a time.
  await expect(missionsHome(page)).toHaveText("Two new results.");
  const got = page.getByRole("region", { name: "New result" }).getByRole("button", { name: "Done", exact: true });
  await got.click();
  await expect(missionsHome(page)).toHaveText("One new result.");
  await got.click();
  await expect(missionsHome(page)).toHaveText("All clear.");
  expect(errors).toEqual([]);
});

test("a finished answer waits on the home, cut to a few lines, and all clear is a quiet page at every width", async ({ context }, info) => {
  await finish("Collect the open questions");
  const page = await h.openApp(context);
  await openMissions(page);
  await openHistory(page);
  await expect(history(page).getByRole("link", { name: /^Collect the open questions/ })).toBeVisible();
  await page.getByRole("button", { name: "Close history" }).click();
  for (const width of [1920, 1440, 1024, 900, 390, 320]) {
    await page.setViewportSize({ width, height: width < 700 ? 844 : 900 });
    await expect(missionsHome(page)).toHaveText("All clear.");
    await expect(page.locator(".shell-home-line")).toHaveText("Nothing is running.");
    await fits(page);
    await page.screenshot({ path: info.outputPath(`all-clear-${width}.png`) });
  }
  const fresh = await finish("Summarize the pilot calls");
  const result = page.getByRole("region", { name: "New result" });
  for (const [name, width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await expect(missionsHome(page)).toHaveText("One new result.");
    await expect(result).toContainText("The trial ends on Friday.");
    await expect(result.locator(".shell-home-answer.is-cut")).toBeVisible();
    await fits(page);
    await page.screenshot({ path: info.outputPath(`new-result-${name}.png`) });
  }
  await result.getByRole("link", { name: "Open mission: Summarize the pilot calls" }).click();
  await expect(page).toHaveURL(new RegExp(`#/shell/${fresh}$`));
  // The way back is the small globe, and opening the mission was seeing it.
  await page.getByRole("link", { name: "Missions home" }).click();
  await expect(missionsHome(page)).toHaveText("All clear.");
});

test("the history opens beside the page, stays until it is closed, and brings Ideas and Scheduled into the main area", async ({ context }, info) => {
  const open = await finish("Summarize the pilot calls");
  await finish("Compare the two hosting offers");
  await ask("Clean the build folder before the release");
  const page = await h.openApp(context);
  await openMissions(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(history(page)).toBeHidden();
  await allMissions(page).click();
  await expect(page.getByRole("button", { name: "Close history" })).toBeFocused();
  await expect(allMissions(page)).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: "Approve", exact: true })).toBeInViewport({ ratio: 0.9 });
  await page.screenshot({ path: info.outputPath("history-desktop.png") });
  // It never covers the page.
  const edge = await history(page).evaluate(el => el.getBoundingClientRect().right);
  expect((await missionsHome(page).boundingBox())!.x).toBeGreaterThan(edge);
  await page.reload();
  await expect(history(page)).toBeVisible();

  const views = page.getByRole("navigation", { name: "Mission views" });
  await expect(views.getByRole("link", { name: "Conversations", exact: true })).toHaveAttribute("aria-current", "page");
  await views.getByRole("link", { name: "Ideas", exact: true }).click();
  await expect(history(page).getByText("No ideas yet.")).toBeVisible();
  await page.getByRole("button", { name: "New idea" }).click();
  const form = page.getByRole("form", { name: "New idea" });
  await form.getByLabel("Title").fill("Plan an overnight run");
  await form.getByLabel("Goal", { exact: true }).fill("Compare running now and overnight.");
  await form.getByLabel("Done when").fill("Both estimates are visible.");
  await form.getByRole("button", { name: "Save idea" }).click();
  await page.getByRole("navigation", { name: "Ideas list" }).getByRole("link", { name: /^Plan an overnight run/ }).click();
  await expect(page).toHaveURL(/#\/missions\/board\/ideas\/[a-f0-9-]{36}$/);
  await expect(page.locator(".mission-ideas").getByText("Compare running now and overnight.").first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("ideas-desktop.png") });
  await views.getByRole("link", { name: "Scheduled", exact: true }).click();
  await expect(history(page).getByText("Nothing is scheduled.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Scheduled missions", level: 1 })).toBeVisible();

  // An open mission: the list stays beside it, and closing it there leaves the home as it was.
  await views.getByRole("link", { name: "Conversations", exact: true }).click();
  await history(page).getByRole("link", { name: /^Summarize the pilot calls/ }).click();
  await expect(page).toHaveURL(new RegExp(`#/shell/${open}$`));
  await expect(page.getByRole("form", { name: "Continue this chat" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("conversation-desktop.png") });
  await page.getByRole("button", { name: "Close history" }).click();
  await expect(history(page)).toBeHidden();
  await expect(allMissions(page)).toBeFocused();
  await page.reload();
  await expect(page.getByRole("form", { name: "Continue this chat" })).toBeVisible();
  await expect(history(page)).toBeHidden();
  await page.getByRole("link", { name: "Missions home" }).click();
  await expect(history(page)).toBeVisible();
  // Search is one press away on every Missions page.
  await page.getByRole("button", { name: /Search/ }).click();
  await expect(page.getByRole("dialog", { name: "Spotlight" })).toBeVisible();
});

test("on a phone the history is a sheet over the page, and picking a mission or Escape puts it away", async ({ context }, info) => {
  const id = await finish("Summarize the pilot calls");
  await ask("Clean the build folder before the release");
  const page = await h.openApp(context);
  await openMissions(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await allMissions(page).click();
  await expect(history(page).getByRole("link", { name: /^Summarize the pilot calls/ })).toBeInViewport();
  await page.screenshot({ path: info.outputPath("history-phone.png") });
  await page.keyboard.press("Escape");
  await expect(history(page)).toBeHidden();
  await allMissions(page).click();
  await history(page).getByRole("link", { name: /^Summarize the pilot calls/ }).click();
  await expect(history(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/shell/${id}$`));
  await expect(page.getByRole("form", { name: "Continue this chat" })).toBeVisible();
  await fits(page);
  await page.screenshot({ path: info.outputPath("conversation-phone.png") });
  await page.getByRole("link", { name: "Missions home" }).click();
  await expect(missionsHome(page)).toHaveText("One thing needs you.");
});

test("the box asks nothing until you write, and Hebrew missions read right to left on the home", async ({ context }, info) => {
  await ask("לנקות את תיקיית הבנייה לפני השחרור");
  await ask("לפרסם את הסיכום הלילי של הצוות");
  const page = await h.openApp(context);
  await openMissions(page);
  const form = page.getByRole("form", { name: "Command" });
  const box = form.getByRole("textbox", { name: "What should Agentic OS do?" });
  for (const [name, width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await expect(card(page).getByRole("heading", { level: 2 })).toHaveCSS("direction", "rtl");
    await expect(form.getByRole("button", { name: "Preview routing" })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`hebrew-${name}.png`) });
    await box.fill("Check the release notes for broken links");
    await expect(form.getByRole("button", { name: "Preview routing" })).toBeVisible();
    await form.getByRole("button", { name: "Composer options" }).click();
    const menu = form.getByRole("menu", { name: "Composer options" });
    await expect(menu.getByRole("menuitem")).toHaveCount(4);
    // The whole menu is on screen: the dock behind it scrolls, and does not cut it.
    for (const row of await menu.getByRole("menuitem").all()) await expect(row).toBeInViewport({ ratio: 1 });
    await fits(page);
    await page.screenshot({ path: info.outputPath(`options-${name}.png`) });
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await box.fill("");
  }
});

test("the box to write in runs across the home over the globe, and shares the edges of the conversation in a mission", async ({ context }, info) => {
  const id = await finish("Collect the open questions");
  const page = await h.openApp(context);
  await openMissions(page);
  await openHistory(page);
  await page.getByRole("button", { name: "Close history" }).click();
  await expect(missionsHome(page)).toHaveText("All clear.");
  const box = async (form: string) => (await page.locator(".shell-dock").filter({ has: page.getByRole("form", { name: form }) }).boundingBox())!;
  for (const [name, width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.goto(`${h.origin}/#/shell`);
    await expect(missionsHome(page)).toHaveText("All clear.");
    const main = (await page.getByRole("region", { name: "Mission workspace" }).boundingBox())!;
    const home = await box("Command");
    expect(Math.abs(home.x - main.x)).toBeLessThan(2);
    expect(Math.abs(home.width - main.width)).toBeLessThan(2);
    // The globe is the background: it never makes the page longer or takes a press.
    expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
    await fits(page);
    const globe = (await page.locator(".shell-home-globe").boundingBox())!;
    expect(globe.y).toBeLessThan(home.y);
    expect(globe.y).toBeGreaterThan((await missionsHome(page).boundingBox())!.y);
    await page.screenshot({ path: info.outputPath(`horizon-${name}.png`) });
    await page.goto(`${h.origin}/#/shell/${id}`);
    await expect(page.getByRole("form", { name: "Continue this chat" })).toBeVisible();
    // On a desktop the history opens beside a conversation until it is closed there.
    if (name === "desktop") await page.getByRole("button", { name: "Close history" }).click();
    await expect(history(page)).toBeHidden();
    const chat = await box("Continue this chat");
    // One frame: the title row and the box share both edges, on the middle of the page. A phone has no room to spare.
    const bar = (await page.locator(".shell-mission-bar").boundingBox())!;
    expect(Math.abs(chat.x - bar.x)).toBeLessThan(2);
    expect(Math.abs(chat.width - bar.width)).toBeLessThan(2);
    expect(Math.abs(chat.x + chat.width / 2 - home.x - home.width / 2)).toBeLessThan(4);
    expect(chat.width).toBeLessThanOrEqual(1036);
    expect(Math.abs(chat.y + chat.height - home.y - home.height)).toBeLessThan(4);
    await page.screenshot({ path: info.outputPath(`horizon-chat-${name}.png`) });
  }
});
