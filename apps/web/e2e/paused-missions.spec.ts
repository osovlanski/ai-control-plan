import { expect, test, type Page } from "@playwright/test";
import type { AssistantId } from "@agent-plane/core";
import { boot, missionsHome, openHistory, openMissions, type Harness } from "./harness.js";

const CLAUDE = "claude-fake" as AssistantId, CODEX = "codex-fake" as AssistantId;
const CONTINUES = "2026-09-06T14:05:00.000Z";
let h: Harness;
test.beforeEach(async () => { h = await boot(4363, "paused-missions", { [CLAUDE]: { provider: "fake" }, [CODEX]: { provider: "fake" } }); });
test.afterEach(async () => { await h.close(); });

/** Runs into a real limit of the fake agent; with only that agent allowed, the plane parks it by itself. */
async function park(goal: string) {
  const id = h.built.tasks.create({ goal: `${goal} [FAKE:LIMIT]`, overrides: { assistantId: CLAUDE } }).taskId;
  h.built.tasks.transition(id, "ROUTING");
  await h.built.orchestrator.startTask(id, CLAUDE);
  await h.waitForState(id, "WAITING_RESOURCE");
  // The fake agent dates its reset by the wall clock; the plane and the browser here run on the harness clock.
  h.db.prepare("UPDATE wait_conditions SET not_before = ? WHERE task_id = ? AND state = 'active'").run(CONTINUES, id);
  h.db.prepare("UPDATE tasks SET goal = ? WHERE id = ?").run(goal, id);
  return id;
}
const time = (page: Page, iso: string) => page.evaluate(at => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }), iso);
const chat = async (page: Page, id: string) => { await page.evaluate(to => { window.location.hash = `#/shell/${to}`; }, id); };
const note = (page: Page) => page.locator(".shell-chat-paused");
const sizes = [["desktop", 1440, 900], ["phone", 390, 844]] as const;

test("Try again replays a held start on the chosen agent", async ({ context }, info) => {
  const id = h.built.tasks.create({ goal: "Explain the weekly summary" }).taskId;
  const runner = h.built.orchestrator;
  const launch = runner.startTask.bind(runner);
  runner.startTask = (...args) => {
    runner.startTask = launch;
    h.built.cooldowns.penalize(args[1], "failure", "another task failed");
    return launch(...args);
  };
  const api = await h.privileged();
  const res = await api.post(`/api/tasks/${id}/start`, { data: { assistantId: CODEX } });
  expect(res.ok(), await res.text()).toBeTruthy();
  await api.dispose();
  await h.waitForState(id, "WAITING_INPUT");
  const page = await h.openApp(context);
  await chat(page, id);
  const card = page.getByRole("group", { name: "Why it stopped" });
  await expect(card).toContainText("Your model and permissions will stay the same");
  await card.screenshot({ path: info.outputPath("retry.png") });
  h.built.cooldowns.clear(CODEX);
  await card.getByRole("button", { name: "Try again" }).click();
  await h.waitForState(id, "COMPLETED");
  expect(h.db.prepare("SELECT assistant_id FROM execution_attempts WHERE task_id = ? AND entered_at IS NOT NULL").pluck().all(id)).toEqual([CODEX]);
});

