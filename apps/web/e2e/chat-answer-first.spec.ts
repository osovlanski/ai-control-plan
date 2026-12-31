/**
 * A finished mission reads like a chat: what you asked, the answer right above the composer, and everything
 * else one press away. Geometry is measured, because "the answer is in the DOM" was true when a phone
 * showed the history instead. A real in-process Control Plane and fake assistants: no quota spend.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { FakeAdapter, type FakeScript } from "@agent-plane/adapters";
import type { AssistantId } from "@agent-plane/core";
import { boot, openHow, type Harness } from "./harness.js";

const CLAUDE = "personal-claude", CODEX = "personal-codex";
const say = (text: string) => ({ type: "message" as const, summary: text.slice(0, 200), payload: { text } });
const LONG = `First line of a long answer.\n\n${Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} of the explanation.`).join("\n\n")}`;
const SCRIPTS: Record<string, FakeScript> = {
  answer: { ok: true, events: [say("1 + 1 = 2.")] },
  long: { ok: true, events: [say(LONG)] },
  working: { ok: true, delayMs: 3_000, events: [
    { type: "tool.started", summary: "Read src/example.ts", payload: { toolUseId: "t1", tool: "Read" } }, say("later"), say("last")] },
};
let root: string, repo: string, h: Harness;

async function start(script: keyof typeof SCRIPTS | null) {
  root = mkdtempSync(join(tmpdir(), "chat-answer-first-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), "{}");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  h = await boot(4342, "chat-answer-first", { [CLAUDE]: { provider: "fake" }, [CODEX]: { provider: "fake" } }, undefined, c => {
    c.repoAllowlist = [repo];
    c.policy.approvalMode = "auto-approve";
    c.execution = { harnessModes: { single: true } };
  }, script ? new Map([[CLAUDE, new FakeAdapter(CLAUDE as AssistantId, SCRIPTS[script])]]) : undefined);
}
test.afterEach(async () => {
  await h.close();
  rmSync(root, { recursive: true, force: true });
});

async function mission(goal: string, until: string | null = "COMPLETED") {
  const api = await h.privileged();
  const created = await api.post("/api/tasks", { data: { goal, repoPath: repo } });
  const id = (await created.json()).taskId as string;
  expect((await api.post(`/api/tasks/${id}/start`, { data: { assistantId: CLAUDE } })).ok()).toBe(true);
  if (until) await h.waitForState(id, until);
  await api.dispose();
  return id;
}

async function open(context: BrowserContext, id: string, width: number, height: number) {
  const page = await h.openApp(context);
  await page.setViewportSize({ width, height });
  await page.goto(`${h.origin}/#/shell/${id}`);
  await expect(page.locator(".mission-conversation")).toBeVisible();
  return page;
}
const composer = (page: Page) => page.getByRole("form", { name: "Continue this chat" });
const panel = (page: Page) => page.getByRole("complementary", { name: "How it got here" });
const box = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;

for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844], ["narrow phone", 320, 640]] as const) {
  test(`1+1 on a ${name}: the answer is on screen, right above the composer, with nothing to scroll past`, async ({ context }, info) => {
    await start("answer");
    for (const older of ["Compare three ways to cache the model catalog", "Plan a floating shelf"]) await mission(older);
    const page = await open(context, await mission("1+1"), width, height);
    await expect(composer(page)).toBeVisible();
    const reply = page.locator(".chat-reply");
    await expect(reply).toHaveText("1 + 1 = 2.");
    await page.screenshot({ path: info.outputPath("answer.png") });
    await expect(reply).toBeInViewport({ ratio: 1 });
    const answer = await box(page, ".chat-reply"), dock = await box(page, ".shell-thread-dock"), line = await box(page, ".live-toggle");
    expect(answer.y).toBeGreaterThanOrEqual(0);
    expect(line.y + line.height).toBeLessThanOrEqual(answer.y);
    expect(dock.y - (answer.y + answer.height)).toBeLessThan(140);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (name === "phone") expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight), "nothing to scroll").toBeLessThanOrEqual(0);
    // The conversation is the question, the answer and one line; the evidence is not in it.
    await expect(page.locator(".mission-conversation")).not.toContainText(/verification|execution|session|0 steps/i);
    await expect(page.locator(".live-facts")).toHaveText(/^Done · (under a second|\d+ seconds?)$/);
    await expect(page.locator(".live-agent")).toHaveText("Claude · fake-1");

    await openHow(page);
    await expect(page.locator(".live-steps")).toContainText("It answered directly. No tools were used and no files changed.");
    await expect(panel(page).getByRole("heading", { name: "Claude" })).toBeVisible();
    await expect(panel(page).getByRole("button", { name: "Close details" })).toBeFocused();
    await page.screenshot({ path: info.outputPath("details.png") });
    await page.keyboard.press("Escape");
    await expect(panel(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "How it got here", exact: true })).toBeFocused();
  });
}

test("on a phone the history slides over the mission and picking one closes it", async ({ context }, info) => {
  await start("answer");
  await mission("Plan a floating shelf");
  const page = await open(context, await mission("1+1"), 390, 844);
  const history = page.getByRole("complementary", { name: "Mission history" });
  await expect(history).toBeHidden();
  await page.getByRole("button", { name: /^All missions/ }).click();
  await expect(history.getByRole("group", { name: "Today" }).getByRole("link")).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("history.png") });
  await page.keyboard.press("Escape");
  await expect(history).toBeHidden();
  await page.getByRole("button", { name: /^All missions/ }).click();
  await history.getByRole("link", { name: /Plan a floating shelf/ }).click();
  await expect(history).toBeHidden();
  await expect(page.getByRole("heading", { name: "Plan a floating shelf" })).toBeVisible();
});

test("a long answer opens at its first line, not at its end", async ({ context }) => {
  await start("long");
  const page = await open(context, await mission("Explain it all"), 1440, 900);
  await expect(composer(page)).toBeVisible();
  await expect(page.getByText("First line of a long answer.")).toBeInViewport();
  await expect(page.locator(".shell-user-goal")).toBeInViewport();
});

test("while it works, the open chapter says what it is doing, and the line does not repeat it", async ({ context }, info) => {
  await start("working");
  const id = await mission("Look around", null);
  const page = await open(context, id, 1440, 900);
  await expect(page.getByRole("button", { name: "Looked Reading files…", expanded: true })).toBeVisible();
  await expect(page.locator(".live-now")).toHaveText("Working on it…");
  await page.screenshot({ path: info.outputPath("working.png") });
  await h.waitForState(id, "COMPLETED");
  await expect(page.locator(".chat-reply")).toHaveText("last", { timeout: 20_000 });
});

test("when one agent fails and another finishes, the chat says so", async ({ context }, info) => {
  await start(null);
  const page = await open(context, await mission("Migrate the settings page [FAKE:FAIL]"), 1440, 900);
  await expect(page.locator(".chat-takeover")).toHaveText("Claude stopped before finishing, so Codex took over.");
  await openHow(page);
  await expect(panel(page).locator(".how-chosen")).toHaveText("Claude stopped before finishing, so Codex took over.");
  await page.screenshot({ path: info.outputPath("takeover.png") });
});
