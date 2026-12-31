/** Later on a mission: put off on one device, away on every device, back at its time and early for a new question. */
import { expect, test, type Page } from "@playwright/test";
import { A, boot, missionsHome, openHistory, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => {
  h = await boot(4367, "mission-later", { [A]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); });

const history = (page: Page) => page.getByRole("complementary", { name: "Mission history" });
const group = (page: Page, name: string) => history(page).getByRole("group", { name, exact: true });
const fold = (page: Page) => history(page).getByRole("button", { name: /^Later \d/ });
const badge = (page: Page) => page.locator(".os-health-link");
const ASK = "Draft the restore drill checklist", DONE = "Re-check the nightly backup retention";

async function seed() {
  const api = await h.privileged();
  const start = async (goal: string) => {
    const id = (await (await api.post("/api/tasks", { data: { goal } })).json()).taskId as string;
    await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
    return id;
  };
  const done = await start(DONE);
  await h.waitForState(done, "COMPLETED");
  const ask = await start(`${ASK} [FAKE:APPROVAL]`);
  await expect.poll(async () => (await (await api.get(`/api/tasks/${ask}/sessions`)).json())[0]?.sessionState).toBe("AWAITING_APPROVAL");
  await api.dispose();
  return { done, ask };
}
const open = async (page: Page, width: number, height: number) => { await page.setViewportSize({ width, height }); await page.goto(`${h.origin}/#/shell`); };
/** The plane's clock and the clocks of the pages move together. */
const pass = async (hours: number, ...pages: Page[]) => {
  h.clock.advance(hours * 3_600_000);
  for (const page of pages) await page.clock.setFixedTime(h.clock.current);
};

test("put off on the phone it is put off on the computer, and it returns at its time", async ({ context, browser }) => {
  const { ask } = await seed();
  const page = await h.openApp(context);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await open(page, 1440, 1000);
  await openHistory(page);
  await expect(badge(page)).toContainText("1 needs you");
  const other = await browser.newContext();
  const phone = await h.openApp(other);
  await open(phone, 390, 844);
  await expect(missionsHome(phone)).toHaveText("One thing needs you.");

  // From the card on the phone's Home.
  await phone.getByRole("region", { name: "Needs you" }).getByRole("button", { name: `Later: ${ASK} [FAKE:APPROVAL]` }).click();
  const times = phone.getByRole("dialog", { name: /^Later: / });
  for (const control of await times.locator("button, input").all()) await expect(control).toBeInViewport({ ratio: 1 });
  await phone.screenshot({ path: "test-results/later-home-390.png" });
  await times.getByRole("button", { name: /^This evening/ }).click();
  await expect(missionsHome(phone)).toHaveText("All clear.");
  await expect(phone.getByText(/^Put off until today 18:00\./)).toBeVisible();
  // The phone's own bar, the computer's list and its count.
  await expect(badge(phone)).toContainText("0 need you");
  await expect(badge(page)).toContainText("0 need you");
  await expect(missionsHome(page)).toHaveText("All clear.");
  await expect(group(page, "Needs you")).toHaveCount(0);
  await expect(fold(page)).toHaveAttribute("aria-expanded", "false");
  await expect(group(page, "Later").getByRole("link")).toHaveCount(0);
  await fold(page).click();
  await expect(group(page, "Later").getByRole("link")).toContainText("Comes back today 18:00");
  await expect(history(page).locator(".shell-history-group").last()).toHaveAttribute("aria-label", "Later");
  await page.screenshot({ path: "test-results/later-list-1440.png" });

  // After six it is back by itself on both, and the mission was never touched.
  await pass(4, page, phone);
  await expect(badge(page)).toContainText("1 needs you", { timeout: 15_000 });
  await expect(fold(page)).toHaveCount(0);
  await expect(missionsHome(phone)).toHaveText("One thing needs you.");
  const api = await h.privileged();
  expect((await (await api.get(`/api/tasks/${ask}`)).json()).state).toBe("RUNNING");
  await api.dispose();
  expect(errors).toEqual([]);
  await other.close();
});

test("a new question brings it back early; what it already asked does not", async ({ context }) => {
  const { ask } = await seed();
  const page = await h.openApp(context);
  await open(page, 1440, 1000);
  await openHistory(page);
  const row = history(page).getByRole("link", { name: new RegExp(`^${ASK}`) });
  await row.focus();
  await page.keyboard.press("l");
  const times = page.getByRole("dialog", { name: /^Later: / });
  await expect(times.getByRole("button").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(times).toHaveCount(0);
  // A picked time, by the keyboard.
  await page.keyboard.press("Enter");
  await times.getByLabel("Or pick a time in Israel").fill("2020-01-01T08:00");
  await expect(times.getByRole("button", { name: "Set" })).toBeDisabled();
  const far = new Date(h.clock.current.getTime() + 20 * 86_400_000).toISOString().slice(0, 11);
  await times.getByLabel("Or pick a time in Israel").fill(`${far}09:30`);
  await page.keyboard.press("Enter");
  await expect(history(page).getByRole("status").filter({ hasText: /^Comes back \w{3} \d+ \w{3,4} 09:30: Draft/ })).toBeVisible();
  await expect(history(page).getByRole("button", { name: "Undo" })).toBeFocused();
  await history(page).getByRole("button", { name: "Undo" }).click();
  await expect(group(page, "Needs you").getByRole("link")).toHaveCount(1);
  await history(page).getByRole("button", { name: /^Later: Draft/ }).click();
  await times.getByRole("button", { name: /^Next week/ }).click();
  await expect(badge(page)).toContainText("0 need you");
  await pass(1, page);
  await page.reload();
  await expect(badge(page)).toContainText("0 need you");

  const at = h.clock.current.toISOString();
  h.db.prepare("INSERT INTO approvals (id, session_id, provider_request_id, state, created_at, updated_at) SELECT 'ap_second', id, 'req-second', 'pending', ?, ? FROM runs WHERE task_id = ?").run(at, at, ask);
  await expect(badge(page)).toContainText("1 needs you");
  await expect(fold(page)).toHaveCount(0);
});

test("a finished mission that comes back is new again, and Done or Bring back now move it by hand", async ({ context }) => {
  await seed();
  const page = await h.openApp(context);
  await open(page, 1440, 1000);
  await openHistory(page);
  await history(page).getByRole("link", { name: new RegExp(`^${DONE}`) }).click();
  await expect(page.getByRole("heading", { name: DONE, exact: true })).toBeVisible();
  await page.goto(`${h.origin}/#/shell`);
  await history(page).getByRole("button", { name: `Later: ${DONE}` }).click();
  await page.screenshot({ path: "test-results/later-times-1440.png" });
  await page.getByRole("button", { name: /^Tomorrow morning/ }).click();
  await fold(page).click();
  // Bringing it back travels slowly, and the next press must still be the last one the plane saves.
  await page.route("**/api/mission-places/**", async route => {
    if (route.request().postDataJSON()?.laterUntil === null) await new Promise(done => setTimeout(done, 700));
    await route.continue();
  });
  await history(page).getByRole("button", { name: `Bring back now: ${DONE}` }).click();
  await expect(fold(page)).toHaveCount(0);
  await expect(group(page, "Today").getByRole("link")).toBeFocused();
  await expect(history(page).getByRole("img", { name: "Finished, not opened yet" })).toHaveCount(0);

  await history(page).getByRole("button", { name: `Later: ${DONE}` }).click();
  // Saved by the plane before its clock moves on: this press (18:00 in Israel), not the morning one before it.
  await Promise.all([page.waitForResponse(r => r.request().method() === "PUT" && /T1/.test(r.request().postDataJSON()?.laterUntil ?? "") && r.ok()), page.getByRole("button", { name: /^This evening/ }).click()]);
  await expect(fold(page)).toBeVisible();
  await pass(4, page);
  await expect(group(page, "Today").getByRole("img", { name: "Finished, not opened yet" })).toBeVisible({ timeout: 15_000 }); // the next read of the list
  await history(page).getByRole("button", { name: `Done: ${DONE}` }).click();
  await expect(history(page).getByRole("button", { name: "Done 1" })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await openHistory(page);
  await expect(history(page).getByRole("button", { name: "Done 1" })).toBeVisible();
  await page.screenshot({ path: "test-results/later-list-390.png" });
});
