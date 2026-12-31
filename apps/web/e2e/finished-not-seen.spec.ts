import { expect, test, type Page } from "@playwright/test";
import { boot, A, type Harness, missionsHome, openHistory } from "./harness.js";

let h: Harness;
test.beforeEach(async () => {
  h = await boot(4319, "finished-not-seen", { [A]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); });

const history = (page: Page) => page.getByRole("complementary", { name: "Mission history" });
const dot = (page: Page) => history(page).getByRole("img", { name: "Finished, not opened yet" });
const railCount = (page: Page) => page.locator(".os-rail .os-nav-unseen");

async function finish(goal: string) {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  await h.waitForState(id, "COMPLETED");
  await api.dispose();
  return id;
}

test("a mission that finishes while you are away gets a quiet mark and a rail count, which opening it clears", async ({ context }) => {
  const old = await finish("Re-check the nightly backup retention");
  const page = await h.openApp(context);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${h.origin}/#/shell`);
  await openHistory(page);
  await expect(history(page).getByRole("link", { name: /^Re-check/ })).toBeVisible();
  // Finished before this browser first read the list: not announced.
  await expect(dot(page)).toHaveCount(0);
  await expect(railCount(page)).toHaveCount(0);

  const fresh = await finish("Summarise the restore drill");
  await expect(dot(page)).toHaveCount(1);
  await expect(history(page).getByRole("link", { name: /^Summarise/ }).getByRole("img", { name: "Finished, not opened yet" })).toBeVisible();
  await expect(railCount(page)).toHaveText("1");
  await expect(railCount(page)).toHaveAttribute("aria-label", "1 finished, not opened yet");
  // It is information: the needs-you badge does not count it.
  await expect(page.locator(".os-health-link")).toContainText("0 need you");
  // With nothing waiting, the home is the new answer, and "Done" or opening the mission clears it.
  await expect(missionsHome(page)).toHaveText("One new result.");
  await expect(page.getByRole("region", { name: "New result" })).toContainText("Summarise the restore drill");
  await page.screenshot({ path: "test-results/finished-not-seen-desktop.png" });

  await page.goto(`${h.origin}/#/shell/${fresh}`);
  await expect(dot(page)).toHaveCount(0);
  await expect(railCount(page)).toHaveCount(0);
  await page.reload();
  await expect(history(page).getByRole("link", { name: /^Summarise/ })).toBeVisible();
  await expect(dot(page)).toHaveCount(0);
  expect(old).not.toBe(fresh);

  await page.setViewportSize({ width: 390, height: 844 });
  await finish("Rotate the deploy notes");
  await expect(railCount(page)).toHaveText("1");
  await page.goto(`${h.origin}/#/shell`);
  await expect(page.getByRole("button", { name: "All missions, 1 finished and not opened yet" })).toBeVisible();
  await page.screenshot({ path: "test-results/finished-not-seen-phone.png" });
  await page.getByRole("region", { name: "New result" }).getByRole("button", { name: "Done", exact: true }).click();
  await expect(missionsHome(page)).toHaveText("All clear.");
  await expect(missionsHome(page)).toBeFocused();
  await expect(railCount(page)).toHaveCount(0);
  expect(errors).toEqual([]);
});
