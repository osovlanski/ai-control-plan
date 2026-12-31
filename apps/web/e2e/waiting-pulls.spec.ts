/** Pull requests that wait for a click, on Home: real git and the real merge rule behind a fake GitHub, in a real plane. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { A, boot, missionsHome, openMissions, type Harness } from "./harness.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const PLANE = "osovlanski/ai-control-plan", COCKPIT = "osovlanski/cockpit";
const PICTURE = readFileSync(join(repo, "docs/pr-cards/qcq-05-hold-tests.png"));
const root = mkdtempSync(join(tmpdir(), "waiting-e2e-"));
const origin = join(root, "origin.git"), work = join(root, "work");
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (...args: string[]) => execFileSync("git", ["-C", work, ...args], { env, encoding: "utf8", stdio: "pipe" }).trim();
const write = (file: string, text: string | Buffer) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), text); };
const pulls: Record<string, Array<Record<string, unknown>>> = { [PLANE]: [], [COCKPIT]: [] };
let h: Harness;

async function open(number: number, title: string, files: Record<string, string>) {
  const { contentOf } = (await import(join(repo, "scripts/pr-card.mjs"))) as { contentOf: (repo: string, base: string, head: string) => { content: string } };
  git("checkout", "-q", "-B", `x-${number}`, "main");
  for (const [f, t] of Object.entries(files)) write(f, t);
  git("add", "-A"); git("commit", "-q", "-m", title);
  write(`docs/pr-cards/x-${number}.png`, PICTURE);
  write(`docs/pr-cards/x-${number}.json`, JSON.stringify({ changed: "כל שינוי.", feel: "כרטיס אחד בכל פעם.", risk: "שום דבר.", content: contentOf(work, "main", "HEAD").content, png: createHash("sha256").update(PICTURE).digest("hex") }));
  git("add", "-A"); git("commit", "-q", "-m", "card");
  git("push", "-q", origin, `HEAD:refs/pull/${number}/head`);
  pulls[PLANE]!.push(listed(PLANE, number, title, "Words.", git("rev-parse", "HEAD")));
}
const listed = (from: string, number: number, title: string, body: string, sha: string) =>
  ({ number, title, body, draft: false, created_at: `2026-12-30T10:${number % 60}:00Z`, head: { sha, ref: `x-${number}`, repo: { full_name: from } } });

test.beforeAll(async () => {
  mkdirSync(work);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env });
  git("init", "-q", "-b", "main");
  write("docs/a.md", "0\n"); write("packages/core/src/contracts.ts", 'export const CONTROL_PLANE_API_VERSION = "2.45";\n'); write("apps/api/src/config.ts", "1;\n");
  git("add", "-A"); git("commit", "-q", "-m", "base"); git("push", "-q", origin, "main");
  await open(720, "Turn a tool off, remove it or put it back", { "apps/api/src/config.ts": "2;\n", "packages/core/migrations/080_tools.sql": "SELECT 1;\n", ".github/workflows/ci.yml": "on: push\n", "apps/web/src/main.tsx": "export const csrf = 1;\n", "apps/web/package.json": "{}\n" });
  await open(721, "An ordinary one that merges by itself", { "docs/a.md": "1\n" });
  pulls[COCKPIT]!.push(listed(COCKPIT, 83, "Cockpit updates itself", "Cockpit now takes a new version by itself, once nothing runs.", "c".repeat(40)));
});
test.afterAll(() => rmSync(root, { recursive: true, force: true }));
test.afterEach(async () => { await h.close(); });
const fits = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

test("Home shows what waits for a click, one at a time, and Later puts it off on every device", async ({ context }, info) => {
  const token = join(root, "github-read.token");
  writeFileSync(token, "FAKE-read-token-not-real\n"); chmodSync(token, 0o600);
  h = await boot(4365, "waiting-pulls", { [A]: { provider: "fake" } }, undefined, config => { config.pullRequests = { tokenFile: token }; }, undefined, undefined, undefined, {
    waitingPullRequests: {
      remote: () => origin,
      fetch: async url => {
        const { pathname, searchParams } = new URL(url);
        const answer = pathname.endsWith("/pulls") ? pulls[pathname.split("/").slice(2, 4).join("/")]
          : { workflow_runs: [{ id: 1, workflow_id: 1, head_sha: searchParams.get("head_sha"), status: "completed", conclusion: "success" }] };
        return { status: 200, json: async () => answer };
      },
    },
  });
  const api = await h.privileged();
  await expect.poll(async () => (await (await api.get("/api/pull-requests/waiting")).json()).waiting.length).toBe(2);
  await api.post("/api/tasks", { data: { goal: "Look around" } });
  await api.dispose();
  const page = await h.openApp(context);
  const outside: string[] = [];
  context.on("request", r => { if (!r.url().startsWith(h.origin) && !/^(data|blob):/.test(r.url())) outside.push(r.url()); });
  await openMissions(page);
  const card = page.getByRole("region", { name: "Waiting pull request" });
  for (const [name, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect(missionsHome(page)).toHaveText("Two things need you.");
    await expect(card.getByRole("heading", { level: 2 })).toHaveText("Turn a tool off, remove it or put it back");
    await expect(card.getByRole("listitem")).toHaveCount(4);
    await expect.poll(() => card.getByRole("button", { name: "Show the whole card" }).locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
    await fits(page);
    for (const control of [card.getByRole("link", { name: "Open on GitHub" }), card.getByRole("button", { name: /^Later/ })]) {
      await expect(control).toBeInViewport({ ratio: 0.95 });
      // Nothing lies over it.
      expect(await control.evaluate(el => { const b = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); })).toBe(true);
    }
    await page.screenshot({ path: info.outputPath(`waiting-${name}.png`) });
    await card.getByRole("button", { name: "Show the whole card" }).click();
    const whole = page.getByRole("dialog", { name: "Card of pull request 720" });
    await expect(whole).toBeVisible();
    await page.screenshot({ path: info.outputPath(`whole-${name}.png`) });
    await whole.getByRole("button", { name: "Close" }).click();
    await expect(whole).toBeHidden();
  }
  await expect(card.getByRole("link", { name: "Open on GitHub" })).toHaveAttribute("href", `https://github.com/${PLANE}/pull/720`);
  await expect(page.getByText("An ordinary one")).toHaveCount(0);

  // The next one has no card of its own: its first lines are shown.
  await page.getByRole("button", { name: /^Then:/ }).click();
  await expect(card).toContainText("Cockpit now takes a new version by itself");
  await page.screenshot({ path: info.outputPath("cockpit-phone.png") });
  const later = async () => {
    await card.getByRole("button", { name: /^Later/ }).click();
    const times = page.getByRole("dialog", { name: /^Later: / });
    await expect(times.getByLabel("Or pick a time in Israel")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("later-phone.png") });
    await times.getByRole("button", { name: /^Tomorrow morning/ }).click();
  };
  await later();
  await expect(missionsHome(page)).toHaveText("One thing needs you.");
  await expect(page.getByText(/^Put off until \w{3} 08:00\./)).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(card).toContainText("Cockpit now takes");
  await later();
  await expect(missionsHome(page)).toHaveText("One thing needs you.");
  await later();
  await expect(missionsHome(page)).toHaveText("All clear.");
  await page.screenshot({ path: info.outputPath("clear-phone.png") });
  await page.reload();
  await expect(missionsHome(page)).toHaveText("All clear.");
  // Kept by the plane, so another device with nothing of its own agrees.
  const other = await h.openApp(await page.context().browser()!.newContext());
  await openMissions(other);
  await expect(missionsHome(other)).toHaveText("All clear.");
  await other.context().close();
  expect(outside).toEqual([]);
});
