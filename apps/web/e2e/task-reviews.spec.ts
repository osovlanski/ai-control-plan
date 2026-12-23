import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { TaskReviews } from "@agent-plane/core";
import { A, B, boot, type Harness } from "./harness.js";

// API 2.48: a real target task and a real review of its commit, by fake assistants, shown in mission detail.
let h: Harness;
let repo: string;
let errors: string[];
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
test.beforeEach(async ({ context }) => {
  repo = mkdtempSync(join(tmpdir(), "task-reviews-repo-"));
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "README"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  h = await boot(4207, "task-reviews", {
    [A]: { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } }, [B]: { provider: "fake", options: { harness: "codex", reviewIsolation: true } },
  }, undefined, (c) => { c.repoAllowlist = [repo]; });
  errors = [];
  context.on("page", page => {
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  });
});
test.afterEach(async () => { await h.close(); rmSync(repo, { recursive: true, force: true }); expect(errors).toEqual([]); });

test("shows the plane's verdict over the reviewer's score, and leads the review mission back to its target", async ({ context }, info) => {
  const report = {
    schema: "review-report/1", summary: "I read the new file.", score: 10, coverage: ["feature.txt"], limitations: ["did not run it"],
    findings: [{ id: "F1", severity: "minor", file: null, line: null, claim: "No test.", failureScenario: "It can break unnoticed.", evidence: "reasoned" },
      { id: "F2", severity: "blocking", file: "feature.txt", line: 1, claim: "Wrong name.", failureScenario: "Every reader sees the wrong name.", evidence: "reasoned" }],
    criteria: [{ id: "C1", status: "met", note: "" }],
  };
  const { taskId } = h.built.tasks.create({ goal: `Add the feature [FAKE:WRITE:feature.txt] [FAKE:REVIEW:${JSON.stringify(report)}]`, repoPath: repo });
  const api = await h.privileged();
  expect((await api.post(`/api/tasks/${taskId}/start`, { data: { assistantId: A } })).ok()).toBe(true);
  await h.waitForState(taskId, "COMPLETED");
  const asked = await api.post(`/api/tasks/${taskId}/reviews`, { data: {} });
  expect(asked.status(), await asked.text()).toBe(201);
  const read = async () => (await (await api.get(`/api/tasks/${taskId}/reviews`)).json() as TaskReviews).reviews[0]!;
  await expect.poll(async () => (await read()).state).toBe("completed");
  const served = await read();
  await api.dispose();

  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/missions/${taskId}`);
  await page.locator(".task-detail").getByRole("button", { name: "Reviews", exact: true }).click();
  const panel = page.getByRole("region", { name: "Mission reviews", exact: true });
  const item = panel.getByRole("listitem", { name: "Review round 1" });
  await expect(item.locator("[data-verdict]")).toHaveText("Changes requested");
  for (const reason of served.verdict.reasons) await expect(item).toContainText(reason);
  await expect(item).toContainText(served.reviewedSha.slice(0, 12));
  await expect(item).toContainText("10 of 10 (trend only, not part of the verdict)");
  await expect(item.locator("[data-severity]").first()).toContainText("Wrong name.");
  await expect(item).toContainText("Yes, another vendor's model");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1100 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`reviews-${width}.png`), fullPage: true });
  }

  await page.goto(`${h.origin}/#/missions/${served.reviewTaskId}`);
  await page.locator(".task-detail").getByRole("button", { name: "Reviews", exact: true }).click();
  await expect(page.getByRole("region", { name: "Mission reviews", exact: true })).toContainText(`This mission is a review of ${taskId}`);
});
