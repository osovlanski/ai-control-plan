/**
 * The agent's thinking summary in the Missions chat. A real in-process Control Plane and a fake
 * assistant whose `[FAKE:THINKING]` run emits a `message` with `kind: "reasoning"`, the shape the
 * Claude adapter forwards a thinking block as. No credentials and no quota spend.
 *
 * The thinking folds with the steps under "Show steps", labelled Thinking, and is never the reply.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boot, A, type Harness } from "./harness.js";

const THOUGHT = "The ask is small. I'll look at src first, make the change, then run the tests.";
let root: string;
let repo: string;
let h: Harness;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "chat-reasoning-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), "{}");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  h = await boot(4324, "chat-reasoning", { [A]: { provider: "fake" } }, undefined, (c) => {
    c.repoAllowlist = [repo];
    c.policy.approvalMode = "auto-approve";
  });
});

test.afterEach(async () => {
  await h.close();
  rmSync(root, { recursive: true, force: true });
});

test("thinking folds with the steps, labelled, and the reply stays the agent's answer", async ({ context }) => {
  const api = await h.privileged();
  const created = await api.post("/api/tasks", { data: { goal: "Tidy the example [FAKE:THINKING]", repoPath: repo } });
  expect(created.ok()).toBe(true);
  const taskId = (await created.json()).taskId as string;
  expect((await api.post(`/api/tasks/${taskId}/start`, { data: { assistantId: A } })).ok()).toBe(true);
  await h.waitForState(taskId, "COMPLETED");

  // Stored by the plane as an ordinary message event, marked as reasoning.
  const events = await (await api.get(`/api/tasks/${taskId}/events`)).json() as Array<{ type: string; payload: unknown }>;
  const messages = events.filter(e => e.type === "message").map(e => typeof e.payload === "string" ? JSON.parse(e.payload) : e.payload);
  expect(messages[0]).toEqual({ text: THOUGHT, kind: "reasoning" });

  const page = await h.openApp(context);
  await page.evaluate(id => { window.location.hash = `#/shell/${id}`; }, taskId);
  const reply = page.locator(".chat-reply");
  await expect(reply).toContainText("Done — change applied and tests pass");
  await expect(reply).not.toContainText(THOUGHT);

  const steps = page.locator("details.chat-activity");
  await expect(steps.locator("> summary")).toContainText("Show steps");
  const thinking = steps.locator(".chat-step-reasoning");
  await expect(thinking).toBeHidden();
  await steps.locator("> summary").click();
  await expect(thinking).toBeVisible();
  await expect(thinking.locator(".chat-step-label")).toHaveText("Thinking");
  await expect(thinking).toContainText(THOUGHT);
  // The agent's own earlier note is still a step, without the Thinking label.
  await expect(steps.locator(".chat-step-thought:not(.chat-step-reasoning)")).toContainText("Planning the change");
  if (process.env.REASONING_SHOT) await page.screenshot({ path: process.env.REASONING_SHOT, fullPage: true });
});
