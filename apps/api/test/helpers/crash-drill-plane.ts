/**
 * G3 crash drill (docs/agentic-os-auto-copilot-plan.md §G, row G3): ONE life of a plane process.
 * `autopilot-crash-drill.test.ts` runs it as a child process, waits for it to freeze inside the
 * attempt state under test, sends it SIGKILL (a real `kill -9`: no `onClose`, no `finally`, no
 * flush), then boots a second life on the same database, disk and fake GitHub.
 *
 * Everything is local and fake: the fake provider (`FakeAdapter`), a "GitHub" whose refs and commits
 * live in a bare repository and whose pull requests live in a JSON file (so both lives see the same
 * GitHub), and an acceptance executor that runs the command as the test user. No credential, no
 * network beyond loopback, no host change. Secrets are the rig's FAKE-*-not-real values.
 *
 * Environment:
 * - `DRILL_ROOT`   persistent directory shared by both lives (plane dir, clone, origin, ledger).
 * - `DRILL_LIFE`   `1` (fresh plane: window, attestation, start, drive until the freeze) or
 *                  `2` (restart: the real entry's boot order, then drive until the attempt settles).
 * - `DRILL_FREEZE` (life 1) where to freeze; see `FreezePoint`.
 * - `DRILL_UNSAFE` `1`: the backlog's acceptance command is declared not replay-safe.
 * - `DRILL_RESOLVE` (life 2) `retry`: once the attempt holds in `publish_uncertain`, itay's resolve.
 * - `DRILL_RESTART` (life 2) `1`: once the attempt holds in `suspended`, itay's `POST /api/tasks/:id/restart`.
 *
 * Output: `FROZEN <point>` when life 1 is ready to be killed; `DONE <json>` when life 2 is settled.
 * Every external effect (provider start, create-ref, PR create, push, acceptance exec, scope stop)
 * is appended to `ledger.jsonl` BEFORE it happens, so the parent counts effects across both lives.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeAdapter } from "@agent-plane/adapters";
import { ensureCredential } from "../../src/auth/credential-file.js";
import { AGENT_USER_DEFAULTS } from "../../src/config.js";
import type { AcceptanceExecutor } from "../../src/modules/acceptance-run.js";
import { dispatchGitCli } from "../../src/modules/autopilot-dispatcher.js";
import { GitHubError, gitCli, type GitCommit, type PublicationGit, type PublicationGitHub, type PullRequest, type ReservationCommitInput, type ReservationGitHub } from "../../src/modules/publications.js";
import { bootRig } from "./composer-cockpit.js";

export type FreezePoint =
  | "reserving-landed" | "reserving-unlanded"
  | "admitted"
  | "running"
  | "accepting"
  | "publishing-push" | "publishing-create-landed" | "publishing-create-unlanded"
  | "uncertain-landed" | "uncertain-unlanded";

export const REPO = "osovlanski/drill-demo";
export const ITEMS = ["item-a", "item-b"] as const;

const ROOT = process.env.DRILL_ROOT!;
const LIFE = process.env.DRILL_LIFE === "2" ? 2 : 1;
const FREEZE = (LIFE === 1 ? process.env.DRILL_FREEZE : undefined) as FreezePoint | undefined;
const UNSAFE = process.env.DRILL_UNSAFE === "1";
const RESOLVE = process.env.DRILL_RESOLVE;
const RESTART = process.env.DRILL_RESTART === "1";
if (!ROOT) throw new Error("DRILL_ROOT is required");

const GIT_ENV = {
  ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
};
Object.assign(process.env, GIT_ENV); // the plane's own checkpoint commit reads the process environment
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: GIT_ENV, stdio: "pipe" }).trim();
const gitIn = (cwd: string, input: string, env: Record<string, string>, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, env: { ...GIT_ENV, ...env }, stdio: "pipe" }).trim();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const paths = {
  plane: join(ROOT, "plane"),
  repo: join(ROOT, "repo"),
  bare: join(ROOT, "origin.git"),
  aos: join(ROOT, "aos"),
  prs: join(ROOT, "prs.json"),
  ledger: join(ROOT, "ledger.jsonl"),
};

/* ------------------------------------------------------------- ledger -- */

