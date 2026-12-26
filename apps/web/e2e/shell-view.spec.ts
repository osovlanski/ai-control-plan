/**
 * Shell view (parts A, B1 and B2): the Overview as a Linux-style shell, driven keyboard-only against the
 * real in-process API. Two fake assistants, one running task, one awaiting approval and one waiting.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCockpit, FAKE_COCKPIT_TOKEN, type FakeCockpit } from "./fake-cockpit.js";
import { expect, test, type Page } from "@playwright/test";
import type { CapabilityManifest } from "@agent-plane/core";
import type { TaskContext } from "../src/api.js";
import { FakeAdapter } from "@agent-plane/adapters";
import { boot, A, B, type Harness } from "./harness.js";

/** A fake that reports one quota window, so the top panel has a bar to draw. */
class QuotaFake extends FakeAdapter {
  override async describe(): Promise<CapabilityManifest> {
    const m = await super.describe();
    return { ...m, core: { ...m.core, limits: [{ window: "5h", usedPercent: 62, source: "provider-api", observedAt: "2026-09-06T12:00:00.000Z" }] } };
  }
}

let h: Harness;
let root: string;
let repo: string;
let cockpit: FakeCockpit;
let ids: { running: string; approval: string; waiting: string };

test.beforeEach(async ({ context: _context }, info) => {
  const composerOn = info.title.startsWith("repository preview");
  root = mkdtempSync(join(tmpdir(), "shell-view-repository-"));
  repo = join(root, "ai-control-plan");
  mkdirSync(repo);
  writeFileSync(join(repo, "README.md"), "Scratch repository.\n");
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init"]]) {
    execFileSync("git", ["-C", repo, ...args]);
  }
  const tokenPath = join(root, "registry-credential");
  writeFileSync(tokenPath, FAKE_COCKPIT_TOKEN, { mode: 0o600 });
  cockpit = await fakeCockpit();
  h = await boot(4199, "shell-view", { [A]: { provider: "fake" }, [B]: { provider: "fake" } }, undefined, config => {
    config.repoAllowlist = [repo];
    config.composer.enabled = composerOn;
    config.composer.policy.permitAmbient = true;
    config.composer.policy.budget = { maxTokens: 50_000 };
    config.registry.cockpit = { enabled: composerOn, baseUrl: cockpit.url, tokenPath, maxCacheAgeHours: 48 };
    config.policy.approvalMode = "prompt-on-escalation";
    config.execution = { harnessModes: { single: true } };
  }, new Map([[A, new QuotaFake(A, { ok: true, delayMs: 600_000, events: [{ type: "message", summary: "Reconciling partitions", payload: { text: "…" } }] })]]));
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
});
test.afterEach(async () => { await h.close(); await cockpit.close(); rmSync(root, { recursive: true, force: true }); });

/** Opens Processes with its table of numbers, or with the tubes it shows first. */
const openShell = async (page: Page, numbers = true) => {
  const toggle = page.getByRole("group", { name: "Overview view" });
  await toggle.getByRole("button", { name: "Processes", exact: true }).focus();
  await page.keyboard.press("Enter");
  if (numbers) await page.getByRole("button", { name: "Show numbers" }).click();
  const shell = page.getByRole("region", { name: "Shell view" });
  await expect(shell).toBeVisible();
  return shell;
};
const rowOf = (page: Page, id: string) => page.getByRole("region", { name: "Process list" }).getByRole("row").filter({ hasText: id });

