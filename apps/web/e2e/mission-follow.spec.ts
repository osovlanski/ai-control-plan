/** A followed mission, on the page: the mission, its checks and the push are real, on a local repository. Only GitHub's answers are a fake. */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { PublicationGitHub, PullRequest, ReadyGitHub } from "../../api/src/modules/publications.js";
import { FOLLOW_READ_MS } from "../../api/src/modules/mission-follow.js";
import { A, boot, openHistory, type Harness } from "./harness.js";

const REPO = "osovlanski/demo";
const root = mkdtempSync(join(tmpdir(), "follow-e2e-")), bare = join(root, "origin.git"), work = join(root, "work"), token = join(root, "read.token");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString().trim();
const ref = (branch: string) => { try { return git(bare, "rev-parse", "--verify", `refs/heads/${branch}`); } catch { return null; } };
const LOG_STORE = "https://logs.blob.core.windows.net/job?sig=FAKE-signature-not-real";
let h: Harness, prs: PullRequest[], runs: object[], jobs: object[], log: string;

const github: PublicationGitHub & ReadyGitHub = {
  markReady: async (_repo, number) => { prs.find(p => p.number === number)!.draft = false; return "ready"; },
  getBranchSha: async (_repo, branch) => ref(branch),
  listPullsForHead: async (_repo, branch) => prs.filter(p => p.headRef === branch),
  createPull: async (_repo, input) => {
    const pr: PullRequest = { number: 731, url: `https://github.com/${REPO}/pull/731`, state: "open", merged: false, draft: true, body: input.body, headRef: input.head, headSha: ref(input.head)!, headRepo: REPO, baseRef: input.base };
    prs.push(pr);
    return pr;
  },
};

test.beforeAll(() => {
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  mkdirSync(join(work, ".github/workflows"), { recursive: true });
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.name", "Test"); git(work, "config", "user.email", "test@example.invalid");
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "x", packageManager: "npm@10.0.0", scripts: { test: "node -e 0" } }));
  writeFileSync(join(work, ".gitignore"), ".npm/\n");
  writeFileSync(join(work, ".github/workflows/ci.yml"), "on: push\n");
  git(work, "add", "."); git(work, "commit", "-qm", "base");
  git(work, "remote", "add", "origin", bare); git(work, "push", "-q", "origin", "main");
  writeFileSync(token, "FAKE-read-token-not-real\n"); chmodSync(token, 0o600);
});
test.afterAll(() => rmSync(root, { recursive: true, force: true }));
test.beforeEach(async () => {
  prs = []; runs = [{ status: "in_progress" }]; jobs = []; log = "";
  h = await boot(4368, "mission-follow", { [A]: { provider: "fake" } }, undefined, config => {
    config.repoAllowlist = [work];
    config.execution = { harnessModes: { single: true } };
    config.pullRequests = { tokenFile: token };
    config.autopilot.repos = { demo: { github: REPO, path: work, base: "main" } };
  }, undefined, undefined, undefined, {
    autopilotGitHub: github,
    jobLogs: async url => url === LOG_STORE ? { status: 200, headers: { get: () => null }, body: (async function* () { yield Buffer.from(log); })() }
      : { status: 302, headers: { get: () => LOG_STORE }, body: null },
    waitingPullRequests: { repos: [], fetch: async url => {
      const path = url.slice(`https://api.github.com/repos/${REPO}`.length), pr = prs[0];
      const body = path === "/pulls/731" ? { state: pr!.state, merged: pr!.merged, draft: pr!.draft, head: { sha: ref(pr!.headRef) }, created_at: h.clock.current.toISOString() }
        : path.startsWith("/actions/runs?") ? { workflow_runs: runs.map((r, i) => ({ id: i + 1, workflow_id: i, name: "CI", head_sha: /head_sha=(\w+)/.exec(path)![1], ...r })) } : { jobs };
      return { status: 200, json: async () => body };
    } },
  });
});
test.afterEach(async () => { await h.close(); });

const track = (page: Page) => page.getByRole("region", { name: "Pull request" });
const point = (page: Page, name: string) => track(page).getByRole("listitem").filter({ hasText: name });
/** Two minutes later the plane read GitHub again, and the page is opened again. */
async function later(page: Page) {
  h.clock.advance(FOLLOW_READ_MS);
  await h.built.follows.sweep();
  await page.reload();
}
async function mission(goal: string) {
  const api = await h.privileged();
  const id = (await (await api.post("/api/tasks", { data: { goal, repoPath: work } })).json()).taskId as string;
  await api.post(`/api/tasks/${id}/start`, { data: { assistantId: A } });
  await h.waitForState(id, "COMPLETED");
  await api.dispose();
  return id;
}
const shot = async (page: Page, name: string) => {
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    // The tries come below it in the same chat, so the end of the page is not where the track is.
    await track(page).evaluate(el => el.scrollIntoView({ block: "center" }));
    for (const control of await track(page).locator("button, .btn").all()) {
      await expect(control).toBeInViewport({ ratio: 0.95 });
      expect(await control.evaluate(el => { const b = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); })).toBe(true);
    }
    await page.screenshot({ path: `test-results/follow-${name}-${width}.png` });
  }
};

