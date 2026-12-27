/**
 * The agent's steps in the Missions chat, while it works and after: folded to one line, shown in place with the
 * code, folded again when the answer comes. A real in-process Control Plane and a scripted fake assistant whose
 * events have the shape the Claude and Codex adapters emit. No credentials and no quota spend.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { FakeAdapter, type FakeScript } from "@agent-plane/adapters";
import type { AssistantId, NormalizedEvent, RunHandle, RunSpec } from "@agent-plane/core";
import { boot, type Harness } from "./harness.js";

const CLAUDE = "personal-claude";
const FILE = "/work/apps/web/src/shell/chat-turn.test.ts";
const SCRIPT: FakeScript = { ok: true, delayMs: 1_500, events: [
  { type: "message", summary: "x", payload: { kind: "reasoning", text: "I'll look for where the chat picks the answer. Then I'll check whether a summary that comes last could be picked." } },
  { type: "tool.started", summary: "Read", payload: { toolUseId: "r", tool: "Read", input: { file_path: "/work/apps/web/src/shell/chat-turn.ts" } } },
  { type: "tool.completed", summary: "Tool completed", payload: { toolUseId: "r" } },
  { type: "tool.started", summary: "Edit", payload: { toolUseId: "e", tool: "Edit", input: { file_path: FILE,
    old_string: 'describe("chatTurn", () => {', new_string: 'describe("chatTurn", () => {\n  it("never shows a thinking summary as the answer", () => {\n    const events = [ev("message", { text: "2" }), ev("message", { text: "Hm", kind: "reasoning" })];\n    expect(chatTurn(events, true).reply?.text).toBe("2");\n  });' } } },
  { type: "tool.completed", summary: "Tool completed", payload: { toolUseId: "e" } },
  { type: "file.changed", summary: `update ${FILE}`, payload: { path: FILE, kind: "update", tool: "Edit" } },
  { type: "tool.started", summary: "Bash", payload: { toolUseId: "b", tool: "Bash", input: { command: "pnpm vitest run chat-turn.test.ts > test-notes.md", description: "Run the chat tests" } } },
  { type: "tool.completed", summary: "Tool completed", payload: { toolUseId: "b", output: "✓ chat-turn.test.ts (12 tests)\n\nTest Files  1 passed" } },
  { type: "message", summary: "x", payload: { text: "הוספתי בדיקה שסיכום חשיבה לא מוצג כתשובה. כל הבדיקות עוברות." } },
] };
/** The fake writes no files. A real command does, and the plane then finds the file by itself. */
class WritingAdapter extends FakeAdapter {
  private workdir = "";
  override start(run: RunSpec) { this.workdir = run.workdir; return super.start(run); }
  override async *events(handle: RunHandle): AsyncIterable<NormalizedEvent> {
    for await (const event of super.events(handle)) {
      if (event.type === "tool.completed" && event.payload?.toolUseId === "b") writeFileSync(join(this.workdir, "test-notes.md"), "# Test notes\n\n12 tests passed.\n");
      yield event;
    }
  }
}
let root: string, h: Harness;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "chat-live-steps-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), "{}");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  h = await boot(4352, "chat-live-steps", { [CLAUDE]: { provider: "fake" } }, undefined, c => {
    c.repoAllowlist = [repo];
    c.policy.approvalMode = "auto-approve";
    c.execution = { harnessModes: { single: true } };
  }, new Map([[CLAUDE, new WritingAdapter(CLAUDE as AssistantId, SCRIPT)]]));
});
test.afterEach(async () => {
  await h.close();
  rmSync(root, { recursive: true, force: true });
});

for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
  test(`steps on a ${name}: one line, then the code in place, then the answer first`, async ({ context }, info) => {
    const page = await h.openApp(context);
    await page.setViewportSize({ width, height });
    const api = await h.privileged();
    const id = (await (await api.post("/api/tasks", { data: { goal: "תוסיף בדיקה שסיכום חשיבה אף פעם לא מוצג בצ'אט בתור התשובה", repoPath: join(root, "repo") } })).json()).taskId as string;
    expect((await api.post(`/api/tasks/${id}/start`, { data: { assistantId: CLAUDE } })).ok()).toBe(true);
    await page.goto(`${h.origin}/#/shell/${id}`);
    const toggle = page.getByRole("button", { name: /(Show|Hide) steps/ }), steps = page.getByRole("list", { name: "Agent steps" });

    // Folded by default: one line, with a clock that runs.
    await expect(page.locator(".live-now")).toHaveText(/^(Thinking|Reading chat-turn\.ts|Working on it)…$/);
    // A run records the real time; the harness holds the browser at a fixed one.
    const { runs } = await (await api.get(`/api/tasks/${id}`)).json() as { runs: { started_at: string }[] };
    await page.clock.setFixedTime(Date.parse(runs[0]!.started_at) + 12_000);
    await expect(page.locator(".live-clock")).toHaveText("12 s");
    await expect(steps).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("1-folded.png") });

    // Shown in place: the newest code is open by itself.
    await toggle.click();
    const edit = steps.getByRole("listitem").filter({ hasText: "Edited chat-turn.test.ts" });
    await expect(edit).toContainText("+4", { timeout: 20_000 });
    await expect(edit.locator(".is-added")).toHaveCount(4);
    await expect(edit.locator(".is-added").first()).toContainText("never shows a thinking summary as the answer");
    await page.screenshot({ path: info.outputPath("2-open.png") });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // Finished: the steps fold and the answer comes first.
    await h.waitForState(id, "COMPLETED");
    await expect(page.locator(".chat-reply")).toContainText("כל הבדיקות עוברות", { timeout: 20_000 });
    await expect(steps).toHaveCount(0);
    await expect(page.locator(".live-facts")).toHaveText(/^Done · \d+ seconds/);
    await expect(page.getByRole("button", { name: "Changed 2 files", exact: true })).toBeVisible();
    await expect(page.locator(".chat-reply")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("3-done.png") });

    // Every step opens on its own, and the full record is one press further.
    await toggle.click();
    await expect(steps.getByRole("listitem")).toHaveCount(5);
    await expect(steps.locator(".live-code")).toHaveCount(0);
    // What the command wrote is a step of its own, with its lines.
    await steps.getByRole("button", { name: /Edited test-notes\.md/ }).click();
    await expect(steps.locator(".live-code .is-added")).toHaveCount(3);
    await expect(steps.locator(".live-code")).toContainText("12 tests passed.");
    await page.screenshot({ path: info.outputPath("5-command-file.png") });
    await steps.getByRole("button", { name: /Edited test-notes\.md/ }).click();
    await steps.getByRole("button", { name: /Run the chat tests/ }).click();
    await expect(steps.locator(".live-code")).toContainText("$ pnpm vitest run chat-turn.test.ts > test-notes.md");
    await expect(steps.locator(".live-code")).toContainText("Test Files  1 passed");
    await steps.getByRole("button", { name: /I'll look for where/ }).click();
    await expect(steps).toContainText("could be picked");
    await page.screenshot({ path: info.outputPath("4-done-open.png"), fullPage: true });

    // The choice made while it worked is kept for the next run; a finished mission still opens folded.
    expect(await page.evaluate(() => localStorage.getItem("aos.chat.steps-open"))).toBe("1");
    await page.reload();
    await expect(page.locator(".live-facts")).toBeVisible();
    await expect(steps).toHaveCount(0);
  });
}
