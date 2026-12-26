import { expect, test, type APIRequestContext } from "@playwright/test";
import type { AssistantId } from "@agent-plane/core";
import { FakeAdapter } from "@agent-plane/adapters";
import { boot, A, type Harness, openHistory } from "./harness.js";

const SLOW = "fake-slow" as AssistantId;
let h: Harness;
let api: APIRequestContext;

test.beforeEach(async () => {
  h = await boot(4311, "status-spotlight", { [A]: { provider: "fake" }, [SLOW]: { provider: "fake" } }, undefined, config => {
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  }, new Map([[SLOW, new FakeAdapter(SLOW, {
    ok: true, delayMs: 600_000,
    events: [{ type: "message", summary: "Reconciling ledger partitions", phase: "editing", payload: { text: "…" } }],
  })]]));
  api = await h.privileged();
});
test.afterEach(async () => { await api.dispose(); await h.close(); });

/** One mission per dot colour, every state from the real kernel. */
async function seed() {
  const create = async (goal: string) => (await (await api.post("/api/tasks", { data: { goal } })).json()).taskId as string;
  const done = await create("Summarize the trial window");
  await api.post(`/api/tasks/${done}/start`, { data: { assistantId: A } });
  await h.waitForState(done, "COMPLETED");
  // A real kernel transition: routing found nowhere to run it.
  const failed = h.built.tasks.create({ goal: "Rotate the notifier topic" }).taskId;
  h.built.tasks.transition(failed, "ROUTING");
  h.built.tasks.transition(failed, "FAILED");
  const running = h.built.tasks.create({ goal: "Refactor the billing reconciliation service" }).taskId;
  h.built.tasks.transition(running, "ROUTING");
  await h.built.orchestrator.startTask(running, SLOW);
  const approval = await create("Review the release plan [FAKE:APPROVAL]");
  await api.post(`/api/tasks/${approval}/start`, { data: { assistantId: A } });
  await expect.poll(async () => (await (await api.get(`/api/tasks/${approval}/sessions`)).json())[0]?.sessionState).toBe("AWAITING_APPROVAL");
  return { done, failed, running, approval };
}

test("captures: Overview, Missions history and Spotlight at 1440 and 375", async ({ context }, info) => {
  const ids = await seed();
  const page = await h.openApp(context);
  const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: false });
  for (const [width, height, tag] of [[1440, 1000, "desktop"], [375, 812, "mobile"]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(`${h.origin}/#/overview`);
    await expect(page.getByRole("button", { name: /^Select task: Summarize the trial window/ })).toBeVisible();
    await shot(`overview-${tag}`);
    await page.goto(`${h.origin}/#/shell`);
    await openHistory(page);
    await expect(page.getByRole("navigation", { name: "Mission history" }).getByRole("link")).toHaveCount(4);
    await shot(`history-${tag}`);
    await page.goto(`${h.origin}/#/shell/${ids.running}`);
    await page.getByRole("button", { name: /Search/ }).click();
    const dialog = page.getByRole("dialog", { name: "Spotlight" });
    await expect(dialog).toBeVisible();
    await page.waitForTimeout(1500);
    await shot(`spotlight-${tag}`);
    await page.keyboard.press("Escape");
  }
});

test("one status dot: green running, amber waiting, red failed, and no dot for a completed one, in History, Overview and the register", async ({ context }) => {
  const ids = await seed();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${h.origin}/#/shell`);
  await openHistory(page);
  const history = page.getByRole("navigation", { name: "Mission history" });
  const row = (id: string) => history.locator(`a[href="#/shell/${id}"] .mission-status`);
  await expect(row(ids.approval)).toHaveAttribute("data-status", "waiting");
  await expect(row(ids.approval)).toContainText("Approval required");
  await expect(row(ids.running)).toHaveAttribute("data-status", "running");
  await expect(row(ids.failed)).toHaveAttribute("data-status", "failed");
  // Done is the quiet case: its row is the title alone, under the day it finished.
  await expect(row(ids.done)).toHaveCount(0);
  await expect(history.getByRole("group", { name: "Needs you" }).getByRole("link")).toHaveCount(1);
  await expect(history.getByRole("group", { name: "Running" }).getByRole("link")).toHaveCount(1);
  await expect(history.getByRole("group", { name: "Today" }).getByRole("link")).toHaveCount(2);
  const colour = (id: string) => row(id).locator(".status-dot").evaluate(el => getComputedStyle(el).backgroundColor);
  const colours = await Promise.all([ids.running, ids.approval, ids.failed].map(colour));
  expect(new Set(colours).size, `three distinct dot colours: ${colours.join(", ")}`).toBe(3);

  await page.goto(`${h.origin}/#/overview`);
  // On Orbit the bead says it; on the card and in the full list the same dot does.
  await expect(page.locator(".orbital-body.state-AWAITING_APPROVAL")).toHaveCount(1);
  await expect(page.locator(".orbital-body.state-RUNNING.moving")).toHaveCount(1);
  await page.getByRole("button", { name: /^All missions/ }).click();
  await expect(page.locator(".task-row").filter({ hasText: ids.running }).locator(".status-dot")).toBeVisible();
  await expect(page.getByRole("region", { name: "Current mission" }).locator(".badge .status-dot")).toBeVisible();
});

test("Spotlight lists missions, actions and agents and runs them through the existing paths", async ({ context }) => {
  const ids = await seed();
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const open = async () => {
    await page.getByRole("button", { name: /Search/ }).click();
    const dialog = page.getByRole("dialog", { name: "Spotlight" });
    await expect(dialog.getByRole("option", { name: /Approve pending/ })).toBeVisible();
    return dialog;
  };

  let dialog = await open();
  await expect(dialog.getByRole("option", { name: /New mission/ })).toContainText("Alt N");
  await expect(dialog.getByRole("option", { name: /^Review the release plan/ })).toContainText("Approval required");
  await expect(dialog.getByRole("option", { name: new RegExp(SLOW) })).toBeVisible();
  // No mission is open, so there is nothing to cancel.
  await expect(dialog.getByRole("option", { name: /Cancel current mission/ })).toHaveCount(0);
  await dialog.getByRole("searchbox").fill(ids.failed);
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/shell/${ids.failed}$`));

  // Approve pending opens the request; the decision stays on the approval card.
  dialog = await open();
  await page.keyboard.press("Alt+KeyA");
  await expect(page).toHaveURL(new RegExp(`#/shell/${ids.approval}$`));
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Mission approval" })).toBeVisible();

  // Cancel current needs a second press, then uses the plane's cancel route.
  await page.goto(`${h.origin}/#/shell/${ids.running}`);
  dialog = await open();
  const cancel = dialog.getByRole("option", { name: /Cancel current mission/ });
  await expect(cancel).toContainText("Refactor the billing reconciliation service");
  await page.keyboard.press("Alt+KeyC");
  await expect(dialog.getByRole("alert")).toHaveText("Press Enter again to cancel this mission");
  expect((await (await api.get(`/api/tasks/${ids.running}`)).json()).state).toBe("RUNNING");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await h.waitForState(ids.running, "CANCELLED");

  dialog = await open();
  await page.keyboard.press("Alt+KeyN");
  await expect(page).toHaveURL(new RegExp("#/shell$"));
});
