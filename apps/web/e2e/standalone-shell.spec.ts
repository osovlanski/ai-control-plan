import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { boot, A, type Harness, openHow, openTile, showDiagnostics, missionsHome, openHistory } from "./harness.js";

let h: Harness;
const captures = fileURLToPath(new URL("../../../docs/ui/assets/standalone-shell/", import.meta.url));
const capture = async (page: Page, name: string) => {
  mkdirSync(captures, { recursive: true });
  // The composer docks to the viewport; pin it in flow so full-page evidence never occludes the transcript.
  const pinned = await page.addStyleTag({ content: ".shell-dock { position: static; }" });
  await page.screenshot({ path: `${captures}${name}.png`, fullPage: true });
  await pinned.evaluate(node => (node as Element).remove());
};
test.beforeEach(async () => {
  h = await boot(4193, "standalone-shell", { [A]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); });

test("Shell route creates the same mission, retains draft, and reconciles the transcript after reload", async ({ context }) => {
  const page = await h.openApp(context);
  await showDiagnostics(page);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  const nav = page.getByRole("navigation", { name: "System" });
  await nav.getByRole("link", { name: "Missions", exact: true }).click();
  await expect(page).toHaveURL(/#\/shell$/);
  await expect(nav.getByRole("link", { name: "Missions", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#main-content")).toBeFocused();
  const goal = page.getByRole("textbox", { name: "What should Agentic OS do?" });
  await goal.fill("Inspect the workspace and summarize the result");
  await nav.getByRole("link", { name: "Overview", exact: true }).click();
  await nav.getByRole("link", { name: "Missions", exact: true }).click();
  await expect(goal).toHaveValue("Inspect the workspace and summarize the result");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await capture(page, "new-mission-desktop");
  await goal.press("Control+Enter");
  await expect(page.getByRole("button", { name: "Run recommended", exact: true })).toBeVisible();
  expect(h.built.tasks.list()).toEqual([]);
  await capture(page, "routing-preview");
  await page.getByRole("button", { name: "Run recommended", exact: true }).click();
  await expect(page).toHaveURL(/#\/shell\/[\w-]+$/);
  expect(h.built.tasks.list()).toHaveLength(1);
  const task = h.built.tasks.list()[0]!;
  await expect(page).toHaveURL(new RegExp(`#/shell/${task.id}$`));
  await h.waitForState(task.id, "COMPLETED");
  await expect(page.getByRole("heading", { name: task.goal, exact: true })).toBeVisible();
  const result = page.getByRole("region", { name: "Mission result and verification" });
  await expect(result).toBeVisible();
  await expect(result).toContainText("Done");
  await expect(page.getByRole("navigation", { name: "Mission evidence" }).getByRole("link", { name: "Open all", exact: true })).toHaveAttribute("href", `#/missions/${task.id}`);
  const workspace = page.getByRole("region", { name: "Mission workspace" });
  await expect(workspace.locator(".shell-user-goal strong")).toHaveText(/^You asked( · .+)?$/);
  await expect(workspace).not.toContainText("recorded in the kernel");
  // A finished mission offers the chat composer; the session follow-up line is for one that still runs.
  await expect(workspace.getByRole("form", { name: "Continue this chat" })).toBeVisible();
  await expect(workspace.locator(".shell-followup-off")).toHaveCount(0);
  await expect(workspace.getByRole("textbox", { name: "Reply to the agent" })).toHaveCount(0);
  // The run's own records are one press away, not in the conversation.
  const panel = page.getByRole("complementary", { name: "How it got here" });
  await expect(page.getByLabel("Mission transcript")).not.toContainText("run · ended");
  await openHow(page);
  // Who worked and what it took, in a few lines: no ids and no log.
  await expect(panel.locator('[data-row="time"]')).toBeVisible();
  await expect(panel).not.toContainText(/run · ended|es_|personal-/);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(result.getByRole("button", { name: "How it got here", exact: true })).toBeFocused();
  const count = await page.getByLabel("Mission transcript").locator("p").count();
  await page.reload();
  await expect(page.getByLabel("Mission transcript").locator("p")).toHaveCount(count);
  await expect(page.getByRole("navigation", { name: "Mission history" }).getByRole("link")).toHaveAttribute("aria-current", "page");
  await capture(page, "completed-mission");
  await openHow(page);
  await capture(page, "how-panel");
  await page.getByRole("link", { name: "Open all", exact: true }).first().click();
  await expect(page).toHaveURL(new RegExp(`#/missions/${task.id}$`));
  await page.goBack();
  await expect(page.getByRole("heading", { name: task.goal, exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("Shell prioritizes phone approvals and discloses execution details on request", async ({ context }) => {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: "Review the proposed migration [FAKE:APPROVAL]" } })).json()).taskId;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  await expect.poll(async () => (await (await api.get(`/api/tasks/${id}/sessions`)).json())[0]?.sessionState).toBe("AWAITING_APPROVAL");
  const page = await h.openApp(context);
  await showDiagnostics(page);
  await page.goto(`${h.origin}/#/shell/${id}`);
  await page.reload();
  const approval = page.getByRole("group", { name: "Mission approval" });
  await expect(approval).toBeVisible();
  // Plain words and the exact command; session and request IDs stay in Mission details.
  await expect(approval).toContainText("wants to run this command");
  await expect(approval.locator("code")).toHaveText("rm -rf ./dist");
  await expect(approval).not.toContainText(/apr_|es_/);
  expect(await approval.evaluate(el => {
    const goal = document.querySelector(".shell-user-goal");
    const transcript = document.querySelector('[aria-label="Mission transcript"]');
    return !!goal && !!transcript &&
      !!(el.compareDocumentPosition(goal) & Node.DOCUMENT_POSITION_PRECEDING) &&
      !!(el.compareDocumentPosition(transcript) & Node.DOCUMENT_POSITION_PRECEDING);
  })).toBe(true);
  const panel = page.getByRole("complementary", { name: "How it got here" });
  await expect(panel).toHaveCount(0);
  await openHow(page);
  await expect(panel.locator('[data-row="time"]')).toContainText("Running");
  await expect(panel.locator(".how-agent")).toBeVisible();
  await panel.getByRole("button", { name: "Close details" }).click();
  await expect(panel).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await capture(page, "approval-desktop");
  for (const [name, width, height] of [["laptop", 1280, 800], ["tablet", 900, 1000], ["mobile", 390, 844], ["narrow", 320, 800]] as const) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (name === "mobile") {
      await page.evaluate(() => window.scrollTo(0, 0));
      await expect(approval.getByRole("button", { name: "Approve", exact: true })).toBeInViewport({ ratio: 0.9 });
    }
    await capture(page, name);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openHow(page);
  expect(await page.evaluate(() => document.getAnimations().filter(a => a.playState === "running" && a.effect?.getTiming().iterations === Infinity).length)).toBe(0);
  await capture(page, "reduced-motion");
  await approval.getByRole("button", { name: "Approve", exact: true }).focus();
  await expect(approval.getByRole("button", { name: "Approve", exact: true })).toBeFocused();
  await approval.getByRole("button", { name: "Approve", exact: true }).press("Enter");
  await h.waitForState(id, "COMPLETED");
  await expect(approval).toHaveCount(0);
  await expect(panel.locator('[data-row="time"]')).not.toContainText("Running");
  // What the panel used to list is in Open all: the log, the context and the limits.
  await panel.getByRole("link", { name: "Open all", exact: true }).click();
  await expect(await openTile(page, "Time", "Everything it did")).toContainText("run.ended");
  await expect((await openTile(page, "Usage", "Context and limits")).getByText("Occupancy unavailable", { exact: true })).toBeVisible();
  await api.dispose();
});

test("Shell distinguishes loading, empty, unavailable history and failed selected reads", async ({ context }) => {
  const page = await h.openApp(context);
  await showDiagnostics(page);
  await page.goto(`${h.origin}/#/shell`);
  const history = await openHistory(page);
  await expect(missionsHome(page)).toHaveText("What are we working on?");
  await expect(page.getByText("No missions recorded yet.", { exact: true })).toBeVisible();
  await capture(page, "empty");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  // The release only unblocks the read; the request may already be cancelled by then.
  await context.route("**/api/tasks", async route => { await gate; await route.continue().catch(() => undefined); });
  await page.reload({ waitUntil: "domcontentloaded" });
  try {
    await expect(page.getByText("Reading history…", { exact: true })).toBeVisible();
    await expect(missionsHome(page)).toHaveText("Reading missions…");
    await capture(page, "loading");
  } finally { release(); }
  await context.unroute("**/api/tasks");
  await context.route("**/api/tasks", route => route.fulfill({ status: 503, json: { error: "Fixture history outage" } }));
  await page.reload();
  await expect(history.getByRole("alert")).toContainText("History unavailable");
  // A failed read never turns into "All clear".
  await expect(missionsHome(page)).toHaveText("Missions can't be read.");
  await capture(page, "history-unavailable");
  await context.unroute("**/api/tasks");
  const task = h.built.tasks.create({ goal: "Recover the canonical read" });
  await page.goto(`${h.origin}/#/shell/${task.taskId}`);
  await expect(page.getByRole("heading", { name: "Recover the canonical read", exact: true })).toBeVisible();
  await context.route(`**/api/tasks/${task.taskId}`, route => route.fulfill({ status: 503, json: { error: "Fixture selected read outage" } }));
  await expect(page.getByRole("heading", { name: "Mission unavailable", exact: true })).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole("group", { name: "Mission approval" })).toHaveCount(0);
  await capture(page, "mission-unavailable");
  await context.unroute(`**/api/tasks/${task.taskId}`);
  await page.getByRole("button", { name: "Refresh mission", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Recover the canonical read", exact: true })).toBeVisible();
});

test("Shell reconciles after SSE reconnect and ignores unpersisted stream claims", async ({ context }) => {
  const task = h.built.tasks.create({ goal: "Reconcile streaming evidence" });
  let connections = 0;
  await context.route(`**/api/tasks/${task.taskId}/events/stream`, route => {
    connections++;
    if (connections === 1) return route.fulfill({ status: 200, contentType: "text/event-stream", body: 'retry: 100\ndata: {"kind":"notice","notice":{"level":"info","text":"Unpersisted stream claim"}}\n\n' });
    return route.continue();
  });
  const page = await h.openApp(context);
  await showDiagnostics(page);
  await page.goto(`${h.origin}/#/shell/${task.taskId}`);
  await expect.poll(() => connections).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole("heading", { name: "Reconcile streaming evidence", exact: true })).toBeVisible();
  await expect(page.getByLabel("Mission transcript")).not.toContainText("Unpersisted stream claim");
  h.built.tasks.transition(task.taskId, "ROUTING");
  h.built.bus.publish(task.taskId, { kind: "state", state: { state: "COMPLETED" } });
  // The deliberately inconsistent frame is only a refresh hint; canonical task state wins.
  await expect(page.locator(".shell-workspace .shell-conversation-head .badge")).toContainText("Choosing an agent");
  const api = await h.privileged();
  expect((await (await api.get(`/api/tasks/${task.taskId}`)).json()).state).toBe("ROUTING");
  await api.dispose();
});

test("Mission history stays scannable with long goals and every row opens its own mission", async ({ context }) => {
  const long = (tag: string) => `${tag} ${"Audit the nightly backup pipeline end to end and write a short report with each finding and its evidence path. ".repeat(5)}`;
  const goals = [long("Alpha"), "Rename the notifier topic", long("Bravo"), "Summarize the trial window", "Draft the restore checklist"];
  const ids = goals.map(goal => h.built.tasks.create({ goal }).taskId);
  const page = await h.openApp(context);
  for (const [width, height, minVisible] of [[375, 812, 3], [1440, 1000, 5]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`${h.origin}/#/shell`);
    await openHistory(page);
    const nav = page.getByRole("navigation", { name: "Mission history" });
    await expect(nav.getByRole("link")).toHaveCount(5);
    const visible = await nav.evaluate(el => {
      const box = el.getBoundingClientRect();
      return [...el.querySelectorAll("a")].filter(a => {
        const row = a.getBoundingClientRect();
        return row.top >= box.top - 1 && row.bottom <= box.bottom + 1 && row.height > 0 && row.height < 80;
      }).length;
    });
    expect(visible, `one-line rows fully visible at ${width}px`).toBeGreaterThanOrEqual(minVisible);
    for (const id of ids) {
      await page.goto(`${h.origin}/#/shell`);
      await openHistory(page);
      const link = nav.locator(`a[href="#/shell/${id}"]`);
      await link.scrollIntoViewIfNeeded();
      await link.click();
      await expect(page).toHaveURL(new RegExp(`#/shell/${id}$`));
      // On a phone the open mission covers the history, so read the row without asking that it shows.
      await expect(page.locator(`.shell-history nav a[href="#/shell/${id}"]`)).toHaveAttribute("aria-current", "page");
    }
  }
});
