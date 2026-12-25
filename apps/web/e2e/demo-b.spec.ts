/**
 * Demo B — deterministic, repeatable end-to-end walkthrough of K13 model
 * intelligence in truthful SHADOW mode, driven through the Orbital operator UI
 * against a real in-process API + the deterministic FakeAdapter.
 *
 * No network: the benchmark and price priors come from scripted in-process
 * `CatalogSource`s — the same K8 seam Artificial Analysis plugs into. No real
 * provider, no wall-clock waits, no automatic model selection (the activation
 * gate stays closed and `models.selection.enabled` is never set).
 *
 * The flow the screenshots make legible, without reading a log:
 *
 *   user goal
 *     → routing / composition
 *     → candidate assistants/models around the Orbital
 *     → hard filter removes one candidate
 *     → K13 SHADOW recommends another
 *     → actual execution remains unchanged
 *
 * Three scenarios:
 *   1. deterministic recommendation — identity, one AA prior, own telemetry,
 *      n/k/weight, coding/speed/cost evidence, a recommended model, and a
 *      provider request that PROVES execution was untouched.
 *   2. a hard filter beats the benchmark — the excellent-scoring candidate is
 *      quota/enablement-filtered and cannot be recommended; a lower-scoring
 *      eligible candidate wins.
 *   3. a missing prior is honest — a runtime selector whose benchmark identity
 *      cannot be proven carries `priorMissing:coding`, never a fuzzy match, and
 *      execution still works.
 *
 * Run: `pnpm demo:b` (from repo root) or
 *      `pnpm --filter @agent-plane/web exec playwright test e2e/demo-b.spec.ts --project=demo-b`
 */
import { test, expect, type Page, type TestInfo } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import {
  AA_NORMALIZATION_VERSION,
  DIMENSION_K,
  HARNESS_MAJOR,
  type AssistantId,
  type RoutingExplanation,
  type RoutingProfile,
} from "@agent-plane/core";
import type { CatalogObservation, CatalogSource } from "../../api/src/modules/model-catalog.js";
import { boot, Clock, type Harness, showDiagnostics } from "./harness.js";

const A = "fake-a" as AssistantId; // advertises premium-max + swift-mini
const B = "fake-b" as AssistantId; // advertises swift-mini only
const C = "fake-c" as AssistantId; // advertises `nightly` — a moving alias, no AA row

const PREMIUM = "premium-max";
const SWIFT = "swift-mini";
const ALIAS = "nightly";

let h: Harness;

/** K8-shaped external benchmark rows for the catalog seam. */
function benchmarkSource(
  rows: Array<{ provider: string; modelId: string; coding?: number; speed?: number }>,
): CatalogSource {
  return {
    name: "demo-b-benchmark",
    collect: async () => {
      const observedAt = h.clock.current.toISOString();
      const observations: CatalogObservation[] = rows.map((row) => {
        const provenance = {
          source: "external:artificial-analysis" as const,
          tier: "external-benchmark" as const,
          observedAt,
          benchmark: { release: "intelligence-index-4.3", category: "coding", publishedAt: "2026-06-01" },
          normalizationVersion: AA_NORMALIZATION_VERSION,
          attribution: "scripted Demo B prior — no network",
        };
        return {
          modelId: row.modelId,
          provider: row.provider,
          provenance,
          benchmarks: [
            ...(row.coding !== undefined
              ? [{
                  dimension: "coding" as const,
                  normalized: row.coding,
                  raw: { metric: "artificial_analysis_coding_index", value: row.coding * 100, unit: "index-0-100" },
                  sourceModelId: row.modelId,
                  normalizationVersion: AA_NORMALIZATION_VERSION,
                  provenance,
                  freshness: "fresh" as const,
                }]
              : []),
            ...(row.speed !== undefined
              ? [{
                  dimension: "speed" as const,
                  normalized: row.speed,
                  raw: { metric: "median_output_tokens_per_second", value: row.speed * 200, unit: "tokens/second" },
                  sourceModelId: row.modelId,
                  normalizationVersion: AA_NORMALIZATION_VERSION,
                  provenance: { ...provenance, benchmark: { ...provenance.benchmark, category: "speed" } },
                  freshness: "fresh" as const,
                }]
              : []),
          ],
        };
      });
      return { observations };
    },
  };
}