test("a mission at a limit says when it continues, in the chat, the list and Home, and says so when it stopped trying", async ({ context }, info) => {
  const id = await park("Add a weekly summary page to Zuzim");
  // Simulate fresh capacity before the second start. The first mission keeps its scheduled wait.
  h.built.cooldowns.clear(CLAUDE);
  h.db.prepare("DELETE FROM quota_snapshots WHERE assistant_id = ?").run(CLAUDE);
  await park("Clean up old branches");
  const wait = h.built.scheduler.condition(id)!;
  expect(wait).toMatchObject({ kind: "quota", state: "active" });
  const page = await h.openApp(context);
  const at = await time(page, wait.notBefore);
  for (const [name, width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await openMissions(page);
    await expect(missionsHome(page)).toHaveText("All clear.");
    await expect(page.locator(".shell-home-line")).toHaveText(`Two missions wait for Claude and continue by themselves at ${at}.`);
    await page.screenshot({ path: info.outputPath(`home-${name}.png`) });
    const history = await openHistory(page);
    const paused = history.getByRole("group", { name: "Paused" });
    await expect(paused.getByText(`Continues at ${at}`)).toHaveCount(2);
    await page.screenshot({ path: info.outputPath(`list-${name}.png`) });
    await paused.getByRole("link", { name: /weekly summary/ }).click();
    await expect(note(page)).toHaveText(`Claude is at its limit. It continues by itself at ${at}.`);
    await expect(note(page)).toBeInViewport();
    await expect(page.getByText(/revalidation required/)).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`chat-${name}.png`) });
  }
  // The browser's clock passes the time before the plane wakes it: no time in the past is shown.
  await page.clock.setFixedTime(new Date(Date.parse(wait.notBefore) + 1000));
  await expect(note(page)).toHaveText("Claude is at its limit. It should continue any minute.", { timeout: 20_000 });

  // Every wake finds the limit still there, until the plane stops trying.
  for (let i = 0; i < 6 && h.built.tasks.get(id)!.state !== "WAITING_INPUT"; i++) {
    const { generation, notBefore } = h.built.scheduler.condition(id)!;
    h.clock.current = new Date(Date.parse(notBefore) + 1000);
    h.built.cooldowns.penalize(CLAUDE, "limit", "still at its limit", new Date(h.clock.current.getTime() + 3_600_000).toISOString());
    await h.built.scheduler.tick();
    await expect.poll(() => { const c = h.built.scheduler.condition(id)!; return h.built.tasks.get(id)!.state === "WAITING_INPUT" || (c.state === "active" && c.generation > generation); }, { timeout: 15_000 }).toBe(true);
  }
  expect(h.built.tasks.get(id)).toMatchObject({ state: "WAITING_INPUT" });
  // The plane's clock moved past the end of the first session, so sign in again.
  await page.close();
  const later = await h.openApp(context);
  const stopped = /after 3 tries\. Nothing is scheduled now, so this one needs you\.$/;
  for (const [name, width, height] of sizes) {
    await later.setViewportSize({ width, height });
    await chat(later, id);
    await expect(note(later).getByRole("status")).toHaveText(stopped, { timeout: 20_000 });
    await expect(note(later).getByRole("button", { name: "Try again" })).toBeInViewport();
    await later.screenshot({ path: info.outputPath(`stopped-chat-${name}.png`) });
    await openMissions(later);
    await expect(later.getByRole("region", { name: "Needs you" })).toContainText(/after 3 tries\. Nothing is scheduled now/);
    await later.screenshot({ path: info.outputPath(`stopped-home-${name}.png`) });
  }
});

test("Open all says why a mission waits in the words of its chat, with the record folded and Run now beside it", async ({ context }, info) => {
  const limited = await park("Add a weekly summary page to Zuzim");
  const api = await h.privileged();
  const later = (await (await api.post("/api/tasks", { data: { goal: "Tidy the notes", wait: { kind: "time", notBefore: CONTINUES } } })).json()).taskId as string;
  await h.waitForState(later, "WAITING_RESOURCE");
  const page = await h.openApp(context);
  const at = await time(page, CONTINUES);
  const why = page.getByRole("group", { name: "Why it waits" });
  await page.goto(`${h.origin}/#/missions/${limited}`);
  await expect(why).toContainText(`Claude is at its limit. It continues by itself at ${at}.`);
  await expect(page.locator(".task-detail-toolbar .badge")).toHaveText("Waiting");
  await expect(why).not.toContainText("next check");
  await why.getByText("What was recorded").click();
  await expect(why).toContainText("claude-fake");
  await expect(why).toContainText("next check");
  await page.screenshot({ path: info.outputPath("open-all-limit.png") });
  await page.goto(`${h.origin}/#/missions/${later}`);
  await expect(why).toContainText(`It starts at ${at}.`);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("open-all-time.png") });
  await why.getByRole("button", { name: "Run now" }).click();
  await h.waitForState(later, "COMPLETED");
  await expect(why).toHaveCount(0);
  await api.dispose();
});