function ledger(kind: string, detail: Record<string, unknown> = {}): void {
  appendFileSync(paths.ledger, `${JSON.stringify({ life: LIFE, kind, ...detail })}\n`);
}

let frozen = false;
/** Freeze here: tell the parent, then never return. The parent's SIGKILL ends the process. */
function freeze(point: string): Promise<never> {
  if (!frozen) {
    frozen = true;
    ledger("frozen", { point });
    process.stdout.write(`FROZEN ${point}\n`);
  }
  return new Promise<never>(() => {});
}

/* ------------------------------------------------- GitHub on the disk -- */

/** GitHub as both lives see it: refs and commits in the bare repository, pull requests in a JSON file. */
class DiskGitHub implements ReservationGitHub, PublicationGitHub {
  /** Set once a scripted create-PR failure fired, so the uncertain freeze waits for the next read. */
  private uncertainArmed = false;

  private readPrs(): PullRequest[] { return existsSync(paths.prs) ? JSON.parse(readFileSync(paths.prs, "utf8")) as PullRequest[] : []; }
  private writePrs(prs: PullRequest[]): void { writeFileSync(`${paths.prs}.tmp`, JSON.stringify(prs)); renameSync(`${paths.prs}.tmp`, paths.prs); }

  async getBranchSha(_repo: string, branch: string) {
    try { return git(paths.bare, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); } catch { return null; }
  }
  async listPullsForHead(_repo: string, branch: string) {
    if (this.uncertainArmed) return freeze(FREEZE!); // the sweep's reconcile read, with the attempt in publish_uncertain
    return this.readPrs().filter((p) => p.headRef === branch);
  }
  async getCommit(_repo: string, sha: string): Promise<GitCommit | null> {
    let raw: string;
    try { raw = execFileSync("git", ["-C", paths.bare, "cat-file", "commit", sha], { encoding: "utf8", stdio: "pipe" }); } catch { return null; }
    const [head, ...rest] = raw.split("\n\n");
    return { sha, message: rest.join("\n\n"), parents: head!.split("\n").filter((l) => l.startsWith("parent ")).map((l) => l.slice(7)) };
  }
  async createCommit(_repo: string, c: ReservationCommitInput) {
    ledger("github.createCommit");
    const date = `${Math.floor(Date.parse(c.date) / 1000)} +0000`;
    return gitIn(paths.bare, c.message, { GIT_AUTHOR_NAME: c.name, GIT_AUTHOR_EMAIL: c.email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: c.name, GIT_COMMITTER_EMAIL: c.email, GIT_COMMITTER_DATE: date },
      "commit-tree", c.tree, "-p", c.parent, "-F", "-");
  }
  async createRef(_repo: string, branch: string, sha: string): Promise<"created" | "exists"> {
    ledger("github.createRef.sent", { branch, sha });
    if (FREEZE === "reserving-unlanded") return freeze(FREEZE);
    let created = true;
    try { execFileSync("git", ["-C", paths.bare, "update-ref", `refs/heads/${branch}`, sha, ""], { stdio: "pipe" }); } catch { created = false; }
    ledger("github.createRef.landed", { branch, sha, created });
    if (FREEZE === "reserving-landed") return freeze(FREEZE); // landed; the 201 never reaches the plane
    return created ? "created" : "exists";
  }
  async createPull(_repo: string, input: { title: string; head: string; base: string; body: string; draft: boolean }) {
    ledger("github.createPull.sent", { head: input.head });
    const land = () => {
      const prs = this.readPrs();
      const number = 100 + prs.length + 1;
      const pr: PullRequest = { number, url: `https://github.invalid/${REPO}/pull/${number}`, state: "open", merged: false, draft: input.draft,
        body: input.body, headRef: input.head, headSha: git(paths.bare, "rev-parse", `refs/heads/${input.head}`), headRepo: REPO, baseRef: input.base };
      this.writePrs([...prs, pr]);
      ledger("github.createPull.landed", { number });
      return pr;
    };
    if (FREEZE === "publishing-create-unlanded") return freeze(FREEZE);
    if (FREEZE === "uncertain-unlanded") { this.uncertainArmed = true; throw new GitHubError("unknown", undefined, "POST pulls: The operation was aborted due to timeout (FAKE)"); }
    const pr = land();
    if (FREEZE === "publishing-create-landed") return freeze(FREEZE);
    if (FREEZE === "uncertain-landed") { this.uncertainArmed = true; throw new GitHubError("unknown", undefined, "POST pulls: The operation was aborted due to timeout (FAKE)"); }
    return { ...pr };
  }
}

