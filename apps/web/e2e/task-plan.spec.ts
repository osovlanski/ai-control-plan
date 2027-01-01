import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { AA_NORMALIZATION_VERSION } from "@agent-plane/core";
import type { CatalogSource } from "../../api/src/modules/model-catalog.js";
import { A, B, boot, Clock, openMissions, type Harness } from "./harness.js";

// Model split (API 2.47): read the plan, approve it, then start the first part. Fake agent, invented score, no quota.
const GOAL = "Implement the quota helper, add regression tests, review the diff";
const dayBefore = (clock: Clock) => new Date(clock.current.getTime() - 86_400_000).toISOString();
const scores = (clock: Clock, modelId: string, normalized: number): CatalogSource => {
  const provenance = { source: "external:artificial-analysis" as const, tier: "external-benchmark" as const, observedAt: dayBefore(clock),
    benchmark: { release: "intelligence-index-4.3", category: "general" }, normalizationVersion: AA_NORMALIZATION_VERSION, attribution: "test" };
  return { name: `test-benchmark-${modelId}`, collect: async () => ({ observations: [{ modelId, provider: "fake", provenance,
    benchmarks: [{ dimension: "general", normalized, raw: { metric: "artificial_analysis_intelligence_index", value: normalized * 100, unit: "index-0-100" }, sourceModelId: modelId,
      normalizationVersion: AA_NORMALIZATION_VERSION, provenance, freshness: "fresh" }] }] }) };
};
let h: Harness;
/** Opens the reasons behind the plan's lines. */
const why = (page: Page) => page.getByText("Why these agents").click();
let applyEffort: () => void;
let withoutEvidence: () => void;
let errors: string[];
test.beforeEach(async ({ context }) => {
  const clock = new Clock();
  h = await boot(4399, "task-plan", { [A]: { provider: "fake" } }, clock, config => {
    config.models.selection.baseConfigAttestedAt = dayBefore(clock);
    applyEffort = () => { config.models.selection.applyEffort = true; config.execution.harnessModes.single = true; };
    withoutEvidence = () => { config.composer.enabled = true; delete config.models.selection.baseConfigAttestedAt; };
  }, undefined, [scores(clock, "fake-1", 0.8)]);
  await h.built.modelCatalog.refresh();
  errors = [];
  context.on("page", page => {
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", m => { if (m.type() === "error" && !/status of (404|409)|ERR_CONNECTION_RESET/.test(m.text())) errors.push(m.text()); });
  });
});
test.afterEach(async () => { await h.close(); expect(errors).toEqual([]); });

