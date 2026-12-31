/**
 * The pull requests that wait for a click (API 2.78): real git repositories and the real merge rule, a fake GitHub API.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { rotateNamedCredential } from "../src/auth/credential-file.js";
import { loadConfig } from "../src/config.js";
import { checksPassed, firstLines, WaitingPullRequestsReader, type ReadFetch, type WaitingPullRequests } from "../src/modules/waiting-pull-requests.js";
import { bootRig } from "./helpers/composer-cockpit.js";

vi.setConfig({ testTimeout: 30_000 });
const scripts = resolve(dirname(fileURLToPath(import.meta.url)), "../../../scripts");
const { contentOf } = (await import(join(scripts, "pr-card.mjs"))) as { contentOf: (repo: string, base: string, head: string) => { content: string } };
const TOKEN = "FAKE-read-token-not-real", PLANE = "osovlanski/ai-control-plan", COCKPIT = "osovlanski/cockpit";
const REPOS = [{ github: PLANE, rule: true }, { github: COCKPIT, rule: false }];
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("FAKE")]);
const CARD = { changed: "הבית מראה מה מחכה ללחיצה שלך.", feel: "כרטיס אחד בכל פעם, עם התמונה שלו.", risk: "אם אין קריאה, הבית לא יגיד כלום." };
const root = mkdtempSync(join(tmpdir(), "waiting-prs-"));
const origin = join(root, "origin.git"), work = join(root, "work");
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8", stdio: "pipe" }).trim();
const write = (file: string, text: string | Buffer) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), text); };

interface Pull { number: number; title: string; body: string | null; draft: boolean; created_at: string; head: { sha: string; ref: string; repo: { full_name: string } | null } }
const pulls: Record<string, Pull[]> = { [PLANE]: [], [COCKPIT]: [] };
const runs = new Map<string, Array<Record<string, unknown>>>();
const asked: Array<{ url: string; method: string; authorization?: string }> = [];
let down: string | null = null;
const github: ReadFetch = async (url, init) => {
  asked.push({ url, method: init.method, authorization: init.headers.authorization });
  const { pathname, searchParams } = new URL(url);
  const repo = pathname.split("/").slice(2, 4).join("/");
  if (down === repo) return { status: 502, json: async () => ({}) };
  const answer = pathname.endsWith("/pulls") ? pulls[repo] : { workflow_runs: runs.get(searchParams.get("head_sha")!) ?? [] };
  return { status: 200, json: async () => answer };
};

const run = (sha: string, conclusion: string | null, id = 1, workflow = 1) => ({ id, workflow_id: workflow, head_sha: sha, status: conclusion ? "completed" : "in_progress", conclusion });
/** A pull request of the plane's repository, with a card that fits unless `card` is false. */
function open(number: number, files: Record<string, string>, o: { card?: boolean; draft?: boolean; checks?: string | null; from?: string } = {}) {
  const ref = `claude/x-${number}`;
  git(work, "checkout", "-q", "-B", ref, "main");
  for (const [f, t] of Object.entries(files)) write(f, t);
  git(work, "add", "-A"); git(work, "commit", "-q", "-m", ref);
  if (o.card !== false) {
    const { content } = contentOf(work, "main", "HEAD");
    write(`docs/pr-cards/x-${number}.png`, PNG);
    write(`docs/pr-cards/x-${number}.json`, JSON.stringify({ ...CARD, content, png: createHash("sha256").update(PNG).digest("hex") }));
    git(work, "add", "-A"); git(work, "commit", "-q", "-m", "card");
  }
  git(work, "push", "-q", "-f", origin, `HEAD:refs/pull/${number}/head`);
  const sha = git(work, "rev-parse", "HEAD");
  if (o.checks !== "none") runs.set(sha, [run(sha, o.checks === undefined ? "success" : o.checks)]);
  pulls[PLANE]!.push({ number, title: `Change ${number}`, body: "Words.", draft: !!o.draft, created_at: `2026-12-30T10:${10 + number}:00Z`, head: { sha, ref, repo: { full_name: o.from ?? PLANE } } });
  return sha;
}

