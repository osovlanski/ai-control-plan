/**
 * ux-02: the Agents app is one scannable row per runtime. Lifecycle, the test report and models open
 * on request, every action stays on the row, and nothing the plane served is dropped from the page.
 */
import { expect, test, type Locator } from "@playwright/test";
import type { AssistantId } from "@agent-plane/core";
import { A, B, boot, type Harness } from "./harness.js";

const C = "fake-c" as AssistantId;
let h: Harness;
test.beforeEach(async () => { h = await boot(4252, "agents-compact", { [A]: { provider: "fake" }, [B]: { provider: "fake" }, [C]: { provider: "fake" } }); });
test.afterEach(async () => { await h.close(); });

const toggle = (card: Locator, id: string) => card.getByRole("button", { name: new RegExp(`^${id} `) });

test("rows start collapsed with standing, reasons and actions visible, details on demand", async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/agents`);
  const a = page.getByRole("region", { name: `Assistant ${A}` });
  const c = page.getByRole("region", { name: `Assistant ${C}` });
  await expect(page.getByText("3 agents · 3 ready")).toBeVisible();

  // Collapsed: standing chip, one-line digest and all three actions; the full lifecycle is not rendered.
  await expect(toggle(a, A)).toHaveAttribute("aria-expanded", "false");
  await expect(a.locator(".agent-chip", { hasText: /^Ready$/ })).toBeVisible();
  await expect(a.getByText("not probed yet · not tested")).toBeVisible();
  for (const name of ["Test", "Disable routing", "Sync"]) await expect(a.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(a.getByText("config enabled · no operator override")).toBeHidden();
  expect((await a.boundingBox())!.height).toBeLessThan(110);

  // Disabling from the collapsed row changes the chip and puts the served reason on the row.
  await c.getByRole("button", { name: "Disable routing", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: `${C} is disabled for future routing` })).toBeVisible();
  await expect(c.locator(".agent-chip", { hasText: /^Disabled$/ })).toBeVisible();
  await expect(c.getByText(/^disabled by operator · not probed yet · not tested$/)).toBeVisible();
  await expect(page.getByText("3 agents · 2 ready · 1 disabled")).toBeVisible();
  await expect(toggle(c, C)).toHaveAttribute("aria-expanded", "false");

  // Test opens its own row so the result is never hidden behind a collapsed card.
  await a.getByRole("button", { name: "Test", exact: true }).click();
  await expect(a.getByRole("region", { name: `Test result for ${A}` })).toContainText("Test pass");
  await expect(toggle(a, A)).toHaveAttribute("aria-expanded", "true");
  await expect(a.getByText("config enabled · no operator override")).toBeVisible();
  await page.screenshot({ path: info.outputPath("agents-compact-1440.png"), fullPage: true });

  // Expand/collapse all, and the keyboard path: Enter opens, Space closes.
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await expect(page.getByRole("list", { name: "Why not ready" })).toHaveText("disabled by operator");
  await page.getByRole("button", { name: "Collapse all", exact: true }).click();
  await expect(toggle(a, A)).toHaveAttribute("aria-expanded", "false");
  await toggle(a, A).focus();
  await page.keyboard.press("Enter");
  await expect(toggle(a, A)).toHaveAttribute("aria-expanded", "true");
  await expect(toggle(a, A)).toBeFocused();
  await page.keyboard.press("Space");
  await expect(toggle(a, A)).toHaveAttribute("aria-expanded", "false");
});

test("phone width keeps every action reachable without horizontal scroll", async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${h.origin}/#/agents`);
  const a = page.getByRole("region", { name: `Assistant ${A}` });
  await expect(a.getByRole("button", { name: "Disable routing", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("agents-compact-390.png"), fullPage: true });
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await a.getByRole("button", { name: "Test", exact: true }).click();
  await expect(a.getByRole("region", { name: `Test result for ${A}` })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: info.outputPath("agents-compact-390-open.png"), fullPage: true });
});

