/** The installed version in the account menu and in Settings: a real plane that reads a real checkout and the files of the deploy tool. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { A, boot, type Harness } from "./harness.js";

const root = mkdtempSync(join(tmpdir(), "version-e2e-"));
const work = join(root, "work"), cache = join(root, "cache"), freeze = join(root, "freeze");
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8", stdio: "pipe" }).trim();
const merge = (number: number, title: string) => { git(work, "commit", "-q", "--allow-empty", "-m", `Merge pull request #${number} from o/x\n\n${title}`); return git(work, "rev-parse", "HEAD"); };
let h: Harness, live = "";

test.beforeAll(() => {
  for (const d of [work, cache]) mkdirSync(d);
  git(work, "init", "-q", "-b", "main");
  for (let i = 1; i < 697; i++) git(work, "commit", "-q", "--allow-empty", "-m", "x");
  live = merge(733, "Count the tokens of native Codex missions");
  git(root, "init", "-q", "--bare", join(cache, "main.git"));
});
test.afterAll(() => rmSync(root, { recursive: true, force: true }));
test.afterEach(async () => { await h.close(); });

const fetchMain = () => git(join(cache, "main.git"), "fetch", "-q", work, "+refs/heads/main:refs/remotes/origin/main");
const fits = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

test("the version, when it was installed, and what the update does next", async ({ context }, info) => {
  fetchMain();
  // The checkout of the plane stays at 697 while main goes on.
  const checkout = join(root, "release");
  execFileSync("git", ["clone", "-q", work, checkout], { env });
  h = await boot(4366, "installed-version", { [A]: { provider: "fake" } }, undefined, undefined, undefined, undefined, undefined, { installedVersion: { checkout, cache, freeze } });
  /** The deploy tool looked at main, four minutes ago by the plane's clock. */
  const look = () => { fetchMain(); const t = new Date(h.clock.current.getTime() - 4 * 60_000); utimesSync(join(cache, "main.git/FETCH_HEAD"), t, t); };
  look();
  // Eleven minutes before the plane's own clock, in the deploy tool's own form.
  const at = new Date(h.clock.current.getTime() - 11 * 60_000);
  const stamp = at.toISOString().replace(/[-:]|\.\d+/g, "");
  mkdirSync(join(h.home, "personal/deployments"), { recursive: true });
  const index = join(h.home, "personal/deployments/index.jsonl");
  writeFileSync(index, `${JSON.stringify({ at: stamp, verdict: "PASS", target: live })}\n`);

  const page = await h.openApp(context);
  await page.setViewportSize({ width: 1440, height: 900 });
  const account = page.locator(".os-rail").getByRole("button", { name: "Account: personal" });
  await expect(account).toContainText("Version 697");
  await account.click();
  const menu = page.getByRole("menu", { name: "Account" });
  const item = menu.getByRole("menuitem", { name: /^Version 697/ });
  await expect(item).toBeFocused();
  await expect(item).toContainText(/Installed .*at \d\d:\d\d/);
  await expect(item).toContainText("Up to date");
  await page.screenshot({ path: info.outputPath("version-menu-1440.png") });
  await item.click();
  const card = page.getByRole("region", { name: "Version" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("#733 Count the tokens of native Codex missions");

  // The same page after each thing the deploy tool can do. A reload reads again.
  const next = merge(732, "Later and Done on every mission");
  look();
  const states: Array<[string, () => void, string]> = [
    ["coming", () => {}, "698 is on its way"],
    ["waits", () => writeFileSync(join(cache, "refused"), `${live} class,  host:`), "It changes the server’s setup, so it can’t install by itself."],
    ["failed", () => { writeFileSync(index, `${JSON.stringify({ at: stamp, verdict: "ROLLED_BACK", previous: live, target: next, frozen: true })}\n`, { flag: "a" }); writeFileSync(freeze, ""); }, "697 is back and running. Updates are off until you allow them again on the server."],
  ];
  for (const [name, change, words] of states) {
    change();
    await page.reload();
    await expect(card).toContainText(words);
    await expect(card).toContainText("#732 Later and Done on every mission");
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await fits(page);
      await expect(card).toBeInViewport({ ratio: 0.9 });
      await page.screenshot({ path: info.outputPath(`version-${name}-${width}.png`) });
    }
  }

  // On a phone the account is an avatar, so the version is one press away.
  await page.locator(".os-topbar").getByRole("button", { name: "Account: personal" }).click();
  await expect(menu.getByRole("menuitem", { name: /^Version 697/ })).toContainText("698 didn’t start well");
  await page.screenshot({ path: info.outputPath("version-menu-390.png") });
});
