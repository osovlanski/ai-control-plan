/**
 * Calm Overview (ux-01): the default Overview shows one current mission and one next action; the execution
 * field, scheduler counts, routing inspector and the full register sit behind a Diagnostics disclosure that
 * stays one click (or one key press) away. Driven against the real in-process API.
 */
import { expect, test, type Page } from "@playwright/test";
import { FakeAdapter } from "@agent-plane/adapters";
import { boot, A, B, type Harness } from "./harness.js";

let h: Harness;
let ids: { running: string; approval: string; waiting: string };

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

test.afterEach(async () => { await h.close(); });

async function seeded() {
  h = await boot(4262, "calm-overview", { [A]: { provider: "fake" }, [B]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  }, new Map([[A, new FakeAdapter(A, { ok: true, delayMs: 600_000, events: [{ type: "message", summary: "Reconciling partitions", payload: { text: "…" } }] })]]));
  const api = await h.privileged();
  const create = async (data: object) => (await (await api.post("/api/tasks", { data })).json()).taskId as string;
  const running = await create({ goal: "Refactor the billing reconciliation" });
  await api.post(`/api/tasks/${running}/start`, { data: { assistantId: A } });
  const approval = await create({ goal: "Push the release branch [FAKE:APPROVAL]" });
  await api.post(`/api/tasks/${approval}/start`, { data: { assistantId: B } });
  await expect.poll(async () => (await (await api.get(`/api/tasks/${approval}/sessions`)).json())[0]?.sessionState).toBe("AWAITING_APPROVAL");
  const waiting = await create({ goal: "Publish the nightly digest", wait: { kind: "time", notBefore: new Date(h.clock.current.getTime() + 3_600_000).toISOString() } });
  ids = { running, approval, waiting };
  await api.dispose();
}

test("the default Overview is calm: one current mission, one next action, diagnostics closed", async ({ context }, info) => {
  await seeded();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const current = page.getByRole("region", { name: "Current mission" });
  // The mission that needs a person comes first, and says what to do about it.
  await expect(current.getByRole("heading", { name: "Push the release branch [FAKE:APPROVAL]" })).toBeVisible();
  await expect(current.getByText("Approval required")).toBeVisible();
  await expect(current.getByText("Needs you", { exact: true })).toBeVisible();
  await expect(current.getByRole("button", { name: "Review and decide" })).toBeVisible();
  await expect(current.getByLabel("Mission counts")).toContainText("1 need you");
  await expect(current.getByLabel("Mission counts")).toContainText("1 running");
  // The composer stays the way to start work.
  await expect(page.getByRole("textbox", { name: "What should Agentic OS do?" })).toBeAttached();
  // Diagnostics are closed: no field, inspector, register or legend until asked for.
  const bar = page.getByRole("region", { name: "Diagnostics" });
  await expect(bar.getByRole("button", { name: "Show diagnostics" })).toHaveAttribute("aria-expanded", "false");
  for (const name of ["Task orbital map", "Selected task inspector", "System overview", "Task register"]) {
    await expect(page.getByRole("region", { name })).toHaveCount(0);
  }
  await expect(page.locator(".orbital-map, .map-legend")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("calm-desktop.png") });
  await page.screenshot({ path: info.outputPath("calm-desktop-full.png"), fullPage: true });
});

test("the top bar badge says what needs you and what runs, and opens that mission", async ({ context }) => {
  await seeded();
  const page = await h.openApp(context);
  const badge = page.locator(".os-topbar").getByRole("status");
  // The waiting mission is queued, so it is neither; the badge reads the plane's task stage.
  await expect(badge).toHaveText("1 needs you · 1 running");
  await expect(badge).toHaveClass(/tone-human/);
  // The scheduler is not the headline any more: its state is the tooltip.
  await expect(badge).toHaveAttribute("title", /^Scheduler (armed|idle) · \d+ due · \d+ open$/);
  await expect(badge).not.toContainText("Scheduler");
  await badge.getByRole("link", { name: "1 needs you · 1 running" }).click();
  await expect(page).toHaveURL(new RegExp(`#/shell/${ids.approval}$`));
  await expect(page.getByRole("group", { name: "Mission approval" })).toBeVisible();
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(badge).toBeInViewport();
  expect(await overflow(page)).toBe(false);
});