/** The real git CLI for pushes, with the push ledgered (and frozen, for `publishing-push`). */
function ledgeredGit(): PublicationGit {
  const real = gitCli(30_000);
  return {
    isAncestor: (repoPath, a, d) => real.isAncestor(repoPath, a, d),
    pushWithLease: async (repoPath, remote, branch, sha, expected) => {
      ledger("git.push.sent", { branch, sha });
      if (FREEZE === "publishing-push") return freeze(FREEZE);
      await real.pushWithLease(repoPath, remote, branch, sha, expected);
      ledger("git.push.landed", { branch, sha });
    },
  };
}

/** Runs the acceptance command as the test user in the snapshot (TEST ONLY: online, as the dispatch test does). */
function ledgeredExecutor(): AcceptanceExecutor {
  return {
    offline: false,
    stop: async (unit) => { ledger("acceptance.stop", { unit }); },
    exec: (req) => {
      ledger("acceptance.exec", { command: req.command });
      if (FREEZE === "accepting") return freeze(FREEZE);
      return new Promise((resolve) => {
        try {
          const output = execFileSync("/bin/sh", ["-c", req.command], { cwd: req.cwd, encoding: "utf8", stdio: "pipe" });
          resolve({ exitCode: 0, signal: null, output });
        } catch (err) {
          resolve({ exitCode: (err as { status?: number }).status ?? 1, signal: null, output: String((err as { stderr?: string }).stderr ?? "") });
        }
      });
    },
  };
}

/* ------------------------------------------------------ fake provider -- */

// Every provider start is ledgered, and the session's "work" is a file in its worktree, so the
// checkpoint is a real commit above the reservation. `running`: the session starts, writes its work,
// says run.started, and then never ends, so SIGKILL lands mid-session.
type FakeInternals = { start(run: { workdir: string; prompt: string }): Promise<unknown>; pump(...args: unknown[]): Promise<void> };
const proto = FakeAdapter.prototype as unknown as FakeInternals;
const realStart = proto.start;
proto.start = async function (this: FakeInternals, run) {
  ledger("provider.start", { workdir: run.workdir });
  writeFileSync(join(run.workdir, "drill-work.txt"), `work done in life ${LIFE}\n`);
  return realStart.call(this, run);
};
if (FREEZE === "running") {
  // The real pump runs (run.started with its startup inventory, the profile launch record); the
  // first work event is where the session stalls: nothing more is delivered and the stream never
  // ends, so the plane holds a live session when SIGKILL lands.
  const realPump = proto.pump;
  proto.pump = function (this: FakeInternals, ...args: unknown[]) {
    const queue = (args[3] as { queue: { push(e: unknown): void; end(err?: unknown): void } }).queue;
    const push = queue.push.bind(queue);
    let stalled = false;
    queue.push = (e: unknown) => {
      if (stalled) return;
      if ((e as { type: string }).type === "message") {
        stalled = true;
        void sleep(300).then(() => freeze("running")); // let the plane record the start
        return;
      }
      push(e);
    };
    queue.end = () => {};
    return realPump.apply(this, args);
  };
}

