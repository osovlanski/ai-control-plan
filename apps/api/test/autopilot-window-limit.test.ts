/**
 * G1 (docs/agentic-os-auto-copilot-plan.md §G, docs/autopilot/stage4-proof-matrix.md): three
 * autopilot items from an EMPTY task queue in one window, a fourth eligible item refused
 * "window count". Isolated: a temporary plane (SQLite in a temp dir), the fake provider, a fake
 * GitHub whose refs and commits live in a local bare repository, a local acceptance executor.
 * No real provider, no live host, no production window, no secret.
 *
 * Both places the count is enforced are driven:
 * - selection (`AutopilotDispatcher.selectNext`): the fourth item is never reserved, so no
 *   GitHub write, no attempt, no task, no claim, no session, no charge;
 * - the launch check (`AutopilotService.launchCheck`, §C.2.3 step 6), reached by an attempt that
 *   bypassed selection: refused before any provider start, nothing charged, every claim released,
 *   held for the next window, and charged in that window, once, at its launch.
 *
 * Evidence doc: docs/autopilot/g1-window-limit-evidence.md.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_USER_DEFAULTS } from "../src/config.js";
import type { AcceptanceExecutor } from "../src/modules/acceptance-run.js";
import { dispatchGitCli, type DispatchGit } from "../src/modules/autopilot-dispatcher.js";
import { gitCli, type GitCommit, type PullRequest, type ReservationCommitInput, type ReservationGitHub, type PublicationGitHub } from "../src/modules/publications.js";
import { bootRig, reaches, type Rig } from "./helpers/composer-cockpit.js";

const GIT_ENV = {
  ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
};
// The plane's own `git commit` (the checkpoint) reads the process environment; a CI runner has no identity.
Object.assign(process.env, GIT_ENV);
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: GIT_ENV }).trim();
const gitIn = (cwd: string, input: string, env: Record<string, string>, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, env: { ...GIT_ENV, ...env } }).trim();

const T0 = Date.parse("2030-01-01T23:00:00.000Z");
const MIN = 60_000;
const REPO = "osovlanski/demo";
let instant = T0;
const now = () => new Date(instant);
const at = (ms: number) => new Date(ms).toISOString();

/** GitHub's REST side, recording every write. Refs and commits are the bare repository's; PRs live here. */
class FakeGitHub implements ReservationGitHub, PublicationGitHub {
  prs: PullRequest[] = [];
  refCreates: Array<{ branch: string; sha: string; answer: string }> = [];
  commitCreates = 0;
  private nextNumber = 100;
  bare = "";

  async getBranchSha(_repo: string, branch: string) {
    try { return git(this.bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); } catch { return null; }
  }
  async listPullsForHead(_repo: string, branch: string) { return this.prs.filter((p) => p.headRef === branch).map((p) => ({ ...p })); }
  async getCommit(_repo: string, sha: string): Promise<GitCommit | null> {
    let raw: string;
    try { raw = execFileSync("git", ["-C", this.bare, "cat-file", "commit", sha], { encoding: "utf8" }); } catch { return null; }
    const [head, ...rest] = raw.split("\n\n");
    const parents = head!.split("\n").filter((l) => l.startsWith("parent ")).map((l) => l.slice(7));
    return { sha, message: rest.join("\n\n"), parents };
  }
  async createCommit(_repo: string, c: ReservationCommitInput) {
    this.commitCreates++;
    const date = `${Math.floor(Date.parse(c.date) / 1000)} +0000`;
    return gitIn(this.bare, c.message, { GIT_AUTHOR_NAME: c.name, GIT_AUTHOR_EMAIL: c.email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: c.name, GIT_COMMITTER_EMAIL: c.email, GIT_COMMITTER_DATE: date },
      "commit-tree", c.tree, "-p", c.parent, "-F", "-");
  }
  async createRef(_repo: string, branch: string, sha: string): Promise<"created" | "exists"> {
    let created = true;
    try { execFileSync("git", ["-C", this.bare, "update-ref", `refs/heads/${branch}`, sha, ""], { stdio: "pipe" }); } catch { created = false; }
    this.refCreates.push({ branch, sha, answer: created ? "201" : "422" });
    return created ? "created" : "exists";
  }
  async createPull(_repo: string, input: { title: string; head: string; base: string; body: string; draft: boolean }) {
    const pr: PullRequest = { number: ++this.nextNumber, url: `https://github.invalid/${REPO}/pull/${this.nextNumber}`, state: "open", merged: false, draft: input.draft,
      body: input.body, headRef: input.head, headSha: git(this.bare, "rev-parse", `refs/heads/${input.head}`), headRepo: REPO, baseRef: input.base };
    this.prs.push(pr);
    return { ...pr };
  }
}