test("a previewed request shows its plan; approving creates the parts, and only a confirmed start runs them", async ({ context }, info) => {
  const page = await h.openApp(context);
  await openMissions(page);
  await page.getByRole("textbox", { name: "What should Agentic OS do?" }).fill(GOAL);
  await page.getByRole("button", { name: "Preview routing" }).click();
  const plan = page.getByRole("region", { name: "Suggested split" });
  await expect(plan.getByRole("listitem")).toHaveCount(3);
  await expect(plan.getByRole("listitem").nth(1)).toContainText("add regression tests");
  await expect(plan.getByRole("listitem").nth(1)).toContainText("fake-a, fake-1");
  await expect(plan.getByRole("listitem").nth(2)).toContainText("Independent review");
  await expect(plan.getByRole("listitem").nth(2)).toContainText("no repository");
  // Reading the plan creates nothing; approving it creates the mission and its parts.
  expect(h.built.tasks.list()).toHaveLength(0);
  // The whole plan and its button are on screen as they arrive, with no scrolling (Playwright's default 1280x720).
  await expect(plan.getByRole("listitem").nth(2)).toBeInViewport({ ratio: 1 });
  await expect(plan.getByRole("button", { name: "Create these 2 parts" })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath("plan.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("plan-phone.png") });
  await page.setViewportSize({ width: 1280, height: 720 });

  await plan.getByRole("button", { name: "Create these 2 parts" }).click();
  const parts = page.getByRole("region", { name: "Mission parts" });
  await expect(parts.getByRole("listitem")).toHaveCount(2);
  await expect(parts.getByRole("listitem").first()).toContainText("Not started");
  await expect(parts.locator(".bead")).toHaveCount(2);
  const runs = () => (h.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
  expect(h.built.tasks.list()).toHaveLength(3);
  expect(runs()).toBe(0);

  await parts.getByRole("button", { name: "Start the first part" }).click();
  await expect(parts).toContainText("fake-a, fake-1, costs nothing. The other parts follow by themselves.");
  expect(runs()).toBe(0);
  await page.screenshot({ path: info.outputPath("parts.png"), fullPage: true });
  // The plane starts it, and the answer is lost on the way back, as seen on 2026-12-25. One press is still enough.
  let lost = 0;
  await page.route("**/api/tasks/*/start", async (route) => {
    if (lost > 0) return route.fallback();
    lost += 1;
    await route.fetch();
    await route.abort("connectionreset");
  });
  await parts.getByRole("button", { name: "Confirm start" }).click();
  await expect(parts.getByRole("button", { name: "Start the first part" })).toHaveCount(0);
  await expect(parts.getByRole("alert")).toHaveCount(0);
  expect(lost).toBe(1);
  await expect.poll(runs).toBeGreaterThan(0);
  // The list follows the chain by itself, without a reload.
  await expect.poll(() => h.built.tasks.list().filter(t => t.state === "COMPLETED").length, { timeout: 30_000 }).toBe(2);
  await expect(parts.getByText("Completed", { exact: true })).toHaveCount(2, { timeout: 25_000 });
  await expect(parts.getByRole("heading")).toContainText("2 of 2 done");
  await parts.getByRole("link").first().click();
  await expect(page.locator(".task-detail-id")).not.toHaveText("");
  await expect(page.getByRole("region", { name: "Mission parts" })).toHaveCount(0);
});

test("a part's effort is a suggestion until the plane applies it", async ({ context }, info) => {
  const page = await h.openApp(context);
  const { taskId } = h.built.tasks.create({ goal: GOAL });
  const parts = page.getByRole("region", { name: "Suggested split" }).getByRole("listitem");
  await page.goto(`${new URL(page.url()).origin}/#/missions/${taskId}`);
  // A level nobody hands over is no promise: the line leaves it out, and the reasons behind it say so.
  await expect(parts.first()).toContainText("fake-a, fake-1");
  await expect(parts.first()).not.toContainText("effort");
  await why(page);
  await expect(page.getByText("suggested effort high (not applied)")).toBeVisible();
  applyEffort();
  await page.reload();
  await expect(parts.first()).toContainText("fake-a, fake-1, high effort");
  await expect(parts.nth(1)).toContainText("fake-a, fake-1, medium effort");
  await page.screenshot({ path: info.outputPath("effort.png") });
});

test("a part that no score separates names the default model it would run on", async ({ context }, info) => {
  withoutEvidence();
  applyEffort();
  const page = await h.openApp(context);
  const { taskId } = h.built.tasks.create({ goal: GOAL });
  await page.goto(`${new URL(page.url()).origin}/#/missions/${taskId}`);
  const parts = page.getByRole("region", { name: "Suggested split" }).getByRole("listitem");
  await expect(parts.nth(1)).toContainText("fake-a, fake-1");
  await why(page);
  await expect(page.getByText("on fake-a (default, nothing to compare)")).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("default-model.png") });
});

test("a plan that moved creates nothing and shows the new one; a request with one job shows no plan", async ({ context }, info) => {
  const id = h.built.tasks.create({ goal: GOAL }).taskId;
  const served = await (await (await h.privileged()).get(`/api/tasks/${id}/plan`)).json() as object;
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(`**/api/tasks/${id}/plan`, async route => {
    await route.fulfill({ json: { ...served, planDigest: `sha256:${"0".repeat(64)}` } });
  }, { times: 1 });
  await page.goto(`${h.origin}/#/missions/${id}`);
  const plan = page.getByRole("region", { name: "Suggested split" });
  await plan.getByRole("button", { name: "Create these 2 parts" }).click();
  await expect(plan.getByRole("alert")).toContainText("nothing was created");
  expect(h.built.tasks.list()).toHaveLength(1);
  await page.screenshot({ path: info.outputPath("phone.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await plan.getByRole("button", { name: "Create these 2 parts" }).click();
  await expect(page.getByRole("region", { name: "Mission parts" }).getByRole("listitem")).toHaveCount(2);

  const plain = h.built.tasks.create({ goal: "Fix the login bug" }).taskId;
  const read = page.waitForResponse(r => r.url().endsWith(`/api/tasks/${plain}/plan`));
  await page.goto(`${h.origin}/#/missions/${plain}`);
  await read;
  await expect(page.locator(".task-detail-id")).toHaveText(plain);
  await expect(page.locator(".task-plan")).toHaveCount(0);
});

test("the plan names an independent reviewer from another vendor, and creates no review", async ({ context }, info) => {
  await h.close();
  const repo = mkdtempSync(join(tmpdir(), "task-plan-repo-"));
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const clock = new Clock();
    h = await boot(4399, "task-plan-review", {
      [A]: { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } },
      [B]: { provider: "fake", options: { harness: "codex", reviewIsolation: true, models: [{ id: "fake-2" }] } },
    }, clock, c => { c.execution.harnessModes.single = true; c.repoAllowlist = [repo]; c.models.selection.baseConfigAttestedAt = dayBefore(clock); }, undefined, [scores(clock, "fake-1", 0.8), scores(clock, "fake-2", 0.2)]);
    await h.built.modelCatalog.refresh();
    const id = h.built.tasks.create({ goal: GOAL, repoPath: repo }).taskId;
    const page = await h.openApp(context);
    await page.goto(`${h.origin}/#/missions/${id}`);
    const plan = page.getByRole("region", { name: "Suggested split" });
    await expect(plan.getByRole("heading")).toHaveText("This can be split into 2 parts and an independent review");
    await expect(plan.getByRole("listitem").nth(2)).toContainText("fake-b, from another vendor");
    for (const [name, width] of [["review-plan", 1440], ["review-plan-phone", 390]] as const) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
    }
    // Declined here; the next test keeps it.
    await plan.getByRole("checkbox", { name: /Review and fix until it passes/ }).uncheck();
    await plan.getByRole("button", { name: "Create these 2 parts" }).click();
    const parts = page.getByRole("region", { name: "Mission parts" });
    await expect(parts.getByRole("listitem")).toHaveCount(2);
    await expect(parts).toContainText("does not start by itself");
    expect(h.built.tasks.list()).toHaveLength(3);
    expect((h.db.prepare("SELECT COUNT(*) AS n FROM task_reviews").get() as { n: number }).n).toBe(0);
    await page.screenshot({ path: info.outputPath("review-parts.png"), fullPage: true });
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("one approval attaches the review loop, and a mission with one job is offered the same", async ({ context }, info) => {
  await h.close();
  const repo = mkdtempSync(join(tmpdir(), "task-plan-team-"));
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    h = await boot(4399, "task-plan-team", {
      [A]: { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } },
      [B]: { provider: "fake", options: { harness: "codex", reviewIsolation: true } },
    }, new Clock(), c => { c.execution.harnessModes.single = true; c.repoAllowlist = [repo]; });
    const loops = () => h.db.prepare("SELECT task_id FROM review_loops ORDER BY rowid").pluck().all() as string[];
    const runs = () => (h.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
    const page = await h.openApp(context);
    const shots = async (name: string) => {
      for (const [suffix, width] of [["", 1440], ["-phone", 390]] as const) {
        await page.setViewportSize({ width, height: 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`${name}${suffix}.png`) });
      }
    };
    const split = h.built.tasks.create({ goal: GOAL, repoPath: repo }).taskId;
    await page.goto(`${h.origin}/#/missions/${split}`);
    const plan = page.getByRole("region", { name: "Suggested split" });
    await expect(plan.getByRole("checkbox")).toBeChecked();
    await expect(plan.getByRole("listitem").nth(2)).toContainText("starts by itself when the work is done");
    await shots("team-split");
    await plan.getByRole("button", { name: "Create these 2 parts" }).click();
    const parts = page.getByRole("region", { name: "Mission parts" });
    await expect(parts).toContainText("up to 3 reviews");
    await shots("team-parts");
    expect(loops()).toHaveLength(1);
    expect(h.built.tasks.get(loops()[0]!)!.goal).toBe("add regression tests");

    const single = h.built.tasks.create({ goal: "Add a migration for the sessions table", repoPath: repo }).taskId;
    await page.goto(`${h.origin}/#/missions/${single}`);
    const team = page.getByRole("region", { name: "Suggested team" });
    await expect(team).toContainText("it touches an area where checks alone miss problems");
    await shots("team-single");
    await team.getByRole("button", { name: "Add the review" }).click();
    expect(loops()).toHaveLength(1);
    await team.getByRole("button", { name: "Confirm" }).click();
    await expect(team.getByRole("heading")).toHaveText("A second agent will review this");
    await shots("team-single-added");
    expect(loops()).toEqual([loops()[0], single]);
    expect(runs()).toBe(0);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
