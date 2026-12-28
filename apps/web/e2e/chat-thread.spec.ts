/**
 * Chat threads (docs/agentic-os-chat-send-plan.md, phase 1; docs/contracts/conversation-v1.md). A real in-process Control
 * Plane with the Composer on, a loopback fake Cockpit and fake assistants: no credentials and no quota spend.
 *
 * A finished mission cannot take input, so its page offers "Continue this chat": the message becomes a new mission in
 * the same thread (D5a), told what the earlier mission did, on the same agent when that agent can take it.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { AssistantId } from "@agent-plane/core";
import { boot, A, B, composerProbe, type Harness, openMissions, openPanel } from "./harness.js";

const C = "fake-c" as AssistantId;
import { fakeCockpit, FAKE_COCKPIT_TOKEN, type FakeCockpit } from "./fake-cockpit.js";

let root: string;
let repo: string;
let cockpit: FakeCockpit;
let h: Harness;
let consoleErrors: string[];

test.beforeEach(async ({ context }, info) => {
  root = mkdtempSync(join(tmpdir(), "chat-thread-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x" }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  });
  git("init", "-q"); git("add", "."); git("commit", "-q", "-m", "init");
  const tokenPath = join(root, "registry-token");
  writeFileSync(tokenPath, `${FAKE_COCKPIT_TOKEN}\n`, { mode: 0o600 });
  cockpit = await fakeCockpit();
  h = await boot(4322, "chat-thread", { [A]: { provider: "fake" }, [B]: { provider: "fake" }, [C]: { provider: "fake", enabled: false } }, undefined, (config) => {
    config.repoAllowlist = [repo];
    // The live-session case must actually hold at approval, not race an auto-approved
    // fake run that can finish before the browser observes the running state.
    config.policy.approvalMode = info.tags.includes("@live-approval") ? "prompt-on-escalation" : "auto-approve";
    config.execution = { harnessModes: { single: true } };
    config.registry.cockpit = { enabled: true, baseUrl: cockpit.url, tokenPath, maxCacheAgeHours: 48 };
    config.composer.enabled = true;
    config.composer.policy.permitAmbient = true;
  });
  consoleErrors = [];
  context.on("page", (page) => {
    page.on("console", (m) => { if (m.type() === "error" && !composerProbe(m) && !/status of 409/.test(m.text())) consoleErrors.push(m.text()); });
    page.on("pageerror", (e) => consoleErrors.push(e.message));
  });
});

test.afterEach(async () => {
  await h.close();
  await cockpit.close();
  rmSync(root, { recursive: true, force: true });
  expect(consoleErrors).toEqual([]);
});

async function composer(context: BrowserContext) {
  const page = await h.openApp(context);
  await openMissions(page);
  const shell = page.getByRole("region", { name: "Mission workspace" });
  const goal = shell.getByRole("textbox", { name: "What should Agentic OS do?" });
  return { page, shell, goal };
}

/** Counts the writes the browser sends, so "once" is observed on the wire and not inferred. */
function countWrites(page: Page) {
  const writes = { create: 0, start: 0 };
  page.on("request", (r) => {
    if (r.method() !== "POST") return;
    const path = new URL(r.url()).pathname;
    if (path === "/api/tasks") writes.create += 1;
    if (/^\/api\/tasks\/[^/]+\/start$/.test(path)) writes.start += 1;
  });
  return writes;
}

const tasksWith = (goal: string) => h.built.tasks.list().filter((t) => t.goal === goal);
const assistantsOf = (taskId: string) =>
  (h.db.prepare("SELECT assistant_id FROM runs WHERE task_id = ? ORDER BY started_at").all(taskId) as Array<{ assistant_id: string }>).map(r => r.assistant_id);

