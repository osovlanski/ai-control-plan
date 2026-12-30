/**
 * Following a mission until its pull request is merged (API 2.82): the plane opens the draft. The mission, its checks,
 * the commit and the push are real, on a local bare repository. Only GitHub's own answers are a fake.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId, MissionFollowView } from "@agent-plane/core";
import { rotateNamedCredential } from "../src/auth/credential-file.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { GitHubError, gitCli, type PublicationGit, type PublicationGitHub, type PullRequest } from "../src/modules/publications.js";
import type { TaskTicket } from "../src/modules/task-admission.js";
import { FOLLOW_READ_MS } from "../src/modules/mission-follow.js";
import type { ReadFetch } from "../src/modules/waiting-pull-requests.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { eventually } from "./helpers/wait.js";

const WORKER = "impl" as AssistantId, REPO = "osovlanski/demo";

/** When GitHub says that a pull request was opened. */
let opened = 0;

class FakeGitHub implements PublicationGitHub {
  prs: PullRequest[] = [];
  creates: Array<{ title: string; head: string; base: string; body: string; draft: boolean }> = [];
  mode: "ok" | "lost-and-landed" | "lost" | "refused" | "401" = "ok";
  constructor(private readonly bare: () => string) {}
  async getBranchSha(_repo: string, branch: string) { return ref(this.bare(), branch); }
  async listPullsForHead(_repo: string, branch: string) {
    if (this.mode === "401") throw new GitHubError("auth", 401, "GET pulls: HTTP 401");
    return this.prs.filter((p) => p.headRef === branch).map((p) => ({ ...p }));
  }
  land(input: { head: string; base: string; body: string }): PullRequest {
    const number = 41 + this.prs.length + 1;
    const pr: PullRequest = { number, url: `https://github.invalid/${REPO}/pull/${number}`, state: "open", merged: false, draft: true, body: input.body, headRef: input.head, headSha: ref(this.bare(), input.head)!, headRepo: REPO, baseRef: input.base };
    this.prs.push(pr);
    opened = Date.now();
    return pr;
  }
  async createPull(_repo: string, input: { title: string; head: string; base: string; body: string; draft: boolean }) {
    this.creates.push(input);
    if (this.mode === "refused") throw new GitHubError("rejected", 422, "POST pulls: HTTP 422");
    if (this.mode === "lost") throw new GitHubError("unknown", undefined, "POST pulls: timeout");
    const pr = this.land(input);
    if (this.mode === "lost-and-landed") throw new GitHubError("unknown", undefined, "POST pulls: timeout");
    return pr;
  }
}

let rig: Rig, github: FakeGitHub, bare: string, ticket: TaskTicket, pushes: number, beforePush: (() => void) | undefined, losePush: boolean, clock: number;
/** GitHub as the read-only token sees it. */
let reads: { runs: object[]; jobs: object[]; status: number; asked: string[] };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString().trim();
const ref = (repo: string, branch: string) => { try { return git(repo, "rev-parse", "--verify", `refs/heads/${branch}`); } catch { return null; } };