/** Runs the acceptance command as the test user in the snapshot (TEST-ONLY: online, so the server allows it explicitly). */
function localExecutor(): AcceptanceExecutor {
  return {
    offline: false,
    stop: async () => {},
    exec: (req) => new Promise((resolve) => {
      try {
        const output = execFileSync("/bin/sh", ["-c", req.command], { cwd: req.cwd, encoding: "utf8", stdio: "pipe" });
        resolve({ exitCode: 0, signal: null, output });
      } catch (err) {
        resolve({ exitCode: (err as { status?: number }).status ?? 1, signal: null, output: String((err as { stderr?: string }).stderr ?? "") });
      }
    }),
  };
}

/** Four independent, night-eligible `oci-loop` items: nothing but the window count stops the fourth. */
const ITEMS = ["item-a", "item-b", "item-c", "item-d"];
const backlogYaml = (ids: string[]) => [
  "version: 1", "items:",
  ...ids.flatMap((id) => [
    `  - id: ${id}`, `    title: "Do ${id}"`, `    phase: "test"`, `    repo: ai-control-plan`, `    size: S`,
    `    depends_on: []`, `    files: ["${id}.txt"]`, `    lane: oci-loop`, `    profile: auto`, `    night: true`,
    `    notes: "Write ${id}.txt."`,
    `    acceptance:`, `      commands:`, `        - { run: "test -f ${id}.txt", replaySafe: true }`, `      writable: ["out"]`,
  ]),
].join("\n") + "\n";

let rig: Rig | undefined;
let gh: FakeGitHub;
let idle: { ok: boolean };
afterEach(async () => {
  if (rig) { try { execFileSync("chmod", ["-R", "u+w", rig.root]); } catch { /* ignore */ } }
  await rig?.close();
  rig = undefined;
  instant = T0;
});

// Only this fixture's main is immutable: the fake opens PRs but never merges.
// Share its real first fetch across backlog and base checks. Item refs, Git
// object reads, reservations, checkpoints and pushes still use real Git.
function fixtureGit(git: DispatchGit): DispatchGit {
  let fetchedRepo: string | undefined;
  return {
    ...git,
    async fetch(repo, specs) {
      if (specs.length !== 1 || specs[0] !== "+refs/heads/main:refs/remotes/origin/main") {
        return git.fetch(repo, specs);
      }
      if (repo === fetchedRepo) return;
      await git.fetch(repo, specs);
      fetchedRepo = repo;
    },
  };
}

async function boot(): Promise<Rig> {
  idle = { ok: true };
  gh = new FakeGitHub();
  rig = await bootRig({
    now,
    requireRevision: true,
    assistants: { "fake-claude": { provider: "fake", options: { agentUser: true } } },
    configure: (config) => {
      const repo = config.repoAllowlist[0]!;
      const root = join(config.dir, "..");
      const tree = join(root, "aos");
      mkdirSync(join(tree, "worktrees"), { recursive: true });
      mkdirSync(join(tree, "profiles"), { recursive: true });
      chmodSync(join(tree, "profiles"), 0o2750);
      config.execution.agentUser = { ...AGENT_USER_DEFAULTS, closeSchedule: join(config.dir, "test-close-windows"), profilesRoot: join(tree, "profiles"), worktreesRoot: join(tree, "worktrees") };
      config.scheduler = { ...config.scheduler!, resources: { "oci-heavy": 1 } };
      config.autopilot.repos = { "ai-control-plan": { github: REPO, path: repo, base: "main" } };
      const bare = join(root, "origin.git");
      gh.bare = bare;
      mkdirSync(join(repo, "docs", "progress"), { recursive: true });
      writeFileSync(join(repo, "docs", "progress", "backlog.yaml"), backlogYaml(ITEMS));
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "backlog");
      // Seed the bare origin locally without a push. The dispatcher performs
      // the first fetch, so a missing fetch cannot leave a usable tracking ref.
      git(repo, "clone", "--bare", "--local", "-q", repo, bare);
      git(repo, "remote", "add", "origin", bare);
    },
    autopilotHostGate: () => ({ ok: true }),
    serverDeps: {
      acceptanceExecutor: localExecutor(),
      acceptanceAgentIdle: () => (idle.ok ? { ok: true } : { ok: false, detail: "TEST: agent slice held" }),
      publicationSleep: async () => {},
      autopilotGit: gitCli(30_000),
      autopilotGitHub: gh,
      autopilotDispatchGit: fixtureGit(dispatchGitCli()),
    },
  });
  const schedule = join(rig.config.dir, "test-close-windows");
  expect(rig.config.execution.agentUser?.closeSchedule).toBe(schedule);
  expect(readFileSync(schedule, "utf8")).toContain("# aos close schedule:");
  return rig;
}

