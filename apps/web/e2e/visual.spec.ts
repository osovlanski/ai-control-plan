/**
 * Visual reference captures for the Orbital operator console. Boots the same
 * deterministic in-process API as Demo A, seeds one mission per K1–K3 state,
 * and screenshots the console at desktop, laptop and mobile widths.
 *
 * Run: `pnpm --filter @agent-plane/web visual`
 * Output: apps/web/test-results/visual-*-visual/*.png (git-ignored)
 */
import { test, expect } from "@playwright/test";
import type { AssistantId } from "@agent-plane/core";
import { FakeAdapter } from "@agent-plane/adapters";
import { agentsTitle, boot, A, B, composerProbe, openMissions, showDiagnostics, type Harness } from "./harness.js";

const SLOW = "fake-slow" as AssistantId;
let h: Harness;

test.beforeAll(async () => {
  h = await boot(4178, "visual", {
    [A]: { provider: "fake", options: { demoProbe: "ok" } },
    [B]: { provider: "fake", options: { demoProbe: "unsupported" } },
    [SLOW]: { provider: "fake" },
  }, undefined, (config) => {
    // Approvals pause the session for a human instead of auto-answering.
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  }, new Map([[SLOW, new FakeAdapter(SLOW, {
    ok: true,
    delayMs: 600_000,
    events: [{ type: "message", summary: "Reconciling ledger partitions", phase: "editing", payload: { text: "…" } }],
  })]]));

});
test.afterAll(async () => h.close());