const tokenFile = join(root, "github-read.token");
let clock = Date.parse("2026-12-30T12:00:00.000Z");
const logs: string[] = [];
let count = 0;
const reader = () => new WaitingPullRequestsReader({ tokenFile, dir: join(root, `clones-${count++}`), now: () => new Date(clock), log: (m) => logs.push(m), fetch: github, remote: () => origin, repos: REPOS });

beforeAll(() => {
  mkdirSync(work);
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(work, "init", "-q", "-b", "main");
  write("docs/a.md", "0\n");
  write("packages/core/src/contracts.ts", 'export const CONTROL_PLANE_API_VERSION = "2.45";\n');
  write("apps/api/src/server.ts", "const a = 1;\n");
  git(work, "add", "-A"); git(work, "commit", "-q", "-m", "base");
  git(work, "push", "-q", origin, "main");
});
beforeEach(() => {
  pulls[PLANE] = []; pulls[COCKPIT] = []; runs.clear(); asked.length = 0; logs.length = 0; down = null;
  writeFileSync(tokenFile, `${TOKEN}\n`); chmodSync(tokenFile, 0o600);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("shows what the merge rule leaves for a click, with the words that merge-lane.mjs prints, and never an ordinary one", async () => {
  const click = open(1, { "apps/api/src/server.ts": "const a = 2;\n", "apps/api/src/config.ts": "x\n" });
  open(2, { "docs/a.md": "1\n" });
  const bare = open(3, { "docs/a.md": "2\n" }, { card: false });
  const r = reader();
  await r.tick();
  const { waiting, repos } = r.view();
  expect(waiting.map((w) => w.number)).toEqual([1, 3]);
  for (const [i, head] of [click, bare].entries()) {
    const printed = spawnSync(process.execPath, [join(scripts, "merge-lane.mjs"), "--repo", work, "--base", "main", "--head", head, "--branch", `claude/x-${waiting[i]!.number}`], { encoding: "utf8" });
    expect(printed.status).toBe(3);
    expect(printed.stdout.trim().split("\n").slice(1)).toEqual(waiting[i]!.reasons.map((x) => `  ${x.name}: ${x.detail}`));
  }
  expect(waiting[0]).toMatchObject({ repo: PLANE, title: "Change 1", url: `https://github.com/${PLANE}/pull/1`, head: click, card: CARD, hasPicture: true });
  expect(waiting[0]!.reasons.map((x) => x.name)).toContain("settings");
  expect(waiting[1]).toMatchObject({ card: null, hasPicture: false, summary: "Words." });
  expect(repos).toEqual([PLANE, COCKPIT].map((repo) => ({ repo, readAt: "2026-12-30T12:00:00.000Z", failing: false })));
  expect(r.picture("ai-control-plan", 1, click)).toEqual(PNG);
  expect(r.picture("ai-control-plan", 1, bare)).toBeNull();
  expect(r.picture("cockpit", 1, click)).toBeNull();
});

it("makes no card for a draft, a fork, or checks that failed, still run or never ran", async () => {
  const files = { "apps/api/src/server.ts": "const a = 3;\n" };
  open(1, files, { draft: true });
  open(2, files, { from: "someone/ai-control-plan" });
  open(3, files, { checks: "failure" });
  open(4, files, { checks: null });
  open(5, files, { checks: "none" });
  const r = reader();
  await r.tick();
  expect(r.view().waiting).toEqual([]);
  expect(checksPassed({ workflow_runs: [run("a", "failure", 1), run("a", "success", 2)] }, "a")).toBe(true);
  expect(checksPassed({ workflow_runs: [run("a", "success", 1), run("a", "failure", 2, 2)] }, "a")).toBe(false);
  expect(checksPassed({ workflow_runs: [run("a", "success", 1), run("a", "skipped", 2, 2)] }, "a")).toBe(true);
  expect(checksPassed({ workflow_runs: [run("b", "success", 1)] }, "a")).toBe(false);
});

it("counts every ready Cockpit pull request, by its title and first lines, without asking the rule", async () => {
  const sha = "c".repeat(40);
  runs.set(sha, [run(sha, "success")]);
  pulls[COCKPIT] = [{ number: 83, title: "Cockpit updates itself", body: "<!-- x -->\n_Requested by **itay**_\n\n![a](https://x.example/a.png)\n\n## What\nIt **installs** `itself` from [main](https://x.example).\nSecond line.", draft: false, created_at: "2026-12-30T09:00:00Z", head: { sha, ref: "b", repo: { full_name: COCKPIT } } }];
  const r = reader();
  await r.tick();
  expect(r.view().waiting).toEqual([{ repo: COCKPIT, number: 83, title: "Cockpit updates itself", url: `https://github.com/${COCKPIT}/pull/83`, head: sha, createdAt: "2026-12-30T09:00:00Z", reasons: [], card: null, summary: "It installs itself from main. Second line.", hasPicture: false }]);
  expect(firstLines("x".repeat(500))).toHaveLength(300);
});

it("keeps the last good answer and its time when GitHub is down, one repository at a time, and drops what was merged", async () => {
  open(1, { "apps/api/src/server.ts": "const a = 4;\n" });
  const r = reader();
  await r.tick();
  down = PLANE; clock += 10 * 60_000;
  await r.tick(); await r.tick();
  expect(r.view().waiting).toHaveLength(1);
  expect(r.view().repos).toEqual([{ repo: PLANE, readAt: "2026-12-30T12:00:00.000Z", failing: true }, { repo: COCKPIT, readAt: "2026-12-30T12:10:00.000Z", failing: false }]);
  expect(logs).toEqual([`waiting pull requests: ${PLANE} could not be read (GitHub answered HTTP 502)`]);
  down = null; pulls[PLANE] = [];
  await r.tick();
  expect(r.view().waiting).toEqual([]);
  expect(r.view().repos[0]!.failing).toBe(false);
});

it("one branch that the rule cannot judge waits too, and one that moved is left for the next read", async () => {
  open(1, { "apps/api/src/server.ts": "const a = 5;\n" });
  git(work, "checkout", "-q", "--orphan", "odd"); git(work, "commit", "-q", "-m", "no common history"); git(work, "push", "-q", "-f", origin, "HEAD:refs/pull/2/head");
  const odd = git(work, "rev-parse", "HEAD"); runs.set(odd, [run(odd, "success")]);
  const moved = "d".repeat(40); runs.set(moved, [run(moved, "success")]); git(work, "push", "-q", "-f", origin, "main:refs/pull/3/head");
  for (const [number, sha] of [[2, odd], [3, moved]] as const) pulls[PLANE]!.push({ number, title: "Odd", body: null, draft: false, created_at: `2026-12-30T11:0${number}:00Z`, head: { sha, ref: "odd", repo: { full_name: PLANE } } });
  const r = reader();
  await r.tick();
  expect(r.view().waiting.map((w) => [w.number, w.reasons[0]!.name === "unknown"])).toEqual([[1, false], [2, true]]);
  git(work, "checkout", "-q", "main");
});

it("only reads, and the token is nowhere but in the request", async () => {
  open(1, { "apps/api/src/server.ts": "const a = 6;\n" });
  const r = reader();
  await r.tick();
  expect(new Set(asked.map((a) => a.method))).toEqual(new Set(["GET"]));
  expect(asked.every((a) => a.authorization === `Bearer ${TOKEN}` && a.url.startsWith("https://api.github.com/repos/osovlanski/"))).toBe(true);
  const clone = join(root, `clones-${count - 1}`, "ai-control-plan.git");
  const secret = [TOKEN, Buffer.from(`x-access-token:${TOKEN}`).toString("base64")];
  for (const f of readdirSync(clone).filter((f) => ["config", "HEAD", "FETCH_HEAD"].includes(f))) for (const s of secret) expect(readFileSync(join(clone, f), "utf8")).not.toContain(s);
  expect(JSON.stringify(r.view())).not.toContain(TOKEN);
  chmodSync(tokenFile, 0o644); // others may read it: refused
  await r.tick();
  expect(r.view().repos.every((x) => x.failing)).toBe(true);
  expect(logs.join()).not.toContain(TOKEN);
});

it("serves the list and the picture under the same sign-in, and says when nothing is configured", async () => {
  const head = open(1, { "apps/api/src/server.ts": "const a = 7;\n" });
  const rig = await bootRig({ configure: (c) => { c.pullRequests = { tokenFile }; }, serverDeps: { waitingPullRequests: { fetch: github, remote: () => origin, repos: REPOS } } });
  try {
    const get = (url: string, headers = rig.auth()) => rig.built.app.inject({ method: "GET", url, headers });
    const list = async () => (await get("/api/pull-requests/waiting")).json() as WaitingPullRequests;
    await vi.waitFor(async () => expect((await list()).waiting).toHaveLength(1), { timeout: 15_000 });
    expect((await list()).configured).toBe(true);
    const url = `/api/pull-requests/ai-control-plan/1/${head}/picture.png`;
    const png = await get(url);
    expect(png.statusCode).toBe(200);
    expect(png.headers).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff" });
    expect(png.rawPayload).toEqual(PNG);
    expect((await get(url.replace("/1/", "/2/"))).statusCode).toBe(404);
    for (const u of [url, "/api/pull-requests/waiting"]) expect((await rig.built.app.inject({ method: "GET", url: u })).statusCode).toBe(401);
    // The same Later as on a mission: kept by the plane, for a pull request that waits now, and only for a time to come.
    const later = async (laterUntil: unknown, at = "ai-control-plan/1", headers = rig.auth()) => {
      const res = await rig.built.app.inject({ method: "PUT", url: `/api/pull-requests/${at}/later`, headers, payload: { laterUntil } });
      return res.statusCode;
    };
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect([await later("2020-01-01T00:00:00Z"), await later("soon"), await later(until, "ai-control-plan/2"), await later(until, "cockpit/1")]).toEqual([400, 400, 404, 404]);
    expect((await list()).waiting[0]).not.toHaveProperty("laterUntil");
    expect(await later(until)).toBe(200);
    expect((await list()).waiting[0]!.laterUntil).toBe(until);
    expect(await later(null)).toBe(200);
    expect((await list()).waiting[0]).not.toHaveProperty("laterUntil");
    const reader = rotateNamedCredential(rig.config.dir, "reader", 0, ["tasks.read"]).secret;
    expect(await later(until, undefined, { ...rig.auth(), authorization: `Bearer ${reader}` })).toBe(403);
  } finally { await rig.close(); }
  const off = await bootRig();
  try {
    expect((await off.built.app.inject({ method: "GET", url: "/api/pull-requests/waiting", headers: off.auth() })).json()).toEqual({ configured: false, repos: [], waiting: [] });
  } finally { await off.close(); }
});

it("refuses a config that is not one absolute token path", () => {
  const home = join(root, "home");
  mkdirSync(join(home, "personal"), { recursive: true });
  const load = (yaml: string) => { loadConfig({ AGENT_PLANE_HOME: home }); const file = join(home, "personal", "config.yaml"); const before = readFileSync(file, "utf8"); try { writeFileSync(file, `${before}\n${yaml}\n`); return loadConfig({ AGENT_PLANE_HOME: home }); } finally { writeFileSync(file, before); } };
  expect(load("pullRequests:\n  tokenFile: /x/github-read.token").pullRequests).toEqual({ tokenFile: "/x/github-read.token" });
  expect(() => load("pullRequests:\n  tokenFile: x.token")).toThrow(/absolute path/);
  expect(() => load("pullRequests:\n  tokenFile: /x\n  repos: []")).toThrow(/unknown key/);
});