test("a message to a finished mission continues its chat as a new mission on the same agent", async ({ context }, info) => {
  const { page, shell, goal } = await composer(context);
  const writes = countWrites(page);
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  // The first mission is pinned to fake-b, so staying on fake-b afterwards is the thread's doing.
  await goal.fill(`@${B} Add a health endpoint`);
  await goal.press("Enter");
  await expect(page).toHaveURL(/#\/shell\/[^/]+$/);
  const [first] = tasksWith("Add a health endpoint");
  await expect.poll(() => h.built.tasks.get(first!.id)!.state, { timeout: 20_000 }).toBe("COMPLETED");

  // The finished mission's page now offers the chat composer, with the same repository already chosen.
  const reply = shell.getByRole("form", { name: "Continue this chat" });
  await expect(reply).toBeVisible({ timeout: 15_000 });
  await reply.getByRole("button", { name: "Composer options" }).click();
  await expect(reply.getByRole("combobox", { name: "Repository" })).toHaveValue(repo);
  await reply.getByRole("button", { name: "Keyboard shortcuts and send behavior" }).click();
  await expect(reply.getByText("A follow-up is a new mission in this chat")).toBeVisible();
  await reply.getByRole("textbox", { name: "Continue this chat" }).fill("Now add a test for it");
  await reply.getByRole("textbox", { name: "Continue this chat" }).press("Enter");

  await expect.poll(() => tasksWith("Now add a test for it").length).toBe(1);
  const [follow] = tasksWith("Now add a test for it");
  await expect(page).toHaveURL(new RegExp(`#/shell/${follow!.id}$`));
  expect(writes).toEqual({ create: 2, start: 2 });
  const row = h.built.tasks.get(follow!.id)!;
  expect(row.conversation_id).toBe(first!.id);
  expect(row.conversation_digest).toContain("Asked: Add a health endpoint");
  await expect.poll(() => assistantsOf(follow!.id)).toEqual([B]);

  // The new mission's page shows the chat: the earlier mission as a turn above (what you asked and a way
  // back into it), and the route chip says why it stayed on fake-b.
  const thread = shell.getByRole("navigation", { name: "This chat" });
  await thread.getByRole("button", { name: "1 earlier in this chat" }).click();
  await expect(thread.locator(".chat-turn-user")).toHaveText("Add a health endpoint");
  await expect(thread.getByRole("link", { name: "Open mission: Add a health endpoint" })).toHaveAttribute("href", `#/shell/${first!.id}`);
  await expect(shell.getByRole("heading", { name: "Now add a test for it" })).toBeVisible();
  await openPanel(page, "Agent");
  await expect(page.getByRole("group", { name: "Route" })).toContainText(`prefer-same: continuing on ${B}`);
  await expect.poll(() => h.built.tasks.get(follow!.id)!.state, { timeout: 20_000 }).toBe("COMPLETED");
  // Once it finishes, the follow-up can itself be continued, and its own status line says so.
  await expect(shell.getByRole("form", { name: "Continue this chat" })).toBeVisible({ timeout: 15_000 });
  await expect(shell.getByRole("region", { name: "Mission result and verification" })).toContainText("Done");
  await page.screenshot({ path: info.outputPath("chat-thread-continued.png"), fullPage: true });

  // The earlier mission opens in the same chat, with the follow-up now shown below it.
  await thread.getByRole("link", { name: "Open mission: Add a health endpoint" }).click();
  await expect(page).toHaveURL(new RegExp(`#/shell/${first!.id}$`));
  const later = shell.getByRole("navigation", { name: "Later in this chat" });
  await expect(later.locator(".chat-turn-user")).toHaveText("Now add a test for it");
  await expect(later.getByRole("link", { name: "Open mission: Now add a test for it" })).toHaveAttribute("href", `#/shell/${follow!.id}`);
});

test("a running mission keeps the session follow-up line, not the chat composer", { tag: "@live-approval" }, async ({ context }) => {
  const { page, shell, goal } = await composer(context);
  await shell.getByRole("button", { name: "Composer options" }).click();
  await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
  await goal.fill("Rename the config loader [FAKE:APPROVAL]");
  await goal.press("Enter");
  await expect(page).toHaveURL(/#\/shell\/[^/]+$/);
  await expect(shell.getByText("You can write again when the agent finishes.")).toBeVisible({ timeout: 15_000 });
  await expect(shell.getByRole("form", { name: "Continue this chat" })).toHaveCount(0);
});
