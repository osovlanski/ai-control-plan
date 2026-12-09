/**
 * G3 crash drill (docs/agentic-os-auto-copilot-plan.md §G row G3, §C.2.1, §C.2.4, §C.2.7, §C.5):
 * `kill -9` the plane with the autopilot attempt in each of `reserving`, `admitted`, `running`,
 * `accepting`, `publishing` and `publish_uncertain`, then restart it on the same database.
 *
 * Each scenario runs `helpers/crash-drill-plane.ts` as a real child process (life 1), waits for it to
 * freeze inside the state under test, and sends it SIGKILL. The database is read as the crash left
 * it, then a second process (life 2) boots on the same database, disk and on-disk fake GitHub in the
 * real entry's boot order and drives until the attempt settles or holds. Every external effect of
 * both lives is in the drill's ledger, so duplicates are counted across the crash.
 *
 * Fakes only: the fake provider, a GitHub made of a bare repository and a JSON file, an acceptance
 * executor that runs the command as the test user. No provider, no host, no secret.
 *
 * Not exercised here (host only): `RuntimeMaxSec` on the agent's scope, real exit evidence, and a
 * provider process that outlives the plane. The fake provider dies with the plane process.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import type { FreezePoint } from "./helpers/crash-drill-plane.js";

const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHILD = join(API_DIR, "test", "helpers", "crash-drill-plane.ts");
const LIFE_TIMEOUT_MS = 120_000;

interface Entry { life: 1 | 2; kind: string; [k: string]: unknown }
interface AttemptRow { id: string; item_id: string; state: string; reason: string | null; task_id: string | null; created_at: string; updated_at: string }
interface State {
  attempts: AttemptRow[];
  tasks: Array<{ id: string; state: string }>;
  charges: Array<{ window_id: string; attempt_id: string; charged_at: string }>;
  runtime: Array<{ session_id: string; attempt_id: string; ms: number }>;
  sessions: Array<{ session_id: string; attempt_id: string }>;
  runs: Array<{ id: string; task_id: string; state: string; ended_at: string | null }>;
  acceptance: Array<{ id: string; attempt_id: string; state: string; reason: string | null; snapshot_path: string | null; unknown_effects_json: string | null }>;
  publications: Array<{ id: string; attempt_id: string; state: string; reason: string | null; pr_number: number | null }>;
  mutations: Array<{ publication_id: string; kind: string; outcome: string | null }>;
  recovery: string[];
  /** Pool claims not yet released, with their execution attempt's state. */
  claims: Array<{ resource: string; state: string }>;
}

function readState(root: string): State {
  const db = new Database(join(root, "plane", "agent-plane.db"));
  try {
    const all = <T>(sql: string) => db.prepare(sql).all() as T[];
    return {
      attempts: all("SELECT id, item_id, state, reason, task_id, created_at, updated_at FROM autopilot_attempts ORDER BY created_at"),
      tasks: all("SELECT id, state FROM tasks"),
      charges: all("SELECT window_id, attempt_id, charged_at FROM autopilot_window_charges ORDER BY attempt_id"),
      runtime: all("SELECT session_id, attempt_id, ms FROM autopilot_runtime ORDER BY session_id"),
      sessions: all("SELECT session_id, attempt_id FROM autopilot_sessions"),
      runs: all("SELECT id, task_id, state, ended_at FROM runs"),
      acceptance: all("SELECT id, attempt_id, state, reason, snapshot_path, unknown_effects_json FROM acceptance_runs ORDER BY started_at"),
      publications: all("SELECT id, attempt_id, state, reason, pr_number FROM autopilot_publications"),
      mutations: all("SELECT publication_id, kind, outcome FROM autopilot_publication_mutations ORDER BY id"),
      claims: all("SELECT c.resource, a.state FROM resource_claims c JOIN execution_attempts a ON a.attempt_id = c.attempt_id WHERE c.released_at IS NULL"),
      recovery: (all<{ summary: string }>("SELECT summary FROM events WHERE type = 'recovery.decision' ORDER BY rowid")).map((r) => r.summary),
    };
  } finally {
    db.close();
  }
}

