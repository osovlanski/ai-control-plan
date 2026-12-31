import { expect, test, type Page } from "@playwright/test";
import { boot, A, type Harness, openHistory } from "./harness.js";

let h: Harness;
test.beforeEach(async () => {
  h = await boot(4313, "history-pin-archive", { [A]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); });

async function seed() {
  const api = await h.privileged();
  const mk = async (goal: string) => (await (await api.post("/api/tasks", { data: { goal } })).json()).taskId as string;
  const done = await mk("Re-check the nightly backup retention");
  await api.post(`/api/tasks/${done}/start`, { data: { assistantId: A } });
  await h.waitForState(done, "COMPLETED");
  const drafts = [await mk("nightly retro one"), await mk("nightly retro two")];
  const cancelled = await mk("Rotate the staging deploy key");
  await api.post(`/api/tasks/${cancelled}/cancel`);
  const ask = await mk("Draft the restore drill checklist [FAKE:APPROVAL]");
  await api.post(`/api/tasks/${ask}/start`, { data: { assistantId: A } });
  await expect.poll(async () => (await (await api.get(`/api/tasks/${ask}/sessions`)).json())[0]?.sessionState).toBe("AWAITING_APPROVAL");
  await api.dispose();
  return { done, drafts, cancelled, ask };
}

const history = (page: Page) => page.getByRole("complementary", { name: "Mission history" });
/** Rows that neither need you nor run: listed by day, with the never-started ones apart. */
const settled = (page: Page) => history(page).locator(".shell-history-today, .shell-history-never-started").getByRole("link");
const group = (page: Page, name: string) => history(page).getByRole("group", { name, exact: true });
const picker = (page: Page) => history(page).getByRole("group", { name: "Selected missions" });
const box = (page: Page, goal: string) => history(page).getByRole("checkbox", { name: new RegExp(`^${goal}`) });
const row = (page: Page, goal: string) => history(page).getByRole("link", { name: new RegExp(`^${goal.replace(/[[\]]/g, "\\$&")}`) });

test("Pin from the row menu by keyboard puts the mission on top, survives a reload and never hides a mission that needs you", async ({ context }) => {
  const ids = await seed();
  const page = await h.openApp(context);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${h.origin}/#/shell`);
  await openHistory(page);
  await expect(group(page, "Needs you")).toBeVisible();
  await expect(group(page, "Pinned")).toHaveCount(0);

  const options = history(page).getByRole("button", { name: "Options for Re-check the nightly backup retention" });
  await options.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Options for Re-check the nightly backup retention" });
  await expect(menu.getByRole("menuitem", { name: /Pin to top/ })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: /^Archive/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(options).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(group(page, "Pinned").getByRole("link")).toHaveCount(1);
  await expect(group(page, "Pinned").getByRole("link")).toBeFocused();
  // Pinned is the first group, and the mission left Today.
  await expect(history(page).getByRole("group").first()).toHaveAttribute("aria-label", "Pinned");
  await expect(group(page, "Today").getByRole("link", { name: /Re-check/ })).toHaveCount(0);
  await expect(history(page).getByRole("status").filter({ hasText: "Pinned: Re-check" })).toBeVisible();

  // A pinned mission that needs you stays in Needs you; Archive is not offered for it.
  await history(page).getByRole("button", { name: /^Options for Draft the restore drill/ }).click();
  await page.getByRole("menuitem", { name: /Pin to top/ }).click();
  await expect(group(page, "Needs you").getByRole("link", { name: /Draft the restore drill/ })).toContainText("Pinned");
  await history(page).getByRole("button", { name: /^Options for Draft the restore drill/ }).click();
  await expect(page.getByRole("menuitem", { name: /Archive when finished/ })).toBeDisabled();
  await page.keyboard.press("Escape");

  await page.reload();
  await expect(group(page, "Pinned").getByRole("link")).toHaveCount(1);
  await expect(group(page, "Pinned")).toContainText("Re-check the nightly backup retention");
  await expect(group(page, "Needs you")).toContainText("Pinned");
  // P on a focused row toggles the pin; typing "p" in the goal box does not.
  await page.getByRole("textbox", { name: "What should Agentic OS do?" }).fill("pp");
  await expect(group(page, "Pinned").getByRole("link")).toHaveCount(1);
  await group(page, "Pinned").getByRole("link").focus();
  await page.keyboard.press("p");
  await expect(group(page, "Pinned")).toHaveCount(0);
  await expect(row(page, "Re-check the nightly backup retention")).toBeFocused();
  await expect(page).toHaveURL(/#\/shell$/);
  expect(ids.done).toBeTruthy();
  expect(errors).toEqual([]);
});

test("Clean up ticks what it would hide, Archive puts it away on every device, and Undo brings it back", async ({ context }) => {
  await seed();
  const page = await h.openApp(context);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${h.origin}/#/shell`);
  await openHistory(page);
  await expect(settled(page)).toHaveCount(4);

  const cleanUp = history(page).getByRole("button", { name: "Clean up" });
  await cleanUp.click();
  // The two drafts and the cancelled one are ticked before anything goes; the one that needs you has nothing to tick.
  await expect(picker(page)).toContainText("3 selected");
  await expect(picker(page)).toContainText("on every device. Nothing is deleted.");
  await expect(picker(page).getByRole("button", { name: "Never started or cancelled" })).toHaveAttribute("aria-pressed", "true");
  await expect(box(page, "Rotate the staging deploy key")).toBeChecked();
  await expect(history(page).locator(".mission-pick").filter({ has: page.locator("input:checked") }).first()).toBeInViewport();
  await expect(box(page, "Re-check the nightly backup retention")).not.toBeChecked();
  await expect(history(page).locator(".mission-pick").filter({ hasText: "Draft the restore drill" }).locator("input")).toBeDisabled();
  await page.screenshot({ path: "test-results/missions-menu-clean-up.png" });
  await picker(page).getByRole("button", { name: "Archive", exact: true }).click();
  await expect(settled(page)).toHaveCount(1);
  await expect(group(page, "Today")).toContainText("Re-check the nightly backup retention");
  await expect(group(page, "Needs you").getByRole("link")).toHaveCount(1);
  await expect(cleanUp).toHaveCount(0);
  const notice = history(page).getByRole("status").filter({ hasText: "Archived: 3 missions" });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole("button", { name: "Undo" })).toBeFocused();
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(settled(page)).toHaveCount(4);

  await cleanUp.click();
  await picker(page).getByRole("button", { name: "Archive", exact: true }).click();
  await history(page).getByRole("button", { name: "Archived 3" }).click();
  await expect(group(page, "Archived").getByRole("link")).toHaveCount(3);
  await expect(history(page).getByRole("group", { name: "Needs you" })).toHaveCount(0);
  await expect(history(page).getByText("Hidden from the list on every device. Nothing was deleted.")).toBeVisible();
  // An archived row still opens its mission.
  await group(page, "Archived").getByRole("link", { name: /Rotate the staging deploy key/ }).click();
  await expect(page).toHaveURL(/#\/shell\/AG-/);
  await expect(page.getByRole("heading", { name: "Rotate the staging deploy key", exact: true })).toBeVisible();

  // Restore one from its menu, go back, then archive a finished mission with the A shortcut.
  await history(page).getByRole("button", { name: "Options for Rotate the staging deploy key" }).click();
  await page.getByRole("menuitem", { name: /Restore/ }).click();
  await expect(group(page, "Archived").getByRole("link")).toHaveCount(2);
  await history(page).getByRole("button", { name: "Back to missions" }).click();
  await row(page, "Re-check the nightly backup retention").focus();
  await page.keyboard.press("a");
  await expect(history(page).getByRole("button", { name: "Archived 3" })).toBeVisible();
  await expect(history(page).getByRole("button", { name: "Undo" })).toBeFocused();

  await page.reload();
  await expect(history(page).getByRole("button", { name: "Archived 3" })).toBeVisible();
  await expect(group(page, "Archived")).toHaveCount(0);
  await expect(settled(page)).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("Select ticks a few by hand, an age ticks the old ones, and Escape leaves without a change", async ({ context }) => {
  const ids = await seed();
  // The page runs on the harness's clock, not on this machine's.
  const day = (n: number) => new Date(h.clock.current.getTime() - n * 86_400_000).toISOString();
  h.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(day(40), ids.done);
  h.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(day(10), ids.cancelled);
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${h.origin}/#/shell`);
  await openHistory(page);
  await expect(group(page, "Earlier").getByRole("link")).toHaveCount(2);

  const select = history(page).getByRole("button", { name: "Select", exact: true });
  await select.click();
  await expect(picker(page)).toContainText("Tick missions");
  await expect(picker(page).getByRole("button", { name: "Archive", exact: true })).toBeDisabled();
  await box(page, "nightly retro one").check();
  await expect(picker(page)).toContainText("1 selected");
  await picker(page).getByRole("button", { name: "Older than 30 days" }).click();
  await expect(box(page, "Re-check the nightly backup retention")).toBeChecked();
  await expect(box(page, "nightly retro one")).not.toBeChecked();
  await expect(picker(page)).toContainText("1 selected");
  await picker(page).getByRole("button", { name: "Older than 7 days" }).click();
  await expect(picker(page)).toContainText("2 selected");
  await page.keyboard.press("Escape");
  await expect(picker(page)).toHaveCount(0);
  await expect(select).toBeFocused();
  await expect(history(page)).toBeVisible();
  await expect(history(page).getByRole("button", { name: /^Archived/ })).toHaveCount(0);

  // Clean up starts from a month and older. One more is ticked by hand, both go, and the archive gives both back.
  await history(page).getByRole("button", { name: "Clean up" }).click();
  await expect(picker(page)).toContainText("1 selected");
  await box(page, "nightly retro two").check();
  await picker(page).getByRole("button", { name: "Archive", exact: true }).click();
  await history(page).getByRole("button", { name: "Archived 2" }).click();
  await expect(group(page, "Archived").getByRole("link")).toHaveCount(2);
  await select.click();
  await picker(page).getByRole("button", { name: "All", exact: true }).click();
  await picker(page).getByRole("button", { name: "Restore" }).click();
  await expect(group(page, "Archived")).toHaveCount(0);
  await expect(row(page, "nightly retro two")).toBeVisible();
  // The list changed and the missions did not.
  const api = await h.privileged();
  expect((await (await api.get(`/api/tasks/${ids.done}`)).json()).state).toBe("COMPLETED");
  await api.dispose();
});

test("Two devices show one list, and a change that was not saved says so and goes back", async ({ context, browser }) => {
  const ids = await seed();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${h.origin}/#/shell`);
  await openHistory(page);
  const other = await browser.newContext();
  const phone = await h.openApp(other);
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(`${h.origin}/#/shell`);
  await openHistory(phone);

  // Put away on the phone, gone on the computer, and pinned the other way.
  await history(phone).getByRole("button", { name: "Options for Rotate the staging deploy key" }).click();
  await phone.getByRole("menuitem", { name: /^Archive/ }).click();
  await expect(history(page).getByRole("button", { name: "Archived 1" })).toBeVisible();
  await expect(row(page, "Rotate the staging deploy key")).toHaveCount(0);
  await row(page, "Re-check the nightly backup retention").focus();
  await page.keyboard.press("p");
  await expect(group(phone, "Pinned")).toContainText("Re-check the nightly backup retention");
  // Opened here is opened there.
  await expect.poll(async () => (await seenOn(ids.done))).toBeUndefined();
  await row(page, "Re-check the nightly backup retention").click();
  await expect.poll(async () => (await seenOn(ids.done))).toBeTruthy();

  await page.route("**/api/mission-places/**", r => r.request().method() === "GET" ? r.continue() : r.abort());
  await row(page, "nightly retro one").focus();
  await page.keyboard.press("p");
  await expect(history(page).getByRole("status").filter({ hasText: "Not saved. The server can't be reached." })).toBeVisible({ timeout: 20_000 });
  await expect(group(page, "Pinned").getByRole("link")).toHaveCount(1);
  await other.close();
});

const seenOn = async (id: string) => {
  const api = await h.privileged();
  const { places } = await (await api.get("/api/mission-places")).json() as { places: Record<string, { seenAt?: string }> };
  await api.dispose();
  return places[id]?.seenAt;
};

test("What this browser kept from before is offered once, joins what the server has, and stays here until it is saved", async ({ context }) => {
  const ids = await seed();
  const api = await h.privileged();
  await api.put(`/api/mission-places/${ids.drafts[0]}`, { data: { pinned: true } });
  const { workspace } = await (await api.get("/api/workspace")).json() as { workspace: string };
  const page = await h.openApp(context);
  const key = `agentic-os.mission-history.v1:${workspace}`;
  await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [key, JSON.stringify({ pinned: [ids.done], archived: [ids.cancelled], seen: {}, since: "2026-01-01T00:00:00.000Z" })] as const);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  await page.goto(`${h.origin}/#/shell`);
  await openHistory(page);
  const offer = history(page).getByRole("region", { name: "Bring this list to every device" });
  await expect(offer).toContainText("Only this browser knows about 1 pinned and 1 archived. Show them on every device?");
  // Nothing went back in the meantime: both lists show together.
  await expect(group(page, "Pinned").getByRole("link")).toHaveCount(2);
  await expect(history(page).getByRole("button", { name: "Archived 1" })).toBeVisible();
  await page.screenshot({ path: "test-results/missions-bring-1440.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload(); // the open list of a wide window closes a moment after it becomes narrow
  await openHistory(page);
  await page.screenshot({ path: "test-results/missions-bring-390.png" });
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.route("**/api/mission-places/import", r => r.abort());
  await offer.getByRole("button", { name: "Bring over" }).click();
  await expect(offer.getByRole("alert")).toContainText("Not saved. The server can't be reached. This browser still has the list.", { timeout: 20_000 });
  expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k)!).pinned, key)).toEqual([ids.done]);
  await page.unroute("**/api/mission-places/import");
  await offer.getByRole("button", { name: "Bring over" }).click();
  await expect(offer).toHaveCount(0);
  const { places } = await (await api.get("/api/mission-places")).json() as { places: Record<string, object> };
  expect(places).toMatchObject({ [ids.drafts[0]!]: { pinnedAt: expect.any(String) }, [ids.done]: { pinnedAt: expect.any(String) }, [ids.cancelled]: { doneAt: expect.any(String) } });
  await api.dispose();
  await page.reload();
  await expect(group(page, "Pinned").getByRole("link")).toHaveCount(2);
  await expect(offer).toHaveCount(0);
});

test("Search narrows the list as you type, on a desktop and on a phone", async ({ context }) => {
  await seed();
  const page = await h.openApp(context);
  for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`${h.origin}/#/shell`);
    await page.reload(); // the list closes a moment after a wide window becomes narrow, so each size starts fresh
    await openHistory(page);
    const find = history(page).getByRole("searchbox", { name: "Find a mission" });
    await find.fill("NIGHTLY retro");
    await expect(settled(page)).toHaveCount(2);
    await expect(group(page, "Needs you")).toHaveCount(0);
    await expect(history(page).getByRole("status").filter({ hasText: "2 found" })).toBeAttached();
    await page.screenshot({ path: `test-results/missions-menu-search-${name}.png` });
    await find.fill("nothing like this");
    await expect(history(page).getByText("Nothing matches.")).toBeVisible();
    // Escape empties the search first, and leaves the menu open.
    await find.press("Escape");
    await expect(find).toHaveValue("");
    await expect(settled(page)).toHaveCount(4);
    await expect(history(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  // Picking on a phone: the row is the tick box, the panel stays above the bottom of the screen.
  await history(page).getByRole("button", { name: "Select", exact: true }).click();
  await history(page).getByText("nightly retro one").click();
  await expect(picker(page)).toContainText("1 selected");
  await expect(picker(page).getByRole("button", { name: "Archive", exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: "test-results/missions-menu-select-phone.png" });
});

test("On a phone the row menu is always visible and opens inside the viewport", async ({ context }) => {
  await seed();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${h.origin}/#/shell`);
  await openHistory(page);
  const options = history(page).getByRole("button", { name: "Options for Re-check the nightly backup retention" });
  await options.scrollIntoViewIfNeeded();
  await expect(options).toBeVisible();
  expect(await options.evaluate(el => getComputedStyle(el).opacity)).toBe("1");
  const box = (await options.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(32);
  await options.click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const m = (await menu.boundingBox())!;
  expect(m.x).toBeGreaterThanOrEqual(0);
  expect(m.x + m.width).toBeLessThanOrEqual(375);
  expect(m.y).toBeGreaterThanOrEqual(0);
  expect(m.y + m.height).toBeLessThanOrEqual(812);
  await page.getByRole("menuitem", { name: /Pin to top/ }).click();
  await expect(group(page, "Pinned").getByRole("link")).toBeInViewport();
  // Escape puts the sheet away and gives the focus back to the button that opened it.
  await page.keyboard.press("Escape");
  await expect(history(page)).toBeHidden();
  await expect(page.getByRole("button", { name: /^All missions/ })).toBeFocused();
});
