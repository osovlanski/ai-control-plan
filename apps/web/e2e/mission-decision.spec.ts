/**
 * API 2.81: a finished mission whose checks did not pass comes back to its owner in the chat, who takes it or says what
 * to fix. A real in-process Control Plane, a real repository whose own test fails, and the fake assistant.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { boot, A, type Harness } from "./harness.js";

let root: string, repo: string, h: Harness;
test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mission-decision-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "checks.cjs"), "process.exit(1)");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "node checks.cjs" } }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  h = await boot(4371, "mission-decision", { [A]: { provider: "fake" } }, undefined, (c) => {
    c.repoAllowlist = [repo];
    c.policy.approvalMode = "prompt-on-escalation";
    c.execution = { harnessModes: { single: true } };
  });
});
test.afterEach(async () => { await h.close(); rmSync(root, { recursive: true, force: true }); });

async function start(goal: string) {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal: `${goal} [FAKE:WRITE:note.txt]`, repoPath: repo } })).json()).taskId as string;
  expect((await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } })).ok()).toBe(true);
  return id;
}
const pause = (id: string) => h.built.tasks.get(id)!.pause_kind;
const runs = (id: string) => (h.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE task_id = ?").get(id) as { n: number }).n;
const card = (page: Page) => page.getByRole("group", { name: "Your decision" });
const noSideways = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

for (const [device, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`you ask for a fix, and then accept what comes back (${device})`, async ({ context }, info) => {
    const id = await start("Add one test");
    await h.waitForState(id, "WAITING_INPUT");
    expect(pause(id)).toBe("verification_failed");
    const page = await h.openApp(context);
    await page.setViewportSize(viewport);
    await page.goto(`${h.origin}/#/shell/${id}`);
    await expect(card(page)).toContainText("The work is finished, but its checks did not pass");
    await expect(card(page).getByRole("list", { name: "Checks that did not pass" })).toContainText("npm run test");
    await expect(card(page).getByRole("group", { name: /^What .+ said$/ })).not.toBeEmpty();
    await expect(page.getByLabel("Mission result and verification")).toContainText("Waiting for your decision");
    // Nothing says to wait for an agent that is through, and both answers are on screen without scrolling.
    await expect(page.getByText("You can write again when the agent finishes.")).toHaveCount(0);
    const accept = card(page).getByRole("button", { name: "Accept" }), fix = card(page).getByRole("button", { name: "Ask for a fix" });
    await expect(accept).toBeInViewport();
    await expect(fix).toBeInViewport();
    await expect(fix).toBeDisabled();
    await noSideways(page);
    await page.screenshot({ path: info.outputPath(`waiting-${device}.png`) });

    const box = card(page).getByRole("textbox", { name: "Something to fix?" });
    await box.fill("Cover the empty list too");
    // Reads redraw the page around it; what was typed stays.
    await page.waitForTimeout(9_000);
    await expect(box).toHaveValue("Cover the empty list too");
    await fix.click();
    await expect.poll(() => runs(id)).toBe(2);
    await expect(page.locator(".chat-turn-user")).toHaveText([/Add one test/, /Cover the empty list too/]);
    // The project's test still fails, so the second result comes back as the first did.
    await expect(card(page).getByRole("textbox", { name: "Something to fix?" })).toHaveValue("", { timeout: 20_000 });
    await expect(accept).toBeEnabled();
    await accept.click();
    await h.waitForState(id, "COMPLETED");
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator(".chat-accepted")).toContainText("You accepted this result although its checks did not pass");
    await expect(page.getByRole("button", { name: /Checked/ })).toContainText("Failed");
    await expect(page.getByPlaceholder("Ask a follow-up…")).toBeVisible();
    await noSideways(page);
    await page.screenshot({ path: info.outputPath(`accepted-${device}.png`) });
  });
}

test("Asked says how each request was answered, and the page with everything offers the same decision", async ({ context }, info) => {
  const id = await start("Add one test [FAKE:BASH:git push] [FAKE:BASH:git tag v1]");
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/shell/${id}`);
  const ask = page.getByRole("group", { name: "Mission approval" });
  await expect(ask).toContainText("git push");
  await ask.getByRole("button", { name: "Approve" }).click();
  await expect(ask).toContainText("git tag v1", { timeout: 15_000 });
  // A denied command ends this fake's run, so both are approved here; the other answers have their own unit tests.
  await ask.getByRole("button", { name: "Approve" }).click();
  await expect(card(page)).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: /^Asked/ }).click();
  await expect(page.locator(".chapter-asked > li")).toHaveText([/Approved.*git push/s, /Approved.*git tag v1/s]);
  await page.screenshot({ path: info.outputPath("asked.png") });
  await page.goto(`${h.origin}/#/missions/${id}`);
  await expect(card(page)).toBeVisible();
  await expect(page.getByRole("region", { name: "Asked" })).toContainText("Approved");
  await card(page).getByRole("button", { name: "Accept" }).click();
  await h.waitForState(id, "COMPLETED");
  await expect(card(page)).toHaveCount(0);
});

test("a result that changed meanwhile is not taken, and says so", async ({ context }) => {
  const id = await start("Add one test");
  await h.waitForState(id, "WAITING_INPUT");
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/shell/${id}`);
  await expect(card(page)).toBeVisible();
  await page.route("**/result/accept", (route) => route.continue({ postData: JSON.stringify({ runId: "es_older" }) }));
  await card(page).getByRole("button", { name: "Accept" }).click();
  await expect(card(page).getByRole("alert")).toContainText("Nothing changed: there is a newer result than the one you looked at.");
  expect(h.built.tasks.get(id)!.state).toBe("WAITING_INPUT");
});

test("a mission that stopped on an error says so and can be tried again from the chat", async ({ context }) => {
  const id = await start("Add one test");
  await h.waitForState(id, "WAITING_INPUT");
  h.db.prepare("UPDATE tasks SET pause_kind = 'harness_error' WHERE id = ?").run(id);
  const page = await h.openApp(context);
  await page.goto(`${h.origin}/#/shell/${id}`);
  const note = page.getByRole("group", { name: "Why it stopped" });
  await expect(note).toContainText("It stopped on an error.");
  await expect(page.getByRole("button", { name: "Accept" })).toHaveCount(0);
  await note.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => runs(id)).toBe(2);
});
