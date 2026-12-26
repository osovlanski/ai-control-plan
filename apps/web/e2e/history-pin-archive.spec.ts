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

test("Archive hides finished rows, cleanup archives never-started and cancelled ones, and both undo", async ({ context }) => {
  await seed();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${h.origin}/#/shell`);
  await openHistory(page);
  await expect(settled(page)).toHaveCount(4);

  const cleanup = history(page).getByRole("button", { name: "Archive 3 never started or cancelled" });
  await cleanup.click();
  await expect(settled(page)).toHaveCount(1);
  await expect(group(page, "Today")).toContainText("Re-check the nightly backup retention");
  await expect(group(page, "Needs you").getByRole("link")).toHaveCount(1);
  await expect(cleanup).toHaveCount(0);
  const notice = history(page).getByRole("status").filter({ hasText: "Archived 3 missions" });
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Undo" }).click();
  await expect(settled(page)).toHaveCount(4);

  await cleanup.click();
  const toggle = history(page).getByRole("button", { name: "Show archived (3)" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(group(page, "Archived").getByRole("link")).toHaveCount(3);
  // An archived row still opens its mission.
  await group(page, "Archived").getByRole("link", { name: /Rotate the staging deploy key/ }).click();
  await expect(page).toHaveURL(/#\/shell\/AG-/);
  await expect(page.getByRole("heading", { name: "Rotate the staging deploy key", exact: true })).toBeVisible();

  // Unarchive from the menu, then archive a finished mission with the A shortcut.
  await history(page).getByRole("button", { name: "Options for Rotate the staging deploy key" }).click();
  await page.getByRole("menuitem", { name: /Unarchive/ }).click();
  await expect(group(page, "Archived").getByRole("link")).toHaveCount(2);
  await row(page, "Re-check the nightly backup retention").focus();
  await page.keyboard.press("a");
  await expect(group(page, "Archived").getByRole("link")).toHaveCount(3);
  await expect(history(page).getByRole("button", { name: "Undo" })).toBeFocused();

  await page.reload();
  await expect(history(page).getByRole("button", { name: "Show archived (3)" })).toHaveAttribute("aria-pressed", "false");
  await expect(group(page, "Archived")).toHaveCount(0);
  await expect(settled(page)).toHaveCount(1);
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