/** Run one life. Life 1 resolves on `FROZEN` (the caller kills it); life 2 on its exit. */
function life(root: string, n: 1 | 2, env: Record<string, string>): { done: Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>; frozen: Promise<string>; kill(): void } {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
    cwd: API_DIR,
    env: { ...process.env, ...env, DRILL_ROOT: root, DRILL_LIFE: String(n) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let resolveFrozen!: (point: string) => void;
  let rejectFrozen!: (err: Error) => void;
  const frozen = new Promise<string>((res, rej) => { resolveFrozen = res; rejectFrozen = rej; });
  frozen.catch(() => {}); // only life 1 awaits it
  const onData = (d: Buffer) => {
    out += d.toString();
    const m = /^FROZEN (\S+)$/m.exec(out);
    if (m) resolveFrozen(m[1]!);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const timer = setTimeout(() => child.kill("SIGKILL"), LIFE_TIMEOUT_MS);
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>((res) => {
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      rejectFrozen(new Error(`life ${n} exited (${code ?? signal}) without freezing:\n${out.slice(-4000)}`));
      res({ code, signal, out });
    });
  });
  return { done, frozen, kill: () => child.kill("SIGKILL") };
}

interface Result {
  point: FreezePoint;
  root: string;
  atCrash: State;
  after: State;
  ledger: Entry[];
  done: { reconciledOrphans: number; crashedAcceptance: Array<{ id: string; state: string }>; bootState: Array<{ state: string; reason?: string }> };
  prs: Array<{ number: number; headRef: string; body: string }>;
}

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

