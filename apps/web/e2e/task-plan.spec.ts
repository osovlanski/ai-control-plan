import { expect, test } from "@playwright/test";
import { AA_NORMALIZATION_VERSION } from "@agent-plane/core";
import type { CatalogSource } from "../../api/src/modules/model-catalog.js";
import { A, boot, Clock, openMissions, type Harness } from "./harness.js";

// Model split (API 2.47): read the plan, approve it, then start the first part. Fake agent, invented score, no quota.
const GOAL = "Implement the quota helper, add regression tests, review the diff";
let h: Harness;
let errors: string[];
test.beforeEach(async ({ context }) => {
  const clock = new Clock();
  const observedAt = new Date(clock.current.getTime() - 86_400_000).toISOString();
  const provenance = { source: "external:artificial-analysis" as const, tier: "external-benchmark" as const, observedAt,
    benchmark: { release: "intelligence-index-4.3", category: "general" }, normalizationVersion: AA_NORMALIZATION_VERSION, attribution: "test" };
  const evidence: CatalogSource = { name: "test-benchmark", collect: async () => ({ observations: [{ modelId: "fake-1", provider: "fake", provenance,
    benchmarks: [{ dimension: "general", normalized: 0.8, raw: { metric: "artificial_analysis_intelligence_index", value: 80, unit: "index-0-100" }, sourceModelId: "fake-1",
      normalizationVersion: AA_NORMALIZATION_VERSION, provenance, freshness: "fresh" }] }] }) };
  h = await boot(4399, "task-plan", { [A]: { provider: "fake" } }, clock, config => { config.models.selection.baseConfigAttestedAt = observedAt; }, undefined, [evidence]);
  await h.built.modelCatalog.refresh();
  errors = [];
  context.on("page", page => {
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", m => { if (m.type() === "error" && !/status of (404|409)/.test(m.text())) errors.push(m.text()); });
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
  await expect(plan.getByRole("listitem").nth(1)).toContainText("fake-1 on fake-a");
  await expect(plan.getByRole("listitem").nth(2)).toContainText("read only");
  expect(h.built.tasks.list()).toHaveLength(1);
  await page.screenshot({ path: info.outputPath("plan.png"), fullPage: true });

  await plan.getByRole("button", { name: "Create these 3 parts" }).click();
  const parts = page.getByRole("region", { name: "Mission parts" });
  await expect(parts.getByRole("listitem")).toHaveCount(3);
  await expect(parts.getByRole("listitem").first()).toContainText("CREATED");
  const runs = () => (h.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
  expect(h.built.tasks.list()).toHaveLength(4);
  expect(runs()).toBe(0);

  await parts.getByRole("button", { name: "Start the first part" }).click();
  await expect(parts).toContainText("fake-a, model fake-1, billing:");
  expect(runs()).toBe(0);
  await page.screenshot({ path: info.outputPath("parts.png"), fullPage: true });
  await parts.getByRole("button", { name: "Confirm start" }).click();
  await expect(parts.getByRole("button", { name: "Start the first part" })).toHaveCount(0);
  await expect.poll(runs).toBeGreaterThan(0);
  // The list follows the chain by itself, without a reload.
  await expect.poll(() => h.built.tasks.list().filter(t => t.state === "COMPLETED").length, { timeout: 30_000 }).toBe(3);
  await expect(parts.getByText("COMPLETED", { exact: true })).toHaveCount(3, { timeout: 25_000 });
  await parts.getByRole("link").first().click();
  await expect(page.locator(".task-detail-id")).not.toHaveText("");
  await expect(page.getByRole("region", { name: "Mission parts" })).toHaveCount(0);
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
  await plan.getByRole("button", { name: "Create these 3 parts" }).click();
  await expect(plan.getByRole("alert")).toContainText("nothing was created");
  expect(h.built.tasks.list()).toHaveLength(1);
  await page.screenshot({ path: info.outputPath("phone.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await plan.getByRole("button", { name: "Create these 3 parts" }).click();
  await expect(page.getByRole("region", { name: "Mission parts" }).getByRole("listitem")).toHaveCount(3);

  const plain = h.built.tasks.create({ goal: "Fix the login bug" }).taskId;
  const read = page.waitForResponse(r => r.url().endsWith(`/api/tasks/${plain}/plan`));
  await page.goto(`${h.origin}/#/missions/${plain}`);
  await read;
  await expect(page.locator(".task-detail-id")).toHaveText(plain);
  await expect(page.locator(".task-plan")).toHaveCount(0);
});
