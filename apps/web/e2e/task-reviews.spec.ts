import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { TaskReviews } from "@agent-plane/core";
import { A, B, boot, type Harness, openTile } from "./harness.js";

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
    [A]: { provider: "fake", options: { harness: "claude-code", reviewIsolation: true } }, [B]: { provider: "fake", options: { harness: "codex", reviewIsolation: true, modelEffort: true, models: [{ id: "default" }, { id: "gpt-6.2-sol" }] } },
  }, undefined, (c) => { c.repoAllowlist = [repo]; c.execution.harnessModes.single = true; c.models.selection.applyEffort = true; });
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
  await openTile(page, "Checks");
  const panel = page.getByRole("region", { name: "Mission reviews", exact: true });
  const item = panel.getByRole("listitem", { name: "Review round 1" });
  await expect(item.locator("[data-verdict]")).toHaveText("Changes requested");
  for (const reason of served.verdict.reasons) await expect(item).toContainText(reason);
  await expect(item).toContainText(served.reviewedSha.slice(0, 12));
  await expect(item).toContainText("10 of 10 (trend only, not part of the verdict)");
  await expect(item.locator("[data-severity]").first()).toContainText("Wrong name.");
  await expect(item).toContainText("Yes, another vendor's model");
  await expect(item).toContainText("gpt-6.2-sol, medium effort");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1100 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`reviews-${width}.png`), fullPage: true });
  }

  await page.goto(`${h.origin}/#/missions/${served.reviewTaskId}`);
  await openTile(page, "Checks");
  await expect(page.getByRole("region", { name: "Mission reviews", exact: true })).toContainText(`This mission is a review of ${taskId}`);
});

test("a person asks for a review, sends its findings back to be fixed, and reviews the fix", async ({ context }, info) => {
  const report = {
    schema: "review-report/1", summary: "One word is wrong.", score: 8, coverage: ["feature.txt"], limitations: [], criteria: [{ id: "C1", status: "met", note: "" }],
    findings: [{ id: "F1", severity: "blocking", file: "feature.txt", line: 1, claim: "Wrong name.", failureScenario: "Every reader sees the wrong name.", evidence: "reasoned" }],
  };
  const { taskId } = h.built.tasks.create({ goal: `Add the feature [FAKE:WRITE:feature.txt] [FAKE:REVIEW:${JSON.stringify(report)}]`, repoPath: repo });
  const api = await h.privileged();
  expect((await api.post(`/api/tasks/${taskId}/start`, { data: { assistantId: A } })).ok()).toBe(true);
  await h.waitForState(taskId, "COMPLETED");

  const page = await h.openApp(context);
  const reviewsTab = () => openTile(page, "Checks");
  const panel = page.getByRole("region", { name: "Mission reviews", exact: true });
  await page.goto(`${h.origin}/#/missions/${taskId}`);
  await reviewsTab();
  const ask = panel.getByRole("group", { name: "Review once" });
  await ask.getByRole("button", { name: "Review once" }).click();
  await ask.getByRole("button", { name: "Not now" }).click(); // the first press starts nothing
  expect((await (await api.get(`/api/tasks/${taskId}/reviews`)).json() as TaskReviews).reviews).toEqual([]);
  await ask.getByRole("button", { name: "Review once" }).click();
  await ask.getByRole("button", { name: "Confirm start" }).click();
  await expect(panel.locator("[data-verdict]")).toHaveText("Changes requested", { timeout: 20_000 }); // the panel re-reads by itself

  const fix = panel.getByRole("group", { name: "Fix the findings" });
  await fix.getByRole("button", { name: "Fix the findings" }).click();
  await expect(fix).toContainText(`${A} fixes its own work`);
  await page.setViewportSize({ width: 390, height: 1100 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.screenshot({ path: info.outputPath("fix-confirm.png"), fullPage: true });
  await fix.getByRole("button", { name: "Confirm start" }).click();
  await expect(panel.getByText("Fix mission")).toBeVisible();
  await expect(fix).toHaveCount(0); // one fix per review
  const { fix: made, reviewedSha } = (await (await api.get(`/api/tasks/${taskId}/reviews`)).json() as TaskReviews).reviews[0]!;
  await h.waitForState(made!.taskId, "COMPLETED");
  expect(execFileSync("git", ["-C", repo, "rev-parse", `task/${made!.taskId}~1`]).toString().trim()).toBe(reviewedSha);
  await api.dispose();

  await panel.getByRole("link", { name: made!.taskId }).click();
  await expect(page.locator(".task-detail-id")).toHaveText(made!.taskId);
  await reviewsTab();
  await expect(panel).toContainText(`This mission fixes what round 1 found in ${taskId}`);
  await panel.getByRole("button", { name: "Review once" }).click();
  await panel.getByRole("button", { name: "Confirm start" }).click();
  await expect(panel.getByRole("listitem", { name: "Review round 2" })).toContainText("Fixed since round 1: feature.txt:1: Wrong name.");
  await page.screenshot({ path: info.outputPath("fix-round-2.png"), fullPage: true });
});

test("one approval reviews, fixes and reviews again, and says where and why it stopped", async ({ context }, info) => {
  // Every review of this goal reports the same blocking finding, so the fix never helps.
  const report = {
    schema: "review-report/1", summary: "One word is wrong.", score: 8, coverage: ["feature.txt"], limitations: [], criteria: [{ id: "C1", status: "met", note: "" }],
    findings: [{ id: "F1", severity: "blocking", file: "feature.txt", line: 1, claim: "Wrong name.", failureScenario: "Every reader sees the wrong name.", evidence: "reasoned" }],
  };
  const { taskId } = h.built.tasks.create({ goal: `Add the feature [FAKE:WRITE:feature.txt] [FAKE:REVIEW:${JSON.stringify(report)}]`, repoPath: repo });
  const api = await h.privileged();
  expect((await api.post(`/api/tasks/${taskId}/start`, { data: { assistantId: A } })).ok()).toBe(true);
  await h.waitForState(taskId, "COMPLETED");

  const page = await h.openApp(context);
  const panel = page.getByRole("region", { name: "Mission reviews", exact: true });
  await page.goto(`${h.origin}/#/missions/${taskId}`);
  await openTile(page, "Checks");
  const ask = panel.getByRole("group", { name: "Review until it passes" });
  await ask.getByRole("button", { name: "Review until it passes" }).click();
  await expect(ask).toContainText("up to 3 reviews");
  await page.screenshot({ path: info.outputPath("loop-confirm.png"), fullPage: true });
  await ask.getByRole("button", { name: "Confirm start" }).click();
  const line = panel.getByRole("group", { name: "Review loop" });
  await expect(line).toHaveAttribute("data-loop", "stopped", { timeout: 30_000 }); // the panel re-reads by itself
  await expect(line).toContainText("Stopped: a fix left as many blocking findings as before · 2 of 3 reviews started");
  const { loop, reviews } = await (await api.get(`/api/tasks/${taskId}/reviews`)).json() as TaskReviews;
  expect(loop!.tipTaskId).toBe(reviews[0]!.fix!.taskId);
  await expect(line.getByRole("link", { name: loop!.tipTaskId })).toBeVisible();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1100 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`loop-stopped-${width}.png`), fullPage: true });
  }
  await api.dispose();
});
