/**
 * G5 (API 2.27): `GET /api/autopilot/retro` over seeded attempts and acceptance runs on a real
 * plane. Rows are seeded because the runners that write them are covered elsewhere
 * (autopilot*.test.ts, acceptance-run.test.ts); this file covers the grouping, the citations, the
 * evidence floor and the route's refusals.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import type { AutopilotRetro } from "../src/modules/autopilot-retro.js";
import { buildServer, type BuiltServer } from "../src/server.js";

let home: string | undefined;
let db: Db | undefined;
let built: BuiltServer | undefined;
let config: ResolvedConfig;
afterEach(async () => {
  await built?.orchestrator.shutdown();
  await built?.app.close();
  db?.close();
  if (home) rmSync(home, { recursive: true, force: true });
  home = db = built = undefined;
});

const NOW = new Date("2026-12-01T12:00:00.000Z");
async function boot(): Promise<void> {
  home = mkdtempSync(join(tmpdir(), "agent-plane-retro-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { "fake-a": { provider: "fake" } };
  db = openDb(config.dbPath);
  built = buildServer({ config, db, now: () => NOW });
  await built.app.ready();
}
const auth = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret}` });
const get = async (url: string) => {
  const res = await built!.app.inject({ method: "GET", url, headers: auth() });
  return { status: res.statusCode, body: res.json() as AutopilotRetro & Record<string, unknown> };
};

const at = (day: number, h = 6) => new Date(Date.UTC(2026, 10, day, h)).toISOString();
let n = 0;
/** One attempt with a real task row, in a final state. */
function attempt(item: string, state: string, reason: string | null, day: number): { id: string; taskId: string } {
  const id = `apa_${++n}`;
  const taskId = built!.tasks.create({ goal: `retro fixture ${item}` }).taskId;
  db!.prepare(`INSERT INTO autopilot_attempts(id, item_id, attempt_no, reservation_id, reservation_sha, task_id, state, reason, runtime_budget_ms, created_at, updated_at, final_at)
    VALUES(?,?,1,?,?,?,?,?,60000,?,?,?)`).run(id, item, `R-FAKE-${id}`, "a1".repeat(20), taskId, state, reason, at(day), at(day, 7), at(day, 7));
  return { id, taskId };
}
function acceptance(attemptId: string, runNo: number, state: string, reason: string | null, day: number): void {
  db!.prepare(`INSERT INTO acceptance_runs(id, attempt_id, run_no, sha, source_ref, state, reason, commands_json, started_at, ended_at)
    VALUES(?,?,?,?,'origin/main',?,?,'[]',?,?)`).run(`acc_${attemptId}_${runNo}`, attemptId, runNo, "b2".repeat(20), state, reason, at(day, 6 + runNo), at(day, 6 + runNo));
}

describe("GET /api/autopilot/retro (API 2.27)", () => {
  it("groups blocked, crashed-then-passed and cut attempts by stored reason, every outcome cited", async () => {
    await boot();
    const blocked = attempt("item-a", "blocked", "approval denied", 20);
    acceptance(blocked.id, 1, "blocked", "no checkpoint SHA", 20);
    const crashed = attempt("item-b", "closed", null, 21);
    acceptance(crashed.id, 1, "crashed", "the plane restarted", 21);
    acceptance(crashed.id, 2, "passed", null, 21);
    const cut = attempt("item-c", "failed", "runtime budget", 22);
    acceptance(cut.id, 1, "cut", "runtime budget", 22);
    // Outside the window: never counted.
    attempt("item-old", "failed", "runtime budget", 1);

    const r = await get("/api/autopilot/retro?since=2026-11-15");
    expect(r.status).toBe(200);
    expect(r.body.sufficient).toBe(true);
    if (!r.body.sufficient) throw new Error("unreachable");
    expect(r.body.attempts.map((a) => a.attemptId)).toEqual([blocked.id, crashed.id, cut.id]);
    expect(r.body.passedAttempts).toBe(1);
    expect(r.body.groups.map((g) => [g.source, g.state, g.reason, g.count])).toEqual([
      ["acceptance", "blocked", "no checkpoint SHA", 1],
      ["attempt", "blocked", "approval denied", 1],
      ["acceptance", "crashed", "the plane restarted", 1],
      ["acceptance", "cut", "runtime budget", 1],
      ["attempt", "failed", "runtime budget", 1],
    ]);
    const cites = r.body.groups.flatMap((g) => g.outcomes.map((o) => o.cite));
    expect(cites).toContainEqual({ taskId: crashed.taskId, attemptId: crashed.id, runNo: 1 });
    expect(cites).toContainEqual({ taskId: cut.taskId, attemptId: cut.id, runNo: null });
    expect(r.body.topReason).toEqual(r.body.groups[0]);
    // Every reason occurs once: the top is first among equals, and the read says so.
    expect(r.body.topReasonTiedWith).toBe(4);
  });

  it("the most frequent stored reason is the top reason", async () => {
    await boot();
    for (const [i, item] of ["x", "y", "z"].entries()) {
      // The reason the acceptance runner writes when it fails an attempt: counted once, under the run.
      const a = attempt(`item-${item}`, "failed", "acceptance failed: a command failed", 20 + i);
      acceptance(a.id, 1, "failed", "a command failed", 20 + i);
    }
    const r = await get("/api/autopilot/retro?since=2026-11-01T00:00:00Z&until=2026-12-01T00:00:00Z");
    if (!r.body.sufficient) throw new Error("expected sufficient evidence");
    expect(r.body.topReason).toMatchObject({ source: "acceptance", state: "failed", reason: "a command failed", count: 3 });
    expect(r.body.topReasonTiedWith).toBe(0);
    expect(r.body.groups).toHaveLength(1);
    expect(r.body.passedAttempts).toBe(0);
  });

  it("below three attempts it serves insufficient evidence and no groups", async () => {
    await boot();
    expect((await get("/api/autopilot/retro?since=2026-11-01")).body).toEqual({
      since: "2026-11-01T00:00:00.000Z", until: NOW.toISOString(), minimumAttempts: 3, attempts: [], sufficient: false,
    });
    attempt("item-a", "failed", "runtime budget", 20);
    attempt("item-b", "failed", "runtime budget", 21);
    const two = await get("/api/autopilot/retro?since=2026-11-01");
    expect(two.body.sufficient).toBe(false);
    expect(two.body.attempts).toHaveLength(2);
    expect("groups" in two.body).toBe(false);
    expect("topReason" in two.body).toBe(false);
  });

  it("refuses a bad window and an anonymous caller", async () => {
    await boot();
    expect((await get("/api/autopilot/retro")).status).toBe(400);
    expect((await get("/api/autopilot/retro?since=yesterday")).status).toBe(400);
    expect((await get("/api/autopilot/retro?since=2026-11-01T00:00:00+02:00")).status).toBe(400);
    expect((await get("/api/autopilot/retro?since=2026-11-20&until=2026-11-10")).status).toBe(400);
    expect((await get("/api/autopilot/retro?since=2024-01-01")).status).toBe(400);
    const anon = await built!.app.inject({ method: "GET", url: "/api/autopilot/retro?since=2026-11-01" });
    expect(anon.statusCode).toBe(401);
  });
});