test("reference screenshots: active workspace, quota wait, laptop, mobile", async ({ context }, testInfo) => {
  const api = await h.privileged();
  const { built, clock } = h;
  const later = (ms: number) => new Date(clock.current.getTime() + ms).toISOString();
  const shot = async (name: string, page: Awaited<ReturnType<Harness["openApp"]>>, fullPage = false) => {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(250);
    await page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage });
  };

  // Seed — every state comes from the real kernel, never a frontend fixture.
  const running = built.tasks.create({ goal: "Refactor the billing reconciliation service" }).taskId;
  built.tasks.transition(running, "ROUTING");
  await built.orchestrator.startTask(running, SLOW);
  const running2 = built.tasks.create({ goal: "Generate release notes for 2.4" }).taskId;
  built.tasks.transition(running2, "ROUTING");
  await built.orchestrator.startTask(running2, SLOW);

  const timeWait = (await (await api.post("/api/tasks", {
    data: { goal: "Publish the nightly digest", wait: { kind: "time", notBefore: later(3_600_000) } },
  })).json()).taskId as string;

  // Every failover candidate is blocked, so K2 must checkpoint and park.
  built.cooldowns.penalize(B, "limit", "backup blocked", later(3_600_000));
  built.cooldowns.penalize(SLOW, "limit", "backup blocked", later(3_600_000));
  const quota = built.tasks.create({ goal: "Continue the warehouse migration [FAKE:LIMIT]" }).taskId;
  built.tasks.transition(quota, "ROUTING");
  await built.orchestrator.startTask(quota, A);

  // Session-level approval: the run pauses AWAITING_APPROVAL while the task stays RUNNING.
  const approval = built.tasks.create({ goal: "Review the deployment plan [FAKE:APPROVAL]" }).taskId;
  built.tasks.transition(approval, "ROUTING");
  await built.orchestrator.startTask(approval, A);
  // Task-level human wait: a failed verification lands in WAITING_INPUT for an operator call.
  const verify = built.tasks.create({ goal: "Harden the webhook signature check" }).taskId;
  built.tasks.transition(verify, "ROUTING");
  built.tasks.transition(verify, "WAITING_INPUT", "verification_failed");

  const done = built.tasks.create({ goal: "Index the design documents" }).taskId;
  built.tasks.transition(done, "ROUTING");
  await built.orchestrator.startTask(done, A);
  // ROUTING → FAILED is the kernel's own legal path (routing failure).
  const failed = built.tasks.create({ goal: "Rotate the access logs" }).taskId;
  built.tasks.transition(failed, "ROUTING");
  built.tasks.transition(failed, "FAILED");
  const cancelled = (await (await api.post("/api/tasks", {
    data: { goal: "Draft the quarterly summary", wait: { kind: "time", notBefore: later(7_200_000) } },
  })).json()).taskId as string;
  await h.waitForState(cancelled, "WAITING_RESOURCE");
  await api.post(`/api/tasks/${cancelled}/cancel`);

  await h.waitForState(running, "RUNNING");
  await h.waitForState(timeWait, "WAITING_RESOURCE");
  await h.waitForState(quota, "WAITING_RESOURCE");
  await h.waitForState(done, "COMPLETED");
  await h.waitForState(verify, "WAITING_INPUT");
  await h.waitForState(failed, "FAILED");
  await h.waitForState(cancelled, "CANCELLED");
  clock.advance(20 * 60_000);
  await built.quotaProbes.refresh();

  const consoleErrors: string[] = [];
  context.on("page", page => {
    page.on("console", (m) => m.type() === "error" && !composerProbe(m) && consoleErrors.push(m.text()));
    page.on("pageerror", (e) => consoleErrors.push(e.message));
  });
  const page = await h.openApp(context);
  // 0. The default (Orbit): the scene, one current mission, one next action, no composer.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.getByRole("region", { name: "Current mission" })).toBeVisible();
  await shot("0-calm-default", page);
  await shot("0-calm-default-full", page, true);
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("0-calm-mobile", page);
  await shot("0-calm-mobile-full", page, true);
  await showDiagnostics(page);
  const inspector = page.getByRole("region", { name: "Selected task inspector" });
  // In place, like a link: no reload, so the details stay open and the board keeps its selection.
  const go = async (hash: string) => { await page.evaluate(h => { window.location.hash = h; }, hash); };
  const select = async (id: string) => {
    await page.getByRole("button", { name: new RegExp(id) }).first().click();
    await expect(inspector.getByRole("code")).toContainText(id);
  };
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.locator(".orbital-body.state-RUNNING").first()).toBeVisible();

  // 1. Desktop, active workspace: a running mission selected, execution tab.
  await select(running);
  await inspector.getByRole("button", { name: "Execution", exact: true }).click();
  await expect(page.locator(".orbital-body.selected.moving")).toHaveCount(1);
  await shot("1-desktop-active", page);
  await shot("1-desktop-active-full", page, true);
  // The selected mission's conversation lives on Missions now, not under the Overview.
  await go(`#/shell/${running}`);
  await expect(page.locator(".shell-conversation-head")).toContainText("Refactor the billing reconciliation service");
  await shot("review-active-mission", page, true);
  await go("#/overview");
  await expect(page.locator("#overview-missions")).toBeVisible();
  await select(running);
  // A failed selected-task read says so instead of repeating old evidence.
  await context.route(`**/api/tasks/${running}`, route => route.fulfill({ status: 503, json: { error: "Detail unavailable" } }));
  await expect(inspector.getByRole("alert")).toBeVisible({ timeout: 10000 });
  await shot("review-detail-unavailable", page, true);
  await context.unroute(`**/api/tasks/${running}`);
  await expect(inspector.getByRole("alert")).toHaveCount(0, { timeout: 10000 });
  // The scene leads the page, and the card beside it stays clear of the globe.
  const mainBox = await page.locator(".os-main").boundingBox();
  const sceneBox = await page.locator(".orbit-scene").boundingBox();
  const globeBox = await page.locator(".orbit-globe").boundingBox();
  const cardBox = await page.locator(".orbit-card").boundingBox();
  expect(sceneBox!.width / mainBox!.width).toBeGreaterThan(.55);
  expect(globeBox!.x + globeBox!.width).toBeLessThan(cardBox!.x);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await shot("1b-wide-active", page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });

  // 2. Desktop, WAITING_RESOURCE quota case with blocker evidence.
  await select(quota);
  await inspector.getByRole("button", { name: "Schedule", exact: true }).click();
  await expect(inspector.getByRole("group", { name: "Why it waits" })).toBeVisible();
  await shot("2-desktop-quota-wait", page);
  await shot("2-desktop-quota-wait-full", page, true);

  // 3. Needs-you state: approval pending, distinct from resource waiting.
  await select(verify);
  await expect(inspector.getByText("Verification decision")).toBeVisible();
  await shot("3-desktop-needs-you", page);

  await select(approval);
  await expect(inspector.locator(".badge")).toHaveText("Approval required");
  await expect(page.locator(".orbital-body.state-AWAITING_APPROVAL")).not.toHaveClass(/moving/);
  await shot("3b-desktop-approval", page);
  await go(`#/shell/${approval}`);
  await expect(page.getByRole("group", { name: "Mission approval" })).toBeVisible();
  await shot("review-approval-required", page, true);
  await go("#/overview");
  await expect(page.locator("#overview-missions")).toBeVisible();

  // 4. Laptop and 5. mobile — asserted free of horizontal overflow.
  await select(quota);
  await page.setViewportSize({ width: 1100, height: 800 });
  await shot("4-laptop", page);
  await shot("4-laptop-full", page, true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 900, height: 1000 });
  await shot("4b-tablet-full", page, true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("5-mobile", page);
  await shot("5-mobile-full", page, true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // 6. Reduced motion: the field must still read correctly without animation.
  await page.setViewportSize({ width: 1440, height: 1000 });
  expect(await page.evaluate(() => document.getAnimations().some(a => a.effect?.getTiming().iterations === Infinity))).toBe(true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => page.evaluate(() => document.getAnimations().filter(a => a.playState === "running" && a.effect?.getTiming().iterations === Infinity).length)).toBe(0);
  await select(running);
  await shot("6-desktop-reduced-motion", page);
  // Check rendered labels, not just the geometry helper: mission names
  // must clear each other in the static accessible frame.
  const overlaps = await page.locator(".body-label:not(.no-room)").evaluateAll(labels => {
    const boxes = labels.filter(el => getComputedStyle(el).opacity !== "0" && getComputedStyle(el).display !== "none")
      .map(el => ({ text: el.textContent, box: el.getBoundingClientRect() }));
    return boxes.flatMap((a, i) => boxes.slice(i + 1).filter(b => a.box.left < b.box.right && b.box.left < a.box.right && a.box.top < b.box.bottom && b.box.top < a.box.bottom).map(b => [a.text, b.text]));
  });
  expect(overlaps).toEqual([]);

  // 7. Inline intake on Missions, the one composer, with what needs you above it.
  await openMissions(page);
  await expect(page.getByRole("region", { name: "Needs you" })).toBeVisible();
  await page.getByRole("textbox", { name: "What should Agentic OS do?" }).fill("Audit the retry policy for idempotency");
  await page.getByRole("button", { name: "Preview routing" }).click();
  const routePreview = page.getByRole("region", { name: "Routing recommendation" });
  await expect(routePreview.getByRole("heading", { name: "No agent can take this yet" })).toBeVisible();
  await expect(routePreview.getByRole("button", { name: /^Run / })).toHaveCount(0);
  // A preview is read-only. There is no stored mission to fetch until Run.
  expect(built.tasks.list().some(t => t.goal === "Audit the retry policy for idempotency")).toBe(false);
  await shot("7-inline-preview", page);

  // 8. Full controls & diagnostics and 9. the agent catalog keep the same shell.
  await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Overview", exact: true }).click();
  await select(quota);
  await page.getByRole("button", { name: "Open all", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/missions/${quota}$`));
  await expect(page.locator(".task-tiles")).toBeVisible();
  await shot("8-task-detail", page);
  await page.getByRole("link", { name: "Agents" }).click();
  await expect(agentsTitle(page)).not.toHaveText("Reading agents…");
  await shot("9-agents", page);
  // Settings is on the rail; Memory, Routing, Traces and Tools open by address.
  for (const name of ["Settings", "Memory", "Routing", "Traces", "Tools"]) {
    await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Settings", exact: true }).click();
    if (name !== "Settings") await page.evaluate(path => { window.location.hash = `#/${path}`; }, name.toLowerCase());
    await expect(page.getByRole("heading", { name: name === "Tools" ? "Tools. Cockpit is not connected." : name === "Memory" ? "Memory. The link to Cockpit is off." : name, exact: true, level: 1 })).toBeVisible();
    await shot(`review-${name.toLowerCase()}`, page);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });
  }

  expect(consoleErrors.filter(e => !e.includes("503"))).toEqual([]);

  await api.dispose();
});