const ap = () => rig!.built.autopilot;
const dispatcher = () => rig!.built.dispatcher;
const db = () => rig!.db;
const bareRef = (branch: string) => { try { return git(gh.bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); } catch { return null; } };

/** Everything the plane holds that a refused item could leak, in one comparable snapshot. */
function ledger() {
  const count = (sql: string, ...args: unknown[]) => (db().prepare(sql).get(...args) as { n: number }).n;
  return {
    tasks: count("SELECT COUNT(*) AS n FROM tasks"),
    attempts: count("SELECT COUNT(*) AS n FROM autopilot_attempts"),
    nonFinalAttempts: count("SELECT COUNT(*) AS n FROM autopilot_attempts WHERE state NOT IN ('published','closed','failed','blocked','cancelled','conflict','external')"),
    runs: count("SELECT COUNT(*) AS n FROM runs"),
    sessions: count("SELECT COUNT(*) AS n FROM autopilot_sessions"),
    charges: count("SELECT COUNT(*) AS n FROM autopilot_window_charges"),
    liveClaims: count("SELECT COUNT(*) AS n FROM resource_claims WHERE released_at IS NULL"),
    claims: count("SELECT COUNT(*) AS n FROM resource_claims"),
    poolInUse: rig!.built.scheduler.pools().find((p) => p.resource === "oci-heavy")!,
    refCreates: gh.refCreates.length,
    commitCreates: gh.commitCreates,
    prs: gh.prs.length,
    profiles: readdirSync(rig!.config.execution.agentUser!.profilesRoot).length,
  };
}
const chargesOf = (windowId: string) => db().prepare("SELECT attempt_id, charged_at FROM autopilot_window_charges WHERE window_id = ? ORDER BY charged_at").all(windowId) as Array<{ attempt_id: string; charged_at: string }>;
const sessionsOf = (attemptId: string) => db().prepare("SELECT session_id, window_id, admitted_at FROM autopilot_sessions WHERE attempt_id = ? ORDER BY admitted_at").all(attemptId) as Array<{ session_id: string; window_id: string; admitted_at: string }>;
const runsOf = (taskId: string) => db().prepare("SELECT id FROM runs WHERE task_id = ?").all(taskId) as Array<{ id: string }>;
const parked = (taskId: string) => rig!.built.scheduler.events(taskId).filter((e) => e.type === "autopilot.parked").map((e) => e.payload as { reason: string; detail: string; park: string; notBefore?: string });

/**
 * One item through the whole loop with no human step: select from the queue → reservation →
 * launch (the charge) → settled → acceptance → draft PR → `published`. Returns the attempt id and
 * the instant its provider session was admitted.
 */