/** One provider-official price row per model — the K7 cost-prior source. */
function priceSource(rows: Array<{ provider: string; modelId: string; inputPerMtok: number; outputPerMtok: number }>): CatalogSource {
  return {
    name: "demo-b-prices",
    collect: async () => ({
      observations: rows.map((row): CatalogObservation => {
        const provenance = {
          source: "provider-api" as const,
          tier: "provider-official" as const,
          observedAt: h.clock.current.toISOString(),
          normalizationVersion: "1.0",
          attribution: "scripted Demo B price — no network",
        };
        return {
          modelId: row.modelId,
          provider: row.provider,
          provenance,
          pricing: [{
            inputPerMtok: row.inputPerMtok,
            outputPerMtok: row.outputPerMtok,
            currency: "USD" as const,
            pricingVersion: "demo-b-prices-1",
            appliesTo: { servingProvider: "fake", accountKind: "api" },
            provenance,
          }],
        };
      }),
    }),
  };
}

/**
 * Insert a finished coding run that carries every canonical factor (success,
 * test-pass, verification-pass) so it joins the `fake:premium-max` coding
 * cohort. Cohorts are evidence from PAST work, so they hang off their own task.
 */
function recordCodingRun(taskId: string, assistantId: string, resolved: string): void {
  const db = h.db;
  const id = `run_${Math.random().toString(36).slice(2, 10)}`;
  const startedAt = new Date(h.clock.current.getTime() - 10_000).toISOString();
  db.prepare(
    `INSERT INTO runs (id, task_id, assistant_id, state, started_at, ended_at, usage, model_requested, model_resolved, model_resolved_source, harness_major)
     VALUES (?, ?, ?, 'ENDED_OK', ?, ?, ?, NULL, ?, 'run.started', ?)`,
  ).run(id, taskId, assistantId, startedAt, h.clock.current.toISOString(),
    JSON.stringify({ inputTokens: 4000, outputTokens: 400 }), resolved, HARNESS_MAJOR);
  db.prepare(
    `INSERT INTO execution_results (session_id, terminal_state, outcome, result, at) VALUES (?, 'COMPLETED', 'completed', ?, ?)`,
  ).run(id, JSON.stringify({ outcome: "completed" }), h.clock.current.toISOString());
  let seq = 0;
  const event = (type: string, payload: unknown) =>
    db.prepare("INSERT INTO events (run_id, seq, ts, type, payload) VALUES (?, ?, ?, ?, ?)")
      .run(id, (seq += 1), h.clock.current.toISOString(), type, JSON.stringify(payload));
  event("test.result", { passed: 1, failed: 0 });
  event("verification.result", { passed: true });
}

test.beforeAll(async () => {
  const clock = new Clock();
  h = await boot(
    4179,
    "demo-b",
    {
      [A]: { provider: "fake", accountKind: "api", options: { models: [{ id: PREMIUM }, { id: SWIFT }] } },
      [B]: { provider: "fake", accountKind: "api", options: { models: [{ id: SWIFT }] } },
      [C]: { provider: "fake", accountKind: "api", options: { models: [{ id: ALIAS }] } },
    },
    clock,
    (config) => {
      // K13 ships SHADOW. Demo B never flips this — the point is real evidence.
      config.models.selection.enabled = false;
      // The scripted benchmark represents the fake provider's base configuration.
      config.models.selection.baseConfigAttestedAt = clock.current.toISOString();
      config.execution = { harnessModes: { single: true } };
    },
    new Map(),
    [
      benchmarkSource([
        // premium-max: excellent coding, modest speed. swift-mini: the inverse.
        { provider: "fake", modelId: PREMIUM, coding: 0.92, speed: 0.45 },
        { provider: "fake", modelId: SWIFT, coding: 0.55, speed: 0.9 },
        // No row for `nightly` — the alias must not fuzzy-match onto premium-max.
      ]),
      priceSource([
        { provider: "fake", modelId: PREMIUM, inputPerMtok: 15, outputPerMtok: 75 },
        { provider: "fake", modelId: SWIFT, inputPerMtok: 1, outputPerMtok: 4 },
      ]),
    ],
  );
  await h.built.modelCatalog.refresh();

  // A real coding cohort for fake-a on premium-max, at exactly k runs, so the
  // recommendation shows own telemetry blended against the AA prior.
  const past = h.built.tasks.create({ goal: "Implement the earlier parser milestone" });
  for (let i = 0; i < DIMENSION_K.coding; i += 1) recordCodingRun(past.taskId, A, PREMIUM);
});