let moves = 0;
function admit(action: "initialize" | "close" | "settle" | "reopen") {
  const base = { workspace: rig.config.workspace, operation: `op-${++moves}`, actor: "operator", reason: "test" };
  recordAdmission(rig.db, (action === "initialize" ? { ...base, action, prior: "open", expected: null } : { ...base, action, expected: readAdmission(rig.db, rig.config.workspace) }) as Parameters<typeof recordAdmission>[1]);
}
async function boot({ guarded = false, configured = true, script = "node -e 0" } = {}) {
  pushes = 0; beforePush = undefined; losePush = false; ticket = null;
  const real = gitCli(30_000);
  const port: PublicationGit = {
    isAncestor: (...a) => real.isAncestor(...a),
    pushWithLease: async (...a) => { pushes++; beforePush?.(); await real.pushWithLease(...a); if (losePush) { losePush = false; throw new Error("git push: connection reset"); } },
  };
  github = new FakeGitHub(() => bare);
  clock = 0;
  reads = { runs: [], jobs: [], status: 200, asked: [] };
  const fetch: ReadFetch = async (url, init) => {
    expect(init.headers.authorization).toBe("Bearer FAKE-read-token-not-real");
    const path = url.slice(`https://api.github.com/repos/${REPO}`.length);
    reads.asked.push(path);
    const pr = github.prs.find((p) => path === `/pulls/${p.number}`);
    const body = pr ? { state: pr.state, merged: pr.merged, head: { sha: ref(bare, pr.headRef) }, created_at: new Date(opened).toISOString() }
      : path.startsWith("/actions/runs?") ? { workflow_runs: reads.runs.map((r, i) => ({ id: i + 1, workflow_id: i, head_sha: /head_sha=(\w+)/.exec(path)![1], ...r })) }
      : { jobs: reads.jobs };
    return { status: reads.status, json: async () => body };
  };
  rig = await bootRig({
    guarded, enabled: false, assistants: { [WORKER]: { provider: "fake", options: { harness: "claude-code" } } },
    now: () => new Date(Date.now() + clock),
    configure: (c) => { c.pullRequests = { tokenFile: join(c.dir, "read-token") }; writeFileSync(c.pullRequests.tokenFile, "FAKE-read-token-not-real\n", { mode: 0o600 }); if (configured) c.autopilot.repos = { demo: { github: REPO, path: c.repoAllowlist![0]!, base: "main" } }; },
    serverDeps: { autopilotGitHub: github, autopilotGit: port, waitingPullRequests: { fetch, repos: [] } },
  });
  bare = join(rig.root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  git(rig.repo, "config", "user.name", "Test");
  git(rig.repo, "config", "user.email", "test@example.invalid");
  writeFileSync(join(rig.repo, "package.json"), JSON.stringify({ name: "x", packageManager: "npm@10.0.0", scripts: { test: script } }));
  writeFileSync(join(rig.repo, ".gitignore"), ".npm/\n");
  mkdirSync(join(rig.repo, ".github/workflows"), { recursive: true });
  writeFileSync(join(rig.repo, ".github/workflows/ci.yml"), "on: push\n");
  git(rig.repo, "add", ".");
  git(rig.repo, "commit", "-qm", "scripts");
  git(rig.repo, "remote", "add", "origin", bare);
  git(rig.repo, "push", "-q", "origin", "main");
  if (guarded) {
    admit("initialize"); admit("reopen");
    const { epoch, generation } = readAdmission(rig.db, rig.config.workspace);
    ticket = { epoch, generation };
  }
}
afterEach(async () => {
  await rig.built.orchestrator.shutdown();
  await rig.close();
  vi.restoreAllMocks();
});

const call = async (method: "GET" | "POST", id: string, stop = "") => {
  const res = await rig.built.app.inject({ method, url: `/api/tasks/${id}/follow${stop}`, headers: rig.auth() });
  return { status: res.statusCode, body: res.json<MissionFollowView & { reason?: string }>() };
};
const create = (goal = "Add the feature [FAKE:WRITE:feature.txt]") => rig.db.transaction(() => rig.built.tasks.create({ goal, repoPath: rig.repo }, ticket).taskId)();
async function run(id: string, state = "COMPLETED") {
  const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${id}/start`, headers: rig.auth(), payload: { assistantId: WORKER } });
  expect(res.statusCode, res.body).toBe(200);
  await eventually(() => expect(rig.built.tasks.get(id)!.state).toBe(state));
  await rig.built.orchestrator.settled(id);
}
const finished = async (goal?: string) => { const id = create(goal); await run(id); return id; };
const sweep = () => rig.built.follows.sweep();
const follow = async (id: string) => { const r = await call("POST", id); expect(r.status, JSON.stringify(r.body)).toBe(200); await rig.built.follows.idle(); return (await call("GET", id)).body.follow!; };
const sends = () => rig.db.prepare("SELECT kind, outcome FROM mission_follow_sends ORDER BY id").all();

describe("following a mission", () => {
  it("is off until asked, then opens one draft with one commit when the mission ends", async () => {
    await boot();
    const id = create();
    expect((await call("GET", id)).body).toEqual({ canFollow: true, canChange: true, follow: null });
    expect(await follow(id)).toMatchObject({ state: "waiting" });
    expect(github.creates).toEqual([]);
    await run(id);
    await eventually(async () => expect((await call("GET", id)).body.follow).toMatchObject({ state: "checks", pullRequest: { repo: REPO, number: 42, url: `https://github.invalid/${REPO}/pull/42` } }));
    const branch = `os/mission-${id}`;
    expect(github.creates).toMatchObject([{ head: branch, base: "main", draft: true, title: "Add the feature [FAKE:WRITE:feature.txt]" }]);
    expect(github.creates[0]!.body).toContain(`aos-mission: ${id}`);
    // One commit on main, with the mission's files, and no checkpoint.
    expect(git(bare, "log", "--format=%an|%s", `main..${branch}`)).toBe("Agentic OS|Add the feature [FAKE:WRITE:feature.txt]");
    expect(git(bare, "diff", "--name-only", "main", branch)).toBe("feature.txt");
    expect(sends()).toEqual([{ kind: "push", outcome: "ok" }, { kind: "create", outcome: "ok" }]);
    await sweep(); await sweep();
    expect([pushes, github.creates.length]).toEqual([1, 1]);
    // main is as it was: nothing merges.
    expect(ref(bare, "main")).toBe(ref(rig.repo, "main"));
  });

  it("sends nothing for a mission that nobody follows", async () => {
    await boot();
    await finished();
    await sweep();
    expect([pushes, github.creates.length]).toEqual([0, 0]);
  });

  it("is the owner's turn when there is nothing safe to open, and says why", async () => {
    await boot();
    expect(await follow(await finished("Say hello"))).toMatchObject({ state: "your-turn", reason: "no_changes" });
    expect(await follow(await finished("Change [FAKE:WRITE:.github/workflows/ci.yml]"))).toMatchObject({ state: "your-turn", reason: "workflow_files" });
    // A mission that started from work that is not on main would carry that work along.
    git(rig.repo, "commit", "-q", "--allow-empty", "-m", "not pushed");
    expect(await follow(await finished())).toMatchObject({ state: "your-turn", reason: "other_start" });
    // Once it is on main the same press goes on.
    const id = await finished();
    expect((await follow(id)).reason).toBe("other_start");
    git(rig.repo, "push", "-q", "origin", "main");
    expect(await follow(id)).toMatchObject({ state: "checks" });
    expect(github.creates).toHaveLength(1);
  });

  it("opens nothing when the mission's own checks failed", async () => {
    await boot({ script: "node -e 'process.exit(1)'" });
    const id = create();
    await follow(id);
    // The mission itself then waits for its owner, so following says nothing of its own.
    await run(id, "WAITING_INPUT");
    await sweep();
    expect((await call("GET", id)).body.follow).toMatchObject({ state: "waiting" });
    expect((await rig.built.app.inject({ method: "POST", url: `/api/tasks/${id}/cancel`, headers: rig.auth() })).statusCode).toBeLessThan(300);
    await sweep();
    expect((await call("GET", id)).body.follow).toMatchObject({ state: "your-turn", reason: "mission_failed" });
    expect([pushes, github.creates.length]).toEqual([0, 0]);
  });

  it("opens nothing when the owner accepted a result whose checks failed", async () => {
    await boot({ script: "node -e 'process.exit(1)'" });
    const id = create();
    await follow(id);
    await run(id, "WAITING_INPUT");
    const runId = (rig.db.prepare("SELECT id FROM runs WHERE task_id = ? ORDER BY started_at DESC").get(id) as { id: string }).id;
    const res = await rig.built.app.inject({ method: "POST", url: `/api/tasks/${id}/result/accept`, headers: rig.auth(), payload: { runId } });
    expect(res.statusCode, res.body).toBe(200);
    await sweep();
    expect((await call("GET", id)).body.follow).toMatchObject({ state: "your-turn", reason: "own_checks_failed" });
    expect([pushes, github.creates.length]).toEqual([0, 0]);
  });

  it("never pushes over someone else's branch, and never takes a pull request that is not its own", async () => {
    await boot();
    const id = await finished(), branch = `os/mission-${id}`;
    git(rig.repo, "push", "-q", "origin", `main:refs/heads/${branch}`);
    const theirs = ref(bare, branch);
    expect(await follow(id)).toMatchObject({ state: "your-turn", reason: "branch_moved" });
    github.land({ head: branch, base: "main", body: "mine" });
    expect(await follow(id)).toMatchObject({ state: "your-turn", reason: "other_pull_request" });
    expect(ref(bare, branch)).toBe(theirs);

    // Someone pushes there between the look and the push: git's own lease refuses, and the next pass sees it.
    const other = await finished();
    beforePush = () => { beforePush = undefined; git(rig.repo, "push", "-q", "origin", `main:refs/heads/os/mission-${other}`); };
    await follow(other);
    await sweep();
    expect((await call("GET", other)).body.follow).toMatchObject({ state: "your-turn", reason: "branch_moved" });
    expect(github.creates).toEqual([]);
  });

  it("goes on after a push whose answer was lost, without a second push", async () => {
    await boot();
    const id = await finished();
    losePush = true;
    expect(await follow(id)).toMatchObject({ state: "opening" });
    await sweep();
    expect((await call("GET", id)).body.follow).toMatchObject({ state: "checks" });
    expect(pushes).toBe(1);
    expect(sends()).toEqual([{ kind: "push", outcome: "ok" }, { kind: "create", outcome: "ok" }]);
  });

  it("asks for a pull request once: one that landed unseen is found, one that did not is never asked for again", async () => {
    await boot();
    const landed = await finished();
    github.mode = "lost-and-landed";
    expect(await follow(landed)).toMatchObject({ state: "your-turn", reason: "unsure" });
    await sweep();
    expect((await call("GET", landed)).body.follow).toMatchObject({ state: "checks", pullRequest: { number: 42 } });

    const lost = await finished();
    github.mode = "lost";
    await follow(lost);
    github.mode = "ok";
    await sweep();
    expect(await follow(lost)).toMatchObject({ state: "your-turn", reason: "unsure" });
    // Off and on again does not ask a second time either.
    await call("POST", lost, "/stop");
    expect(await follow(lost)).toMatchObject({ state: "your-turn", reason: "unsure" });
    expect(github.creates).toHaveLength(2);
  });

  it("looks, and does not ask again, after a crash in the middle of a create", async () => {
    await boot();
    const id = await finished();
    await follow(id);
    rig.db.prepare("UPDATE mission_follows SET state = 'opening', pr_number = NULL, pr_url = NULL WHERE task_id = ?").run(id);
    rig.db.prepare("UPDATE mission_follow_sends SET outcome = NULL, settled_at = NULL WHERE kind = 'create'").run();
    await sweep();
    expect((await call("GET", id)).body.follow).toMatchObject({ state: "checks", pullRequest: { number: 42 } });
    expect(github.creates).toHaveLength(1);
  });

  it("stops at once: nothing more is sent, and the pull request stays", async () => {
    await boot();
    const id = await finished();
    beforePush = () => { rig.built.follows.stop(id); };
    await follow(id);
    await sweep();
    expect((await call("GET", id)).body.follow!.state).toBe("stopped");
    expect(github.creates).toEqual([]);
    expect(await call("POST", id, "/stop")).toMatchObject({ status: 409, body: { reason: "not_followed" } });
    // On again goes on from the branch it already pushed.
    expect(await follow(id)).toMatchObject({ state: "checks" });
    expect(pushes).toBe(1);
    expect((await call("POST", id, "/stop")).body.follow).toMatchObject({ state: "stopped", pullRequest: { number: 42 } });
    expect(github.prs[0]!.state).toBe("open");
  });

  it("stops on a refused token, and the Autopilot that uses it stops too", async () => {
    await boot();
    rig.db.prepare("UPDATE autopilot_state SET status = 'running', stop_reason = NULL WHERE id = 1").run();
    github.mode = "401";
    expect(await follow(await finished())).toMatchObject({ state: "your-turn", reason: "github_refused" });
    expect(rig.db.prepare("SELECT status, stop_reason FROM autopilot_state").get()).toEqual({ status: "stopped", stop_reason: "github-auth" });
  });

  it("refuses what it cannot follow, and needs a session that may write", async () => {
    await boot({ configured: false });
    const id = create();
    expect((await call("GET", id)).body).toEqual({ canFollow: false, why: "not_set_up", canChange: true, follow: null });
    expect(await call("POST", id)).toMatchObject({ status: 409, body: { reason: "not_set_up" } });
    expect((await call("GET", "AG-none")).status).toBe(404);
    expect((await call("POST", "AG-none")).status).toBe(404);
    const narrow = { authorization: `Bearer ${rotateNamedCredential(rig.config.dir, "look", 0, ["tasks.read"]).secret}` };
    const seen = await rig.built.app.inject({ method: "GET", url: `/api/tasks/${id}/follow`, headers: narrow });
    expect(seen.json()).toMatchObject({ canChange: false });
    for (const stop of ["", "/stop"]) {
      expect((await rig.built.app.inject({ method: "POST", url: `/api/tasks/${id}/follow${stop}`, headers: narrow })).statusCode).toBe(403);
    }
  });

  it("sends nothing while the workspace is closed, and goes on when it opens", async () => {
    await boot({ guarded: true });
    const id = await finished();
    admit("close");
    expect(await call("POST", id)).toMatchObject({ status: 409, body: { reason: "admission_blocked" } });
    admit("settle"); admit("reopen");
    // Closed between the look and the push: the record of the push is refused, so the push is not sent.
    const list = github.listPullsForHead.bind(github);
    vi.spyOn(github, "listPullsForHead").mockImplementationOnce(async (...a) => { admit("close"); return list(...a); });
    expect(await follow(id)).toMatchObject({ state: "opening" });
    await sweep();
    expect([pushes, github.creates.length]).toEqual([0, 0]);
    admit("settle"); admit("reopen");
    await sweep();
    expect((await call("GET", id)).body.follow).toMatchObject({ state: "checks" });
    expect([pushes, github.creates.length]).toEqual([1, 1]);
  });
});

