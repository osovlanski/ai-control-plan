import { expect, test } from "@playwright/test";
import { createArtificialAnalysisSource } from "../../api/src/modules/artificial-analysis.js";
import { createValsSource } from "../../api/src/modules/vals-benchmarks.js";
import { A, boot, Clock, showDiagnostics, type Harness } from "./harness.js";

// The real price seed and Vals scores, with scripted Artificial Analysis rows: [name, slug, quality, speed] at max effort.
const MODELS: Array<[string, string, number, number]> = [["Opus 5.6", "opus-5-6", 65, 127], ["Opus 5.5", "opus-5-5", 60, 110], ["Sonnet 5.6", "sonnet-5-6", 59, 134]];
const data = MODELS.flatMap(([name, slug, quality, speed]) => ["max", "xhigh", "high", "medium", "low"].map((effort, i) => ({
  id: `${slug}-${effort}`, name: `Claude ${name} (${effort})`, slug: `claude-${slug}${effort === "max" ? "" : `-${effort}`}`, release_date: "2026-12-21",
  model_creator: { id: "f0aa413f-e8ae-4fcd-9c48-0e049f4f3128", name: "Anthropic" },
  evaluations: { artificial_analysis_intelligence_index: quality - i * 1.5 }, performance: null, performance_v3: { mean_output_tokens_per_second: speed - i * 2 },
})));

let h: Harness;
test.beforeEach(async () => {
  const clock = new Clock();
  clock.current = new Date("2026-12-24T07:00:00Z");
  const fixtureBody = { tier: "free", intelligence_index_version: 5.1, pagination: { page: 1, page_size: 200, total_pages: 1, has_more: false }, data };
  h = await boot(4402, "model-catalog", { [A]: { provider: "fake" } }, clock, undefined, undefined,
    [createArtificialAnalysisSource({ apiKey: "FAKE-aa-key-not-real", now: () => clock.current, fixtureBody }), createValsSource()]);
  await h.built.modelCatalog.refresh();
});
test.afterEach(async () => { await h.close(); });

test("one line per model, with effort scores, sources and earlier models on demand", async ({ context }, info) => {
  const page = await h.openApp(context);
  await showDiagnostics(page);
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByRole("tab", { name: "Models", exact: true }).click();
  const catalog = page.locator(".model-catalog");
  const models = catalog.getByRole("table", { name: "Models", exact: true });
  const opus = models.getByRole("row", { name: /Claude Opus 5\.6/ }).first();
  for (const text of ["$4 / $20", "59–65", "67–69%", "119–127"]) await expect(opus).toContainText(text);
  await expect(models).not.toContainText("Claude Opus 5.5");
  await expect(catalog).not.toContainText("external-benchmark");
  // The licence asks for this credit, so it is never behind a fold.
  await expect(catalog.getByRole("link", { name: "Vals AI, Terminal-Bench 4.1" })).toBeVisible();
  await expect(catalog.getByRole("link", { name: "CC BY 4.0" })).toBeVisible();

  await catalog.getByRole("button", { name: "Claude Opus 5.6" }).click();
  const efforts = catalog.getByRole("table", { name: "Claude Opus 5.6 scores by effort" });
  await expect(efforts.getByRole("row", { name: /^high/ })).toContainText("67%");
  await expect(efforts.getByRole("row", { name: /^low/ })).toContainText("no score");
  await catalog.getByText("Source records", { exact: true }).click();
  await expect(catalog).toContainText("raw 67.17 percent-of-tasks");
  await catalog.getByText(/^\d+ earlier models$/).click();
  await expect(catalog.getByRole("table", { name: "Earlier models" })).toContainText("Claude Opus 5.5");

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect(opus).toContainText("$4 / $20");
    await page.screenshot({ path: info.outputPath(`catalog-${width}.png`), fullPage: true });
  }
});