test("keyboard drive: rows, log, inspector, approve, preview and run, remembered per browser", async ({ context }, info) => {
  const page = await h.openApp(context);
  const shell = await openShell(page);
  const top = shell.getByRole("group", { name: "Repository and agents" });
  const title = page.getByRole("heading", { level: 1 });
  await expect(top).toContainText(`${A} 62%`);
  // The quota bar is drawn by CSS, so a missing glyph cannot hide it.
  const meter = top.getByRole("meter", { name: `${A} quota used` });
  await expect(meter).toHaveAttribute("aria-valuenow", "62");
  expect(await meter.locator(".sv-bar-fill").evaluate(el => el.getBoundingClientRect().width / el.parentElement!.getBoundingClientRect().width))
    .toBeCloseTo(0.62, 1);
  await expect(top).toContainText(`${B} quota unknown`);
  await expect(title).toContainText("One needs you.");

  const list = shell.getByRole("region", { name: "Process list" });
  await expect(list.getByRole("row")).toHaveCount(4);
  // NEEDS-YOU is pinned first and selected by default.
  await expect(list.getByRole("row").nth(1)).toContainText(ids.approval);
  await expect(rowOf(page, ids.approval)).toHaveAttribute("aria-selected", "true");
  await expect(rowOf(page, ids.approval)).toContainText("NEEDS-YOU");
  await expect(rowOf(page, ids.running)).toContainText("RUNNING");
  await expect(rowOf(page, ids.running)).toContainText(A);
  await expect(rowOf(page, ids.waiting)).toContainText("WAITING");
  // MODEL is the resolved model. Repo-less runs have no composition accounting, so TOKENS is unknown.
  await expect(rowOf(page, ids.running)).toContainText("fake-1");
  await expect(rowOf(page, ids.running)).toContainText("unknown");
  const header = list.getByRole("row").first();
  await expect(header).toHaveText(/PID\s*STATE\s*STAGE\s*PHASE\s*ASSIST\s*MODEL\s*TOKENS\s*COST\s*CTX\s*CHECKS\s*AGE\s*GOAL/);
  // PHASE is the provider's activity verbatim: the default fake script reports `planning`, the custom one none.
  const cells = (id: string) => rowOf(page, id).getByRole("cell");
  // STAGE is the plane's stage.value, its rule the cell's title: queued, working, needs-you; never derived here.
  await expect(cells(ids.running).nth(2)).toHaveText("working");
  await expect(cells(ids.running).nth(2)).toHaveAttribute("title", "live-run");
  await expect(cells(ids.approval).nth(2)).toHaveText("needs-you");
  await expect(cells(ids.approval).nth(2)).toHaveAttribute("title", "awaiting-approval");
  await expect(cells(ids.waiting).nth(2)).toHaveText("queued");
  await expect(cells(ids.waiting).nth(2)).toHaveAttribute("title", "wait-condition");
  await expect(cells(ids.approval).nth(3)).toHaveText("planning");
  await expect(cells(ids.running).nth(3)).toHaveText("—");
  // COST follows TOKENS: no composition accounting, so unknown. CHECKS is — while the run is live.
  await expect(cells(ids.running).nth(7)).toHaveText("unknown");
  await expect(cells(ids.running).nth(9)).toHaveText("—");
  // A NEEDS-YOU row names its cause in GOAL's place, the tool from the approval.requested event.
  await expect(cells(ids.approval).nth(11)).toHaveText("approve: shell");
  await expect(cells(ids.approval).nth(11)).toHaveAttribute("title", "Push the release branch [FAKE:APPROVAL]");

  await page.locator("body").click({ position: { x: 1, y: 1 } });
  const log = shell.getByRole("region", { name: "Event log" });
  await expect(log).toContainText("approval.requested");
  await expect(log.getByRole("group", { name: "Focused approval" })).toBeVisible();
  await expect(rowOf(page, ids.approval)).toContainText(B);
  await page.screenshot({ path: info.outputPath("shell-dark-1280.png") });

  await page.keyboard.press("j");
  await expect(rowOf(page, ids.running)).toHaveAttribute("aria-selected", "true");
  await expect(log).toContainText("run.started Fake run started");
  await page.keyboard.press("k");
  await expect(rowOf(page, ids.approval)).toHaveAttribute("aria-selected", "true");

  await page.keyboard.press("Enter");
  await expect(shell.getByRole("region", { name: "Inspector", exact: true })).toBeVisible();
  await expect(shell.getByRole("region", { name: "Selected task inspector" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(shell.getByRole("region", { name: "Event log" })).toBeVisible();

  await page.keyboard.press("?");
  await expect(shell.getByRole("dialog", { name: "Keys" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(shell.getByRole("dialog", { name: "Keys" })).toHaveCount(0);

  await expect(shell.getByRole("group", { name: "Focused approval" })).toBeVisible();
  await page.keyboard.press("a");
  await h.waitForState(ids.approval, "COMPLETED");
  await expect(rowOf(page, ids.approval)).toContainText("COMPLETED");
  await expect(cells(ids.approval).nth(2)).toHaveText("done");
  await expect(cells(ids.approval).nth(2)).toHaveAttribute("title", "terminal");
  await expect(cells(ids.approval).nth(11)).toHaveText("Push the release branch [FAKE:APPROVAL]");
  await expect(title).toContainText("One running.");

  // Keys do not fire from the command line; Esc leaves it.
  await page.keyboard.press("/");
  const cmd = shell.getByRole("textbox", { name: /agentic-os \[.*\]\$/ });
  await expect(cmd).toBeFocused();
  await page.keyboard.type("jk fix the flaky schedule-queue test");
  await expect(cmd).toHaveValue("jk fix the flaky schedule-queue test");
  await expect(rowOf(page, ids.approval)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Tab");
  const preview = shell.getByLabel("Route preview");
  await expect(preview).toContainText("route →");
  const created = h.built.tasks.list().find(t => t.goal === "jk fix the flaky schedule-queue test")!;
  expect(created.state).not.toBe("RUNNING");
  await expect(cmd).toBeFocused();
  await page.screenshot({ path: info.outputPath("shell-preview-1280.png") });
  await page.keyboard.press("Enter");
  await expect(shell.locator(".sv-status")).toContainText(`started ${created.id}`);
  await expect(cmd).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(cmd).not.toBeFocused();

  await page.reload();
  await expect(page.getByRole("region", { name: "Shell view" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Overview view" }).getByRole("button", { name: "Processes", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("tubes: one line of time for each mission, with its state, its cause and its actions", async ({ context }, info) => {
  const page = await h.openApp(context);
  const shell = await openShell(page, false);
  const list = shell.getByRole("region", { name: "Process list" });
  const mission = (id: string) => list.locator(`.sv-mission[data-pid="${id}"]`);
  await expect(list.locator(".sv-mission")).toHaveCount(3);
  // What needs you is first and chosen, and says what it asks for in place of its state.
  await expect(list.locator(".sv-mission").first()).toHaveAttribute("data-pid", ids.approval);
  await expect(mission(ids.approval)).toHaveAttribute("aria-pressed", "true");
  await expect(mission(ids.approval)).toContainText("approve: shell");
  await expect(mission(ids.running)).toContainText("Running");
  await expect(mission(ids.waiting)).toContainText("Waiting");
  await expect(mission(ids.approval).locator(".sv-track i").last()).toHaveAttribute("data-kind", "needs");
  await expect(mission(ids.running).locator(".sv-track i").last()).toHaveAttribute("data-kind", "running");
  await expect(mission(ids.waiting).locator(".sv-track i").last()).toHaveAttribute("data-kind", "waiting");
  // Every tube of a mission that goes on ends at Now, inside its track.
  for (const id of [ids.approval, ids.running, ids.waiting]) {
    const [tube, track] = await Promise.all([mission(id).locator(".sv-track i").last(), mission(id).locator(".sv-track")].map(l => l.boundingBox()));
    expect(Math.abs(tube!.x + tube!.width - track!.x - track!.width)).toBeLessThan(2);
    expect(tube!.x).toBeGreaterThanOrEqual(track!.x - 1);
  }
  await page.screenshot({ path: info.outputPath("tubes-1280.png") });

  // The same keys as in the table; Enter opens the chosen one, also from its own row.
  const actions = shell.getByRole("group", { name: "Mission actions" });
  await mission(ids.waiting).click();
  await expect(actions.getByRole("button", { name: "Run now" })).toBeVisible();
  await expect(actions.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(shell.getByRole("region", { name: "Inspector", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("k");
  await page.keyboard.press("k");
  await expect(mission(ids.approval)).toHaveAttribute("aria-pressed", "true");
  await actions.getByRole("button", { name: "Approve" }).click();
  await h.waitForState(ids.approval, "COMPLETED");
  await expect(mission(ids.approval)).toContainText("Done");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("One running.");

  // The table is one press away, and this browser remembers it.
  await page.getByRole("button", { name: "Show numbers" }).click();
  await expect(list.getByRole("row")).toHaveCount(4);
  await page.reload();
  await expect(page.getByRole("button", { name: "Hide numbers" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Hide numbers" }).click();
  await expect(list.locator(".sv-mission")).toHaveCount(3);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(shell.getByRole("textbox", { name: /agentic-os/ })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("tubes-390.png"), fullPage: true });
});

test("detail tabs: keyboard 1 to 4, Enter and Esc, from the plane's own reads", async ({ context }, info) => {
  const api = await h.privileged();
  // A checkpoint on the running task gives the files tab something to list.
  const made = await api.post(`/api/tasks/${ids.running}/checkpoint`);
  expect(made.ok()).toBe(true);
  // The plane's K9 read, scripted at the route as operator-closure.spec does: the fake's own observation needs a sampler tick.
  const observation: TaskContext = {
    status: "known", sessionId: "es_tabs",
    observation: { sequence: 2, observedAt: "2026-11-06T07:00:00Z", occupancyTokens: 82_000, occupancySource: "provider-reported",
      effectiveWindowTokens: 180_000, effectiveWindowSource: "provider-reported", pressure: 0.46, freshness: "live",
      breakdown: [{ category: "system", tokens: 4_000 }, { category: "messages", tokens: 78_000 }] },
    autoCompaction: { observed: true, count: 1 },
  };
  await context.route(`**/api/tasks/${ids.running}/context`, route => route.fulfill({ json: observation }));
  const page = await h.openApp(context);
  const shell = await openShell(page);
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  const tabs = shell.getByRole("tablist", { name: "Detail tabs" });
  const selected = () => tabs.locator('[aria-selected="true"]');
  await expect(selected()).toHaveText(/Log\s*1/);
  await expect(shell.getByRole("region", { name: "Event log" })).toContainText("approval.requested");

  // Select the running task, then 2: verify. The task's run has not ended, so there is no result yet, and nothing is invented.
  await page.keyboard.press("j");
  await expect(rowOf(page, ids.running)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("2");
  await expect(selected()).toHaveText(/Checks\s*2/);
  const verify = shell.getByRole("region", { name: "Verification" });
  await expect(verify).toBeVisible();
  await expect(verify).toContainText("no verification result yet");
  await page.screenshot({ path: info.outputPath("tabs-verify-1280.png") });

  // 3: files. Branch, changed files and the checkpoint with its git ref.
  await page.keyboard.press("3");
  await expect(selected()).toHaveText(/Files\s*3/);
  const files = shell.getByRole("region", { name: "Files" });
  await expect(files).toContainText("branch");
  await expect(files.getByRole("list", { name: "Checkpoints" }).getByRole("listitem")).toHaveCount(1);
  await expect(files.getByRole("list", { name: "Checkpoints" })).toContainText((await made.json()).id);

  // 4: ctx. The scripted 0.46 observation, shown as the plane sent it.
  await page.keyboard.press("4");
  await expect(selected()).toHaveText(/Context\s*4/);
  const ctx = shell.getByRole("region", { name: "Context" });
  await expect(ctx.getByLabel("Context observation")).toContainText("46%");
  await expect(ctx.getByLabel("Context observation")).toContainText("provider-reported");
  await expect(ctx.getByLabel("Context observation")).toContainText("live");
  await expect(ctx.getByLabel("Context observation")).toContainText("observed ×1");
  await expect(ctx.getByRole("list", { name: "Context breakdown" })).toContainText("messages 78k");
  // The CTX column reads the same observation.
  await expect(rowOf(page, ids.running).getByRole("cell").nth(8)).toHaveText("46%");
  // Stale: the percent stays but is dimmed, as in the column.
  observation.observation!.freshness = "stale";
  await expect(ctx.getByLabel("Context observation")).toContainText("stale", { timeout: 10_000 });
  await page.screenshot({ path: info.outputPath("tabs-ctx-1280.png") });

  // The tab holds while the selection moves; the other task has its own ctx read.
  await page.keyboard.press("j");
  await expect(selected()).toHaveText(/Context\s*4/);
  await page.keyboard.press("k");

  // Enter opens the Inspector from any tab; a number key leaves it for that tab; Esc goes back, then to the log.
  await page.keyboard.press("Enter");
  await expect(shell.getByRole("region", { name: "Inspector", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(shell.getByRole("region", { name: "Context" })).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.press("2");
  await expect(shell.getByRole("region", { name: "Verification" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(selected()).toHaveText(/Log\s*1/);
  await expect(shell.getByRole("region", { name: "Event log" })).toBeVisible();

  // Keys do not fire from the command line.
  await page.keyboard.press("/");
  await page.keyboard.type("3 files");
  await expect(selected()).toHaveText(/Log\s*1/);
  await page.keyboard.press("Escape");
  // The help names the tab keys.
  await page.keyboard.press("?");
  await expect(shell.getByRole("dialog", { name: "Keys" })).toContainText("detail tab: log, checks, files, context");
  await page.keyboard.press("Escape");
  await api.dispose();
});

test("deny and cancel confirm inline; n backs out", async ({ context }) => {
  const page = await h.openApp(context);
  const shell = await openShell(page);
  await expect(rowOf(page, ids.approval)).toHaveAttribute("aria-selected", "true");
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  await expect(shell.getByRole("group", { name: "Focused approval" })).toBeVisible();
  const status = shell.locator(".sv-status");
  await page.keyboard.press("d");
  await expect(status).toContainText("deny ");
  await expect(status.getByRole("button", { name: "Yes" })).toBeVisible();
  await page.keyboard.press("n");
  await expect(status).toContainText("deny not sent");
  expect(h.built.tasks.get(ids.approval)?.state).toBe("RUNNING");
  await page.keyboard.press("d");
  await page.keyboard.press("y");
  await h.waitForState(ids.approval, "FAILED");

  await page.keyboard.press("j");
  await page.keyboard.press("j");
  const target = await shell.getByRole("region", { name: "Process list" }).locator('[aria-selected="true"] .sv-pid').innerText();
  const id = target.replace(/^▸\s*/, "").trim();
  expect([ids.running, ids.waiting]).toContain(id);
  await page.keyboard.press("c");
  await expect(status).toContainText(`cancel ${id}?`);
  await page.keyboard.press("Escape");
  await expect(status).toContainText("cancel not sent");
  await page.keyboard.press("c");
  await page.keyboard.press("y");
  await h.waitForState(id, "CANCELLED");
});

test("command parity, fail-closed input, and touch controls at 390px", async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.setViewportSize({ width: 390, height: 844 });
  const shell = await openShell(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(shell.getByRole("region", { name: "Process list" }).getByRole("row")).toHaveCount(4);
  const shortcuts = shell.getByRole("navigation", { name: "Shell shortcuts" });
  await expect(shortcuts.getByRole("button", { name: "New goal" })).toBeVisible();
  for (const label of ["Tasks", "Inbox", "Help"]) await expect(shortcuts.getByRole("button", { name: label })).toBeVisible();
  const actions = shell.getByRole("group", { name: "Mission actions" });
  for (const label of ["Approve", "Deny", "Stop", "Inspect", "Open mission"]) await expect(actions.getByRole("button", { name: label })).toBeVisible();
  const heights = await shell.locator(".sv-shortcuts button, .sv-acts button, .sv-tab").evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height));
  expect(heights.every(height => height >= 44)).toBe(true);

  const cmd = shell.getByRole("textbox", { name: /agentic-os/ });
  await cmd.fill(":task ap");
  await cmd.press("Tab");
  await expect(cmd).toHaveValue(":task approve");
  await cmd.fill(":task ls");
  await cmd.press("Enter");
  await expect(shell.locator(".sv-status")).toContainText("3 tasks · 1 need you");
  await cmd.fill(":task show ");
  await page.keyboard.type(ids.approval);
  await cmd.press("Enter");
  await expect(shell.getByRole("region", { name: "Inspector", exact: true })).toBeVisible();
  await expect(shell.getByRole("region", { name: "Selected task inspector" })).toContainText(ids.approval);
  await expect(actions.getByRole("button", { name: "Approve" })).toBeEnabled();

  await cmd.fill(":task deny");
  await cmd.press("Enter");
  await expect(shell.locator(".sv-status")).toContainText("deny ");
  expect(h.built.tasks.get(ids.approval)?.state).toBe("RUNNING");
  await shell.locator(".sv-status").getByRole("button", { name: "No" }).click();
  await expect(shell.locator(".sv-status")).toContainText("deny not sent");
  await actions.getByRole("button", { name: "Approve" }).click();
  await h.waitForState(ids.approval, "COMPLETED");

  const countBeforeRefusal = h.built.tasks.list().length;
  await cmd.fill(":ssh production rm -rf /");
  await cmd.press("Enter");
  await expect(shell.locator(".sv-status")).toContainText("Unsupported or incomplete command");
  await expect(shell.locator(".sv-status")).toContainText("No task was created");
  expect(h.built.tasks.list()).toHaveLength(countBeforeRefusal);

  // Give the quick fake more observed headroom than the long-running fake-a (62% used).
  h.db.prepare(
    `INSERT INTO quota_snapshots (assistant_id, window, used_percent, source, observed_at)
     VALUES (?, '5h', 20, 'provider-api', ?)`,
  ).run(B, h.clock.current.toISOString());

  await shortcuts.getByRole("button", { name: "New goal" }).click();
  await expect(cmd).toBeFocused();
  await cmd.fill(":task new Mobile shell parity check");
  await cmd.press("Enter");
  await expect(shell.getByLabel("Route preview")).toContainText(`route → ${B}`);
  const created = h.built.tasks.list().find(task => task.goal === "Mobile shell parity check");
  expect(created).toBeDefined();
  expect(created!.state).not.toBe("RUNNING");
  await cmd.press("Enter");
  await expect(shell.locator(".sv-status")).toContainText(`started ${created!.id} on ${B}`);
  await h.waitForState(created!.id, "COMPLETED");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("shell-command-390.png"), fullPage: true });
});

for (const scheme of ["light", "dark"] as const) test(`follows the ${scheme} setting of the device at 1280 and 390`, async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.emulateMedia({ colorScheme: scheme });
  const shell = await openShell(page);
  await expect(rowOf(page, ids.running)).toContainText(A);
  await expect(shell.getByRole("region", { name: "Event log" })).toContainText("approval.requested");
  // Mist in light, Abyss in dark (styles/themes.css), for the page and the shell alike.
  const background = scheme === "light" ? "rgb(220, 235, 231)" : "rgb(6, 25, 30)";
  await expect(page.locator("body")).toHaveCSS("background-color", background);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 860 });
    await expect(shell.getByRole("textbox", { name: /agentic-os \[.*\]\$/ })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // At phone width only PID, STATE, TOKENS and GOAL stay; the rest move into the detail pane header.
    const visible = await shell.getByRole("region", { name: "Process list" }).locator("th").evaluateAll(ths =>
      ths.filter(th => getComputedStyle(th).display !== "none").map(th => th.textContent));
    expect(visible).toEqual(width === 390 ? ["PID", "STATE", "TOKENS", "GOAL"] : ["PID", "STATE", "STAGE", "PHASE", "ASSIST", "MODEL", "TOKENS", "COST", "CTX", "CHECKS", "AGE", "GOAL"]);
    const meta = shell.getByLabel("Selected process");
    if (width === 390) await expect(meta).toContainText("phase planning");
    else await expect(meta).toBeHidden();
    await page.screenshot({ path: info.outputPath(`shell-${scheme}-${width}.png`), fullPage: true });
  }
});


test("repository preview binds a composed run and cap; changing repository invalidates it", async ({ context }) => {
  const page = await h.openApp(context);
  const shell = await openShell(page);
  const picker = shell.getByRole("combobox", { name: "Repository", exact: true });
  const cmd = shell.getByRole("textbox", { name: /agentic-os/ });
  await expect(cmd).toHaveAccessibleName("agentic-os [no repo: route only]$");
  await picker.selectOption(repo);
  await expect(cmd).toHaveAccessibleName("agentic-os [ai-control-plan]$");
  await page.reload();
  await expect(picker).toHaveValue(repo);
  await cmd.fill("Inspect the scratch repository");
  await cmd.press("Tab");
  const composition = shell.getByRole("region", { name: "Composition preview" });
  await expect(composition).toContainText("Composed.");
  await expect(composition.locator(".comp-stage")).toHaveCount(6);
  await expect(composition).toContainText("50,000");
  const created = h.built.tasks.list().find(t => t.goal === "Inspect the scratch repository")!;
  const api = await h.privileged();
  const preview = await (await api.post(`/api/tasks/${created.id}/compose`, { data: {} })).json();
  await cmd.press("Enter");
  await expect(shell.locator(".sv-status")).toContainText(`started ${created.id}`);
  const detail = await (await api.get(`/api/tasks/${created.id}`)).json();
  expect(detail.repo_path).toBe(repo);
  expect(detail.runs).toHaveLength(1);
  const budget = await (await api.get(`/api/tasks/${created.id}/composition/budget`)).json();
  expect(budget.latestRevision.caps.max_tokens).toBe(50_000);
  const history = await (await api.get(`/api/tasks/${created.id}/composition`)).json();
  expect(history.attempts.at(-1).compositionDigest).toBe(preview.compositionDigest);
  await cmd.fill("A new preview");
  await cmd.press("Tab");
  await expect(composition).toBeVisible();
  await picker.selectOption("");
  await expect(composition).toHaveCount(0);
  await cmd.press("Tab");
  await expect(shell.getByLabel("Route preview")).toBeVisible();
  const routeOnly = h.built.tasks.list().filter(t => t.goal === "A new preview");
  expect(routeOnly).toHaveLength(2);
  expect(routeOnly.filter(t => t.repo_path === repo)).toHaveLength(1);
  await api.dispose();
});

test("Missions in the rail keeps the legacy shell route and its alias", async ({ context }, info) => {
  const page = await h.openApp(context);
  await page.getByRole("navigation", { name: "System" }).getByRole("link", { name: "Missions", exact: true }).click();
  await expect(page).toHaveURL(/#\/shell$/);
  await page.evaluate(() => { location.hash = "/mission"; });
  await expect(page).toHaveURL(/#\/mission$/);
  await expect(page.getByRole("region", { name: "Mission workspace" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("mission-mode.png"), fullPage: true });
  await page.evaluate(() => { location.hash = "/shell"; });
  await expect(page.getByRole("region", { name: "Mission workspace" })).toBeVisible();
  await expect(page).toHaveTitle("Missions · Agentic OS");
});