test.afterAll(async () => h.close());

/** Route a fresh task at intake and hand back its persisted recommendation. */
function routeFresh(
  goal: string,
  opts: { profile?: RoutingProfile; overrides?: { assistantId?: AssistantId; model?: string } } = {},
) {
  const task = h.built.tasks.create({
    goal,
    ...(opts.profile ? { profile: opts.profile } : {}),
    ...(opts.overrides ? { overrides: opts.overrides } : {}),
  });
  const { explanation } = h.built.orchestrator.routeTask(task.taskId, "intake");
  return { taskId: task.taskId, explanation: explanation as RoutingExplanation };
}

/** The two truths, as drawn: ACTUAL has a solid edge and SHADOW a dashed one. Read from computed
 *  style, never class presence (P1-3, §9-E). */
async function truthEdges(page: Page) {
  return page.evaluate(() => {
    const edge = (selector: string) => {
      const el = document.querySelector(`.mission-decision ${selector}`);
      return el && getComputedStyle(el).borderTopStyle;
    };
    return { actual: edge(".truth-actual"), shadow: edge(".truth-shadow") };
  });
}

/** Orbit shows missions only: a recommended model is never drawn there as something that runs. */
async function assertSceneShowsMissionsOnly(page: Page) {
  const scene = page.getByRole("region", { name: "Task orbital map" });
  await expect(scene).not.toContainText(/SHADOW|ACTUAL|EXCLUDED/);
  for (const model of [PREMIUM, SWIFT, ALIAS]) await expect(scene).not.toContainText(model);
}

async function selectAndOpenDecision(page: Page, taskId: string) {
  const inspector = page.getByRole("region", { name: "Selected task inspector" });
  await page.getByRole("textbox", { name: "Search tasks" }).fill(taskId);
  await page.getByRole("button", { name: new RegExp(taskId) }).first().click();
  await expect(inspector.getByRole("code")).toContainText(taskId);
  // The decision must be readable on the default Execution tab, before debug evidence.
  await assertDecisionViewport(page);
  await inspector.getByRole("button", { name: "Decision", exact: true }).click();
  await inspector.locator(".decision-evidence > summary").click();
  return inspector;
}

/** What ran, what the router would choose and why fit one screen together, once you go to them. */
async function assertDecisionViewport(page: Page) {
  const summary = page.getByRole("region", { name: "Decision summary", exact: true });
  await expect(summary).toBeVisible();
  await summary.evaluate(el => el.scrollIntoView({ block: "center" }));
  for (const selector of [".truth-actual", ".truth-shadow", ".decision-why"]) {
    const element = summary.locator(selector);
    await expect(element).toBeInViewport({ ratio: 1 });
    const box = await element.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height, `${selector} bottom`).toBeLessThan(page.viewportSize()!.height);
  }
}

