/**
 * The Agents page is one glass vessel for each agent and one panel for the chosen one. A level is a reading the
 * plane serves; an agent without one never looks empty or full. Every action and every fact stays within a press.
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { AssistantId } from "@agent-plane/core";
import { A, agentsTitle, agentVessel, B, boot, type Harness } from "./harness.js";

const C = "fake-c" as AssistantId;
let h: Harness;
test.beforeEach(async () => { h = await boot(4252, "agents-compact", { [A]: { provider: "fake" }, [B]: { provider: "fake" }, [C]: { provider: "fake" } }); });
test.afterEach(async () => { await h.close(); });

const panel = (page: Page, id: string) => page.getByRole("region", { name: `Assistant ${id}` });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
/** The browser runs on the harness clock, so every fixture time does too. */
const inHours = (hours: number) => new Date(h.clock.current.getTime() + hours * 3_600_000).toISOString();
interface Reading { scope: { bucket: string }; usedPercent: number; resetsAt?: string; observedAt: string }
const reading = (bucket: string, usedPercent: number, resets: number, read = -0.05): Reading => ({ scope: { bucket }, usedPercent, resetsAt: inHours(resets), observedAt: inHours(read) });
/** The plane's own answer with scripted readings: the fake runtime has none of its own. */
async function serve(context: BrowserContext, readings: Record<string, Reading[]>, reportsLimits: (id: string) => boolean = () => true) {
  const api = await h.privileged();
  await context.route("**/api/assistants", async (route) => {
    const list = await (await api.get("/api/assistants")).json() as Array<{ id: string; quotaObservations: Reading[]; manifest?: { core: Record<string, unknown> } }>;
    for (const a of list) {
      a.quotaObservations = readings[a.id] ?? [];
      if (a.manifest) a.manifest.core.reportsLimits = reportsLimits(a.id);
    }
    await route.fulfill({ json: list });
  });
}

test("a vessel shows what its tightest limit has left, and the panel shows every limit", async ({ context }, info) => {
  await serve(context, { [A]: [reading("five_hour", 38, 3), reading("seven_day", 61, 74)], [B]: [reading("codex.primary", 82, 2)] }, (id) => id !== C);
  const page = await h.openApp(context);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${h.origin}/#/agents`);
    await expect(agentsTitle(page)).toHaveText("Fake (tests), fake-a has the most room.");
    await expect(page.getByText("One agent has no reading of what is left.")).toBeVisible();
    await expect(agentVessel(page, A)).toContainText("39% left");
    await expect(agentVessel(page, A).locator(".vessel-mark")).toHaveCount(1);
    await expect(agentVessel(page, B)).toContainText("18% left");
    await expect(agentVessel(page, B).locator('[data-tone="warn"]')).toBeVisible();
    // Nobody knows about C: frosted glass, no liquid, and the reason in the panel.
    await expect(agentVessel(page, C)).toContainText("No reading");
    await expect(agentVessel(page, C).locator(".vessel-fill")).toHaveCount(0);
    await expect(agentVessel(page, C).locator(".vessel.is-unread")).toBeVisible();

    // The liquid stands at the level the plane read: the pictures and the numbers share one geometry.
    const glass = (await agentVessel(page, A).locator(".vessel").boundingBox())!;
    const liquid = (await agentVessel(page, A).locator(".vessel-fill").boundingBox())!;
    expect((liquid.y - glass.y) / glass.height).toBeCloseTo((570.4 - 4.897 * 39) / 640, 1);

    // The page opens on the agent with the most room.
    await expect(agentVessel(page, A)).toHaveAttribute("aria-pressed", "true");
    const left = panel(page, A).getByRole("group", { name: "What is left" });
    await expect(left).toContainText(/5 hours.*62% left.*Fills up again .*read 3 min ago/);
    await expect(left).toContainText(/Week.*39% left/);
    await agentVessel(page, C).click();
    await expect(panel(page, C)).toContainText("It does not report its limits. You find out only when a mission stops on one.");
    await expect(panel(page, A)).toHaveCount(0);
    expect(await fits(page)).toBe(true);
    await agentVessel(page, A).click();
    await page.screenshot({ path: info.outputPath(`agents-vessels-${width}.png`), fullPage: true });
    await page.reload();
  }
});

test("an agent nobody signed in to is one line, and one with nothing left is not called ready", async ({ context }, info) => {
  const api = await h.privileged();
  await context.route("**/api/assistants", async (route) => {
    const list = await (await api.get("/api/assistants")).json() as Array<{ id: string; quotaObservations: Reading[]; lifecycle: { auth: object; readiness: object } }>;
    for (const a of list) {
      if (a.id === A) a.quotaObservations = [reading("five_hour", 100, 2)];
      if (a.id === C) { a.lifecycle.auth = { state: "missing" }; a.lifecycle.readiness = { scope: "request-independent", ready: false, reasons: ["auth missing"] }; }
    }
    await route.fulfill({ json: list });
  });
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/agents`);
  await expect(agentsTitle(page)).toHaveText("Fake (tests), fake-b is ready.");
  await expect(page.getByText(/fake-a has nothing left, and fills up again at \d/)).toBeVisible();
  const glasses = page.getByRole("group", { name: "Agents", exact: true }).getByRole("button");
  await expect(glasses).toHaveCount(2);
  // It is still one press away, with the reason.
  await page.getByRole("button", { name: "Fake (tests), fake-c" }).click();
  await expect(panel(page, C).getByRole("list", { name: "Why not ready" })).toHaveText("auth missing");
  await expect(glasses).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("agents-signed-out.png"), fullPage: true });
  await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("region", { name: "Agents", exact: true });
  await expect(settings.getByRole("listitem")).toHaveCount(2);
});

test("a window that filled up again has no number, and an old reading says its age", async ({ context }) => {
  await serve(context, { [A]: [reading("five_hour", 90, -1, -3), reading("seven_day", 44, 74, -3)], [B]: [reading("five_hour", 90, -1, -3)] });
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/agents`);
  await expect(agentVessel(page, A)).toContainText(/56% left.*read 3 h ago/);
  await expect(agentVessel(page, B)).toContainText("No reading");
  // Old readings do not decide who has the most room.
  await expect(agentsTitle(page)).toHaveText("Three agents are ready.");
  await agentVessel(page, A).click();
  await expect(panel(page, A)).toContainText(/5 hours.*No reading.*Filled up again .*Not read since\./);
});