async function oneItem(expectedItem: string): Promise<{ attemptId: string; taskId: string; launchedAt: string }> {
  // The loop re-ticks itself when an attempt moves, so the publication of the previous item has
  // usually selected this one already. Either way it is the dispatcher that selected it.
  if (!ap().currentAttempt()) expect(await dispatcher().tick()).toMatchObject({ action: "reserved", itemId: expectedItem, outcome: "created" });
  const a = ap().currentAttempt()!;
  expect(a.reservationOutcome).toBe("created");
  expect(a).toMatchObject({ itemId: expectedItem, state: "admitted" });
  const launchedAt = at(instant);
  idle.ok = false; // hold acceptance until the "agent's work" is in the worktree
  const done = reaches(rig!.built, a.taskId!, ["COMPLETED", "FAILED", "CANCELLED", "WAITING_INPUT"]);
  await rig!.built.scheduler.tick();
  expect(await done).toBe("COMPLETED");
  await dispatcher().idle();
  expect(ap().attempt(a.id)!.state).toBe("settled");
  writeFileSync(join(rig!.built.tasks.get(a.taskId!)!.worktree_path!, `${expectedItem}.txt`), "done\n");
  idle.ok = true;
  await dispatcher().tick();
  await dispatcher().idle();
  expect(ap().attempt(a.id)!.state).toBe("published");
  return { attemptId: a.id, taskId: a.taskId!, launchedAt };
}