async function decisionOverview(page: Page) {
  const disclosure = page.locator(".decision-evidence[open] > summary");
  if (await disclosure.count()) await disclosure.click();
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function recordViewport(page: Page, testInfo: TestInfo, name: string) {
  const bounds = await page.evaluate(() => {
    const result: Record<string, { x: number; y: number; width: number; height: number; bottom: number }> = {};
    for (const selector of [".truth-actual", ".truth-shadow", ".decision-why", ".overview-switch", ".orbital-map", ".os-main"]) {
      const b = document.querySelector(selector)!.getBoundingClientRect();
      result[selector] = { x: b.x, y: b.y, width: b.width, height: b.height, bottom: b.bottom };
    }
    return { viewport: { width: innerWidth, height: innerHeight }, bounds: result, scrollWidth: document.documentElement.scrollWidth };
  });
  const path = testInfo.outputPath(`${name}.json`);
  await writeFile(path, JSON.stringify(bounds, null, 2));
  await testInfo.attach(name, { path, contentType: "application/json" });
}

/**
 * The Overview's composition at whatever viewport the caller has already set: layout-level, never
 * pixel-level.
 */
async function assertReferenceComposition(page: Page) {
  await decisionOverview(page);
  if (await page.locator(".mission-decision").count()) await assertDecisionViewport(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  // 1 + 18. The Overview's view switch (Orbit | Processes) is above the fold. Since N2 the
  // composer lives on Missions only, so the Overview has none to hold above the fold.
  const views = page.getByRole("group", { name: "Overview view" });
  await expect(views.getByRole("button", { name: "Orbit", exact: true })).toBeInViewport();
  await expect(views.getByRole("button", { name: "Orbit", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("textbox", { name: "What should Agentic OS do?" })).toHaveCount(0);

  const main = await page.locator(".os-main").boundingBox();
  const scene = await page.locator(".orbit-scene").boundingBox();
  // 2 + 3. The scene leads the page: more than half of the workspace, not a small inset widget.
  expect(scene!.width).toBeGreaterThan(main!.width * 0.55);

  // 14. No horizontal overflow at this width.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

// ===========================================================================
// SCENARIO 1 — DETERMINISTIC SHADOW RECOMMENDATION
// ===========================================================================
test("Demo B/1: deterministic SHADOW recommendation, and the provider request proves execution was untouched", async ({ context }, testInfo) => {
  const consoleErrors: string[] = [];
  const page = await h.openApp(context);
  await showDiagnostics(page);
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  await page.setViewportSize({ width: 1440, height: 900 });

  // 1a. Initial Overview / Orbit state: the view switch is the header's entry.
  await expect(page.getByRole("group", { name: "Overview view" })).toBeInViewport();
  await assertReferenceComposition(page);
  await page.screenshot({ path: testInfo.outputPath("demo-b-0-overview.png") });
  await page.screenshot({ path: testInfo.outputPath("demo-b-0-overview-command-state.png") });

  const { taskId, explanation } = routeFresh("Implement the streaming JSON parser", { profile: "best-quality" });
  const rec = explanation.modelRecommendation!;

  // --- backend truth the screenshot then shows -----------------------------
  expect(rec.mode).toBe("shadow");
  expect(rec.activation.active).toBe(false);
  expect(rec.recommended).toBe(`${A}/${PREMIUM}`);

  const winner = rec.candidates.find((c) => c.label === rec.recommended)!;
  expect(winner.identity.basis).toBe("catalog-exact");
  const coding = winner.dimensions.find((d) => d.dimension === "coding")!;
  expect(coding.prior?.source).toBe("external:artificial-analysis");
  expect(coding.prior?.normalizationVersion).toBe(AA_NORMALIZATION_VERSION);
  expect(coding.prior?.value).toBeCloseTo(0.92, 6);
  expect(coding.n).toBe(DIMENSION_K.coding);
  expect(coding.weight).toBeCloseTo(0.5, 6); // w(k) = k/(k+k) = 0.5
  expect(coding.telemetry?.metric).toContain("success");
  expect(winner.dimensions.find((d) => d.dimension === "speed")?.prior?.value).toBeCloseTo(0.45, 6);
  expect(winner.dimensions.find((d) => d.dimension === "cost")?.prior?.source).toBe("k7:price-evidence");

  // `nightly` cannot be scored: its benchmark identity is unproven.
  const aliasCandidate = rec.candidates.find((c) => c.assistantId === C)!;
  expect(aliasCandidate.dimensions.find((d) => d.dimension === "coding")?.missing).toContain("priorMissing:coding");

  // --- the operator surface ---------------------------------------------------
  const inspector = await selectAndOpenDecision(page, taskId);
  await expect(inspector.getByText("Shadow model recommendation")).toBeVisible();
  await expect(inspector.locator(".decision-evidence").getByText(/Execution request:/)).toContainText("unchanged");
  await expect(inspector.getByText(/Because:/)).toBeVisible();
  await expect(inspector.getByText("external:artificial-analysis").first()).toBeVisible();
  await expect(inspector.getByText(/Identity: catalog-exact/)).toBeVisible();

  // Inspector states ACTUAL and SHADOW together, distinctly (§6, §17).
  const split = inspector.locator(".truth-split");
  await expect(split.locator(".truth-actual")).toContainText("Model: unspecified");
  await expect(split.locator(".truth-shadow")).toContainText("SHADOW");
  await expect(split.locator(".truth-shadow")).toContainText(`${A}/${PREMIUM}`);
  await expect(inspector.getByText("APPLIED", { exact: true })).toHaveCount(0);

  // 4–9 + P1-3. ACTUAL and SHADOW are separate boxes, one of each, solid against dashed.
  await expect(page.locator(".mission-decision .truth-actual")).toHaveCount(1);
  await expect(page.locator(".mission-decision .truth-shadow")).toHaveCount(1);
  await expect(split.locator(".truth-actual")).toContainText(A);
  await expect(split.locator(".truth-actual")).not.toContainText(PREMIUM);
  expect(await truthEdges(page)).toEqual({ actual: "solid", shadow: "dashed" });
  // 11. The recommendation never moves the mission: nothing runs, so nothing on Orbit moves.
  await expect(page.locator(".orbital-body.moving")).toHaveCount(0);
  await assertSceneShowsMissionsOnly(page);

  await page.evaluate(() => window.scrollTo(0, 0));
  await assertReferenceComposition(page);
  await page.screenshot({ path: testInfo.outputPath("demo-b-1-viewport-1440x900.png") });
  // Hero: the product at 1440×900 with the mission on Orbit. No test/debug chrome.
  await page.screenshot({ path: testInfo.outputPath("demo-b-hero.png") });
  await recordViewport(page, testInfo, "layout-1440x900");
  await page.screenshot({ path: testInfo.outputPath("demo-b-1-shadow-vs-actual.png"), fullPage: true });
  await page.screenshot({ path: testInfo.outputPath("demo-b-1-shadow-recommendation.png"), fullPage: true });

  // 1280×800 must also hold together with no horizontal overflow.
  await page.setViewportSize({ width: 1280, height: 800 });
  await assertReferenceComposition(page);
  await recordViewport(page, testInfo, "layout-1280x800");
  await page.screenshot({ path: testInfo.outputPath("demo-b-hero-1280x800.png") });
  await expect(page.getByRole("group", { name: "Overview view" })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.locator(".mission-decision .truth-shadow")).toHaveCount(1);
  await page.setViewportSize({ width: 1440, height: 900 });

  // 17. Reduced motion still renders coherently: view switch above the fold,
  // both truths still legible, no overflow.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await assertReferenceComposition(page);
  const animations = await page.locator(".orbit-scene").evaluate((el) =>
    el.getAnimations({ subtree: true }).filter((animation) => animation.playState === "running").length);
  expect(animations, "reduced motion stops every animation on Orbit").toBe(0);
  await page.screenshot({ path: testInfo.outputPath("demo-b-reduced-motion.png") });
  await expect(page.getByRole("group", { name: "Overview view" })).toBeInViewport();
  await expect(page.locator(".mission-decision .truth-shadow")).toContainText("SHADOW");
  await expect(page.locator(".mission-decision .truth-actual")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.emulateMedia({ reducedMotion: null });

  // Mobile keeps one column.
  await page.setViewportSize({ width: 390, height: 844 });
  // ResizeObserver places the scene's labels after the viewport changes.
  // Wait for that layout to settle rather than measuring the desktop one.
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const mobileLayout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
  await writeFile(testInfo.outputPath("mobile-layout.json"), JSON.stringify(mobileLayout, null, 2));
  await testInfo.attach("mobile-layout", { body: JSON.stringify(mobileLayout), contentType: "application/json" });
  await expect(page.locator(".mission-decision .truth-actual")).toBeVisible();
  await expect(page.locator(".mission-decision .truth-shadow")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("demo-b-mobile-p2.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });

  // --- provider request proof: the shadow winner did NOT alter execution ---
  h.built.tasks.transition(taskId, "ROUTING");
  await h.built.orchestrator.startTask(taskId, A);
  await h.waitForState(taskId, "COMPLETED");

  const request = h.db
    .prepare("SELECT model FROM execution_requests WHERE task_id = ? ORDER BY attempt DESC LIMIT 1")
    .get(taskId) as { model: string | null } | undefined;
  expect(request?.model ?? null).toBeNull(); // the task named no model; none was fabricated
  const run = h.db
    .prepare("SELECT model_requested FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1")
    .get(taskId) as { model_requested: string | null };
  expect(run.model_requested).toBeNull();

  // The persisted recommendation is durable and re-readable: it still says
  // shadow and commits nothing.
  const persisted = JSON.parse(
    (h.db
      .prepare(
        `SELECT explanation FROM routing_decisions
          WHERE task_id = ? AND json_extract(explanation, '$.modelRecommendation') IS NOT NULL
          ORDER BY id ASC LIMIT 1`,
      )
      .get(taskId) as { explanation: string }).explanation,
  ) as RoutingExplanation;
  expect(persisted.modelRecommendation!.mode).toBe("shadow");
  expect(persisted.modelRecommendation!.applied).toBeUndefined();
  expect(persisted.modelRecommendation!.execution.decidedBy).toBe("unchanged");

  expect(consoleErrors, `console errors: ${consoleErrors.join("\n")}`).toEqual([]);
});

// ===========================================================================
// SCENARIO 2 — HARD FILTER BEATS BENCHMARK
// ===========================================================================
test("Demo B/2: an excellent-scoring candidate that fails a hard filter cannot be recommended", async ({ context }, testInfo) => {
  const consoleErrors: string[] = [];
  const page = await h.openApp(context);
  await showDiagnostics(page);
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  await page.setViewportSize({ width: 1440, height: 900 });

  // fake-a (premium-max, AA coding 0.92 + own telemetry) is quota-exhausted.
  h.db.prepare(
    `INSERT INTO quota_snapshots (assistant_id, window, account, used_percent, resets_at, source, observed_at)
     VALUES (?, '5h', NULL, 100, NULL, 'provider-api', ?)`,
  ).run(A, h.clock.current.toISOString());
  try {
    const { taskId, explanation } = routeFresh("Implement the retry back-off policy", { profile: "best-quality" });
    const rec = explanation.modelRecommendation!;

    const blocked = rec.candidates.find((c) => c.label === `${A}/${PREMIUM}`)!;
    expect(blocked.eligible).toBe(false);
    expect(blocked.total).toBeUndefined();
    expect(blocked.filterFailures.join(" ")).toMatch(/quota/i);
    // The lower-scoring but eligible candidate wins.
    expect(rec.recommended).toBe(`${B}/${SWIFT}`);
    const winnerCoding = rec.candidates.find((c) => c.label === rec.recommended)!.dimensions.find((d) => d.dimension === "coding")!;
    expect(winnerCoding.prior!.value).toBeLessThan(blocked.dimensions.find((d) => d.dimension === "coding")!.prior!.value);

    const inspector = await selectAndOpenDecision(page, taskId);
    await expect(inspector.getByText("Hard-filtered alternatives:")).toBeVisible();
    await expect(inspector.locator(".decision-evidence").getByText(`${A}/${PREMIUM}`)).toBeVisible();
    await expect(inspector.getByText(/never resurrects an excluded candidate/)).toBeVisible();
    await expect(inspector.getByText(`${B}/${SWIFT}`).first()).toBeVisible();

    // 10–12 + P1-4. The exclusion and its reason are words in the evidence, and the excluded
    // candidate is never at the same time the recommendation.
    const excluded = inspector.locator(".decision-evidence li", { hasText: `${A}/${PREMIUM}` });
    await expect(excluded).toHaveCount(1);
    await expect(excluded).toContainText("Excluded");
    await expect(excluded).toContainText(/quota/i);
    const shadow = page.locator(".mission-decision .truth-shadow");
    await expect(shadow).toHaveCount(1);
    await expect(shadow).toContainText(`${B}/${SWIFT}`);
    await expect(shadow).not.toContainText(PREMIUM);
    await assertSceneShowsMissionsOnly(page);

    await page.evaluate(() => window.scrollTo(0, 0));
    await assertReferenceComposition(page);
    await page.screenshot({ path: testInfo.outputPath("demo-b-2-viewport-1440x900.png") });
    await page.screenshot({ path: testInfo.outputPath("demo-b-2-hard-filter.png"), fullPage: true });
    await page.screenshot({ path: testInfo.outputPath("demo-b-2-hard-filter-beats-benchmark.png"), fullPage: true });
    expect(consoleErrors, `console errors: ${consoleErrors.join("\n")}`).toEqual([]);
  } finally {
    h.db.prepare("DELETE FROM quota_snapshots WHERE assistant_id = ?").run(A);
  }

  expect(consoleErrors, `console errors: ${consoleErrors.join("\n")}`).toEqual([]);
});

// ===========================================================================
// SCENARIO 3 — A MISSING PRIOR IS HONEST
// ===========================================================================
test("Demo B/3: a runtime selector whose benchmark identity is unproven shows priorMissing, and execution still works", async ({ context }, testInfo) => {
  const consoleErrors: string[] = [];
  const page = await h.openApp(context);
  await showDiagnostics(page);
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  await page.setViewportSize({ width: 1440, height: 900 });

  const { taskId, explanation } = routeFresh("Investigate the nightly build flake", { profile: "best-quality" });
  const rec = explanation.modelRecommendation!;
  const alias = rec.candidates.find((c) => c.label === `${C}/${ALIAS}`)!;

  // The selector resolves to a catalog id (discovery), but NO AA row joins it —
  // and K13 does not fuzzy-match it onto premium-max.
  for (const dim of ["coding", "speed"] as const) {
    expect(alias.dimensions.find((d) => d.dimension === dim)?.missing).toContain(`priorMissing:${dim}`);
  }
  expect(alias.dimensions.every((d) => d.prior === undefined)).toBe(true);

  const inspector = await selectAndOpenDecision(page, taskId);
  await expect(inspector.getByText("Decision", { exact: true })).toBeVisible();
  // The alias candidate is listed with priorMissing, not a borrowed score.
  await expect(inspector.getByText(/priorMissing:coding/).first()).toBeVisible();

  // Eligible, but unproven: listed as such, never as an exclusion and never as the recommendation.
  const unproven = inspector.locator(".decision-evidence li", { hasText: `${C}/${ALIAS}` });
  await expect(unproven).toHaveCount(1);
  await expect(unproven).toContainText("priorMissing");
  await expect(unproven).not.toContainText("Excluded");
  await expect(page.locator(".mission-decision .truth-shadow")).not.toContainText(ALIAS);

  await page.evaluate(() => window.scrollTo(0, 0));
  await assertReferenceComposition(page);
  await page.screenshot({ path: testInfo.outputPath("demo-b-3-viewport-1440x900.png") });
  await page.screenshot({ path: testInfo.outputPath("demo-b-3-missing-prior.png"), fullPage: true });
  await page.screenshot({ path: testInfo.outputPath("demo-b-3-missing-prior-is-honest.png"), fullPage: true });

  // Execution still works under current routing semantics.
  h.built.tasks.transition(taskId, "ROUTING");
  await h.built.orchestrator.startTask(taskId, C);
  await h.waitForState(taskId, "COMPLETED");

  expect(consoleErrors, `console errors: ${consoleErrors.join("\n")}`).toEqual([]);
});

// ===========================================================================
// SCENARIO 4 — ACTUAL + SHADOW ON THE SAME MODEL (P1-1)
// ===========================================================================
test("Demo B/4: ACTUAL and SHADOW that share one model stay independently visible", async ({ context }, testInfo) => {
  const consoleErrors: string[] = [];
  const page = await h.openApp(context);
  await showDiagnostics(page);
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  await page.setViewportSize({ width: 1440, height: 900 });

  // The operator pins premium-max; K13 SHADOW would choose the same model. That
  // is one candidate identity carrying TWO independent relationships.
  const { taskId, explanation } = routeFresh("Implement the checkpoint compaction path", {
    profile: "best-quality",
    overrides: { model: PREMIUM },
  });
  const rec = explanation.modelRecommendation!;
  expect(rec.mode).toBe("shadow");
  expect(rec.recommended).toBe(`${A}/${PREMIUM}`);
  expect(rec.execution.requestedModelSelector).toBe(PREMIUM);
  expect(rec.execution.decidedBy).toBe("operator-override");

  await selectAndOpenDecision(page, taskId);

  // The Inspector still carries both truths, independently inspectable.
  const inspector = page.getByRole("region", { name: "Selected task inspector" });
  await expect(inspector.locator(".truth-split .truth-actual")).toContainText(PREMIUM);
  await expect(inspector.locator(".truth-split .truth-shadow")).toContainText(`${A}/${PREMIUM}`);
  // One model, two independent truths: neither box replaces the other, and the edges still differ.
  await expect(inspector.locator(".truth-split .truth")).toHaveCount(2);
  expect(await truthEdges(page)).toEqual({ actual: "solid", shadow: "dashed" });
  await assertSceneShowsMissionsOnly(page);

  await page.evaluate(() => window.scrollTo(0, 0));
  await assertReferenceComposition(page);
  await page.screenshot({ path: testInfo.outputPath("demo-b-4-same-model-viewport-1440x900.png") });
  await page.screenshot({ path: testInfo.outputPath("demo-b-4-same-model.png"), fullPage: true });

  expect(consoleErrors, `console errors: ${consoleErrors.join("\n")}`).toEqual([]);
});

// ===========================================================================
// SCENARIO 5 — TERMINAL LIFECYCLE TRUTH (P1-2)
// ===========================================================================
test("Demo B/5: a cancelled mission never shows 'will execute' for ACTUAL", async ({ context }, testInfo) => {
  const consoleErrors: string[] = [];

  const { taskId } = routeFresh("Draft the migration rollback checklist", { profile: "best-quality" });
  // Real terminal lifecycle from canonical task state (mirrors review.spec's
  // ROUTING → RUNNING → terminal path) — never derived from visual state.
  h.built.tasks.transition(taskId, "ROUTING");
  h.built.tasks.transition(taskId, "RUNNING");
  h.built.tasks.transition(taskId, "CANCELLED");

  const page = await h.openApp(context);

  await showDiagnostics(page);
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  await page.setViewportSize({ width: 1440, height: 900 });

  await selectAndOpenDecision(page, taskId);

  // The ACTUAL panel tells the terminal truth, with no future-execution wording.
  const inspector = page.getByRole("region", { name: "Selected task inspector" });
  const actualPanel = (await inspector.locator(".truth-split .truth-actual").innerText()).replace(/\s+/g, " ");
  expect(actualPanel, `ACTUAL panel: "${actualPanel}"`).not.toMatch(/will execute/);
  expect(actualPanel).toMatch(/cancelled/i);
  expect(actualPanel).toContain("Model: unspecified");
  await expect(page.locator(".orbital-body.moving")).toHaveCount(0);

  await page.evaluate(() => window.scrollTo(0, 0));
  await assertReferenceComposition(page);
  await page.screenshot({ path: testInfo.outputPath("demo-b-5-cancelled-viewport-1440x900.png") });
  await page.screenshot({ path: testInfo.outputPath("demo-b-cancelled.png"), fullPage: true });

  expect(consoleErrors, `console errors: ${consoleErrors.join("\n")}`).toEqual([]);
});