async function drill(point: FreezePoint, env: Record<string, string> = {}): Promise<Result> {
  const root = mkdtempSync(join(tmpdir(), "g3-drill-"));
  roots.push(root);
  const first = life(root, 1, { ...env, DRILL_FREEZE: point });
  expect(await first.frozen).toBe(point);
  first.kill(); // kill -9
  const killed = await first.done;
  expect(killed.signal).toBe("SIGKILL");
  const atCrash = readState(root);

  const second = life(root, 2, env);
  const ended = await second.done;
  if (ended.code !== 0) throw new Error(`life 2 exited ${ended.code ?? ended.signal}:\n${ended.out.slice(-4000)}`);
  const doneLine = /^DONE (.+)$/m.exec(ended.out);
  expect(doneLine).not.toBeNull();
  const ledger = readFileSync(join(root, "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry);
  const prsPath = join(root, "prs.json");
  return {
    point, root, atCrash, after: readState(root), ledger,
    done: JSON.parse(doneLine![1]!) as Result["done"],
    prs: existsSync(prsPath) ? JSON.parse(readFileSync(prsPath, "utf8")) as Result["prs"] : [],
  };
}

const itemA = (s: State) => s.attempts.filter((a) => a.item_id === "item-a");
const count = (r: Result, kind: string, life?: 1 | 2, pred: (e: Entry) => boolean = () => true) =>
  r.ledger.filter((e) => e.kind === kind && (life === undefined || e.life === life) && pred(e)).length;
const ofTask = (taskId: string) => (e: Entry) => String(e.workdir ?? "").endsWith(`/${taskId}`);

/**
 * What every scenario must show, whatever the state:
 * - one attempt for the item, one task, never a second create-ref that lands for the item;
 * - at most one provider start for the task across both lives, and `launchedBefore` says in which life;
 * - every charge and runtime row the crash left is unchanged after the restart, and the item is
 *   charged at most once;
 * - at most one PR for the head; no acceptance run left `preparing`/`running`, no crashed run's snapshot on disk;
 * - no other attempt began while this one was non-final (invariant 1).
 */
function invariants(r: Result, launchedBefore: boolean): AttemptRow {
  const attempts = itemA(r.after);
  expect(attempts).toHaveLength(1);
  const a = attempts[0]!;
  expect(a.task_id).toBeTruthy();
  expect(r.after.tasks.filter((t) => t.id === a.task_id)).toHaveLength(1);
  expect(count(r, "github.createRef.landed", undefined, (e) => e.branch === "os/item-a" && e.created === true)).toBe(1);

  const starts = (life: 1 | 2) => count(r, "provider.start", life, ofTask(a.task_id!));
  expect(starts(1) + starts(2)).toBe(1);
  expect(starts(launchedBefore ? 1 : 2)).toBe(1);

  for (const c of r.atCrash.charges) expect(r.after.charges).toContainEqual(c);
  expect(r.after.charges.filter((c) => c.attempt_id === a.id).length).toBeLessThanOrEqual(1);
  for (const row of r.atCrash.runtime) expect(r.after.runtime).toContainEqual(row);

  expect(r.prs.filter((p) => p.headRef === "os/item-a").length).toBeLessThanOrEqual(1);
  expect(count(r, "github.createPull.landed", undefined, () => true)).toBeLessThanOrEqual(r.prs.length);
  expect(r.after.acceptance.filter((x) => x.state === "preparing" || x.state === "running")).toEqual([]);
  for (const x of r.after.acceptance.filter((x) => x.state === "crashed")) if (x.snapshot_path) expect(existsSync(x.snapshot_path)).toBe(false);

  const final = ["published", "closed", "conflict", "failed", "blocked", "cancelled", "external"].includes(a.state);
  for (const other of r.after.attempts.filter((x) => x.item_id !== "item-a")) {
    expect(final).toBe(true);
    expect(Date.parse(other.created_at)).toBeGreaterThanOrEqual(Date.parse(a.updated_at));
  }
  return a;
}

/** One draft PR for the head, carrying the publication's marker, and the attempt published. */
function publishedOnce(r: Result, a: AttemptRow): void {
  expect(a.state).toBe("published");
  const pub = r.after.publications.find((p) => p.attempt_id === a.id)!;
  expect(pub).toMatchObject({ state: "published", pr_number: 101 });
  const prs = r.prs.filter((p) => p.headRef === "os/item-a");
  expect(prs).toHaveLength(1);
  expect(prs[0]!.body).toContain(`aos-publication: ${pub.id}`);
  expect(count(r, "github.createPull.landed")).toBe(1);
}

const results = new Map<string, Promise<Result>>();
const run = (point: FreezePoint, env: Record<string, string> = {}, key: string = point) => {
  if (!results.has(key)) results.set(key, drill(point, env));
  return results.get(key)!;
};

describe("G3: kill -9 with the attempt in each state, then restart", { timeout: 2 * LIFE_TIMEOUT_MS + 30_000 }, () => {
  it("reserving, create-ref landed but its 201 lost: the restart finds its own reservation (422 → owned) and admits once", async () => {
    const r = await run("reserving-landed");
    expect(itemA(r.atCrash)[0]).toMatchObject({ state: "reserving", task_id: null });
    expect(r.atCrash.tasks).toEqual([]);
    expect(r.done.bootState[0]!.state).toBe("reserving");
    // The second create-ref is the same commit (fixed by the intent) and GitHub answers 422.
    const sent = r.ledger.filter((e) => e.kind === "github.createRef.sent" && e.branch === "os/item-a");
    expect(sent).toHaveLength(2);
    expect(sent[0]!.sha).toBe(sent[1]!.sha);
    expect(r.ledger.filter((e) => e.kind === "github.createRef.landed" && e.branch === "os/item-a").map((e) => e.created)).toEqual([true, false]);
    publishedOnce(r, invariants(r, false));
  });

  it("reserving, create-ref never landed: the restart creates it once and admits once", async () => {
    const r = await run("reserving-unlanded");
    expect(itemA(r.atCrash)[0]).toMatchObject({ state: "reserving", task_id: null });
    expect(count(r, "github.createRef.landed", 1)).toBe(0);
    publishedOnce(r, invariants(r, false));
  });

  it("admitted (task waiting on the pool, no provider started): the restart launches it exactly once", async () => {
    const r = await run("admitted");
    const a = itemA(r.atCrash)[0]!;
    expect(a.state).toBe("admitted");
    expect(r.atCrash.charges).toEqual([]); // charged at launch, not at admission
    expect(r.atCrash.runs).toEqual([]);
    publishedOnce(r, invariants(r, false));
    expect(r.after.charges.filter((c) => c.attempt_id === a.id)).toHaveLength(1);
  });

  it("running (live session, provider started, charged): suspended at boot with the lost session's runtime, no second provider start, charge unchanged, the loop is held", async () => {
    const r = await run("running");
    const a0 = itemA(r.atCrash)[0]!;
    expect(a0.state).toBe("running");
    expect(r.atCrash.charges.filter((c) => c.attempt_id === a0.id)).toHaveLength(1);
    expect(r.atCrash.runtime).toEqual([]);
    const a = invariants(r, true);
    expect(count(r, "provider.start", 2)).toBe(0);
    expect(r.after.charges).toEqual(r.atCrash.charges);
    // Harness recovery took the dead plane's lease and offered a resume; the task waits for a person.
    expect(r.after.recovery).toEqual(expect.arrayContaining([expect.stringContaining("lease_taken_over"), expect.stringContaining("resume_offered")]));
    expect(r.after.tasks.find((t) => t.id === a.task_id)!.state).toBe("WAITING_INPUT");
    // §C.2.1/§C.5: the session was cut, so the attempt is suspended (non-final) and the lost
    // session's time is counted once, under its own key.
    expect(r.done.bootState[0]).toEqual({ state: "suspended", reason: "plane restarted mid-session; recovery offered a resume" });
    expect(a).toMatchObject({ state: "suspended", reason: "plane restarted mid-session; recovery offered a resume" });
    const session = r.after.sessions.find((s) => s.attempt_id === a.id)!;
    expect(r.after.runtime.filter((x) => x.session_id === session.session_id)).toHaveLength(1);
    expect(r.after.runtime.find((x) => x.session_id === session.session_id)!.ms).toBeGreaterThan(0);
    // Invariant 1: nothing else is reserved while this attempt is non-final.
    expect(r.after.attempts).toHaveLength(1);
    expect(count(r, "github.createRef.sent", 2)).toBe(0);
  });

  it("running, then itay restarts the task: the old session is released, but the pool claim is held until its exit is proven, so nothing starts", async () => {
    const r = await run("running", { DRILL_RESTART: "1" }, "running-restart");
    expect(itemA(r.atCrash)[0]!.state).toBe("running");
    expect(r.ledger.find((e) => e.kind === "operator.restart.answer")!.status).toBe(200);
    const a = invariants(r, true);
    // The release cancelled the offered session (its checkpoint committed), and the task went back to the pool.
    expect(r.after.recovery).toEqual(expect.arrayContaining([expect.stringContaining("cancelled — checkpoint committed")]));
    expect(r.after.runs.filter((x) => x.task_id === a.task_id).map((x) => x.state)).toEqual(["CANCELLED"]);
    expect(r.after.tasks.find((t) => t.id === a.task_id)!.state).toBe("WAITING_RESOURCE");
    // This rig has no host exit evidence, so the dead incarnation's attempt stays `stopping` and keeps
    // its `oci-heavy` claim: nothing proves its provider exited. On the host, the scope's cgroup is
    // that proof. Until then no second provider starts and nothing more is charged.
    expect(r.after.claims).toEqual([expect.objectContaining({ resource: "oci-heavy", state: "stopping" })]);
    expect(count(r, "provider.start", 2)).toBe(0);
    expect(r.after.charges).toEqual(r.atCrash.charges);
    expect(a.state).toBe("suspended");
  });

  it("accepting, every command replay-safe: the run is `crashed`, its scopes stopped and snapshot removed, a new run passes", async () => {
    const r = await run("accepting");
    const a0 = itemA(r.atCrash)[0]!;
    expect(a0.state).toBe("accepting");
    const crashed = r.atCrash.acceptance[0]!;
    expect(crashed.state).toBe("running");
    expect(r.done.crashedAcceptance).toEqual([{ id: crashed.id, state: "crashed" }]);
    expect(r.done.bootState[0]).toMatchObject({ state: "accepting", reason: "acceptance crashed; replay allowed" });
    const short = crashed.id.slice(4, 16);
    expect(r.ledger.filter((e) => e.kind === "acceptance.stop").map((e) => e.unit)).toEqual([`acc-${short}-0`, `acc-${short}-1`]);
    expect(r.after.acceptance.map((x) => x.state)).toEqual(["crashed", "passed"]);
    // The crashed run's time is counted once, under its own key.
    expect(r.after.runtime.filter((x) => x.session_id === `acceptance:${crashed.id}`)).toHaveLength(1);
    publishedOnce(r, invariants(r, true));
  });

  it("accepting, a command not replay-safe: the restart refuses to replay; the attempt is `blocked` with the unknown effect listed", async () => {
    const r = await run("accepting", { DRILL_UNSAFE: "1" }, "accepting-unsafe");
    expect(itemA(r.atCrash)[0]!.state).toBe("accepting");
    const a = invariants(r, true);
    expect(a.state).toBe("blocked");
    expect(a.reason).toContain("acceptance crashed with unknown effects");
    expect(a.reason).toContain("not replay-safe");
    expect(r.after.acceptance.map((x) => x.state)).toEqual(["crashed"]);
    expect(JSON.parse(r.after.acceptance[0]!.unknown_effects_json!)).toEqual(["interrupted: test -f drill-work.txt (not replay-safe)"]);
    expect(count(r, "acceptance.exec", 2)).toBe(0);
    expect(count(r, "acceptance.stop", 2)).toBe(2);
    expect(r.after.publications).toEqual([]);
    expect(count(r, "github.createPull.sent")).toBe(0);
  });

  it("publishing, killed during the push: the push is re-read and repeated under the lease, then one PR", async () => {
    const r = await run("publishing-push");
    expect(itemA(r.atCrash)[0]!.state).toBe("publishing");
    expect(count(r, "git.push.landed", 1)).toBe(0);
    const a = invariants(r, true);
    publishedOnce(r, a);
    expect(count(r, "github.createPull.sent")).toBe(1);
  });

  it("publishing, killed after a PR create landed: the open create is never re-sent; the PR is adopted by its marker", async () => {
    const r = await run("publishing-create-landed");
    expect(itemA(r.atCrash)[0]!.state).toBe("publishing");
    expect(r.atCrash.mutations.filter((m) => m.kind === "create_pr")).toEqual([expect.objectContaining({ outcome: null })]);
    const a = invariants(r, true);
    publishedOnce(r, a);
    expect(count(r, "github.createPull.sent")).toBe(1);
    expect(r.after.publications[0]!.reason).toBe("adopted by marker after an interrupted create");
  });

  it("publishing, killed while a PR create was in flight and never landed: `publish_uncertain`, no second create, the loop is held", async () => {
    const r = await run("publishing-create-unlanded");
    expect(itemA(r.atCrash)[0]!.state).toBe("publishing");
    const a = invariants(r, true);
    expect(a.state).toBe("publish_uncertain");
    expect(count(r, "github.createPull.sent")).toBe(1);
    expect(r.prs).toEqual([]);
    expect(r.after.attempts).toHaveLength(1);
    expect(count(r, "github.createRef.sent", 2)).toBe(0);
  });

  it("publish_uncertain, the lost create had landed: the sweep adopts it by marker, never creates again", async () => {
    const r = await run("uncertain-landed");
    expect(itemA(r.atCrash)[0]!.state).toBe("publish_uncertain");
    const a = invariants(r, true);
    publishedOnce(r, a);
    expect(count(r, "github.createPull.sent")).toBe(1);
    expect(r.after.publications[0]!.reason).toBe("adopted by marker after an uncertain create");
  });

  it("publish_uncertain, the lost create had not landed: held with no create until itay resolves `retry`, then one PR", async () => {
    const r = await run("uncertain-unlanded", { DRILL_RESOLVE: "retry" });
    expect(itemA(r.atCrash)[0]!.state).toBe("publish_uncertain");
    const a = invariants(r, true);
    publishedOnce(r, a);
    // The only create after the restart comes after the resolve; item-b waited for it.
    const resolveAt = r.ledger.findIndex((e) => e.kind === "operator.resolve");
    expect(resolveAt).toBeGreaterThan(-1);
    const life2Creates = r.ledger.map((e, i) => ({ e, i })).filter(({ e }) => e.kind === "github.createPull.sent" && e.life === 2);
    expect(life2Creates).toHaveLength(1);
    expect(life2Creates[0]!.i).toBeGreaterThan(resolveAt);
    const itemBRef = r.ledger.findIndex((e) => e.kind === "github.createRef.sent" && e.branch === "os/item-b");
    if (itemBRef > -1) expect(itemBRef).toBeGreaterThan(resolveAt);
    expect(r.after.mutations.filter((m) => m.kind === "create_pr").map((m) => m.outcome)).toEqual(["unknown", "ok"]);
  });
});