test("the checks and actions are on the panel, and the facts behind them open on request", async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/agents`);
  await expect(agentsTitle(page)).toHaveText("Three agents are ready.");
  await agentVessel(page, A).click();
  const a = panel(page, A);
  await expect(a.getByText("Ready for missions.")).toBeVisible();
  await expect(a.getByRole("list", { name: "Checks" }).getByRole("listitem")).toHaveText(["Not checked yet", "Signed in", "Not tested", "Routing on"]);
  for (const name of ["Test", "Turn routing off", "Sync"]) await expect(a.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(a.getByText("config enabled · no operator override")).toBeHidden();

  // The result of a test is on the panel at once; its table is with the other facts.
  await a.getByRole("button", { name: "Test", exact: true }).click();
  await expect(a.getByText(/^Test passed\. \d+ of \d+ checks passed, and no quota was used\.$/)).toBeVisible();
  const details = a.getByRole("button", { name: "Models and details", exact: true });
  await details.focus();
  await page.keyboard.press("Enter");
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(a.getByRole("region", { name: `Test result for ${A}` })).toContainText("Test pass");
  await expect(a.getByText("config enabled · no operator override")).toBeVisible();
  await page.screenshot({ path: info.outputPath("agents-details-1440.png"), fullPage: true });
  await page.keyboard.press("Space");
  await expect(details).toHaveAttribute("aria-expanded", "false");

  // Off is a word under the vessel, and the panel says what still runs and why.
  await agentVessel(page, C).click();
  const c = panel(page, C);
  await c.getByRole("button", { name: "Turn routing off", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: `${C} is disabled for future routing` })).toBeVisible();
  await expect(agentVessel(page, C)).toContainText("Routing off");
  await expect(c).toContainText("New missions skip it. Running work is not stopped.");
  await expect(c.getByRole("list", { name: "Why not ready" })).toHaveText("disabled by operator");
  await expect(agentsTitle(page)).toHaveText("Two agents are ready.");
});

test("a resting agent says until when, and a failed read never says who is free", async ({ context }, info) => {
  let failed = false;
  // Routed before the app opens: a read already in flight is shared by every view, so a late route could miss it.
  await context.route("**/api/cooldowns", (route) => failed ? route.fulfill({ status: 503, json: { error: "fixture" } })
    : route.fulfill({ json: [{ assistantId: B, reason: "rate limit (fixture)", until: inHours(1) }] }));
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${h.origin}/#/agents`);
  await expect(agentsTitle(page)).toHaveText("Two agents are ready.");
  await expect(agentVessel(page, B)).toContainText(/Resting until \d/);
  await agentVessel(page, B).click();
  await expect(panel(page, B)).toContainText(/Missions skip it until .*: rate limit \(fixture\)/);
  await panel(page, B).getByRole("button", { name: "Models and details" }).click();
  // On a phone every button is big enough for a finger, and nothing runs off the side.
  for (const button of await page.locator(".agents-workspace").getByRole("button").all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: info.outputPath("agents-resting-390.png"), fullPage: true });

  failed = true;
  await page.reload();
  await expect(agentsTitle(page)).toHaveText("Who is free can't be read.");
  await expect(page.getByText(/Can’t be read: Cooldowns\./)).toBeVisible();
});

test("no reading says why: the check is off, failed, or has not run", async ({ context }) => {
  let probes: { assistantId: string; attemptedAt: string; outcome: string; ageMs: number; detail?: string }[] = [];
  let probesEnabled = false;
  await serve(context, {}, (id) => id !== C);
  // The route handler has no session cookie, so it reads the plane with the harness's own credential.
  const api = await h.privileged();
  await context.route("**/api/scheduler/status", async (route) => {
    const status = await (await api.get("/api/scheduler/status")).json() as Record<string, unknown>;
    await route.fulfill({ json: { ...status, probesEnabled, probes } });
  });
  const page = await h.openApp(context);
  const says = async (id: string, text: string) => {
    await agentVessel(page, id).click();
    await expect(panel(page, id).getByRole("group", { name: "What is left" })).toContainText(text);
    await expect(agentVessel(page, id).locator(".vessel-fill")).toHaveCount(0);
  };
  await page.goto(`${h.origin}/#/agents`);
  await says(C, "It does not report its limits.");
  await says(A, "The quota check is switched off.");

  probesEnabled = true;
  probes = [{ assistantId: A, attemptedAt: "2026-09-06T11:53:00.000Z", outcome: "unauthorized", ageMs: 7 * 60_000, detail: "token rejected" }];
  await page.reload();
  await says(A, "The last quota check, 7 min ago, ended unauthorized (token rejected).");
  await says(B, "The quota check is on, but it has not tried this agent yet.");
});