test("a finished mission opens its draft on one press, and its track goes on to the merge", async ({ context }) => {
  const id = await mission("Add the feature [FAKE:WRITE:feature.txt]");
  const page = await h.openApp(context);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(`${h.origin}/#/shell/${id}`);
  expect(prs).toHaveLength(0);
  await page.getByRole("button", { name: "Open a pull request" }).click();
  await expect(track(page)).toBeVisible();
  await expect.poll(() => prs.length).toBe(1);
  expect(prs[0]!.draft).toBe(true);
  await later(page);
  await expect(track(page).getByRole("status")).toHaveText("Checks are running.");
  await expect(point(page, "Checks")).toHaveAttribute("aria-current", "step");
  await expect(track(page).getByRole("link", { name: "Pull request 731" })).toHaveAttribute("href", `https://github.com/${REPO}/pull/731`);
  await shot(page, "checks");

  // A check fails: the same agent gets its log as a new turn of this chat, and what it wrote goes to the same branch.
  const first = ref(prs[0]!.headRef);
  runs = [{ status: "completed", conclusion: "failure" }];
  jobs = [{ id: 9, name: "web <b>tests</b>", status: "completed", conclusion: "failure" }];
  log = "expected 1 to be 2 [FAKE:WRITE:fixed.txt]";
  h.clock.advance(FOLLOW_READ_MS);
  await h.built.follows.sweep();
  const fix = h.db.prepare("SELECT fix_task_id AS id FROM mission_follow_fixes").get() as { id: string };
  await h.waitForState(fix.id, "COMPLETED");
  await expect.poll(async () => { await h.built.follows.sweep(); return ref(prs[0]!.headRef); }).not.toBe(first);
  runs = [{ status: "in_progress" }];
  await later(page);
  await expect(track(page).getByRole("status")).toHaveText("Checks are running again, after try 1 of 3.");
  await shot(page, "again");

  // The second try finds nothing to change, so it is the owner's turn and no third one starts.
  runs = [{ status: "completed", conclusion: "failure" }];
  log = "expected 1 to be 2";
  // The scripted agent writes a file for each marker it is shown, also in the goals of the turns before.
  h.db.prepare("UPDATE tasks SET goal = replace(goal, 'FAKE:WRITE', 'FAKE-WRITE')").run();
  await later(page);
  await expect.poll(async () => { await h.built.follows.sweep(); return (h.db.prepare("SELECT outcome FROM mission_follow_fixes WHERE n = 2").get() as { outcome: string | null } | undefined)?.outcome; }).toBe("not_pushed");
  await page.reload();
  await expect(track(page).getByRole("status")).toHaveText("The agent found nothing to change. One check failed: web <b>tests</b>");
  await expect(track(page).getByRole("link", { name: "Open on GitHub" })).toBeVisible();
  await shot(page, "failed");
  await later(page);
  expect(h.db.prepare("SELECT COUNT(*) AS n FROM mission_follow_fixes").get()).toEqual({ n: 2 });

  await track(page).getByRole("button", { name: "Stop following" }).click();
  await expect(track(page).getByRole("status")).toContainText("You stopped following this one.");
  await expect(track(page).getByRole("button", { name: "Stop following" })).toHaveCount(0);
  await shot(page, "stopped");
  runs = [{ status: "completed", conclusion: "success" }];
  await track(page).getByRole("button", { name: "Follow again" }).click();
  await expect(track(page).getByRole("button", { name: "Stop following" })).toBeVisible();

  await later(page);
  await expect(track(page).getByRole("status")).toHaveText("All checks passed. It waits for you on GitHub.");
  expect(prs[0]!.draft).toBe(false);
  await shot(page, "ready");
  // It is one thing on Home as well, with the way to GitHub, and in the list.
  const home = async (name: string, says: string) => {
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(`${h.origin}/#/shell`);
      await page.reload();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("One thing needs you.");
      const card = page.getByRole("region", { name: "Needs you" });
      await expect(card).toContainText(says);
      await expect(card.getByRole("link", { name: "Open on GitHub" })).toBeInViewport({ ratio: 0.95 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `test-results/follow-home-${name}-${width}.png` });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  await home("ready", "Pull request 731 is ready");
  await openHistory(page);
  await expect(page.getByRole("complementary", { name: "Mission history" })).toContainText("Pull request 731 is ready");
  await page.goto(`${h.origin}/#/shell/${id}`);
  await expect(track(page)).toBeVisible();
  prs[0]!.merged = true; prs[0]!.state = "closed";
  await later(page);
  await expect(track(page).getByRole("status")).toHaveText("Merged. This mission is finished.");
  await expect(track(page).getByRole("button")).toHaveCount(0);
  await shot(page, "merged");
  expect(prs).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("a session that may only look is offered nothing", async ({ context }) => {
  const id = await mission("Add the feature [FAKE:WRITE:feature.txt]");
  const page = await h.openApp(context);
  const offer = page.getByRole("button", { name: "Open a pull request" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${h.origin}/#/shell/${id}`);
  await expect(offer).toBeInViewport({ ratio: 0.95 });
  await page.screenshot({ path: "test-results/follow-offer-390.png" });
  await page.route("**/follow", async route => { const answer = await route.fetch(); await route.fulfill({ response: answer, json: { ...await answer.json(), canChange: false } }); });
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/follow")), page.reload()]);
  await expect(page.locator(".shell-current-turn")).toBeVisible();
  await expect(offer).toHaveCount(0);
});
