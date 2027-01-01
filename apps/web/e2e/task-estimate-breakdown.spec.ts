import { expect, test, type Page } from "@playwright/test";
import type { EstimateBreakdown } from "../src/api.js";
import { A, B, boot, type Harness, openTile } from "./harness.js";

// qcq-06 S4 (Web half): the Usage tab shows the plane's parent estimate, as served, for a task with subtasks.
let h: Harness;
let errors: string[];
test.beforeEach(async ({ context }) => {
  h = await boot(4263, "task-estimate-breakdown", { [A]: { provider: "fake" }, [B]: { provider: "fake" } });
  errors = [];
  context.on("page", page => {
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  });
});
test.afterEach(async () => { await h.close(); expect(errors).toEqual([]); });

const iso = (minutes: number) => new Date(Date.parse("2026-08-01T00:00:00.000Z") + minutes * 60_000).toISOString();

/** An ended task on A: one run of `min` minutes, with a manual handoff to a second run when `handoff` is set. */
function seedEnded(n: number, goal: string, handoff: boolean) {
  const id = `AG-hist${n}`;
  h.db.prepare("INSERT INTO tasks (id, goal, state, profile, envelope, intent_json, created_at, updated_at) VALUES (?, ?, 'COMPLETED', 'auto', '{}', '{}', ?, ?)").run(id, goal, iso(n * 100), iso(n * 100));
  h.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at, ended_at) VALUES (?, ?, ?, 'ENDED_OK', ?, ?)").run(`run_h${n}_0`, id, A, iso(n * 100), iso(n * 100 + 10));
  if (handoff) {
    h.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at, ended_at) VALUES (?, ?, ?, 'ENDED_OK', ?, ?)").run(`run_h${n}_1`, id, B, iso(n * 100 + 15), iso(n * 100 + 20));
    h.db.prepare("INSERT INTO handoffs (id, task_id, from_run_id, to_run_id, trigger, at) VALUES (?, ?, ?, ?, 'manual', ?)").run(`ho_h${n}`, id, `run_h${n}_0`, `run_h${n}_1`, iso(n * 100 + 12));
  }
}

async function open(page: Page, taskId: string) {
  await page.goto(`${h.origin}/#/missions/${taskId}`);
  await openTile(page, "Usage", /^Estimate/);
  await page.getByText("The full estimate", { exact: true }).click();
}

test("a parent shows its subtasks, the overhead and totals as the plane served them; a plain task shows no subtask section", async ({ context }, info) => {
  for (let i = 1; i <= 4; i++) seedEnded(i, `Add a typed helper to the module ${i}`, i <= 2);
  const parent = h.built.tasks.create({ goal: "Ship the typed helpers" }).taskId;
  const api = await h.privileged();
  const made: string[] = [];
  for (const goal of ["Add a typed helper to the scanner", "Add a typed helper to the emitter"]) {
    const res = await api.post(`/api/tasks/${parent}/subtasks`, { data: { goal, ...(made.length ? { wait: { kind: "dependency", dependsOn: [made[0]] } } : {}) } });
    expect(res.status()).toBe(201);
    made.push(((await res.json()) as { taskId: string }).taskId);
  }
  const served = await (await api.get(`/api/tasks/${parent}/estimate/breakdown`)).json() as EstimateBreakdown;
  const plain = h.built.tasks.create({ goal: "Document the parser module" }).taskId;

  const page = await h.openApp(context);
  await open(page, parent);
  const panel = page.getByRole("region", { name: "Subtask estimate", exact: true });
  await expect(panel).toContainText("(advisory parent estimate, 2 subtask(s)");
  await expect(panel).toContainText("parent-estimate/1");
  await expect(panel).toContainText("they are not quartiles of the sum");

  // One table row per served subtask, in the served order, each with the state the plane served.
  const rows = panel.locator("tbody tr");
  await expect(rows).toHaveCount(served.children.length);
  for (const [i, c] of served.children.entries()) {
    await expect(rows.nth(i)).toContainText(c.taskId);
    await expect(rows.nth(i)).toContainText(c.state);
  }
  // Totals are labelled as served: a null total is "unknown", API-equivalent is never labelled spend.
  const totals = panel.getByLabel("Parent estimate totals");
  await expect(totals.locator("div", { has: page.locator("dt", { hasText: /^Duration, critical path$/ }) })).toContainText(served.totals.durationMs.order === "dependency-waits" ? /min|s|unknown/ : "n/a");
  await expect(totals.locator("div", { has: page.locator("dt", { hasText: /^API-equivalent \(not spend\)$/ }) })).toBeVisible();
  // Overhead: planning is not applicable for operator subtasks; handoff is measured from the seeded history.
  const overhead = panel.getByLabel("Parent estimate overhead");
  await expect(overhead.locator("div", { has: page.locator("dt", { hasText: /^planning$/ }) })).toContainText("not applicable (operator-authored decomposition");
  await expect(overhead.locator("div", { has: page.locator("dt", { hasText: /^handoff$/ }) })).toContainText("sample(s)");
  await expect(panel).toContainText("Advisory: nothing here starts, defers or refuses any task.");

  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1100 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`estimate-breakdown-${width}.png`), fullPage: true });
  }

  // A task with no subtasks keeps the Usage tab as it was: no subtask section.
  await open(page, plain);
  await expect(page.getByRole("region", { name: "Task estimate", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Subtask estimate", exact: true })).toHaveCount(0);
  await api.dispose();
});
