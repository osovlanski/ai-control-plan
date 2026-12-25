/**
 * What an agent waits for, in the Missions chat: a question that a person answers there, and "always" for one run with
 * its way back. A real in-process Control Plane and the fake assistant; no credentials and no quota spend.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { boot, A, type Harness } from "./harness.js";

let root: string;
let repo: string;
let h: Harness;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "approval-card-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), "{}");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  h = await boot(4346, "approval-card", { [A]: { provider: "fake" } }, undefined, (c) => {
    c.repoAllowlist = [repo];
    c.policy.approvalMode = "prompt-on-escalation";
    c.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => {
  await h.close();
  rmSync(root, { recursive: true, force: true });
});

async function start(goal: string) {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal, repoPath: repo } })).json()).taskId as string;
  expect((await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } })).ok()).toBe(true);
  return id;
}
const shot = async (page: Page, name: string) => { if (process.env.APPROVAL_SHOTS) await page.screenshot({ path: join(process.env.APPROVAL_SHOTS, `${name}.png`), fullPage: true }); };

for (const [device, viewport] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`a question is answered in the chat and reaches the agent (${device})`, async ({ context }) => {
    const id = await start("Implement the quota helper [FAKE:QUESTION]");
    const page = await h.openApp(context);
    await page.setViewportSize(viewport);
    await page.goto(`${h.origin}/#/shell/${id}`);
    const card = page.getByRole("group", { name: "Mission approval" });
    await expect(card).toContainText("has 2 questions for you");
    await expect(card).not.toContainText(/AskUserQuestion|multiSelect|[{}]/);
    await expect(card.getByRole("button", { name: /Approve|Always|Deny/ })).toHaveCount(0);
    await expect(page.getByLabel("Mission result and verification")).toContainText("Waiting for your answer");
    const send = card.getByRole("button", { name: "Send answers" });
    await expect(send).toBeDisabled();

    // A choice and an own answer exclude each other; the last one wins.
    const own = card.getByPlaceholder("Or write your own answer");
    await own.fill("Something of mine");
    await card.getByRole("radio", { name: /Shared worst-window/ }).check();
    await expect(own).toHaveValue("");
    await expect(send).toBeDisabled(); // the second question is still open
    await card.getByRole("checkbox", { name: /Unit tests/ }).check();
    await card.getByPlaceholder("Add your own answer").fill("lint");
    await shot(page, `question-${device}`);
    // Polling redraws the card; what was chosen stays.
    await page.waitForTimeout(3_000);
    await expect(card.getByRole("radio", { name: /Shared worst-window/ })).toBeChecked();
    await send.click();
    await h.waitForState(id, "COMPLETED");
    const events = await (await (await h.privileged()).get(`/api/tasks/${id}/events`)).json() as Array<{ summary: string }>;
    expect(events.map(e => e.summary)).toContain("Your answers: Shared worst-window | Unit tests, lint");
    await expect(card).toHaveCount(0);
  });

  test(`always is for this run, and one press takes it back (${device})`, async ({ context }) => {
    const id = await start("Run the checks [FAKE:BASH:npm test] [FAKE:BASH:npm test] [FAKE:BASH:npm run build] [FAKE:BASH:npm test]");
    const page = await h.openApp(context);
    await page.setViewportSize(viewport);
    await page.goto(`${h.origin}/#/shell/${id}`);
    const card = page.getByRole("group", { name: "Mission approval" });
    await expect(card.locator("code")).toHaveText("npm test");
    await expect(card).toContainText("lasts until this run ends");
    await shot(page, `command-${device}`);
    await card.getByRole("button", { name: "Always allow this command" }).click();
    // The second `npm test` asks nobody; the next thing on screen is the build.
    await expect(card.locator("code")).toHaveText("npm run build");
    const allowed = page.getByRole("list", { name: "Always allowed in this run" });
    await expect(allowed).toContainText("npm test");
    await shot(page, `always-${device}`);
    await allowed.getByRole("button", { name: "Ask me again: npm test" }).click();
    await expect(allowed).toHaveCount(0);
    await card.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(card.locator("code")).toHaveText("npm test");
    await card.getByRole("button", { name: "Approve", exact: true }).click();
    await h.waitForState(id, "COMPLETED");
  });
}

test("the mission page asks the same way, and Skip tells the agent there is no answer", async ({ context }) => {
  const id = await start("Implement the quota helper [FAKE:QUESTION]");
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/missions/${id}`);
  const card = page.getByRole("group", { name: "Approval requested" });
  await expect(card).toContainText("has 2 questions for you");
  await shot(page, "details");
  await card.getByRole("button", { name: "Skip" }).click();
  await h.waitForState(id, "COMPLETED");
  const events = await (await (await h.privileged()).get(`/api/tasks/${id}/events`)).json() as Array<{ summary: string }>;
  expect(events.map(e => e.summary)).toContain("You did not answer the questions.");
});

test("a risky command has no always button", async ({ context }) => {
  const id = await start("Clean up [FAKE:APPROVAL]");
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/shell/${id}`);
  const card = page.getByRole("group", { name: "Mission approval" });
  await expect(card.locator("code")).toHaveText("rm -rf ./dist");
  await expect(card.getByRole("button")).toHaveText(["Approve", "Deny"]);
});
