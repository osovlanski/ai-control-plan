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
 * - A check that failed on GitHub is given to the same agent, as a new mission in the same chat that starts at the pushed
 *   commit (API 2.85). At most three tries, counted in the database, and together within what the mission may spend. A
 *   try is an ordinary mission: the plane checks its work, and pushes it as one more commit.
 * - Each step reads where things stand and goes on from there, so a restart or a second pass does the same thing once.
 */
import { isTerminal, redactText, type AssistantId, type BudgetCaps, type RoutingExplanation, type TaskConsumption, type TaskIntent, type MissionFollow, type MissionFollowReason, type MissionFollowTurn, type MissionFollowView } from "@agent-plane/core";
import type { ResolvedAutopilotConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { commitFiles } from "../repo/git.js";
import { dispatchGitCli, type DispatchGit } from "./autopilot-dispatcher.js";
import { GitHubError, gitCli, readGitHubTokenFile, type PublicationGit, type PublicationGitHub, type PullRequest, type ReadyGitHub } from "./publications.js";
import { FIX_TOKENS_MIN, FIX_TOKENS_PER_WORK_TOKEN, FIX_TRIES, LOGS_MAX, endOfLog, fixGoal, readJobLog, type FailedJob, type LogFetch } from "./mission-fix.js";
import { AdmissionBlocked, admitted, type TaskAdmission, type TaskTicket } from "./task-admission.js";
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
interface FixRow { fix_task_id: string; task_id: string; n: number; base_sha: string; sha: string | null; outcome: "pushed" | "not_pushed" | "stopped" | null }
type Repo = ResolvedAutopilotConfig["repos"][string];

interface Started { assistantId: AssistantId; routingDecisionId: number }
/** What a try needs from the rest of the plane. */
export interface MissionFixDeps {
  assistants(): string[];
  route(taskId: string, assistantId?: AssistantId): { explanation: RoutingExplanation; routingDecisionId: number };
  /** Starts a created task, or says why not. `waitFor`: what stands in the way passes by itself, and the task is still CREATED. */
  launch(taskId: string, created: Started, ticket: TaskTicket | undefined): Promise<{ ok: true } | { ok: false; error: string; waitFor?: string }>;
  cancel(taskId: string): Promise<unknown>;
  /** Whether a mission stands still until a person answers it. */
  waits(taskId: string): boolean;
  /** The chat a mission belongs to, for the next mission in it. */
  conversation(task: TaskRow): { id: string; digest: string } | undefined;
  /** The caps a mission ran under, and what missions spent. */
  caps(taskId: string): BudgetCaps | undefined;
  spent(taskId: string): TaskConsumption;
}

export interface MissionFollowDeps {
  db: Db;
  tasks: TaskStore;
  repos: ResolvedAutopilotConfig["repos"];
  github?: PublicationGitHub & Partial<ReadyGitHub>;
  /** The read-only token of the waiting pull requests: the checks and the merge are read with it, never with the one that pushes. */
  reader?: { tokenFile: string; fetch?: ReadFetch; logs?: LogFetch };
  fixes: MissionFixDeps;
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
/** The agent cannot start now, and may later. */
class NotNow extends Error {}

type Seen = Pick<Row, "state" | "reason"> & { draft?: boolean; failed?: Array<{ name: string; url: string }>; jobs?: FailedJob[] };
/** Says more than that the checks failed, so it stays while they do. */
const KEPT: ReadonlySet<MissionFollowReason> = new Set(["fix_failed", "fix_changed_nothing", "tries_used", "budget_used", "workflow_files", "push_failed", "own_checks_failed", "not_checked"]);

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

  /** The mission that is followed: the one asked about, or the one that it fixes. */
  private missionOf(taskId: string): string {
    return (this.d.db.prepare("SELECT task_id AS id FROM mission_follow_fixes WHERE fix_task_id = ?").get(taskId) as { id: string } | undefined)?.id ?? taskId;
  }
  private fixesOf(taskId: string): FixRow[] {
    return this.d.db.prepare("SELECT * FROM mission_follow_fixes WHERE task_id = ? ORDER BY n").all(taskId) as FixRow[];
  }
  /** The try that is not settled yet. */
  private live(taskId: string): FixRow | undefined { return this.fixesOf(taskId).find((f) => f.outcome === null); }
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
    if (!this.d.tasks.get(taskId)) return undefined;
    const mission = this.missionOf(taskId), row = this.row(mission), why = this.why(this.d.tasks.get(mission)!);
    return { canFollow: why === null, ...(why ? { why } : {}), follow: row ? this.project(row) : null };
  }
  /** Every mission whose pull request waits for its owner now, for the mission list. */
  turns(): Map<string, MissionFollowTurn> {
    const rows = this.d.db.prepare("SELECT f.*, (SELECT COUNT(*) FROM mission_follow_fixes x WHERE x.task_id = f.task_id) AS tries FROM mission_follows f WHERE f.state = 'your-turn'").all() as Array<Row & { tries: number }>;
    return new Map(rows.map((r) => [r.task_id, {
      reason: r.reason!, ...(r.tries ? { tries: r.tries } : {}),
      ...(r.pr_number !== null ? { pullRequest: { repo: r.repo, number: r.pr_number, url: r.pr_url! } } : {}),
    }]));
  }
  private project(r: Row): MissionFollow {
    const tries = this.fixesOf(r.task_id), fix = r.state === "fixing" ? tries.find((f) => f.outcome === null) : undefined;
    return {
      state: r.state, ...(r.reason ? { reason: r.reason } : {}),
      ...(r.pr_number !== null ? { pullRequest: { repo: r.repo, number: r.pr_number, url: r.pr_url! } } : {}),
      ...(r.failed ? { failed: JSON.parse(r.failed) as NonNullable<MissionFollow["failed"]> } : {}),
      ...(tries.length ? { tries: tries.length } : {}),
      ...(fix ? { fix: { taskId: fix.fix_task_id, waits: this.d.fixes.waits(fix.fix_task_id) } } : {}),
      startedAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  /* ------------------------------------------------------- turn on, off -- */

  /** Turned on by a person. On what already waits for them, it looks again. */
  start(asked: string, ticket?: TaskTicket): void {
    const taskId = this.missionOf(asked);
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
  }

  /** Nothing more is sent, and a try that runs is cancelled. What is already on GitHub stays there. False: there was nothing to stop. */
  async stop(asked: string): Promise<boolean> {
    const taskId = this.missionOf(asked), row = this.row(taskId);
    if (!row || ["merged", "closed", "stopped"].includes(row.state)) return false;
    await this.end(taskId, "stopped");
    return true;
  }
  /** The follow is over first, so nothing the try still does is pushed. Then the try. */
  private async end(taskId: string, state: "stopped" | "merged" | "closed"): Promise<void> {
    const fix = this.live(taskId);
    this.d.db.transaction(() => { this.move(taskId, state); if (fix) this.settleFix(fix, "stopped"); })();
    if (fix && !isTerminal(this.d.tasks.get(fix.fix_task_id)!.state)) await this.d.fixes.cancel(fix.fix_task_id);
  }

  /* -------------------------------------------------------------- drive -- */

  /** The mission ended, or a minute went by. Never throws. */
  async sweep(): Promise<void> {
    if (!this.d.github) return;
    const rows = this.d.db.prepare("SELECT task_id FROM mission_follows WHERE state IN ('waiting', 'opening', 'checks', 'fixing') OR (state = 'your-turn' AND (pr_number IS NOT NULL OR reason = 'unsure')) ORDER BY created_at, task_id").all() as Array<{ task_id: string }>;
    for (const row of rows) await this.drive(row.task_id);
  }
  onTerminal(ended: string): void {
    const taskId = this.missionOf(ended), state = this.row(taskId)?.state;
    if (state === "fixing" && ended !== taskId) void (this.inFlight.get(taskId) ?? Promise.resolve()).then(() => this.drive(taskId));
    else if (state === "waiting") void this.drive(taskId);
  }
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
      if (open?.pr_number && ["checks", "fixing", "your-turn"].includes(open.state)) await this.check(open, ticket);
      if (this.row(taskId)?.state === "fixing") await this.land(taskId, ticket);
    } catch (err) {
      if (err instanceof Moved || err instanceof AdmissionBlocked) return;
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
    const checked = this.checked(taskId);
    if (!checked) return;
    const { sha } = checked;

    const repo = this.repoOf(task);
    if (!repo) throw new YourTurn("not_set_up", "the repository is no longer configured");
    const baseSha = task.base_ref ? await this.objects.revParse(repo.path, `${task.base_ref}^{commit}`) : null;
    if (!baseSha || !await this.onBase(repo, baseSha)) throw new YourTurn("other_start", `the mission did not start from ${repo.base}`);
    if (!await this.mayPush(repo.path, baseSha, sha)) throw new YourTurn("no_changes", "the mission changed no files");

    const title = titleOf(task.goal);
    const body = [
      `Agentic OS opened this draft for a mission, after the mission's own checks passed (${checked.passed} passed${checked.skipped ? `, ${checked.skipped} skipped` : ""}).`,
      "", "No agent merges it.", "", `${MARKER}: ${taskId}`, "",
    ].join("\n");
    const headSha = await this.objects.commitTree(repo.path, { tree: `${sha}^{tree}`, parent: baseSha, message: `${title}\n\nMission ${taskId}\n`, ...AUTHOR, date: task.updated_at });
    admitted(this.d.db, this.d.admission, ticket, () => {
      if (this.row(taskId)?.state !== "waiting") throw new Moved();
      this.d.db.prepare("UPDATE mission_follows SET state = 'opening', repo = ?, base = ?, base_sha = ?, head_sha = ?, title = ?, body = ?, detail = NULL, updated_at = ? WHERE task_id = ?")
        .run(repo.github, repo.base, baseSha, headSha, title, body, this.d.now().toISOString(), row.task_id);
    });
  }
  /** The commit of a finished mission that the plane's own checks passed at. Null: they still run. */
  private checked(taskId: string): { sha: string; passed: number; skipped: number } | null {
    const v = latestVerification(this.d.db, taskId);
    if (v && ["ready", "claimed"].includes(v.runState)) return null;
    const sha = v?.evidence.testedSha;
    if (!v || v.passed === null || !sha) throw new YourTurn("not_checked", "the plane has no checks of this mission's work");
    if (!v.passed) throw new YourTurn("own_checks_failed", "the mission's own checks did not pass");
    if (v.evidence.freshness !== "current") throw new YourTurn("not_checked", "the work changed after it was checked");
    return { sha, passed: v.checks.passed, skipped: v.checks.skipped };
  }
  /** False when nothing changed. Work under .github/ is the owner's to send. */
  private async mayPush(repoPath: string, from: string, to: string): Promise<boolean> {
    const [before, after] = await Promise.all([commitFiles(repoPath, from), commitFiles(repoPath, to)]);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p)?.id !== after.get(p)?.id || before.get(p)?.mode !== after.get(p)?.mode);
    // Without regard to case: a checkout on another system would write it to the same place.
    if (changed.some((p) => /^\.github\//i.test(p))) throw new YourTurn("workflow_files", "the mission changed files under .github/");
    return changed.length > 0;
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
      if (this.lost(row.task_id, head) >= PUSHES_MAX) throw new YourTurn("push_failed", `the push did not land ${PUSHES_MAX} times`);
      await this.push(row, repo.path, head, null, ticket);
    } else this.landed(row.task_id, head);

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

  /** Only when the branch is where the plane left it: at `from`, or not there at all. */
  private async push(row: Row, repoPath: string, sha: string, from: string | null, ticket: TaskTicket | undefined): Promise<void> {
    const push = this.send(row, "push", from, ticket, sha);
    try {
      // An empty expectation is git's own way to say: only when no such branch exists.
      await this.git.pushWithLease(repoPath, "origin", branchOf(row.task_id), sha, from ?? "");
    } catch (err) {
      this.settle(push, "unknown");
      throw err; // where the branch is now is read by the next pass
    }
    this.settle(push, "ok");
  }
  /** Pushes of this commit whose answer was lost. */
  private lost(taskId: string, sha: string): number {
    return this.d.db.prepare("SELECT COUNT(*) FROM mission_follow_sends WHERE task_id = ? AND kind = 'push' AND sha = ? AND outcome = 'unknown'").pluck().get(taskId, sha) as number;
  }
  /** An earlier push whose answer was lost did land. */
  private landed(taskId: string, sha: string): void {
    this.d.db.prepare("UPDATE mission_follow_sends SET outcome = 'ok', settled_at = ? WHERE task_id = ? AND kind = 'push' AND sha = ? AND outcome IS NOT 'ok'").run(this.d.now().toISOString(), taskId, sha);
  }

  /**
   * What GitHub says about the pull request now. It is read again also while it is the owner's turn, because the merge
   * is what ends it, and because a check that was run again can change whose turn it is.
   */
  private async check(row: Row, ticket: TaskTicket | undefined): Promise<void> {
    const now = this.d.now().getTime(), before = this.readAt.get(row.task_id);
    if (before !== undefined && now - before < FOLLOW_READ_MS) return;
    this.readAt.set(row.task_id, now);
    let seen: Seen;
    try {
      seen = await this.standing(row, now);
    } catch (err) {
      if (!(err instanceof GitHubError) || err.kind !== "auth") throw err;
      seen = { state: "your-turn", reason: "github_refused" };
    }
    const at = this.row(row.task_id)!;
    // Stopped, or a new commit went out, while it was read.
    if (at.state !== row.state || at.head_sha !== row.head_sha) return;
    if (seen.state === "merged" || seen.state === "closed") return this.end(row.task_id, seen.state);
    if (row.state === "fixing") return; // the checks are known, and the try goes on
    if (seen.reason === "checks_failed") {
      this.failed(row.task_id, JSON.stringify(seen.failed));
      // Only checks that were waited for start a try. While it is the owner's turn, the plane does nothing of its own.
      if (row.state === "checks") {
        try { return await this.fix(row, seen.jobs ?? [], ticket); } catch (err) {
          if (!(err instanceof NotNow)) throw err;
          return this.note(row.task_id, err);
        }
      }
      if (row.reason !== null && KEPT.has(row.reason)) return;
    } else this.failed(row.task_id);
    if (seen.draft) return this.ready(row, ticket);
    if (at.state !== seen.state || at.reason !== seen.reason) this.move(row.task_id, seen.state, seen.reason);
  }
  private async standing(row: Row, now: number): Promise<Seen> {
    const token = readGitHubTokenFile(this.d.reader!.tokenFile), get = (path: string) => readGitHub(`/repos/${row.repo}${path}`, token, this.d.reader!.fetch);
    const pr = await get(`/pulls/${row.pr_number}`);
    if (!isRecord(pr) || !isRecord(pr.head) || typeof pr.head.sha !== "string") throw new GitHubError("unknown", 200, "GET pull: unreadable answer");
    if (pr.merged === true) return { state: "merged", reason: null };
    if (pr.state === "closed") return { state: "closed", reason: null };
    if (row.state === "fixing") return { state: "fixing", reason: null };
    if (pr.head.sha !== row.head_sha) return { state: "your-turn", reason: "branch_moved" };
    const runs = newestRuns(await get(`/actions/runs?head_sha=${row.head_sha}&event=pull_request&per_page=100`), row.head_sha!);
    if (!runs.length) {
      const pushed = this.d.db.prepare("SELECT MAX(settled_at) FROM mission_follow_sends WHERE task_id = ? AND kind = 'push' AND outcome = 'ok'").pluck().get(row.task_id) as string | null;
      const opened = Math.max(Date.parse(String(pr.created_at)) || 0, pushed ? Date.parse(pushed) : 0);
      return now - opened > NO_CHECKS_MS ? { state: "your-turn", reason: "no_github_checks" } : { state: "checks", reason: null };
    }
    if (runs.some((r) => r.status !== "completed")) return { state: "checks", reason: null };
    if (runs.every(runPassed)) return { state: "your-turn", reason: "ready", draft: pr.draft === true };
    const failed: Array<{ name: string; url: string }> = [], broken: FailedJob[] = [];
    for (const run of runs.filter((r) => !runPassed(r))) {
      const answer = await get(`/actions/runs/${Number(run.id)}/jobs?per_page=100`);
      if (!isRecord(answer) || !Array.isArray(answer.jobs)) throw new GitHubError("unknown", 200, "GET jobs: unreadable answer");
      const jobs = answer.jobs.filter((j): j is Record<string, unknown> => isRecord(j) && Number.isSafeInteger(j.id) && !runPassed(j));
      const page = `https://github.com/${row.repo}/actions/runs/${Number(run.id)}`;
      // A workflow that could not even start has no job to name.
      if (!jobs.length) failed.push({ name: String(run.name ?? "check").slice(0, 200), url: page });
      for (const job of jobs) {
        const name = String(job.name).slice(0, 200);
        failed.push({ name, url: `${page}/job/${Number(job.id)}` });
        // One that a person cancelled, or that waits for an approval, did not say that the code is wrong.
        if (job.conclusion === "failure" || job.conclusion === "timed_out") broken.push({ id: Number(job.id), name });
      }
    }
    return { state: "your-turn", reason: "checks_failed", failed: failed.slice(0, FAILED_MAX), jobs: broken };
  }

  /** All checks passed at this commit, so it is no draft any more, and the owner's click is all that is left. */
  private async ready(row: Row, ticket: TaskTicket | undefined): Promise<void> {
    const said = this.d.db.prepare("SELECT outcome FROM mission_follow_sends WHERE task_id = ? AND kind = 'ready' AND sha = ?").pluck().all(row.task_id, row.head_sha) as Array<string | null>;
    // It was marked ready and is a draft again: its owner put it back. A refusal stands until the owner asks again.
    const enough = said.includes("ok") || (said.includes("refused") && row.state !== "checks") || said.length >= PUSHES_MAX;
    if (!this.d.github!.markReady || enough) {
      if (row.reason !== "still_draft") this.move(row.task_id, "your-turn", "still_draft");
      return;
    }
    const send = this.send(row, "ready", null, ticket);
    let answer: Awaited<ReturnType<ReadyGitHub["markReady"]>>;
    try { answer = await this.d.github!.markReady(row.repo, row.pr_number!, row.head_sha!); } catch (err) {
      const auth = err instanceof GitHubError && err.kind === "auth";
      this.settle(send, auth ? "refused" : "unknown");
      throw err; // read again, and asked again when it is still a draft
    }
    this.settle(send, answer === "ready" ? "ok" : "refused");
    if (answer === "moved") return; // the next read says what it is now
    // Stopped while it was on its way.
    if (this.row(row.task_id)?.state === row.state) this.move(row.task_id, "your-turn", answer === "ready" ? "ready" : "still_draft");
  }

  /* -------------------------------------------------------------- fixes -- */

  /** One more try for the checks that failed, or the owner's turn when there is none left. */
  private async fix(row: Row, jobs: FailedJob[], ticket: TaskTicket | undefined): Promise<void> {
    const { db, tasks, fixes } = this.d, taskId = row.task_id, task = tasks.get(taskId)!;
    if (!jobs.length) throw new YourTurn("checks_failed", "what failed on GitHub is nothing that code can fix");
    const before = this.fixesOf(taskId), n = before.length + 1;
    if (n > FIX_TRIES) throw new YourTurn("tries_used", `${FIX_TRIES} tries were made`);
    const left = this.left(taskId, before);
    const checks: Array<{ name: string; log: string | null }> = [];
    try {
      const token = readGitHubTokenFile(this.d.reader!.tokenFile);
      for (const [i, job] of jobs.entries()) {
        const raw = i < LOGS_MAX ? await readJobLog(row.repo, job.id, token, this.d.reader!.logs) : null;
        checks.push({ name: job.name, log: raw === null ? null : endOfLog(raw) });
      }
    } catch (err) {
      // The reading token, not the one that pushes: the Autopilot goes on.
      if (err instanceof GitHubError && err.kind === "auth") throw new YourTurn("github_refused", err.message);
      throw err;
    }

    const intent = JSON.parse(task.intent_json) as TaskIntent;
    // Whoever wrote it last fixes it, on the model that was asked for.
    const last = db.prepare("SELECT assistant_id FROM runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(before.at(-1)?.fix_task_id ?? taskId) as { assistant_id: string } | undefined;
    const assistantId = (fixes.assistants().includes(last?.assistant_id ?? "") ? last!.assistant_id : undefined) as AssistantId | undefined;
    if (intent.overrides?.model && (!assistantId || (intent.overrides.assistantId && intent.overrides.assistantId !== assistantId))) {
      throw new YourTurn("fix_failed", "The requested model needs its original author. Choose the repair assistant explicitly.");
    }
    const model = intent.overrides?.model;
    const conversation = fixes.conversation(task);
    const made = admitted(db, this.d.admission, ticket, () => {
      const now = this.row(taskId);
      if (now?.state !== "checks" || now.head_sha !== row.head_sha) throw new Moved();
      const fixTaskId = tasks.create({
        profile: intent.profile,
        goal: fixGoal({ number: row.pr_number!, n, headSha: row.head_sha!, goal: redactText(task.goal), checks }), constraints: tasks.envelope(taskId).constraints, repoPath: task.repo_path!,
        ...(assistantId !== undefined ? { overrides: { assistantId, ...(model !== undefined ? { model } : {}) } } : {}),
        ...(intent.requirements ? { requirements: intent.requirements } : {}), ...(task.run_as === "agent" ? { runAs: "agent" as const } : {}), ...(conversation ? { conversation } : {}),
      }, ticket).taskId;
      db.prepare("INSERT INTO mission_follow_fixes(fix_task_id, task_id, n, base_sha, max_tokens, max_cost_usd, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)")
        .run(fixTaskId, taskId, n, row.head_sha, left.max_tokens ?? null, left.max_cost_usd ?? null, this.d.now().toISOString());
      const { explanation, routingDecisionId } = fixes.route(fixTaskId, assistantId);
      if (!explanation.chosen) {
        // Rolled back whole: an agent that cannot start is no try.
        const why = explanation.candidates.find((c) => c.assistantId === assistantId)?.filterFailures ?? [];
        if (why.length && why.every((f) => /^(cooldown: |quota )/.test(f))) throw new NotNow(`${assistantId} cannot start now: ${why.join("; ")}`);
        throw new YourTurn("fix_failed", `${assistantId ?? "no assistant"} cannot run the fix: ${why.join("; ")}`);
      }
      this.move(taskId, "fixing");
      return { fixTaskId, assistantId: explanation.chosen as AssistantId, routingDecisionId };
    });
    await this.launch(taskId, made.fixTaskId, made, ticket);
  }
  /** What the tries may still spend, or the owner's turn when it is nothing. */
  private left(taskId: string, before: readonly FixRow[]): BudgetCaps {
    const caps = this.d.fixes.caps(taskId) ?? {}, used = { tokens: 0, usd: 0 };
    for (const f of before) { const c = this.d.fixes.spent(f.fix_task_id); used.tokens += c.tokens; used.usd += c.costUsd; }
    const own = caps.max_tokens ?? Math.max(FIX_TOKENS_MIN, Math.ceil(this.d.fixes.spent(taskId).tokens * FIX_TOKENS_PER_WORK_TOKEN));
    if (used.tokens >= own || (caps.max_cost_usd !== undefined && used.usd >= caps.max_cost_usd)) throw new YourTurn("budget_used", `the tries used ${used.tokens} tokens`);
    return { ...(caps.max_tokens !== undefined ? { max_tokens: caps.max_tokens - used.tokens } : {}), ...(caps.max_cost_usd !== undefined ? { max_cost_usd: caps.max_cost_usd - used.usd } : {}) };
  }
  private async launch(taskId: string, fixTaskId: string, made: Started, ticket: TaskTicket | undefined): Promise<void> {
    const started = await this.d.fixes.launch(fixTaskId, made, ticket);
    if (started.ok) return;
    if (started.waitFor !== undefined) return this.note(taskId, new Error(started.waitFor));
    throw new YourTurn("fix_failed", started.error);
  }

  /** The try ended: its work becomes one more commit on the branch. Nothing here while it still runs. */
  private async land(taskId: string, ticket: TaskTicket | undefined): Promise<void> {
    const row = this.row(taskId)!, fix = this.live(taskId);
    if (!fix) return this.move(taskId, "checks");
    const task = this.d.tasks.get(fix.fix_task_id)!;
    if (task.state === "CREATED") {
      // Made, and not started: the workspace was closed, Cockpit was away, or the plane stopped in between.
      const { explanation, routingDecisionId } = admitted(this.d.db, this.d.admission, ticket, () => this.d.fixes.route(fix.fix_task_id, (JSON.parse(task.intent_json) as TaskIntent).overrides?.assistantId));
      if (!explanation.chosen) return;
      return this.launch(taskId, fix.fix_task_id, { assistantId: explanation.chosen as AssistantId, routingDecisionId }, ticket);
    }
    if (!isTerminal(task.state)) return;
    if (task.state !== "COMPLETED") throw new YourTurn("fix_failed", `try ${fix.n} ended ${task.state}`);
    const repo = this.repoOf(this.d.tasks.get(taskId)!), branch = branchOf(taskId);
    if (!repo || repo.github !== row.repo) throw new YourTurn("not_set_up", "the repository is no longer configured");
    let sha = fix.sha;
    if (!sha) {
      const checked = this.checked(fix.fix_task_id);
      if (!checked) return;
      if (!await this.mayPush(repo.path, fix.base_sha, checked.sha)) throw new YourTurn("fix_changed_nothing", `try ${fix.n} changed no files`);
      sha = await this.objects.commitTree(repo.path, { tree: `${checked.sha}^{tree}`, parent: fix.base_sha, message: `Fix the failed checks (try ${fix.n})\n\nMission ${fix.fix_task_id}\n`, ...AUTHOR, date: task.updated_at });
      this.d.db.prepare("UPDATE mission_follow_fixes SET sha = ? WHERE fix_task_id = ? AND outcome IS NULL").run(sha, fix.fix_task_id);
    }
    const at = await this.d.github!.getBranchSha(row.repo, branch);
    if (at !== sha) {
      if (at !== fix.base_sha) throw new YourTurn("branch_moved", `${branch} is at ${at}`);
      if (this.lost(taskId, sha) >= PUSHES_MAX) throw new YourTurn("push_failed", `the push did not land ${PUSHES_MAX} times`);
      await this.push(row, repo.path, sha, fix.base_sha, ticket);
    } else this.landed(taskId, sha);
    this.d.db.transaction(() => {
      if (this.row(taskId)!.state !== "fixing") throw new Moved();
      this.settleFix(fix, "pushed");
      this.d.db.prepare("UPDATE mission_follows SET head_sha = ? WHERE task_id = ?").run(sha, taskId);
      this.failed(taskId);
      this.move(taskId, "checks");
    })();
    this.readAt.delete(taskId);
  }
  private settleFix(fix: FixRow, outcome: NonNullable<FixRow["outcome"]>): void {
    this.d.db.prepare("UPDATE mission_follow_fixes SET outcome = ?, settled_at = ? WHERE fix_task_id = ? AND outcome IS NULL").run(outcome, this.d.now().toISOString(), fix.fix_task_id);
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
    const fix = this.live(taskId);
    this.d.db.transaction(() => {
      this.move(taskId, "your-turn", reason, detail);
      if (fix) this.settleFix(fix, "not_pushed");
    })();
  }
  private note(taskId: string, err: unknown): void {
    const detail = redactText(err instanceof Error ? err.message : String(err)).slice(0, 500);
    this.d.log?.warn({ taskId, detail }, "following a mission: tried again later");
    this.d.db.prepare("UPDATE mission_follows SET detail = ? WHERE task_id = ?").run(detail, taskId);
  }
  /** Written before it is sent, only while it is still followed and the workspace is open. */
  private send(row: Row, kind: "push" | "create" | "ready", from: string | null, ticket: TaskTicket | undefined, sha = row.head_sha): number {
    return admitted(this.d.db, this.d.admission, ticket, () => {
      const now = this.row(row.task_id);
      if (now?.state !== row.state || now.head_sha !== row.head_sha) throw new Moved();
      return Number(this.d.db.prepare("INSERT INTO mission_follow_sends(task_id, kind, from_sha, sha, sent_at) VALUES(?, ?, ?, ?, ?)").run(row.task_id, kind, from, sha, this.d.now().toISOString()).lastInsertRowid);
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