describe("what GitHub says about its pull request", () => {
  /** Two minutes later, and one more look. */
  const later = async (id: string, ms = FOLLOW_READ_MS) => { clock += ms; await sweep(); return (await call("GET", id)).body.follow!; };
  const done = (conclusion: string, name = "CI") => ({ name, status: "completed", conclusion });

  it("waits for the checks, says which one failed, and that it is ready once they pass", async () => {
    await boot();
    const id = await finished();
    expect(await follow(id)).toMatchObject({ state: "checks" });
    reads.runs = [{ name: "CI", status: "in_progress", conclusion: null }];
    expect(await later(id)).toMatchObject({ state: "checks" });
    reads.runs = [done("failure"), done("success", "Docs")];
    reads.jobs = [{ id: 7, ...done("failure", "web <b>tests</b>") }, { id: 8, ...done("success", "lint") }];
    const failed = await later(id);
    expect(failed).toMatchObject({ state: "your-turn", reason: "checks_failed", failed: [{ name: "web <b>tests</b>", url: `https://github.com/${REPO}/actions/runs/1/job/7` }] });
    // Someone runs it again on GitHub.
    reads.runs = [done("success"), done("skipped", "Docs")];
    const ready = await later(id);
    expect(ready).toMatchObject({ state: "your-turn", reason: "ready", pullRequest: { number: 42 } });
    expect(ready.failed).toBeUndefined();
    // Read, never written: the pull request is still the draft it was.
    expect(github.prs[0]).toMatchObject({ draft: true, state: "open" });
  });

  it("reads one pull request at most every two minutes, and none that is not followed", async () => {
    await boot();
    const id = await finished();
    await follow(id);
    const asked = reads.asked.length;
    await sweep(); await sweep();
    expect(reads.asked.length).toBe(asked);
    await later(id);
    expect(reads.asked.length).toBe(asked + 2);
    await call("POST", id, "/stop");
    await later(id);
    expect(reads.asked.length).toBe(asked + 2);
  });

  it("ends when it is merged or closed on GitHub, and reads it no more", async () => {
    await boot();
    for (const [end, state] of [[{ state: "closed", merged: true }, "merged"], [{ state: "closed" }, "closed"]] as const) {
      const id = await finished();
      await follow(id);
      Object.assign(github.prs.at(-1)!, end);
      expect(await later(id)).toMatchObject({ state });
      const asked = reads.asked.length;
      await later(id);
      expect(reads.asked.length).toBe(asked);
      expect((await call("POST", id, "/stop")).status).toBe(409);
    }
  });

  it("is the owner's turn when someone else pushed there, when no check ever starts, and when the token is refused", async () => {
    await boot();
    const id = await finished();
    await follow(id);
    expect(await later(id)).toMatchObject({ state: "checks" });
    expect(await later(id, 20 * 60_000)).toMatchObject({ state: "your-turn", reason: "no_github_checks" });
    reads.status = 403;
    rig.db.prepare("UPDATE autopilot_state SET status = 'running', stop_reason = NULL WHERE id = 1").run();
    expect(await later(id)).toMatchObject({ state: "your-turn", reason: "github_refused" });
    // The reading token is not the Autopilot's, so the Autopilot goes on.
    expect(rig.db.prepare("SELECT status FROM autopilot_state").get()).toEqual({ status: "running" });
    // GitHub is down for a while: what was known stays.
    reads.status = 502;
    expect(await later(id)).toMatchObject({ state: "your-turn", reason: "github_refused" });
    reads.status = 200;
    reads.runs = [done("success")];
    expect(await later(id)).toMatchObject({ state: "your-turn", reason: "ready" });
    git(rig.repo, "push", "-qf", "origin", `main:refs/heads/os/mission-${id}`);
    expect(await later(id)).toMatchObject({ state: "your-turn", reason: "branch_moved" });
  });
});
