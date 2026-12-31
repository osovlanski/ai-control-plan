/**
 * A mission's work as chapters in the Missions chat: the one being worked on is open, a request folds them all and
 * stays on screen by itself, and a finished mission shows its answer first with every chapter one press away. A real
 * in-process Control Plane and a scripted fake assistant. No credentials and no quota spend.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { FakeAdapter, type FakeScript } from "@agent-plane/adapters";
import type { AssistantId } from "@agent-plane/core";
import { boot, type Harness } from "./harness.js";

const CLAUDE = "personal-claude";
const start = (id: string, tool: string, input: object) => ({ type: "tool.started" as const, summary: tool, payload: { toolUseId: id, tool, input } });
const end = (id: string, output?: string) => ({ type: "tool.completed" as const, summary: "Tool completed", payload: { toolUseId: id, ...(output ? { output } : {}) } });
const SCRIPT: FakeScript = { ok: true, delayMs: 1_200, approvalAfter: 9, events: [
  start("r1", "Read", { file_path: "/work/src/reconcile.ts" }), end("r1"),
  start("r2", "Read", { file_path: "/work/src/report/monthly.ts" }), end("r2"),
  start("e1", "Edit", { file_path: "/work/src/match.ts", old_string: "return a.id === b.id;", new_string: "if (a.currency !== b.currency) return false;\nreturn a.id === b.id;" }), end("e1"),
  start("t1", "Bash", { command: "pnpm test billing" }), end("t1", "18 passed"),
  { type: "message", summary: "x", payload: { text: "The tests pass, so I will clean up." } },
  { type: "message", summary: "x", payload: { text: "שני הדוחות מסכימים עכשיו. פונקציה אחת מתאימה בין החשבוניות, ושני הדוחות משתמשים בה." } },
] };
let root: string, h: Harness;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "chat-chapters-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), "{}");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  h = await boot(4376, "chat-chapters", { [CLAUDE]: { provider: "fake" } }, undefined, c => {
    c.repoAllowlist = [repo];
    c.policy.approvalMode = "prompt-on-escalation";
    c.execution = { harnessModes: { single: true } };
  }, new Map([[CLAUDE, new FakeAdapter(CLAUDE as AssistantId, SCRIPT)]]));
});
test.afterEach(async () => {
  await h.close();
  rmSync(root, { recursive: true, force: true });
});

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
  test(`chapters on a ${name}: open while it works, folded for a request and for the answer`, async ({ context }, info) => {
    const page = await h.openApp(context);
    await page.setViewportSize({ width, height });
    const api = await h.privileged();
    const id = (await (await api.post("/api/tasks", { data: { goal: "לגרום לשני דוחות החיוב להסכים", repoPath: join(root, "repo") } })).json()).taskId as string;
    expect((await api.post(`/api/tasks/${id}/start`, { data: { assistantId: CLAUDE } })).ok()).toBe(true);
    await page.goto(`${h.origin}/#/shell/${id}`);
    const work = page.getByRole("group", { name: "What it did" });
    const chapter = (label: RegExp) => work.getByRole("button", { name: label, expanded: true });

    // It works: the chapter it works in is open, and the edit is there with its code.
    await expect(chapter(/^Changed/)).toBeVisible({ timeout: 20_000 });
    await expect(work.getByRole("region", { name: "Changed" })).toContainText("if (a.currency !== b.currency) return false;");
    await page.screenshot({ path: info.outputPath("1-working.png") });
    expect(await fits(page)).toBe(true);

    // It asks: every chapter folds, and the request is on screen whole, with its command.
    const approval = page.getByRole("group", { name: "Mission approval" });
    await expect(approval).toBeVisible({ timeout: 20_000 });
    await expect(work.locator('[aria-expanded="true"]')).toHaveCount(0);
    await expect(work.getByRole("button", { name: /^Checked Passed/ })).toBeVisible();
    await expect(approval.locator("code")).toHaveText("rm -rf ./dist");
    await expect(approval.getByRole("button", { name: "Approve", exact: true })).toBeInViewport({ ratio: .9 });
    // Reading a chapter does not take the request away, and "Needs you" leads to it.
    await work.getByRole("button", { name: /^Looked 2 files/ }).click();
    await expect(work.getByRole("list", { name: "Files it read" }).getByRole("listitem")).toHaveCount(2);
    await expect(approval).toBeVisible();
    await work.getByRole("button", { name: /^Needs you/ }).click();
    await expect(approval.locator("button").first()).toBeFocused();
    await page.screenshot({ path: info.outputPath("2-needs-you.png") });
    await approval.getByRole("button", { name: "Approve", exact: true }).click();

    // It finished: the answer first, with nothing open and nothing said twice.
    await h.waitForState(id, "COMPLETED");
    await expect(page.locator(".chat-lead")).toHaveText("שני הדוחות מסכימים עכשיו.", { timeout: 20_000 });
    await expect(page.locator(".chat-reply")).toBeInViewport({ ratio: 1 });
    await expect(work.locator('[aria-expanded="true"]')).toHaveCount(0);
    await expect(page.locator(".live-facts")).toHaveText(/^Done · \d+ (seconds?|min)$/);
    await page.screenshot({ path: info.outputPath("3-done.png") });
    // One frame: the title row, the chapters and the box to write in end at the same edge.
    const right = async (selector: string) => { const b = (await page.locator(selector).boundingBox())!; return b.x + b.width; };
    const edge = await right(".chapters-box");
    for (const part of [".shell-mission-bar", ".shell-thread-dock"]) expect(Math.abs(await right(part) - edge), part).toBeLessThan(2);

    // Every chapter opens, one at a time, and closes again.
    await work.getByRole("button", { name: /^Changed 1 file/ }).click();
    await expect(work.getByRole("button", { name: /^match\.ts, \d+ lines added/, pressed: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("4-open.png") });
    expect(await fits(page)).toBe(true);
    await work.getByRole("button", { name: /^Asked 1 time/ }).click();
    await expect(work.locator('[aria-expanded="true"]')).toHaveCount(1);
    await expect(work.getByRole("region", { name: "Asked" })).toContainText("rm -rf ./dist");
    await work.getByRole("button", { name: /^Asked/ }).press("Enter");
    await expect(work.locator('[aria-expanded="true"]')).toHaveCount(0);
    await api.dispose();
  });
}
