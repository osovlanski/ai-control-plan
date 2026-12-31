/**
 * Following a mission until its pull request is merged (API 2.82), one mission at a time and off until a person turns it on.
 *
 * When the mission ended and its own checks passed at a commit, the plane puts that work on a branch of its own
 * (`os/mission-<id>`) and opens a draft. Then it reads GitHub's checks, the merge and the close, every few minutes. The
 * plane pushes, never the agent, and there is no code here or anywhere in the plane that merges.
 *
 * - It pushes through the publisher's own ports (publications.ts), with a lease: only when the branch is where the plane
 *   left it. When someone else moved it, it is the owner's turn.
 * - The commit, the title and the description are fixed and written down before the first request, and every request is
 *   written down before it is sent. A create whose outcome is unknown is never sent again; a later look may find it.
 * - What is pushed is one commit on the mission's own starting point, so nothing of another mission's open work and no
 *   checkpoint goes to GitHub. Work that changes `.github/` is never pushed.
 * - Each step reads where things stand and goes on from there, so a restart or a second pass does the same thing once.
 */
import { isTerminal, redactText, type MissionFollow, type MissionFollowReason, type MissionFollowView } from "@agent-plane/core";
import type { ResolvedAutopilotConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { commitFiles } from "../repo/git.js";
import { dispatchGitCli, type DispatchGit } from "./autopilot-dispatcher.js";
import { GitHubError, gitCli, readGitHubTokenFile, type PublicationGit, type PublicationGitHub, type PullRequest } from "./publications.js";
import { admitted, type TaskAdmission, type TaskTicket } from "./task-admission.js";
import { latestVerification } from "./task-outcome.js";
import type { TaskRow, TaskStore } from "./tasks.js";
import { newestRuns, readGitHub, runPassed, type ReadFetch } from "./waiting-pull-requests.js";

export const FOLLOW_BRANCH = "os/mission-";
const AUTHOR = { name: "Agentic OS", email: "agentic-os@noreply.invalid" } as const;
/** A push that did not land this many times is the owner's to look at. */
const PUSHES_MAX = 5;
/** How often one pull request is read again. */
export const FOLLOW_READ_MS = 2 * 60_000;
/** GitHub starts checks within seconds. After this long without one, there are none to wait for. */
const NO_CHECKS_MS = 15 * 60_000;
const FAILED_MAX = 10;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface Row {
  task_id: string; state: MissionFollow["state"]; reason: MissionFollowReason | null; detail: string | null; repo: string; base: string;
  base_sha: string | null; head_sha: string | null; title: string | null; body: string | null; pr_number: number | null; pr_url: string | null; failed: string | null;
  created_at: string; updated_at: string;
}
type Repo = ResolvedAutopilotConfig["repos"][string];

export interface MissionFollowDeps {
  db: Db;
  tasks: TaskStore;
  repos: ResolvedAutopilotConfig["repos"];
  github?: PublicationGitHub;
  /** The read-only token of the waiting pull requests: the checks and the merge are read with it, never with the one that pushes. */
  reader?: { tokenFile: string; fetch?: ReadFetch };
  git?: PublicationGit;
  objects?: DispatchGit;
  admission?: TaskAdmission;
  /** The token was refused. Who else uses it must hear about it. */
  refused?: () => void;
  now: () => Date;
  log?: { warn(obj: object, msg: string): void };
}

export class FollowRefused extends Error {
  constructor(readonly reason: NonNullable<MissionFollowView["why"]>, message: string) { super(message); this.name = "FollowRefused"; }
}
/** It is the owner's turn, and why. Thrown by a step, written down once. */
class YourTurn extends Error {
  constructor(readonly reason: MissionFollowReason, detail: string) { super(detail); }
}
/** Someone stopped it, or it moved, while a step was on its way. */
class Moved extends Error {}

const MARKER = "aos-mission";
const missionOf = (body: string): string | undefined => new RegExp(`^${MARKER}: *(\\S+) *$`, "m").exec(body)?.[1];
const branchOf = (taskId: string): string => `${FOLLOW_BRANCH}${taskId}`;

export class MissionFollows {
  private readonly git: PublicationGit;
  private readonly objects: DispatchGit;
  /** When each pull request was last read. In memory: a restart reads them all again. */
  private readonly readAt = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly d: MissionFollowDeps) {
    this.git = d.git ?? gitCli();
    this.objects = d.objects ?? dispatchGitCli();
  }

  /* ------------------------------------------------------------- reads -- */

  private row(taskId: string): Row | undefined {
    return this.d.db.prepare("SELECT f.*, c.failed FROM mission_follows f LEFT JOIN mission_follow_checks c ON c.task_id = f.task_id WHERE f.task_id = ?").get(taskId) as Row | undefined;
  }
  private repoOf(task: TaskRow): Repo | undefined {
    return Object.values(this.d.repos).find((r) => r.path === task.repo_path);
  }
  /** Why this mission cannot be followed, or null. */
  private why(task: TaskRow): NonNullable<MissionFollowView["why"]> | null {
    if (!task.repo_path) return "no_repository";
    if (!this.d.github || !this.d.reader || !this.repoOf(task)) return "not_set_up";
    // The Autopilot publishes its own work, and a review or a comparison's losing side is no work of its own.
    if (this.d.db.prepare("SELECT 1 FROM autopilot_attempts WHERE task_id = ?").get(task.id)) return "autopilot";
    if (this.d.db.prepare("SELECT 1 FROM task_reviews WHERE review_task_id = ?").get(task.id)) return "review";
    return null;
  }
  read(taskId: string): Omit<MissionFollowView, "canChange"> | undefined {
    const task = this.d.tasks.get(taskId);
    if (!task) return undefined;
    const row = this.row(taskId), why = this.why(task);
    return { canFollow: why === null, ...(why ? { why } : {}), follow: row ? toFollow(row) : null };
  }

  /* ------------------------------------------------------- turn on, off -- */

  /** Turned on by a person. On what already waits for them, it looks again. */
  start(taskId: string, ticket?: TaskTicket): MissionFollow {
    const task = this.d.tasks.get(taskId)!;
    const why = this.why(task);
    if (why) throw new FollowRefused(why, `this mission cannot be followed (${why})`);
    const repo = this.repoOf(task)!, at = this.d.now().toISOString();
    admitted(this.d.db, this.d.admission, ticket, () => {
      const row = this.row(taskId);
      if (!row) {
        this.d.db.prepare("INSERT INTO mission_follows(task_id, state, repo, base, created_at, updated_at) VALUES(?, 'waiting', ?, ?, ?, ?)").run(taskId, repo.github, repo.base, at, at);
      } else if (["your-turn", "stopped", "closed"].includes(row.state) && row.reason !== "unsure") {
        this.move(taskId, row.pr_number !== null && row.state !== "closed" ? "checks" : row.head_sha ? "opening" : "waiting");
      }
    });
    this.readAt.delete(taskId);
    void this.drive(taskId);
    return toFollow(this.row(taskId)!);
  }

  /** Nothing more is sent. What is already on GitHub stays there. */
  stop(taskId: string): MissionFollow | undefined {
    const row = this.row(taskId);
    if (!row || ["merged", "closed", "stopped"].includes(row.state)) return undefined;
    this.move(taskId, "stopped");
    return toFollow(this.row(taskId)!);
  }

  /* -------------------------------------------------------------- drive -- */

  /** The mission ended, or a minute went by. Never throws. */
  async sweep(): Promise<void> {
    if (!this.d.github) return;
    const rows = this.d.db.prepare("SELECT task_id FROM mission_follows WHERE state IN ('waiting', 'opening', 'checks') OR (state = 'your-turn' AND (pr_number IS NOT NULL OR reason = 'unsure')) ORDER BY created_at, task_id").all() as Array<{ task_id: string }>;
    for (const row of rows) await this.drive(row.task_id);
  }
  onTerminal(taskId: string): void { if (this.row(taskId)?.state === "waiting") void this.drive(taskId); }
  async idle(): Promise<void> { await Promise.all(this.inFlight.values()); }

  /** One pass over one mission. A second one asked for meanwhile is the same pass. */
  drive(taskId: string): Promise<void> {
    const running = this.inFlight.get(taskId);
    if (running) return running;
    const pass = this.pass(taskId).finally(() => { this.inFlight.delete(taskId); });
    this.inFlight.set(taskId, pass);
    return pass;
  }
  private async pass(taskId: string): Promise<void> {
    try {
      // The row is the demand; the authority is this pass's own, read once and proved again with every send.
      const ticket = this.d.admission?.capture();
      if (this.d.admission && !ticket) return;
      if (this.row(taskId)?.state === "waiting") await this.prepare(taskId, ticket);
      const row = this.row(taskId);
      if (row?.state === "opening") await this.open(row, ticket);
      else if (row?.reason === "unsure") await this.look(row);
      const open = this.row(taskId);
      if (open?.pr_number && ["checks", "your-turn"].includes(open.state)) await this.check(open);
    } catch (err) {
      if (err instanceof Moved) return;
      if (err instanceof YourTurn) return this.turn(taskId, err.reason, err.message);
      if (err instanceof GitHubError && err.kind === "auth") {
        this.turn(taskId, "github_refused", err.message);
        this.d.refused?.();
        return;
      }
      // A closed workspace, no answer, a busy repository: the next pass goes on from what is there then.
      this.note(taskId, err);
    }
  }

  /** The mission ended well: fix what will be sent. */
  private async prepare(taskId: string, ticket: TaskTicket | undefined): Promise<void> {
    const task = this.d.tasks.get(taskId)!, row = this.row(taskId)!;
    if (!isTerminal(task.state)) return;
    if (task.state !== "COMPLETED") throw new YourTurn("mission_failed", `the mission is ${task.state}`);
    const checked = latestVerification(this.d.db, taskId);
    if (checked && ["ready", "claimed"].includes(checked.runState)) return;
    const sha = checked?.evidence.testedSha;
    if (!checked || checked.passed === null || !sha) throw new YourTurn("not_checked", "the plane has no checks of this mission's work");
    if (!checked.passed) throw new YourTurn("own_checks_failed", "the mission's own checks did not pass");
    if (checked.evidence.freshness !== "current") throw new YourTurn("not_checked", "the work changed after it was checked");

    const repo = this.repoOf(task);
    if (!repo) throw new YourTurn("not_set_up", "the repository is no longer configured");
    const baseSha = task.base_ref ? await this.objects.revParse(repo.path, `${task.base_ref}^{commit}`) : null;
    if (!baseSha || !await this.onBase(repo, baseSha)) throw new YourTurn("other_start", `the mission did not start from ${repo.base}`);
    const [before, after] = await Promise.all([commitFiles(repo.path, baseSha), commitFiles(repo.path, sha)]);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p)?.id !== after.get(p)?.id || before.get(p)?.mode !== after.get(p)?.mode);
    if (!changed.length) throw new YourTurn("no_changes", "the mission changed no files");
    // Without regard to case: a checkout on another system would write it to the same place.
    if (changed.some((p) => /^\.github\//i.test(p))) throw new YourTurn("workflow_files", "the mission changed files under .github/");

    const title = titleOf(task.goal);
    const body = [
      `Agentic OS opened this draft for a mission, after the mission's own checks passed (${checked.checks.passed} passed${checked.checks.skipped ? `, ${checked.checks.skipped} skipped` : ""}).`,
      "", "No agent merges it.", "", `${MARKER}: ${taskId}`, "",
    ].join("\n");
    const headSha = await this.objects.commitTree(repo.path, { tree: `${sha}^{tree}`, parent: baseSha, message: `${title}\n\nMission ${taskId}\n`, ...AUTHOR, date: task.updated_at });
    admitted(this.d.db, this.d.admission, ticket, () => {
      if (this.row(taskId)?.state !== "waiting") throw new Moved();
      this.d.db.prepare("UPDATE mission_follows SET state = 'opening', repo = ?, base = ?, base_sha = ?, head_sha = ?, title = ?, body = ?, detail = NULL, updated_at = ? WHERE task_id = ?")
        .run(repo.github, repo.base, baseSha, headSha, title, body, this.d.now().toISOString(), row.task_id);
    });
  }
  /** Whether the starting point is on the branch the pull request goes to. Another mission's open work is not. */
  private async onBase(repo: Repo, sha: string): Promise<boolean> {
    const ref = `refs/remotes/origin/${repo.base}`;
    const has = async () => await this.objects.revParse(repo.path, ref) !== null && await this.git.isAncestor(repo.path, sha, ref);
    if (await has()) return true;
    await this.objects.fetch(repo.path, [`+refs/heads/${repo.base}:${ref}`]);
    return has();
  }

  private async open(row: Row, ticket: TaskTicket | undefined): Promise<void> {
    const repo = this.repoOf(this.d.tasks.get(row.task_id)!), branch = branchOf(row.task_id), head = row.head_sha!;
    if (!repo || repo.github !== row.repo) throw new YourTurn("not_set_up", "the repository is no longer configured");
    // A create that left before a crash and never settled.
    if (this.openCreate(row.task_id)) return this.look(row);

    if (await this.found(row)) return;
    const at = await this.d.github!.getBranchSha(row.repo, branch);
    if (at !== head) {
      if (at !== null) throw new YourTurn("branch_moved", `${branch} is at ${at}`);
      const tries = (this.d.db.prepare("SELECT COUNT(*) AS n FROM mission_follow_sends WHERE task_id = ? AND kind = 'push' AND sha = ? AND outcome = 'unknown'").get(row.task_id, head) as { n: number }).n;
      if (tries >= PUSHES_MAX) throw new YourTurn("push_failed", `the push did not land ${tries} times`);
      const push = this.send(row, "push", null, ticket);
      try {
        // An empty expectation is git's own way to say: only when no such branch exists.
        await this.git.pushWithLease(repo.path, "origin", branch, head, "");
      } catch (err) {
        this.settle(push, "unknown");
        throw err; // where the branch is now is read by the next pass
      }
      this.settle(push, "ok");
    } else {
      // An earlier push whose answer was lost did land.
      this.d.db.prepare("UPDATE mission_follow_sends SET outcome = 'ok', settled_at = ? WHERE task_id = ? AND kind = 'push' AND sha = ? AND outcome IS NOT 'ok'").run(this.d.now().toISOString(), row.task_id, head);
    }

    if (await this.found(row)) return;
    const create = this.send(row, "create", null, ticket);
    let pr: PullRequest;
    try {
      pr = await this.d.github!.createPull(row.repo, { title: row.title!, head: branch, base: row.base, body: row.body!, draft: true });
    } catch (err) {
      const refused = err instanceof GitHubError && (err.kind === "rejected" || err.kind === "auth");
      this.settle(create, refused ? "refused" : "unknown");
      if (!refused) throw new YourTurn("unsure", `whether the pull request was opened is unknown: ${String(err)}`);
      if (err.kind === "auth" || await this.found(row)) { if (err.kind === "auth") throw err; return; }
      throw new YourTurn("github_refused", err.message);
    }
    this.settle(create, "ok");
    if (this.judge(row, [pr]) !== pr) throw new YourTurn("other_pull_request", `pull request ${pr.number} is not what was asked for`);
    this.opened(row.task_id, pr);
  }

  /**
   * What GitHub says about the pull request now. It is read again also while it is the owner's turn, because the merge
   * is what ends it, and because a check that was run again can change whose turn it is.
   */
  private async check(row: Row): Promise<void> {
    const now = this.d.now().getTime(), before = this.readAt.get(row.task_id);
    if (before !== undefined && now - before < FOLLOW_READ_MS) return;
    this.readAt.set(row.task_id, now);
    let seen: Pick<Row, "state" | "reason"> & { failed?: string };
    try {
      seen = await this.standing(row, now);
    } catch (err) {
      if (!(err instanceof GitHubError) || err.kind !== "auth") throw err;
      seen = { state: "your-turn", reason: "github_refused" };
    }
    this.d.db.transaction(() => {
      const at = this.row(row.task_id)!;
      // Stopped, or a new commit went out, while it was read.
      if (at.state !== row.state || at.head_sha !== row.head_sha) return;
      if (at.state !== seen.state || at.reason !== seen.reason) this.move(row.task_id, seen.state, seen.reason);
      this.failed(row.task_id, seen.failed);
    })();
  }
  private async standing(row: Row, now: number): Promise<Pick<Row, "state" | "reason"> & { failed?: string }> {
    const token = readGitHubTokenFile(this.d.reader!.tokenFile), get = (path: string) => readGitHub(`/repos/${row.repo}${path}`, token, this.d.reader!.fetch);
    const pr = await get(`/pulls/${row.pr_number}`);
    if (!isRecord(pr) || !isRecord(pr.head) || typeof pr.head.sha !== "string") throw new GitHubError("unknown", 200, "GET pull: unreadable answer");
    if (pr.merged === true) return { state: "merged", reason: null };
    if (pr.state === "closed") return { state: "closed", reason: null };
    if (pr.head.sha !== row.head_sha) return { state: "your-turn", reason: "branch_moved" };
    const runs = newestRuns(await get(`/actions/runs?head_sha=${row.head_sha}&event=pull_request&per_page=100`), row.head_sha!);
    if (!runs.length) {
      const opened = Date.parse(String(pr.created_at));
      return now - opened > NO_CHECKS_MS ? { state: "your-turn", reason: "no_github_checks" } : { state: "checks", reason: null };
    }
    if (runs.some((r) => r.status !== "completed")) return { state: "checks", reason: null };
    if (runs.every(runPassed)) return { state: "your-turn", reason: "ready" };
    const failed: Array<{ name: string; url: string }> = [];
    for (const run of runs.filter((r) => !runPassed(r))) {
      const answer = await get(`/actions/runs/${Number(run.id)}/jobs?per_page=100`);
      if (!isRecord(answer) || !Array.isArray(answer.jobs)) throw new GitHubError("unknown", 200, "GET jobs: unreadable answer");
      const jobs = answer.jobs.filter((j): j is Record<string, unknown> => isRecord(j) && Number.isSafeInteger(j.id) && !runPassed(j));
      const page = `https://github.com/${row.repo}/actions/runs/${Number(run.id)}`;
      // A workflow that could not even start has no job to name.
      if (!jobs.length) failed.push({ name: String(run.name ?? "check").slice(0, 200), url: page });
      for (const job of jobs) failed.push({ name: String(job.name).slice(0, 200), url: `${page}/job/${Number(job.id)}` });
    }
    return { state: "your-turn", reason: "checks_failed", failed: JSON.stringify(failed.slice(0, FAILED_MAX)) };
  }

  /** Looks for the pull request that an unknown create may have opened. Never creates. */
  private async look(row: Row): Promise<void> {
    if (await this.found(row)) return;
    if (row.reason !== "unsure") throw new YourTurn("unsure", "a pull request was asked for and its outcome is unknown");
  }
  /** Goes on with the pull request that is already there, when there is one. */
  private async found(row: Row): Promise<boolean> {
    const pr = this.judge(row, await this.d.github!.listPullsForHead(row.repo, branchOf(row.task_id)));
    if (!pr) return false;
    this.d.db.prepare("UPDATE mission_follow_sends SET outcome = 'ok', settled_at = ? WHERE task_id = ? AND kind = 'create' AND (outcome IS NULL OR outcome = 'unknown')").run(this.d.now().toISOString(), row.task_id);
    this.opened(row.task_id, pr);
    return true;
  }
  /** The mission's own pull request, null when the branch has none. One that is not ours, or not as we left it, is the owner's. */
  private judge(row: Row, prs: PullRequest[]): PullRequest | null {
    if (!prs.length) return null;
    const ours = prs.filter((p) => missionOf(p.body) === row.task_id).sort((a, b) => b.number - a.number);
    const pr = ours.find((p) => p.merged) ?? ours.find((p) => p.state === "open") ?? ours[0];
    if (!pr) throw new YourTurn("other_pull_request", `pull request ${prs[0]!.number} on this branch is not the plane's`);
    if (pr.merged || pr.state === "closed") return pr;
    if (pr.baseRef !== row.base) throw new YourTurn("other_pull_request", `pull request ${pr.number} goes to ${pr.baseRef}`);
    if (pr.headSha !== row.head_sha) throw new YourTurn("branch_moved", `pull request ${pr.number} is at ${pr.headSha}`);
    return pr;
  }

  /* ------------------------------------------------------------- writes -- */

  private opened(taskId: string, pr: PullRequest): void {
    this.d.db.transaction(() => {
      const row = this.row(taskId)!;
      this.d.db.prepare("UPDATE mission_follows SET pr_number = ?, pr_url = ? WHERE task_id = ?").run(pr.number, pr.url ?? `https://github.com/${row.repo}/pull/${pr.number}`, taskId);
      // Stopped while the request was on its way: the pull request is there, and nothing goes on.
      if (row.state !== "stopped") this.move(taskId, pr.merged ? "merged" : pr.state === "closed" ? "closed" : "checks");
    })();
  }
  private move(taskId: string, state: Row["state"], reason: MissionFollowReason | null = null, detail: string | null = null): void {
    this.d.db.prepare("UPDATE mission_follows SET state = ?, reason = ?, detail = ?, updated_at = ? WHERE task_id = ?")
      .run(state, reason, detail === null ? null : redactText(detail).slice(0, 500), this.d.now().toISOString(), taskId);
  }
  private failed(taskId: string, checks?: string): void {
    if (checks) this.d.db.prepare("INSERT INTO mission_follow_checks(task_id, failed) VALUES(?, ?) ON CONFLICT(task_id) DO UPDATE SET failed = excluded.failed").run(taskId, checks);
    else this.d.db.prepare("DELETE FROM mission_follow_checks WHERE task_id = ?").run(taskId);
  }
  private turn(taskId: string, reason: MissionFollowReason, detail: string): void {
    const state = this.row(taskId)?.state;
    if (state === "stopped" || state === "merged" || state === "closed") return;
    this.move(taskId, "your-turn", reason, detail);
  }
  private note(taskId: string, err: unknown): void {
    const detail = redactText(err instanceof Error ? err.message : String(err)).slice(0, 500);
    this.d.log?.warn({ taskId, detail }, "following a mission: tried again later");
    this.d.db.prepare("UPDATE mission_follows SET detail = ? WHERE task_id = ?").run(detail, taskId);
  }
  /** Written before it is sent, only while it is still followed and the workspace is open. */
  private send(row: Row, kind: "push" | "create", from: string | null, ticket: TaskTicket | undefined): number {
    return admitted(this.d.db, this.d.admission, ticket, () => {
      const now = this.row(row.task_id);
      if (now?.state !== row.state || now.head_sha !== row.head_sha) throw new Moved();
      return Number(this.d.db.prepare("INSERT INTO mission_follow_sends(task_id, kind, from_sha, sha, sent_at) VALUES(?, ?, ?, ?, ?)").run(row.task_id, kind, from, row.head_sha, this.d.now().toISOString()).lastInsertRowid);
    });
  }
  private settle(id: number, outcome: "ok" | "refused" | "unknown"): void {
    this.d.db.prepare("UPDATE mission_follow_sends SET outcome = ?, settled_at = ? WHERE id = ?").run(outcome, this.d.now().toISOString(), id);
  }
  private openCreate(taskId: string): boolean {
    return !!this.d.db.prepare("SELECT 1 FROM mission_follow_sends WHERE task_id = ? AND kind = 'create' AND (outcome IS NULL OR outcome = 'unknown')").get(taskId);
  }
}

/** One line of what was asked, without secrets. */
function titleOf(goal: string): string {
  const line = redactText(goal).split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "Work of a mission";
  return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line;
}

const toFollow = (r: Row): MissionFollow => ({
  state: r.state, ...(r.reason ? { reason: r.reason } : {}),
  ...(r.pr_number !== null ? { pullRequest: { repo: r.repo, number: r.pr_number, url: r.pr_url! } } : {}),
  ...(r.failed ? { failed: JSON.parse(r.failed) as NonNullable<MissionFollow["failed"]> } : {}),
  startedAt: r.created_at, updatedAt: r.updated_at,
});