test("the top bar badge keeps the scheduler warning when its status cannot be read", async ({ context }) => {
  await seeded();
  await context.route(/\/api\/scheduler\/status$/, route => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"outage"}' }));
  const page = await h.openApp(context);
  const badge = page.locator(".os-topbar").getByRole("status");
  await expect(badge).toContainText("1 needs you · 1 running");
  await expect(badge).toContainText("Scheduler status unavailable");
});

test("the next action opens the mission; other missions that need you are one click away", async ({ context }) => {
  await seeded();
  const api = await h.privileged();
  const verify = (await (await api.post("/api/tasks", { data: { goal: "Harden the webhook signature check" } })).json()).taskId as string;
  h.built.tasks.transition(verify, "ROUTING");
  h.built.tasks.transition(verify, "WAITING_INPUT", "verification_failed");
  await h.waitForState(verify, "WAITING_INPUT");
  const page = await h.openApp(context);
  const current = page.getByRole("region", { name: "Current mission" });
  await expect(current.getByLabel("Mission counts")).toContainText("2 need you");
  // More than one: the badge opens the grouped Overview rather than picking one for you.
  await expect(page.locator(".os-topbar").getByRole("link", { name: "2 need you · 1 running" })).toHaveAttribute("href", "#/overview");
  const first = await current.getByRole("heading").first().textContent();
  await current.getByRole("button", { name: "1 more mission needs you" }).click();
  await expect(current.getByRole("heading").first()).not.toHaveText(first!);
  await expect(current.getByRole("button", { name: "Review and decide" })).toBeVisible();
  // Picking a mission from the short list changes the current mission and nothing else.
  const list = page.getByRole("region", { name: "Missions" });
  await list.getByRole("button", { name: /Refactor the billing reconciliation/ }).click();
  await expect(current.getByRole("heading", { name: "Refactor the billing reconciliation" })).toBeVisible();
  await expect(current.getByRole("button", { name: "Watch this mission" })).toBeVisible();
  await current.getByRole("button", { name: "Watch this mission" }).click();
  await expect(page).toHaveURL(new RegExp(`#/missions/${ids.running}$`));
  await api.dispose();
});

