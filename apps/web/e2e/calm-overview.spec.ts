/**
 * Overview, Orbit view: the globe with the missions, chips that count and filter them, one card with one
 * next action. The full list and the recorded evidence open under it on request; Processes is the other
 * view. Writing a mission happens on Missions. Driven against the real in-process API.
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

test("the default Overview is calm: the scene, one current mission, one next action and no composer", async ({ context }, info) => {
  await seeded();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const current = page.getByRole("region", { name: "Current mission" });
  // The mission that needs a person comes first, and says what to do about it.
  await expect(current.getByRole("heading", { name: "Push the release branch [FAKE:APPROVAL]" })).toBeVisible();
  await expect(current.getByText("Approval required")).toBeVisible();
  await expect(current.getByText("Needs you", { exact: true })).toBeVisible();
  await expect(current.getByRole("button", { name: "Review and decide" })).toBeVisible();
  const chips = page.getByRole("group", { name: "Filter missions" });
  await expect(chips.getByRole("button", { name: "1 needs you" })).toBeVisible();
  await expect(chips.getByRole("button", { name: "1 running" })).toBeVisible();
  // Every mission is a button that says its goal and state; every one shows its name.
  const scene = page.getByRole("region", { name: "Task orbital map" });
  await expect(scene.getByRole("button", { name: "Select task: Push the release branch [FAKE:APPROVAL] · Approval required" })).toHaveAttribute("aria-pressed", "true");
  await expect(scene.getByRole("button", { name: /^Select task: / })).toHaveCount(3);
  await expect(page.locator(".body-label:visible")).toHaveCount(3);
  await expect(page.locator(".body-label.group-attention")).toHaveText("Push the release branch [FAKE:APPROVAL]");
  // Writing happens on Missions: the Overview has no composer, only the way there.
  await expect(page.getByRole("textbox", { name: "What should Agentic OS do?" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Mission shell" })).toHaveCount(0);
  const views = page.getByRole("group", { name: "Overview view" });
  for (const [label, pressed] of [["Orbit", "true"], ["Processes", "false"]] as const) {
    await expect(views.getByRole("button", { name: label, exact: true })).toHaveAttribute("aria-pressed", pressed);
  }
  await expect(page.locator(".os-topbar").getByRole("group", { name: "Overview view" })).toHaveCount(0);
  // The evidence and the full list wait until they are asked for.
  for (const name of ["Selected task inspector", "Task register"]) await expect(page.getByRole("region", { name })).toHaveCount(0);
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
  await expect(page.getByRole("group", { name: "Filter missions" }).getByRole("button", { name: "2 need you" })).toBeVisible();
  // More than one: the badge opens the grouped Overview rather than picking one for you.
  await expect(page.locator(".os-topbar").getByRole("link", { name: "2 need you · 1 running" })).toHaveAttribute("href", "#/overview");
  const first = await current.getByRole("heading").first().textContent();
  await current.getByRole("button", { name: "1 more mission needs you" }).click();
  await expect(current.getByRole("heading").first()).not.toHaveText(first!);
  await expect(current.getByRole("button", { name: "Review and decide" })).toBeVisible();
  // Picking a mission on the scene changes the current mission and nothing else.
  // It is on the move; reaching it, by pointer or keyboard, holds it still to be pressed.
  const moving = page.getByRole("button", { name: /^Select task: Refactor the billing reconciliation/ });
  await moving.focus();
  await page.waitForTimeout(100);
  const held = await moving.boundingBox();
  await page.waitForTimeout(500);
  expect(await moving.boundingBox()).toEqual(held);
  await page.keyboard.press("Enter");
  await expect(current.getByRole("heading", { name: "Refactor the billing reconciliation" })).toBeVisible();
  await expect(current.getByRole("button", { name: "Watch this mission" })).toBeVisible();
  await current.getByRole("button", { name: "Watch this mission" }).click();
  await expect(page).toHaveURL(new RegExp(`#/missions/${ids.running}$`));
  await api.dispose();
});

test("the full list and the evidence open on request by mouse or keyboard, and the choice is remembered", async ({ context }, info) => {
  await seeded();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const views = page.getByRole("group", { name: "Overview view" });
  const all = page.getByRole("button", { name: "All missions 3" });
  await all.focus();
  await page.keyboard.press("Enter");
  await expect(all).toHaveAttribute("aria-expanded", "true");
  await expect(all).toBeFocused();
  await expect(page.getByRole("region", { name: "Task register" })).toBeVisible();
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await expect(page.getByRole("region", { name: "Selected task inspector" })).toBeVisible();
  // They open under the scene, which stays, with its card.
  await expect(page.getByRole("region", { name: "Task orbital map" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Current mission" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("panels-open-full.png"), fullPage: true });
  // The record is folded until it is opened, and then stays open.
  const record = page.getByRole("group", { name: "Inspector sections" });
  await expect(record).toHaveCount(0);
  await page.getByText("The whole record", { exact: true }).click();
  await expect(record).toBeVisible();
  // The preference is per-browser and survives a reload.
  await page.reload();
  await expect(record).toBeVisible();
  await expect(page.getByRole("region", { name: "Task register" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Selected task inspector" })).toBeVisible();
  await all.click();
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await expect(page.getByRole("region", { name: "Task register" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Selected task inspector" })).toHaveCount(0);
  // A browser that last chose one of the old views opens the view that replaced it.
  for (const [value, expected] of [["shell", "Processes"], ["summary", "Orbit"], ["map", "Orbit"]] as const) {
    await page.evaluate(v => { localStorage.clear(); localStorage.setItem("agentic-os.overview-view", v); }, value);
    await page.reload();
    await expect(views.getByRole("button", { name: expected, exact: true })).toHaveAttribute("aria-pressed", "true");
  }
  await page.evaluate(() => localStorage.clear());
});

test("a chip shows one state at a time, and pressing it again brings every mission back", async ({ context }) => {
  await seeded();
  const page = await h.openApp(context);
  const beads = page.getByRole("button", { name: /^Select task: / });
  const running = page.getByRole("group", { name: "Filter missions" }).getByRole("button", { name: "1 running" });
  await expect(beads).toHaveCount(3);
  await running.click();
  await expect(running).toHaveAttribute("aria-pressed", "true");
  await expect(beads).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Current mission" }).getByRole("heading", { name: "Refactor the billing reconciliation" })).toBeVisible();
  await running.click();
  await expect(beads).toHaveCount(3);
});

test("eight missions show eight names, and none covers another name or mission, on a desktop and a phone", async ({ context }, info) => {
  await seeded();
  const api = await h.privileged();
  for (const goal of ["לבדוק את תוכנית השחרור לפני ההקפאה של יום חמישי", "Audit stale feature flags across every service we still run", "Draft the onboarding checklist", "לסדר את הדוח החודשי", "Compare two pricing pages"]) await api.post("/api/tasks", { data: { goal } });
  await api.dispose();
  const page = await h.openApp(context);
  const covered = () => page.evaluate(() => {
    const box = (el: Element) => el.getBoundingClientRect();
    const hits = (a: DOMRect, b: DOMRect) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const names = [...document.querySelectorAll(".body-label:not(.no-room)")];
    const beads = [...document.querySelectorAll(".orbital-body .bead")];
    const pairs = names.flatMap((a, i) => names.slice(i + 1).filter(b => hits(box(a), box(b))).map(b => `${a.textContent} / ${b.textContent}`));
    return { names: names.length, pairs, onBeads: names.flatMap(n => beads.filter(b => hits(box(n), box(b))).map(() => n.textContent)) };
  });
  for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect.poll(covered, { timeout: 10_000 }).toEqual({ names: 8, pairs: [], onBeads: [] });
    // Turning the scene moves everything; the names find room again by themselves.
    await page.locator(".orbit-scene").focus();
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
    await expect.poll(covered, { timeout: 10_000 }).toEqual({ names: 8, pairs: [], onBeads: [] });
    expect(await overflow(page), name).toBe(false);
    await page.screenshot({ path: info.outputPath(`eight-${name}.png`) });
  }
});

test("only running work moves, the globe draws itself, and Ambient leaves the scene alone until Escape", async ({ context }, info) => {
  await seeded();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator(".orbital-body.moving")).toHaveCount(1);
  await expect(page.locator(".orbital-body.moving")).toHaveClass(/state-RUNNING/);
  // The turn is drawn on a canvas: something is on it, and it changes while a mission runs.
  const ink = () => page.locator("canvas.orbit-globe").evaluate((el: HTMLCanvasElement) => {
    const { data } = el.getContext("2d")!.getImageData(0, 0, el.width, el.height);
    let sum = 0; for (let i = 0; i < data.length; i += 64) sum = (sum * 31 + data[i]! + data[i + 3]!) % 1_000_003;
    return sum;
  });
  await expect.poll(ink).toBeGreaterThan(0);
  const first = await ink();
  await expect.poll(ink, { timeout: 15_000 }).not.toBe(first);
  await page.getByRole("button", { name: "Ambient" }).click();
  await expect(page.getByRole("navigation", { name: "System" })).toBeHidden();
  await expect(page.getByRole("region", { name: "Current mission" })).toBeHidden();
  await expect(page.locator(".orbital-body")).toHaveCount(3);
  expect(await overflow(page)).toBe(false);
  await page.screenshot({ path: info.outputPath("ambient.png") });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Current mission" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ambient" })).toBeFocused();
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
  await page.getByRole("button", { name: /^Select task: Never started/ }).click();
  await expect(current.getByRole("heading", { name: "Never started" })).toBeVisible();
  await expect(current.getByText("The answer is 2.")).toHaveCount(0);
});

test("the Overview orders what needs you, then what is running, then the rest", async ({ context }, info) => {
  await seeded();
  const api = await h.privileged();
  // Ready missions created last would otherwise sit wherever the task read puts them.
  for (const goal of ["Draft the onboarding checklist", "Audit stale feature flags"]) await api.post("/api/tasks", { data: { goal } });
  await api.dispose();
  const page = await h.openApp(context);
  await page.getByRole("button", { name: "All missions 5" }).click();
  for (const [name, width, height] of [["phone", 375, 812], ["desktop", 1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    // The tab order around the scene and the full list tell the same order.
    const beads = await page.locator(".orbital-body").evaluateAll(all => all.map(el => el.getAttribute("aria-label")!));
    expect(beads.slice(0, 2), name).toEqual(["Select task: Push the release branch [FAKE:APPROVAL] · Approval required", "Select task: Refactor the billing reconciliation · Running"]);
    const goals = await page.locator(".task-row strong").allTextContents();
    expect(goals.slice(0, 2), name).toEqual(["Push the release branch [FAKE:APPROVAL]", "Refactor the billing reconciliation"]);
    expect(goals.slice(2).sort(), name).toEqual(["Audit stale feature flags", "Draft the onboarding checklist", "Publish the nightly digest"]);
    // The view switch sits in the page header, above the scene.
    const views = page.getByRole("group", { name: "Overview view" });
    await expect(views).toBeInViewport();
    const viewsBox = (await views.boundingBox())!;
    expect(viewsBox.y + viewsBox.height, name).toBeLessThanOrEqual((await page.locator(".orbit-scene").boundingBox())!.y);
    await page.screenshot({ path: info.outputPath(`order-${name}.png`), fullPage: true });
  }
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

test("the Orbit layout does not overflow at laptop, tablet and phone widths", async ({ context }, info) => {
  await seeded();
  const page = await h.openApp(context);
  for (const [name, width, height] of [["laptop", 1100, 800], ["tablet", 900, 1000], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("region", { name: "Current mission" })).toBeVisible();
    expect(await overflow(page), `${name} calm`).toBe(false);
    await expect(page.getByRole("button", { name: "Review and decide" })).toBeInViewport({ ratio: 0.9 });
    await page.screenshot({ path: info.outputPath(`calm-${name}.png`) });
  }
  await page.getByRole("button", { name: /^All missions/ }).click();
  await page.getByRole("button", { name: "Details", exact: true }).click();
  for (const [name, width, height] of [["laptop", 1100, 800], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("region", { name: "Selected task inspector" })).toBeVisible();
    expect(await overflow(page), `${name} with both panels`).toBe(false);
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
