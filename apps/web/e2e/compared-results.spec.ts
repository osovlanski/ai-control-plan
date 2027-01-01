/**
 * Two agents did the same mission. Mission details shows both results with the same lines, and a press keeps one:
 * from then on the page tells the kept one. A mission that one agent took over from another has no such choice.
 */
import { expect, test } from "@playwright/test";
import { A, B, boot, type Harness, openTile } from "./harness.js";

let h: Harness;
test.beforeEach(async () => { h = await boot(4247, "compared-results", { [A]: { provider: "fake" }, [B]: { provider: "fake" } }); });
test.afterEach(async () => { await h.close(); });

test("the results stand side by side, and a press keeps one", async ({ context }, info) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "Write the release note" } })).json()).taskId as string;
  expect((await api.post(`/api/tasks/${id}/parallel`, { data: { assistants: [A, B] } })).ok()).toBe(true);
  await h.waitForState(id, "WAITING_INPUT");

  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  // The chat leads here: it names the two results, and the choice is made beside them.
  await page.goto(`${h.origin}/#/shell/${id}`);
  await page.getByRole("link", { name: "Compare the results" }).click();
  const compared = page.getByRole("region", { name: "Compared results" });
  await expect(compared.getByRole("heading", { name: "Two results are ready. Which one do you keep?" })).toBeVisible();
  const results = compared.getByRole("article");
  await expect(results).toHaveCount(2);
  for (const name of [A, B]) {
    const result = compared.getByRole("article", { name, exact: true });
    await expect(result.locator("[data-row]")).toHaveCount(4);
    await expect(result.locator(".compared-reply")).toContainText("Done");
  }
  await page.screenshot({ path: info.outputPath("compare.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("compare-phone.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });

  await compared.getByRole("button", { name: `Keep ${A}'s result` }).click();
  await h.waitForState(id, "COMPLETED");
  await expect(compared).toHaveCount(0);
  await expect(page.locator(".task-answer")).toContainText("Done");
  await expect(page.getByRole("group", { name: "Mission details" }).getByRole("button", { name: /^Agent/ })).toContainText(A);
  const changes = await openTile(page, "Changes");
  await expect(changes.getByRole("heading", { name: `You kept ${A}'s result.` })).toBeVisible();
  await expect(changes.getByRole("article", { name: B, exact: true })).toContainText("Not kept");
  await expect(changes.getByRole("button", { name: /^Keep / })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("kept.png"), fullPage: true });
  await api.dispose();
});

test("one agent taking over from another is not a choice between two results", async ({ context }) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "Migrate the settings page [FAKE:FAIL]" } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  await expect.poll(() => (h.db.prepare("SELECT count(*) AS n FROM runs WHERE task_id = ? AND ended_at IS NOT NULL").get(id) as { n: number }).n, { timeout: 20_000 }).toBe(2);
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/missions/${id}`);
  await expect(page.getByRole("group", { name: "Mission details" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Compared results" })).toHaveCount(0);
  await api.dispose();
});
