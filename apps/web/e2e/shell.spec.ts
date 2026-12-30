import { expect, test } from "@playwright/test";
import { A, agentsTitle, boot, openMissions, showDiagnostics, type Harness } from "./harness.js";

let h: Harness;
test.beforeEach(async () => {
  h = await boot(4191, "conversational-shell", { [A]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); });

test("phone shows all five destinations in one row and opens Agents without a More menu", async ({ context }, info) => {
  const page = await h.openApp(context);
  const nav = page.getByRole("navigation", { name: "System" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(nav.getByRole("link", { name: "Agents", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("navigation-desktop.png"), fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(nav.getByRole("link")).toHaveCount(5);
  await expect(nav.getByRole("button")).toHaveCount(0);
  const tops = new Set<number>();
  for (const label of ["Missions", "Apps", "Overview", "Agents", "Settings"]) {
    const link = nav.getByRole("link", { name: label, exact: true });
    await expect(link).toBeInViewport();
    tops.add(Math.round((await link.boundingBox())!.y));
  }
  // One row: every destination shares a top edge.
  expect(tops.size).toBe(1);
  await page.screenshot({ path: info.outputPath("navigation-phone.png"), fullPage: true });

  await nav.getByRole("link", { name: "Agents", exact: true }).click();
  await expect(page).toHaveURL(`${h.origin}/#/agents`);
  await expect(agentsTitle(page)).toBeVisible();
  await expect(nav.getByRole("link", { name: "Agents", exact: true })).toHaveAttribute("aria-current", "page");
  await page.goto(`${h.origin}/#/agents`);
  await expect(agentsTitle(page)).toBeVisible();
});


test("keyboard route changes show a visible workspace focus cue on desktop and phone", async ({ context }, info) => {
  const page = await h.openApp(context);
  const nav = page.getByRole("navigation", { name: "System" });
  const agents = nav.getByRole("link", { name: "Agents", exact: true });
  const main = page.getByRole("main");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await agents.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${h.origin}/#/agents`);
  await expect(main).toBeFocused();
  // The page title carries the ring; a frame around the whole workspace read as an error.
  const title = agentsTitle(page);
  await expect(title).toHaveCSS("outline-style", "solid");
  await expect(title).toHaveCSS("outline-width", "2px");
  await expect(main).toHaveCSS("outline-style", "none");
  await page.screenshot({ path: info.outputPath("route-focus-desktop.png"), fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(main).toBeFocused();
  await expect(title).toHaveCSS("outline-style", "solid");
  await page.screenshot({ path: info.outputPath("route-focus-phone.png"), fullPage: true });
});

test("five destinations, keyboard focus, private draft retention, pages behind Settings, history and reload", async ({ context }) => {
  const page = await h.openApp(context);
  const nav = page.getByRole("navigation", { name: "System" });
  // A fresh load, so keyboard order starts at the top of the page rather than after the focused workspace.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await expect(nav.getByRole("link")).toHaveCount(5);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to workspace", exact: true })).toBeFocused();
  for (const label of ["Missions", "Apps", "Overview", "Agents", "Settings"]) {
    await page.keyboard.press("Tab");
    await expect(nav.getByRole("link", { name: label, exact: true })).toBeFocused();
  }
  const goal = page.getByRole("textbox", { name: "What should Agentic OS do?" });
  // The draft lives on Missions, the one composer; the Overview has none.
  await expect(goal).toHaveCount(0);
  await nav.getByRole("link", { name: "Missions", exact: true }).click();
  await goal.fill("Keep this private draft while I inspect my workspace");
  for (const label of ["Agents", "Settings"]) {
    const link = nav.getByRole("link", { name: label, exact: true });
    await link.focus(); await link.press("Enter");
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(label === "Agents" ? agentsTitle(page) : page.getByRole("heading", { name: label, exact: true, level: 1 })).toBeVisible();
    await expect(page.locator("#main-content")).toBeFocused();
  }
  // The pages with nothing to show yet open by address, keep Settings marked, and lead back to it.
  const settings = page.getByRole("main").getByRole("region", { name: "Settings" });
  for (const label of ["Routing", "Traces"]) {
    await page.evaluate(path => { window.location.hash = `#/${path}`; }, label.toLowerCase());
    await expect(page).toHaveURL(`${h.origin}/#/${label.toLowerCase()}`);
    const workspace = page.getByRole("main").getByRole("region", { name: label });
    await expect(workspace.getByRole("heading", { name: label, exact: true, level: 1 })).toBeVisible();
    await expect(workspace.getByRole("heading", { name: "Planned integration" })).toBeVisible();
    await expect(page.locator("#main-content")).toBeFocused();
    await expect(nav.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page).toHaveTitle(`${label} · Agentic OS`);
    await workspace.getByRole("link", { name: "← Settings" }).click();
    await expect(settings.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  }
  await page.goBack();
  await expect(page.getByRole("main").getByRole("heading", { name: "Traces", exact: true, level: 1 })).toBeVisible();
  await page.goForward();
  // Tools is a tab of Apps. This plane has no Cockpit, and the page says so instead of showing an empty shelf.
  await nav.getByRole("link", { name: "Apps", exact: true }).click();
  await page.getByRole("navigation", { name: "Apps pages" }).getByRole("link", { name: "Tools" }).click();
  await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Tools. Cockpit is not connected.");
  await expect(nav.getByRole("link", { name: "Apps", exact: true })).toHaveAttribute("aria-current", "page");
  await nav.getByRole("link", { name: "Overview", exact: true }).click();
  await nav.getByRole("link", { name: "Missions", exact: true }).click();
  await expect(goal).toHaveValue("Keep this private draft while I inspect my workspace");
  await page.goto(`${h.origin}/#/memory`);
  await page.reload();
  await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Memory. The link to Cockpit is off.");
  await page.goto(`${h.origin}/#/not-a-page`);
  await expect(page.getByRole("heading", { name: "Page unavailable" })).toBeVisible();
});

test("inline preview never executes, starts a real mission in its conversation, and Orbit shows it", async ({ context }, info) => {
  const page = await h.openApp(context);
  await openMissions(page);
  const composer = page.getByRole("region", { name: "Mission workspace" });
  await composer.getByRole("textbox", { name: "What should Agentic OS do?" }).fill("Inspect retry behavior");
  await composer.getByRole("button", { name: "Composer options" }).click();
  await composer.getByRole("menuitem", { name: /^Limits/ }).click();
  await composer.getByRole("textbox", { name: "Constraints (one per line)", exact: true }).fill("Keep API compatibility");
  await composer.getByRole("button", { name: "Done", exact: true }).click();
  await composer.getByRole("button", { name: "Preview routing", exact: true }).click();
  await expect(composer.getByRole("button", { name: "Run recommended", exact: true })).toBeVisible();
  const find = () => h.built.tasks.list().find(t => t.goal === "Inspect retry behavior");
  const api = await h.privileged();
  expect(find()).toBeUndefined();
  await page.screenshot({ path: info.outputPath("inline-routing-preview.png"), fullPage: true });
  await composer.getByRole("button", { name: "Run recommended", exact: true }).click();
  await expect.poll(find).toBeDefined();
  const mission = find()!;
  await expect(page).toHaveURL(new RegExp(`#/shell/${mission.id}$`));
  await h.waitForState(mission.id, "COMPLETED");
  await expect(composer.getByRole("heading", { name: "Inspect retry behavior", level: 1 })).toBeVisible();
  expect(h.built.tasks.envelope(mission.id).constraints).toContain("Keep API compatibility");
  // No Memory link next to Mission details: it led to an empty page.
  const evidence = composer.getByRole("navigation", { name: "Mission evidence" });
  await expect(evidence.getByRole("link")).toHaveCount(1);
  await expect(evidence.getByRole("link", { name: "Open all", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("mission-conversation.png"), fullPage: true });
  // Orbit selects the same mission, on its ring and in the inspector.
  await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Overview", exact: true }).click();
  await showDiagnostics(page);
  await expect(page.locator('.orbital-body[aria-pressed="true"]')).toHaveAttribute("aria-label", new RegExp("Inspect retry behavior"));
  const inspector = page.getByRole("region", { name: "Selected task inspector" });
  await expect(inspector.getByRole("heading", { name: "Inspect retry behavior", exact: true })).toBeVisible();
  await page.goto(`${h.origin}/#/missions/${encodeURIComponent(mission.id)}`);
  await page.reload();
  await expect(page.locator(".task-detail-id")).toHaveText(mission.id);
  await api.dispose();
});

for (const decision of ["Approve", "Deny"] as const) test(`shell ${decision} uses durable approval state after reload`, async ({ context }, info) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "Review migration [FAKE:APPROVAL]" } })).json()).taskId;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  await expect.poll(async () => (await (await api.get(`/api/tasks/${id}/sessions`)).json())[0]?.sessionState).toBe("AWAITING_APPROVAL");
  const page = await h.openApp(context);
  // The Missions home names the waiting mission and shows the request itself; its link opens the conversation.
  await openMissions(page);
  const row = page.getByRole("region", { name: "Needs you" });
  await expect(row).toContainText("Waiting for your approval");
  await expect(row.getByRole("group", { name: "Mission approval" }).getByRole("button", { name: decision, exact: true })).toBeVisible();
  await row.getByRole("link", { name: "Open mission: Review migration [FAKE:APPROVAL]" }).click();
  await expect(page).toHaveURL(new RegExp(`#/shell/${id}$`));
  await page.reload();
  const approval = page.getByRole("group", { name: "Mission approval" });
  await expect(approval).toBeVisible();
  await page.screenshot({ path: info.outputPath("shell-approval.png"), fullPage: true });
  await approval.getByRole("button", { name: decision, exact: true }).click();
  await h.waitForState(id, decision === "Approve" ? "COMPLETED" : "FAILED");
  await expect(approval).toHaveCount(0);
  await api.dispose();
});

test("responsive empty shell and failed reads stay truthful with reduced motion", async ({ context }, info) => {
  const page = await h.openApp(context);
  await showDiagnostics(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.getByRole("region", { name: "Current mission" }).getByRole("heading", { name: "Your first mission starts here." })).toBeVisible();
  const views = page.getByRole("group", { name: "Overview view" });
  for (const width of [1440, 1280, 900, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const label of ["Orbit", "Processes"]) await expect(views.getByRole("button", { name: label, exact: true })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const nav = page.getByRole("navigation", { name: "System" });
    // Five destinations at every width, all on screen; no More menu.
    await expect(nav.getByRole("link")).toHaveCount(5);
    await expect(nav.getByRole("button")).toHaveCount(0);
    for (const link of await nav.getByRole("link").all()) await expect(link).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`empty-${width}.png`), fullPage: true });
  }
  expect(await page.evaluate(() => document.getAnimations().filter(a => a.playState === "running" && a.effect?.getTiming().iterations === Infinity).length)).toBe(0);
  await context.route("**/api/tasks", route => route.fulfill({ status: 503, json: { error: "Test outage" } }));
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("Task refresh failed");
  // No counts are claimed, and nothing on the scene moves.
  await expect(page.getByRole("group", { name: "Filter missions" }).getByRole("button")).toHaveCount(0);
  await expect(page.locator(".orbital-body")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Mission register", exact: true })).toContainText("Mission register unavailable");
  await page.screenshot({ path: info.outputPath("review-task-failure.png"), fullPage: true });
});

test("loading and unavailable discovery are explicit", async ({ context }, info) => {
  const page = await h.openApp(context);
  await showDiagnostics(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await context.route("**/api/tasks", async route => { await gate; await route.continue(); });
  await page.reload({ waitUntil: "domcontentloaded" });
  try {
    await expect(page.getByRole("region", { name: "Current mission" }).getByRole("heading", { name: "Reading your workspace…" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Mission register", exact: true })).toContainText("Reading mission register…");
    await page.screenshot({ path: info.outputPath("review-loading.png"), fullPage: true });
  } finally { release(); }
  await expect(page.getByRole("region", { name: "Current mission" }).getByRole("heading", { name: "Your first mission starts here." })).toBeVisible();
  await context.route("**/api/assistants", route => route.fulfill({ status: 503, json: { error: "Discovery unavailable" } }));
  await page.reload();
  await expect(page.getByText(/Unavailable reads: Provider discovery/)).toBeVisible();
  await page.screenshot({ path: info.outputPath("review-discovery-unavailable.png"), fullPage: true });
});


test("missing mission and routing failure report errors without execution", async ({ context }) => {
  const page = await h.openApp(context);
  await openMissions(page);
  await page.getByRole("textbox", { name: "What should Agentic OS do?" }).fill("Keep the draft if routing is unavailable");
  await context.route("**/api/tasks/preview", route => route.fulfill({ status: 503, json: { error: "Routing temporarily unavailable" } }));
  await page.getByRole("button", { name: "Preview routing", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Routing temporarily unavailable");
  await expect(page.getByRole("button", { name: "Run recommended", exact: true })).toHaveCount(0);
  expect(h.built.tasks.list()).toHaveLength(0);
  await page.goto(`${h.origin}/#/missions/AG-missing`);
  await expect(page.getByRole("alert")).toContainText("Mission unavailable");
  await page.getByRole("button", { name: "Back to Overview", exact: true }).click();
  await expect(page).toHaveURL(/#\/overview$/);
  await expect(page.getByRole("heading", { name: "Mission unavailable" })).toHaveCount(0);
});


test("unavailable task snapshots stop motion and returning to Overview refetches state", async ({ context }) => {
  const mission = h.built.tasks.create({ goal: "Check route ownership" });
  h.built.tasks.transition(mission.taskId, "ROUTING");
  const page = await h.openApp(context);
  await showDiagnostics(page);
  await expect(page.locator(".orbital-body.moving")).toHaveCount(1);
  await context.route("**/api/tasks", route => route.fulfill({ status: 503, json: { error: "Snapshot unavailable" } }));
  await expect(page.getByRole("alert")).toContainText("Task refresh failed", { timeout: 10000 });
  await expect(page.locator(".orbital-body.moving")).toHaveCount(0);
  await expect(page.locator(".orbit-scene")).not.toHaveClass(/is-running/);
  await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Settings", exact: true }).click();
  h.built.tasks.transition(mission.taskId, "FAILED");
  await context.unroute("**/api/tasks");
  await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Overview", exact: true }).click();
  await expect(page.locator(".orbital-body.state-FAILED")).toHaveCount(1);
  await expect(page.locator(".orbital-body.moving")).toHaveCount(0);
});
