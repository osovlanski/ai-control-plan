/**
 * Why a mission runs on its model: one line in the preview, with the steps and in the details. A real in-process
 * Control Plane with the Composer on and a fake Claude that offers Opus (its default) and Sonnet. No quota spend.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boot, openMissions, openTile, type Harness } from "./harness.js";
import { fakeCockpit, FAKE_COCKPIT_TOKEN, type FakeCockpit } from "./fake-cockpit.js";

let root: string, repo: string, cockpit: FakeCockpit, h: Harness;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "model-why-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), "{}");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const a of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) execFileSync("git", ["-C", repo, ...a], { env });
  const tokenPath = join(root, "registry-token");
  writeFileSync(tokenPath, `${FAKE_COCKPIT_TOKEN}\n`, { mode: 0o600 });
  cockpit = await fakeCockpit();
  h = await boot(4361, "model-why", { "personal-claude": { provider: "fake", options: { models: [{ id: "opus" }, { id: "sonnet" }] } } }, undefined, c => {
    c.repoAllowlist = [repo];
    c.policy.approvalMode = "auto-approve";
    c.execution = { harnessModes: { single: true } };
    c.registry.cockpit = { enabled: true, baseUrl: cockpit.url, tokenPath, maxCacheAgeHours: 48 };
    c.composer.enabled = true;
    c.composer.policy.permitAmbient = true;
    c.models.selection.applyEffort = true;
  });
});
test.afterEach(async () => {
  await h.close();
  await cockpit.close();
  rmSync(root, { recursive: true, force: true });
});

for (const [name, goalText, title, short, detail] of [
  ["normal", "בנה את הפרופיל שלי מקורות החיים", "Claude · Opus · medium effort", "Normal task, so it stays on Claude's default model, Opus.", "Nothing in the request shows that it is small."],
  ["small", "Fix a typo in the readme", "Claude · Sonnet · medium effort", "Small, low-risk task, so it runs on Sonnet.", "It asks for a mechanical edit, such as fixing a typo."],
] as const) {
  test(`a ${name} task says why it runs on its model, before and after it starts`, async ({ context }, info) => {
    const page = await h.openApp(context);
    await page.setViewportSize({ width: 1280, height: 900 });
    await openMissions(page);
    const shell = page.getByRole("region", { name: "Mission workspace" });
    await shell.getByRole("textbox", { name: "What should Agentic OS do?" }).fill(goalText);
    await shell.getByRole("button", { name: "Composer options" }).click();
    await shell.getByRole("combobox", { name: "Repository" }).selectOption(repo);
    await page.getByRole("button", { name: "Preview routing" }).click();
    const proposal = page.getByRole("region", { name: "Routing recommendation" });
    await expect(proposal.getByRole("heading", { level: 2 })).toHaveText(`Ready to send to ${title}`);
    await expect(proposal.locator(".shell-ready-open")).toHaveText(short);
    await page.screenshot({ path: info.outputPath("preview.png") });
    await proposal.getByText(/^Technical details/).click();
    await expect(proposal.getByText(/^Why this model:/)).toContainText(`${short} ${detail}`);

    await proposal.getByRole("button", { name: "Run composed" }).click();
    await expect(page).toHaveURL(/#\/shell\/[\w-]+$/);
    const id = decodeURIComponent(page.url().split("/").at(-1)!);
    await h.waitForState(id, "COMPLETED");
    await page.getByRole("button", { name: /Show steps/ }).click();
    await expect(page.locator(".live-steps .live-note").first()).toHaveText(short);
    await page.getByRole("button", { name: "All details" }).click();
    const panel = page.getByRole("complementary", { name: "How it got here" });
    await panel.getByRole("button", { name: "Agent", exact: true }).click();
    const row = panel.locator("dl > div").filter({ hasText: "Why this model" });
    await expect(row).toContainText(short);
    await expect(row).toContainText(detail);
    await page.screenshot({ path: info.outputPath("mission.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("mission-phone.png") });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${h.origin}/#/missions/${id}`);
    await expect((await openTile(page, "Agent")).locator("dl > div").filter({ hasText: "Why this model" })).toContainText(`${short}${detail}`);
    await page.screenshot({ path: info.outputPath("details.png"), fullPage: true });
  });
}
