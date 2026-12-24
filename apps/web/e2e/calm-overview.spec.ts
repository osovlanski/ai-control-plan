/**
 * Calm Overview (ux-01, N2): the default Overview (Summary) shows one current mission and one next action; the
 * execution field, scheduler counts, routing inspector and the full register are the Map, one click (or one key
 * press) away on the header switch Summary | Processes | Map. Writing a mission happens on Missions.
 * Driven against the real in-process API.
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

test("the default Overview is calm: one current mission, one next action, Summary selected and no composer", async ({ context }, info) => {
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
  // Writing happens on Missions: the Overview has no composer, only the way there.
  await expect(page.getByRole("textbox", { name: "What should Agentic OS do?" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Mission shell" })).toHaveCount(0);
  const views = page.getByRole("group", { name: "Overview view" });
  for (const [label, pressed] of [["Summary", "true"], ["Processes", "false"], ["Map", "false"]] as const) {
    await expect(views.getByRole("button", { name: label, exact: true })).toHaveAttribute("aria-pressed", pressed);
  }
  await expect(page.locator(".os-topbar").getByRole("group", { name: "Overview view" })).toHaveCount(0);
  // Summary: no field, inspector, register or legend until the Map is asked for.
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

test("the Map opens on demand by mouse or keyboard, remembers the choice, and Summary comes back", async ({ context }, info) => {
  await seeded();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const views = page.getByRole("group", { name: "Overview view" });
  const map = views.getByRole("button", { name: "Map", exact: true });
  await map.focus();
  await page.keyboard.press("Enter");
  await expect(map).toHaveAttribute("aria-pressed", "true");
  await expect(views.getByRole("button", { name: "Summary", exact: true })).toHaveAttribute("aria-pressed", "false");
  // The switch stays where it was, so focus stays on it.
  await expect(map).toBeFocused();
  await expect(page.getByRole("region", { name: "System overview" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Selected task inspector" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Task register" })).toBeVisible();
  await expect(page.locator("#overview-diagnostics")).toBeVisible();
  // The Map replaces the calm summary: the inspector already carries the selected mission.
  await expect(page.getByRole("region", { name: "Current mission" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("diagnostics-open-full.png"), fullPage: true });
  // The preference is per-browser and survives a reload.
  await page.reload();
  await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
  await expect(map).toHaveAttribute("aria-pressed", "true");
  await views.getByRole("button", { name: "Summary", exact: true }).click();
  await expect(page.getByRole("region", { name: "Task orbital map" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Current mission" })).toBeVisible();
  // A browser that last chose the old Shell view or open diagnostics keeps that view under its new name.
  for (const [key, value, expected] of [["agentic-os.overview-view", "shell", "Processes"], ["agentic-os.overview-diagnostics", "open", "Map"]] as const) {
    await page.evaluate(([k, v]) => { localStorage.clear(); localStorage.setItem(k!, v!); }, [key, value]);
    await page.reload();
    await expect(views.getByRole("button", { name: expected, exact: true })).toHaveAttribute("aria-pressed", "true");
  }
  await page.evaluate(() => localStorage.clear());
});

test("with nothing to do, the Overview opens on the latest answer instead of a mission nobody started", async ({ context }) => {
  h = await boot(4262, "calm-overview-result", { [A]: { provider: "fake" } }, undefined, config => { config.execution = { harnessModes: { single: true } }; },
    new Map([[A, new FakeAdapter(A, { ok: true, events: [{ type: "message", summary: "2", payload: { text: "The answer is 2." } }] })]]));
  const api = await h.privileged();
  const done = (await (await api.post("/api/tasks", { data: { goal: "1+1" } })).json()).taskId as string;
  await api.post(`/api/tasks/${done}/start`, { data: { assistantId: A } });
  await h.waitForState(done, "COMPLETED");
  await api.post("/api/tasks", { data: { goal: "Never started" } });
  await api.dispose();
  const page = await h.openApp(context);
  const current = page.getByRole("region", { name: "Current mission" });
  await expect(current.getByRole("heading", { name: "1+1" })).toBeVisible();
  await expect(current.getByText("Latest result")).toBeVisible();
  await expect(current.getByText("The answer is 2.")).toBeVisible();
  // Picking another mission still wins over the default.
  await page.getByRole("region", { name: "Missions" }).getByRole("button", { name: /Never started/ }).click();
  await expect(current.getByRole("heading", { name: "Never started" })).toBeVisible();
  await expect(current.getByText("The answer is 2.")).toHaveCount(0);
});

test("the Overview orders what needs you, then what is running, then the rest, under one header switch", async ({ context }, info) => {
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
    await expect(list.getByRole("heading", { name: /Everything else/ })).toHaveText("Everything else 3");
    const goals = await list.locator("li strong").allTextContents();
    expect(goals.slice(0, 2), name).toEqual(["Push the release branch [FAKE:APPROVAL]", "Refactor the billing reconciliation"]);
    expect(goals.slice(2).sort(), name).toEqual(["Audit stale feature flags", "Draft the onboarding checklist", "Publish the nightly digest"]);
    for (const [group, goal] of [["Needs you", goals[0]], ["Running", goals[1]], ["Everything else", goals[2]]] as const) {
      await expect(list.getByRole("region", { name: new RegExp(`^${group}`) }).getByRole("button", { name: new RegExp(goal!.replace(/[[\]]/g, "\\$&")) })).toBeVisible();
    }
    // The view switch sits in the page header, above the decisions and the running work.
    const views = page.getByRole("group", { name: "Overview view" });
    await expect(views).toBeInViewport();
    const listBox = (await list.boundingBox())!;
    const viewsBox = (await views.boundingBox())!;
    expect(viewsBox.y + viewsBox.height, name).toBeLessThanOrEqual(listBox.y);
    await page.screenshot({ path: info.outputPath(`order-${name}.png`), fullPage: true });
  }
  const views = page.getByRole("group", { name: "Overview view" });
  const before = (await views.boundingBox())!;
  await views.getByRole("button", { name: "Map", exact: true }).click();
  await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
  // On the Map the switch has not moved: it is still in the page header.
  const head = (await page.locator(".overview-head").boundingBox())!;
  const after = (await views.boundingBox())!;
  expect(after.y).toBe(before.y);
  expect(after.y + after.height).toBeLessThanOrEqual(head.y + head.height);
});

test("an empty workspace offers one action that opens Missions with the cursor in the composer", async ({ context }) => {
  h = await boot(4262, "calm-overview-empty", { [A]: { provider: "fake" } });
  const page = await h.openApp(context);
  const current = page.getByRole("region", { name: "Current mission" });
  await expect(current.getByRole("heading", { name: "Your first mission starts here." })).toBeVisible();
  await current.getByRole("button", { name: "Describe a goal" }).click();
  await expect(page).toHaveURL(/#\/shell$/);
  await expect(page.getByRole("textbox", { name: "What should Agentic OS do?" })).toBeFocused();
  // The header's New mission goes to the same place, from any Overview view.
  await page.evaluate(() => { window.location.hash = "#/overview"; });
  await page.getByRole("group", { name: "Overview view" }).getByRole("button", { name: "Processes", exact: true }).click();
  await page.locator(".overview-head").getByRole("button", { name: "New mission", exact: true }).click();
  await expect(page).toHaveURL(/#\/shell$/);
  await expect(page.getByRole("textbox", { name: "What should Agentic OS do?" })).toBeFocused();
  await page.evaluate(() => localStorage.clear());
});

test("Summary and Map layouts do not overflow at laptop, tablet and phone widths", async ({ context }, info) => {
  await seeded();
  const page = await h.openApp(context);
  for (const [name, width, height] of [["laptop", 1100, 800], ["tablet", 900, 1000], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("region", { name: "Current mission" })).toBeVisible();
    expect(await overflow(page), `${name} calm`).toBe(false);
    await expect(page.getByRole("button", { name: "Review and decide" })).toBeInViewport({ ratio: 0.9 });
    await page.screenshot({ path: info.outputPath(`calm-${name}.png`) });
  }
  await page.getByRole("group", { name: "Overview view" }).getByRole("button", { name: "Map", exact: true }).click();
  for (const [name, width, height] of [["laptop", 1100, 800], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
    expect(await overflow(page), `${name} map`).toBe(false);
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
