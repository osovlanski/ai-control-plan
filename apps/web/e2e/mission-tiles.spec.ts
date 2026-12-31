/**
 * Mission details: the answer, then six tiles that each answer one question, with one open at a time. A real
 * in-process Control Plane and a fake assistant whose steps take a known time: no quota spend.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boot, openTile, type Harness } from "./harness.js";

const CLAUDE = "personal-claude";
let root: string, repo: string, h: Harness;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mission-tiles-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), "{}");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  h = await boot(4344, "mission-tiles", { [CLAUDE]: { provider: "fake" } }, undefined, c => {
    c.repoAllowlist = [repo];
    c.policy.approvalMode = "auto-approve";
    c.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => {
  await h.close();
  rmSync(root, { recursive: true, force: true });
});

test("a finished mission shows its answer and six tiles, and a tile opens in place", async ({ context }, info) => {
  const api = await h.privileged();
  const goal = "Fix the quota badge so it refreshes after a limit resets";
  const id = (await (await api.post("/api/tasks", { data: { goal, repoPath: repo } })).json()).taskId as string;
  expect((await api.post(`/api/tasks/${id}/start`, { data: { assistantId: CLAUDE } })).ok()).toBe(true);
  await h.waitForState(id, "COMPLETED");

  const page = await h.openApp(context);
  for (const [name, width, height] of [["desktop", 1440, 1000], ["phone", 390, 844], ["narrow phone", 320, 640]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`${h.origin}/#/overview`);
    await page.goto(`${h.origin}/#/missions/${id}`);
    await expect(page.getByRole("heading", { name: goal, exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Answer", exact: true })).toBeVisible();
    const tiles = page.getByRole("group", { name: "Mission details" }).getByRole("button");
    await expect(tiles.locator(".task-tile-name")).toHaveText(["Time", "Changes", "Checks", "Usage", "Agent", "Setup"]);
    // Every step in order and every chapter are on the page; the tiles are closed until one is pressed.
    const tube = page.getByRole("region", { name: "Every step in order" }), pieces = tube.getByRole("group", { name: "Steps" }).getByRole("button");
    const steps = await pieces.count();
    expect(steps).toBeGreaterThan(1);
    await expect(tube.locator(".tube-where")).toHaveText(new RegExp(`^${steps} steps( in .+)?$`));
    await tube.getByRole("button", { name: "Go through them" }).click();
    await expect(tube.locator(".tube-where")).toHaveText(new RegExp(`^Step 1 of ${steps}`));
    await pieces.first().focus();
    await page.keyboard.press("End");
    await expect(pieces.last()).toBeFocused();
    await expect(tube.getByRole("button", { name: "Next" })).toBeDisabled();
    await expect(tube.getByRole("list", { name: "The chosen step" }).getByRole("listitem")).toHaveCount(1);
    await expect(page.getByRole("region", { name: "Changed", exact: true })).toBeVisible();
    await expect(page.locator(".task-tile-panel")).toHaveCount(0);
    // Internal names stay out of the first view.
    await expect(page.locator(".task-tiles")).not.toContainText(/provenance|composition|harness|envelope|es_/i);
    await page.screenshot({ path: info.outputPath(`tiles-${name.replace(" ", "-")}.png`), fullPage: true });
    for (const tile of ["Time", "Changes", "Checks", "Usage", "Agent", "Setup"] as const) {
      const panel = await openTile(page, tile);
      await expect(page.locator(".task-tile-panel")).toHaveCount(1);
      await page.waitForTimeout(350);
      await page.screenshot({ path: info.outputPath(`${tile.toLowerCase()}-${name.replace(" ", "-")}.png`), fullPage: true });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tile} at ${width}`).toBe(true);
      await expect(panel).not.toBeEmpty();
      // Its folds open without pushing the page sideways either.
      for (const fold of await panel.locator("details.task-fold > summary").all()) await fold.click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${tile} unfolded at ${width}`).toBeLessThanOrEqual(0);
    }
  }
  // Pressing the open tile closes it.
  await page.getByRole("group", { name: "Mission details" }).getByRole("button", { name: /^Setup/ }).press("Enter");
  await expect(page.locator(".task-tile-panel")).toHaveCount(0);

  const menu = page.locator(".task-more");
  await menu.locator("summary").click();
  await expect(menu.getByRole("button", { name: "Hand off to another agent" })).toBeDisabled();
  await menu.getByRole("button", { name: "Save a checkpoint" }).click();
  await expect(menu.getByRole("button", { name: "Save a checkpoint" })).toBeHidden();
  await expect(await openTile(page, "Setup")).toContainText("Saved by you");
  await page.getByRole("button", { name: "Back to chat" }).click();
  await expect(page).toHaveURL(new RegExp(`#/shell/${id}$`));
  await api.dispose();
});

test("a waiting mission can be handed over only when the plane says that this wait takes it", async ({ context }) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "Fix the quota badge", repoPath: repo } })).json()).taskId as string;
  expect((await api.post(`/api/tasks/${id}/wait`, { data: { kind: "time", notBefore: "2099-01-01T00:00:00.000Z", reason: "later" } })).ok()).toBe(true);
  const page = await h.openApp(context);
  const button = page.locator(".task-more").getByRole("button", { name: "Hand off to another agent" });
  const open = async () => { await page.goto(`${h.origin}/#/overview`); await page.goto(`${h.origin}/#/missions/${id}`); await page.locator(".task-more summary").click(); };
  await open();
  await expect(button).toBeDisabled();
  const detail = await (await api.get(`/api/tasks/${id}`)).json() as object;
  await page.route(`**/api/tasks/${id}`, route => route.fulfill({ json: { ...detail, handoffFromWait: true } }));
  await open();
  await expect(button).toBeEnabled();
  await api.dispose();
});