test("diagnostics open on demand by mouse or keyboard, remember the choice, and close again", async ({ context }, info) => {
  await seeded();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const bar = page.getByRole("region", { name: "Diagnostics" });
  const toggle = bar.getByRole("button", { name: "Show diagnostics" });
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(bar.getByRole("button", { name: "Hide diagnostics" })).toHaveAttribute("aria-expanded", "true");
  await expect(bar.getByRole("button", { name: "Hide diagnostics" })).toBeFocused();
  await expect(page.getByRole("region", { name: "System overview" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Selected task inspector" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Task register" })).toBeVisible();
  await expect(page.locator("#overview-diagnostics")).toBeVisible();
  // Diagnostics replace the calm summary: the inspector already carries the selected mission.
  await expect(page.getByRole("region", { name: "Current mission" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("diagnostics-open-full.png"), fullPage: true });
  // The preference is per-browser and survives a reload.
  await page.reload();
  await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
  await page.getByRole("region", { name: "Diagnostics" }).getByRole("button", { name: "Hide diagnostics" }).click();
  await expect(page.getByRole("region", { name: "Task orbital map" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Current mission" })).toBeVisible();
});

test("the Overview orders what needs you, then what is running, then the rest, with diagnostics below", async ({ context }, info) => {
  await seeded();
  const api = await h.privileged();
  // Ready missions created last would otherwise sit wherever the task read puts them.
  for (const goal of ["Draft the onboarding checklist", "Audit stale feature flags"]) await api.post("/api/tasks", { data: { goal } });
  await api.dispose();
  const page = await h.openApp(context);
  for (const [name, width, height] of [["phone", 375, 812], ["desktop", 1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    const list = page.getByRole("region", { name: "Missions" });
    await expect(list.getByRole("heading", { name: /Needs you/ })).toHaveText("Needs you 1");
    await expect(list.getByRole("heading", { name: /Running/ })).toHaveText("Running 1");
    await expect(list.getByRole("heading", { name: /Other/ })).toHaveText("Other 3");
    const goals = await list.locator("li strong").allTextContents();
    expect(goals.slice(0, 2), name).toEqual(["Push the release branch [FAKE:APPROVAL]", "Refactor the billing reconciliation"]);
    expect(goals.slice(2).sort(), name).toEqual(["Audit stale feature flags", "Draft the onboarding checklist", "Publish the nightly digest"]);
    for (const [group, goal] of [["Needs you", goals[0]], ["Running", goals[1]], ["Other", goals[2]]] as const) {
      await expect(list.getByRole("region", { name: new RegExp(`^${group}`) }).getByRole("button", { name: new RegExp(goal!.replace(/[[\]]/g, "\\$&")) })).toBeVisible();
    }
    // Diagnostics come after the decisions and the running work, one click away.
    const bar = page.getByRole("region", { name: "Diagnostics" });
    const listBox = (await list.boundingBox())!;
    const barBox = (await bar.boundingBox())!;
    expect(barBox.y, name).toBeGreaterThanOrEqual(listBox.y + listBox.height);
    await page.screenshot({ path: info.outputPath(`order-${name}.png`), fullPage: true });
  }
  await page.getByRole("region", { name: "Diagnostics" }).getByRole("button", { name: "Show diagnostics" }).click();
  await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
  // While open, Hide sits back in the page header, so nothing adds height above the diagnostics.
  const head = (await page.locator(".board-head").boundingBox())!;
  const hide = (await page.getByRole("button", { name: "Hide diagnostics" }).boundingBox())!;
  expect(hide.y + hide.height).toBeLessThanOrEqual(head.y + head.height);
});

test("an empty workspace offers one action that puts the cursor in the composer", async ({ context }) => {
  h = await boot(4262, "calm-overview-empty", { [A]: { provider: "fake" } });
  const page = await h.openApp(context);
  const current = page.getByRole("region", { name: "Current mission" });
  await expect(current.getByRole("heading", { name: "Your first mission starts here." })).toBeVisible();
  await page.getByRole("button", { name: "New mission", exact: true }).click();
  await current.getByRole("button", { name: "Describe a goal" }).click();
  await expect(page.getByRole("textbox", { name: "What should Agentic OS do?" })).toBeFocused();
});

test("calm and diagnostics layouts do not overflow at laptop, tablet and phone widths", async ({ context }, info) => {
  await seeded();
  const page = await h.openApp(context);
  for (const [name, width, height] of [["laptop", 1100, 800], ["tablet", 900, 1000], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("region", { name: "Current mission" })).toBeVisible();
    expect(await overflow(page), `${name} calm`).toBe(false);
    await expect(page.getByRole("button", { name: "Review and decide" })).toBeInViewport({ ratio: 0.9 });
    await page.screenshot({ path: info.outputPath(`calm-${name}.png`) });
  }
  await page.getByRole("button", { name: "Show diagnostics" }).click();
  for (const [name, width, height] of [["laptop", 1100, 800], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
    expect(await overflow(page), `${name} diagnostics`).toBe(false);
  }
});

test("a very long goal is clamped to two lines and keeps the badge, next step and action in the first phone viewport", async ({ context }, info) => {
  h = await boot(4262, "calm-overview-long", { [A]: { provider: "fake" } });
  const api = await h.privileged();
  const goal = "Reconcile the quarterly billing exports against the ledger, flag every mismatched invoice, and write up the findings for finance. ".repeat(4).slice(0, 520).trim();
  expect(goal.length).toBeGreaterThan(500);
  await api.post("/api/tasks", { data: { goal } });
  await api.dispose();
  const page = await h.openApp(context);
  const current = page.getByRole("region", { name: "Current mission" });
  for (const [name, width, height] of [["phone", 375, 812], ["desktop", 1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    const title = current.getByRole("heading").first();
    // Wait for the real card: the region also renders while the workspace is still loading.
    await expect(title).toHaveAttribute("title", goal);
    await page.screenshot({ path: info.outputPath(`calm-long-${name}.png`) });
    // At most two lines, with the full goal still readable as the tooltip.
    const lines = await title.evaluate(el => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
    expect(lines, `${name} title lines`).toBeLessThanOrEqual(2);
    await expect(current.locator(".badge")).toBeInViewport();
    await expect(current.locator(".calm-reason")).toBeInViewport();
    await expect(current.locator(".calm-actions .btn-primary")).toBeInViewport({ ratio: 1 });
    expect(await overflow(page), `${name} overflow`).toBe(false);
  }
});