describe("G1: three items in one window, the fourth refused by the window count", () => {
  it("launches three items serially from an empty queue, charges each once at its launch, and refuses the fourth at selection with nothing reserved", async () => {
    await boot();
    const window = ap().addWindow({ opensAt: at(instant - MIN), closesAt: at(instant + 8 * 60 * MIN), maxItems: 3 }, "op_test");
    ap().attest({ extraUsageOff: true, autoReloadOff: true }, "op_test");
    ap().start("op_test");
    // An empty task queue: the dispatcher, not a person, creates every task.
    expect(ledger()).toMatchObject({ tasks: 0, attempts: 0, runs: 0, charges: 0, liveClaims: 0, refCreates: 0 });

    const done: Array<{ attemptId: string; taskId: string; launchedAt: string }> = [];
    for (const [i, item] of ITEMS.slice(0, 3).entries()) {
      instant = T0 + i * 20 * MIN; // serial launches at distinct instants
      done.push(await oneItem(item));
      // Serial: at most one attempt is non-final (the next item, reserved by the loop's own re-tick and
      // not yet launched), and nothing is held or charged for it before its launch.
      const between = ledger();
      expect(between).toMatchObject({ liveClaims: 0, charges: i + 1, sessions: i + 1, runs: i + 1 });
      expect(between.nonFinalAttempts).toBeLessThanOrEqual(1);
      const pending = ap().currentAttempt();
      if (pending) expect(pending).toMatchObject({ itemId: ITEMS[i + 1], state: "admitted" });
      expect(ap().status().window).toMatchObject({ id: window.id, maxItems: 3, charged: i + 1 });
    }

    // Charging is accurate: one row per attempt, all in this window, each written at its first launch,
    // equal to the session's admission instant, and never twice.
    const charges = chargesOf(window.id);
    expect(charges).toEqual(done.map((d) => ({ attempt_id: d.attemptId, charged_at: d.launchedAt })));
    for (const d of done) {
      const sessions = sessionsOf(d.attemptId);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ window_id: window.id, admitted_at: d.launchedAt });
      expect(runsOf(d.taskId)).toHaveLength(1);
    }
    expect(gh.prs.map((p) => p.headRef)).toEqual(["os/item-a", "os/item-b", "os/item-c"]);

    // The fourth item is eligible (independent, night, oci-loop, queued) and is refused by the count alone.
    instant = T0 + 60 * MIN;
    const before = ledger();
    const refused = await dispatcher().tick();
    expect(refused).toEqual({ action: "idle", reason: "window count: 3 of 3 items already charged" });
    // A second tick in the same window refuses the same way (no drift, no retry storm).
    instant += 5 * MIN;
    expect(await dispatcher().tick()).toEqual({ action: "idle", reason: "window count: 3 of 3 items already charged" });
    // Nothing leaked: no GitHub write, no reservation ref, no attempt, no task, no run, no session, no charge, no claim, no profile.
    expect(ledger()).toEqual(before);
    expect(bareRef("os/item-d")).toBeNull();
    expect(ap().attemptsOfItem("item-d")).toEqual([]);
    expect(ap().status().window).toMatchObject({ charged: 3, maxItems: 3 });

    // The limit is the window's, not a lasting refusal: the next window admits the fourth item.
    instant = T0 + 9 * 60 * MIN;
    const next = ap().addWindow({ opensAt: at(instant - MIN), closesAt: at(instant + 8 * 60 * MIN), maxItems: 3 }, "op_test");
    const fourth = await oneItem("item-d");
    expect(chargesOf(next.id)).toEqual([{ attempt_id: fourth.attemptId, charged_at: fourth.launchedAt }]);
    expect(bareRef("main")).toBe(git(rig!.repo, "rev-parse", "refs/remotes/origin/main"));
    expect(chargesOf(window.id)).toHaveLength(3); // the first window's count never moved
  });

  it("an attempt that bypassed selection is refused at the launch check before any provider start, charged nothing, holds no claim, and is charged once in the next window", async () => {
    await boot();
    const window = ap().addWindow({ opensAt: at(instant - MIN), closesAt: at(instant + 8 * 60 * MIN), maxItems: 3 }, "op_test");
    ap().attest({ extraUsageOff: true, autoReloadOff: true }, "op_test");
    ap().start("op_test");
    for (const [i, item] of ITEMS.slice(0, 3).entries()) {
      instant = T0 + i * 20 * MIN;
      await oneItem(item);
    }
    expect(chargesOf(window.id)).toHaveLength(3);

    // A later window is on record, so the refusal waits for it rather than holding for an operator.
    const nextOpens = T0 + 9 * 60 * MIN;
    const next = ap().addWindow({ opensAt: at(nextOpens), closesAt: at(nextOpens + 8 * 60 * MIN), maxItems: 3 }, "op_test");

    // Defence in depth: an attempt admitted without the dispatcher's selection (the same calls the
    // dispatcher makes, minus its count check). The launch check is the last line.
    instant = T0 + 60 * MIN;
    const baseSha = git(gh.bare, "rev-parse", "refs/heads/main");
    const reserved = ap().reserve({ itemId: "item-d", reservationId: "res-bypass", reservationSha: baseSha });
    ap().reservationOwned(reserved.id, baseSha, "created");
    const admitted = ap().admit(reserved.id, { goal: "Do item-d", repoPath: rig!.repo });
    const taskId = admitted.taskId!;
    const before = ledger();

    await rig!.built.scheduler.tick();
    // The dispatch claims the pool and routes; the refusal comes at the provider-entry check. Wait for the park.
    for (let i = 0; i < 200 && parked(taskId).length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    await dispatcher().idle();
    const park = parked(taskId);
    expect(park).toHaveLength(1);
    expect(park[0]).toMatchObject({ reason: "window_closed", detail: "window count: 3 of 3 items already charged", park: "time", notBefore: next.opensAt });
    // No provider start, no session, no charge; the attempt never launched, so it stays `admitted`.
    expect(runsOf(taskId)).toHaveLength(0);
    expect(sessionsOf(admitted.id)).toHaveLength(0);
    expect(chargesOf(window.id).map((c) => c.attempt_id)).not.toContain(admitted.id);
    expect(ap().attempt(admitted.id)).toMatchObject({ state: "admitted", reason: "window_closed" });
    // Every claim the refused dispatch took is released, and the pool is free.
    const after = ledger();
    expect(after.liveClaims).toBe(0);
    expect(after.poolInUse).toMatchObject({ claimedUnits: 0, availableUnits: 1, notReadyTaskIds: [taskId], waitingTaskIds: [] });
    expect({ ...after, claims: 0, poolInUse: null }).toEqual({ ...before, claims: 0, poolInUse: null });

    // Still in the first window, a sweep launches nothing.
    instant += 30 * MIN;
    await rig!.built.scheduler.tick();
    expect(runsOf(taskId)).toHaveLength(0);
    expect(chargesOf(window.id)).toHaveLength(3);

    // The next window opens: the held attempt launches and is charged there, once, at the launch instant.
    instant = nextOpens + MIN;
    const done = reaches(rig!.built, taskId, ["COMPLETED", "FAILED", "CANCELLED"]);
    await rig!.built.scheduler.tick();
    expect(await done).toBe("COMPLETED");
    expect(chargesOf(next.id)).toEqual([{ attempt_id: admitted.id, charged_at: at(instant) }]);
    expect(chargesOf(window.id)).toHaveLength(3);
    expect(sessionsOf(admitted.id)).toEqual([expect.objectContaining({ window_id: next.id, admitted_at: at(instant) })]);
    expect(runsOf(taskId)).toHaveLength(1);
  });
});