test("each row separates connection, quota and fit, and an active cooldown shows on the quota label", async ({ context }, info) => {
  // Test-layer fixture: the plane reports an active cooldown for fake-b only. Routed before the app
  // opens: a read already in flight is shared by every view, so a late route could miss it.
  await context.route("**/api/cooldowns", (route) => route.fulfill({ json: [
    { assistantId: B, reason: "rate limit (fixture)", until: new Date(Date.now() + 3_600_000).toISOString() },
  ] }));
  const page = await h.openApp(context);
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${h.origin}/#/agents`);
    for (const id of [A, B, C]) {
      const signals = page.getByRole("region", { name: `Assistant ${id}` }).getByRole("group", { name: `Standing of ${id}` });
      await expect(signals.locator('[data-signal="connection"]')).toHaveText("auth: ok");
      await expect(signals.locator('[data-signal="fit"]')).toHaveText("fit: decided per mission");
      // Ready never stands alone: every row carries a quota label beside it. A cooling agent does not say Ready.
      await expect(signals.locator('[data-signal="standing"]')).toHaveText(id === B ? "Cooling down" : "Ready");
      await expect(signals.locator('[data-signal="quota"]')).toHaveCount(1);
    }
    const quota = (id: string) => page.getByRole("region", { name: `Assistant ${id}` }).locator('[data-signal="quota"]');
    await expect(page.getByText("3 agents · 2 ready · 1 cooling down")).toBeVisible();
    await expect(quota(B)).toHaveText("quota: cooling down");
    await expect(quota(B)).toHaveAttribute("data-tone", "warn");
    // The fake runtime reports limits but the probe has not recorded an attempt: unknown with the reason, never green.
    await expect(quota(A)).toHaveText("quota unknown: no reading yet");
    await expect(quota(A)).toHaveAttribute("data-tone", "muted");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath(`agents-signals-${width}.png`), fullPage: true });
  }
});

test("quota unknown says why: no probe, probe off, probe failed, never green", async ({ context }, info) => {
  // Serve C as a runtime that reports no limits and A and B as ones that do, so the probe state decides the reason.
  let probes: { assistantId: string; attemptedAt: string; outcome: string; ageMs: number; detail?: string }[] = [];
  let probesEnabled = false;
  // The route handler has no session cookie, so it reads the plane with the harness's own credential.
  const api = await h.privileged();
  await context.route("**/api/assistants", async (route) => {
    const response = await api.get("/api/assistants");
    const list = await response.json() as Array<{ id: string; manifest?: { core: Record<string, unknown> } }>;
    for (const a of list) if (a.manifest) { a.manifest.core.reportsLimits = a.id !== C; a.manifest.core.limits = []; }
    await route.fulfill({ json: list });
  });
  await context.route("**/api/scheduler/status", async (route) => {
    const response = await api.get("/api/scheduler/status");
    const status = await response.json() as Record<string, unknown>;
    await route.fulfill({ json: { ...status, probesEnabled, probes } });
  });
  const page = await h.openApp(context);
  const quota = (id: string) => page.getByRole("region", { name: `Assistant ${id}` }).locator('[data-signal="quota"]');
  const shoot = (name: string) => page.screenshot({ path: info.outputPath(name), fullPage: true });

  // (a) C reports no limits at all; (b) A and B have a probe in the catalogue but scheduler.quotaProbe is off.
  await page.goto(`${h.origin}/#/agents`);
  await expect(quota(C)).toHaveText("quota unknown: no probe");
  await expect(quota(A)).toHaveText("quota unknown: probe off");
  await expect(quota(B)).toHaveText("quota unknown: probe off");
  for (const id of [A, B, C]) await expect(quota(id)).toHaveAttribute("data-tone", "muted");
  await shoot("quota-reasons-probe-off.png");

  // (c) on, B has no attempt yet and A's last attempt failed.
  probesEnabled = true;
  probes = [{ assistantId: A, attemptedAt: "2026-09-06T11:53:00.000Z", outcome: "unauthorized", ageMs: 7 * 60_000, detail: "token rejected" }];
  await page.reload();
  await expect(quota(A)).toHaveText("quota unknown: probe unauthorized");
  await expect(quota(A)).toHaveAttribute("title", /7 min ago/);
  await expect(quota(B)).toHaveText("quota unknown: no reading yet");
  await expect(quota(C)).toHaveText("quota unknown: no probe");
  for (const id of [A, B, C]) await expect(quota(id)).toHaveAttribute("data-tone", "muted");
  await shoot("quota-reasons-probe-on.png");
});