/* --------------------------------------------------------------- setup -- */

const backlogYaml = () => [
  "version: 1", "items:",
  ...ITEMS.flatMap((id) => [
    `  - id: ${id}`, `    title: "Do ${id}"`, `    phase: "test"`, `    repo: ai-control-plan`, `    size: S`,
    `    depends_on: []`, `    files: ["${id}.txt"]`, `    lane: oci-loop`, `    profile: auto`, `    night: true`,
    `    notes: "Write ${id}.txt."`,
    `    acceptance:`, `      commands:`, `        - { run: "test -f drill-work.txt", replaySafe: ${UNSAFE ? "false" : "true"} }`, `      writable: ["out"]`,
  ]),
].join("\n") + "\n";

function firstLifeDisk(): void {
  mkdirSync(paths.plane, { recursive: true });
  mkdirSync(join(paths.aos, "worktrees"), { recursive: true });
  mkdirSync(join(paths.aos, "profiles"), { recursive: true });
  chmodSync(join(paths.aos, "profiles"), 0o2750);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", paths.bare]);
  mkdirSync(join(paths.repo, "docs", "progress"), { recursive: true });
  git(paths.repo, "init", "-q", "-b", "main");
  writeFileSync(join(paths.repo, "package.json"), JSON.stringify({ name: "x", devDependencies: { typescript: "^5.9.0" } }));
  writeFileSync(join(paths.repo, "tsconfig.json"), "{}\n");
  writeFileSync(join(paths.repo, "docs", "progress", "backlog.yaml"), backlogYaml());
  git(paths.repo, "add", ".");
  git(paths.repo, "commit", "-q", "-m", "backlog");
  git(paths.repo, "remote", "add", "origin", paths.bare);
  git(paths.repo, "push", "-q", "origin", "main");
}

if (LIFE === 1) firstLifeDisk();
ensureCredential(paths.plane); // what loadConfig does for its own dir; idempotent

const gh = new DiskGitHub();
const rig = await bootRig({
  requireRevision: true,
  assistants: { "fake-claude": { provider: "fake", options: { agentUser: true } } },
  configure: (config) => {
    // The rig made a throwaway root; the drill's plane lives in DRILL_ROOT so the second life finds it.
    config.dir = paths.plane;
    config.dbPath = join(paths.plane, "agent-plane.db");
    config.repoAllowlist = [paths.repo];
    config.execution.agentUser = { ...AGENT_USER_DEFAULTS, closeSchedule: join(config.dir, "test-close-windows"), profilesRoot: join(paths.aos, "profiles"), worktreesRoot: join(paths.aos, "worktrees") };
    config.scheduler = { ...config.scheduler!, resources: { "oci-heavy": 1 } };
    config.policy.approvalMode = "prompt-on-escalation";
    config.autopilot.repos = { "ai-control-plan": { github: REPO, path: paths.repo, base: "main" } };
  },
  autopilotHostGate: () => ({ ok: true }),
  serverDeps: {
    acceptanceExecutor: ledgeredExecutor(),
    acceptanceAgentIdle: () => ({ ok: true }),
    publicationSleep: async () => {},
    autopilotGit: ledgeredGit(),
    autopilotGitHub: gh,
    autopilotDispatchGit: dispatchGitCli(),
  },
});
const { built } = rig;
const ap = built.autopilot;

/** One pass of what the plane's timers do: dispatcher tick, scheduler tick, publication sweep. */
async function pass(): Promise<void> {
  await built.dispatcher.tick();
  if (frozen) return;
  // `admitted`: freeze between the admit and the scheduler's next tick, so no provider has started.
  if (FREEZE === "admitted" && ap.currentAttempt()?.state === "admitted") { await freeze("admitted"); }
  await built.scheduler.tick();
  await sleep(100);
  await built.publications.sweep();
}

