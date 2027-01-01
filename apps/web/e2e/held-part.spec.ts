import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { A, boot, Clock, type Harness } from "./harness.js";

// API 2.60: a part that finished without changing a file does not start the part that builds on it. The fake agent never
// writes one, so this is the plane's real answer to an agent that stopped with a question.
let h: Harness, repo: string;
test.beforeEach(async () => {
  repo = mkdtempSync(join(tmpdir(), "held-part-repo-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "README.md"), "held part\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  h = await boot(4461, "held-part", { [A]: { provider: "fake" } }, new Clock(), c => { c.execution.harnessModes.single = true; c.repoAllowlist = [repo]; });
});
test.afterEach(async () => { await h.close(); rmSync(repo, { recursive: true, force: true }); });

test("the next part waits, says why, and starts only when its owner says so", async ({ context }, info) => {
  const page = await h.openApp(context);
  const { taskId } = h.built.tasks.create({ goal: "Implement the quota helper, add regression tests and write a short release note", repoPath: repo });
  await page.goto(`${h.origin}/#/missions/${taskId}`);
  await page.getByRole("button", { name: "Create these 3 parts" }).click();
  const parts = page.getByRole("region", { name: "Mission parts" });
  await parts.getByRole("button", { name: "Start the first part" }).click();
  await parts.getByRole("button", { name: "Confirm start" }).click();

  await expect(parts).toContainText("It did not start. The part before it finished without changing any file.", { timeout: 30_000 });
  const runs = () => (h.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
  expect(runs()).toBe(1);
  await page.screenshot({ path: info.outputPath("held-list.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("held-phone.png"), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });

  // The part's own page says the same, links to what the agent before it said, and starts it after a confirmation.
  const [code, tests] = await parts.getByRole("link").evaluateAll(links => links.map(a => a.getAttribute("href")!)) as [string, string];
  await page.goto(`${h.origin}/${tests}`);
  const held = page.locator(".held-part");
  await expect(held.getByRole("link", { name: "Read what its agent said" })).toHaveAttribute("href", code);
  await page.screenshot({ path: info.outputPath("held-page.png") });
  await held.getByRole("button", { name: "Start it anyway" }).click();
  expect(runs()).toBe(1);
  await held.getByRole("button", { name: "Confirm start" }).click();
  await expect(held).toHaveCount(0);
  await h.waitForState(tests.split("/").at(-1)!, "COMPLETED");
  expect(runs()).toBe(2);
});