/**
 * The real entry's boot order (apps/api/src/index.ts), run by both lives: hold, execution recovery,
 * acceptance crash recovery, the scheduler's boot (which lifts its own hold), release, the restore
 * reconciliation if one is pending. Left out, because they have no fake here: the plane lock, the
 * host exit evidence and the federation syncs. bootRig already ran registry.init/syncAll.
 */
async function boot() {
  built.holdBoot();
  const reconciledOrphans = await built.orchestrator.reconcileOnBoot();
  const crashedAcceptance = await built.acceptance?.reconcileOnBoot();
  await built.scheduler.reconcileOnBoot();
  built.releaseBoot();
  await built.restore.reconcileIfPending();
  return { reconciledOrphans, crashedAcceptance };
}

if (LIFE === 1) {
  await boot();
  const opensAt = new Date(Date.now() - 60_000).toISOString();
  const closesAt = new Date(Date.now() + 8 * 3_600_000).toISOString();
  ap.addWindow({ opensAt, closesAt, maxItems: 3 }, "op_drill");
  ap.attest({ extraUsageOff: true, autoReloadOff: true }, "op_drill");
  ap.start("op_drill");
  for (let i = 0; i < 300 && !frozen; i++) {
    await pass();
  }
  if (!frozen) { process.stdout.write(`NOFREEZE ${JSON.stringify(ap.attempts(5))}\n`); process.exit(3); }
  await new Promise(() => {});
} else {
  const { reconciledOrphans, crashedAcceptance } = await boot();
  const bootState = ap.attempts(5).map((a) => ({ state: a.state, reason: a.reason }));
  ledger("booted", { attempts: bootState });

  const first = ap.attempts(10).at(-1)!;
  const ticks: unknown[] = [];
  let resolved = false;
  let stable = 0;
  let last = "";
  for (let i = 0; i < 200; i++) {
    const tick = await built.dispatcher.tick();
    ticks.push(tick);
    await built.scheduler.tick();
    await sleep(100);
    await built.dispatcher.idle();
    await built.publications.sweep();
    const a = ap.attempt(first.id)!;
    if (["published", "closed", "conflict", "failed", "blocked", "cancelled", "external"].includes(a.state)) break;
    if (a.state === "publish_uncertain" && RESOLVE === "retry" && !resolved && stable >= 3) {
      const pub = built.publications.ofAttempt(first.id)!;
      ledger("operator.resolve", { action: "retry" });
      await built.publications.resolve(pub.id, "retry", "op_drill");
      resolved = true;
      continue;
    }
    if (a.state === "suspended" && RESTART && !resolved && stable >= 3) {
      ledger("operator.restart", { taskId: a.taskId });
      const res = await built.app.inject({ method: "POST", url: `/api/tasks/${a.taskId}/restart`, headers: rig.auth() });
      ledger("operator.restart.answer", { status: res.statusCode });
      resolved = true;
      continue;
    }
    // A slow machine needs many passes for one session: only passes in which no session runs say the attempt is held.
    const busy = !!a.taskId && ["ROUTING", "RUNNING"].includes(built.tasks.get(a.taskId)!.state);
    stable = a.state === last && !busy ? stable + 1 : 0;
    last = a.state;
    if (stable >= 8 && !((RESOLVE === "retry" || RESTART) && !resolved)) break; // held: nothing moves it without itay
  }
  await built.dispatcher.idle();
  const out = {
    reconciledOrphans,
    crashedAcceptance: (crashedAcceptance ?? []).map((r) => ({ id: r.id, state: r.state })),
    bootState,
    lastTicks: ticks.slice(-3),
    attempts: ap.attempts(10).map((a) => ({ id: a.id, itemId: a.itemId, state: a.state, reason: a.reason })),
  };
  process.stdout.write(`DONE ${JSON.stringify(out)}\n`);
  await built.app.close();
  rig.db.close();
  process.exit(0);
}

