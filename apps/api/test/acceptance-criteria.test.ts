/**
 * ver-02 (API 2.23): `GET /api/autopilot/criteria` over seeded acceptance runs on a real plane.
 * Runs are seeded as rows because the acceptance runner itself is covered in acceptance-run.test.ts
 * (including a real three-criterion run); this file covers history per SHA, the run-level verdict
 * rule, prefixes and the route's refusals.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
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

async function boot(): Promise<void> {
  home = mkdtempSync(join(tmpdir(), "agent-plane-criteria-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { "fake-a": { provider: "fake" } };
  db = openDb(config.dbPath);
  built = buildServer({ config, db });
  await built.app.ready();
}
const auth = () => ({ authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret}` });
const get = async (url: string) => {
  const res = await built!.app.inject({ method: "GET", url, headers: auth() });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

const A = "a1".repeat(20), B = "b2".repeat(20), AB = "a1".repeat(5) + "b2".repeat(15);
const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 6, m)).toISOString();
let attempts = 0;
function attempt(item: string, n: number): string {
  const id = `apa_${++attempts}`;
  db!.prepare(`INSERT INTO autopilot_attempts(id, item_id, attempt_no, reservation_id, reservation_sha, task_id, state, runtime_budget_ms, created_at, updated_at)
    VALUES(?,?,?,?,?,NULL,'failed',60000,?,?)`).run(id, item, n, `res_${id}`, A, at(0), at(0));
  return id;
}
type Cmd = { run: string; criterion?: string; status: string; exitCode?: number | null };
function run(attemptId: string, runNo: number, sha: string, state: string, commands: Cmd[], reason: string | null = null): void {
  db!.prepare(`INSERT INTO acceptance_runs(id, attempt_id, run_no, sha, source_ref, state, reason, commands_json, started_at, ended_at)
    VALUES(?,?,?,?,'origin/main',?,?,?,?,?)`).run(`acc_${attemptId}_${runNo}`, attemptId, runNo, sha, state, reason,
    JSON.stringify(commands.map((c) => ({ replaySafe: true, ...c }))), at(runNo), at(runNo + 1));
}
const three = (s1: string, s2: string, s3: string): Cmd[] => [
  { run: "./a.sh", criterion: "one", status: s1, exitCode: s1 === "passed" ? 0 : s1 === "failed" ? 1 : null },
  { run: "./b.sh", criterion: "two", status: s2, exitCode: s2 === "passed" ? 0 : s2 === "failed" ? 1 : null },
  { run: "./c.sh", status: s3, exitCode: s3 === "passed" ? 0 : null },
];
const statuses = (b: Record<string, unknown>) => (b.criteria as Array<{ criterion: string | null; status: string }>).map((c) => [c.criterion, c.status]);

describe("GET /api/autopilot/criteria (API 2.23)", () => {
  it("a new SHA does not rewrite the old one: each SHA keeps its own statuses and its run history", async () => {
    await boot();
    const first = attempt("item-x", 1);
    run(first, 1, A, "crashed", three("passed", "running", "pending"), "the plane restarted");
    run(first, 2, A, "failed", three("passed", "failed", "pending"));
    const second = attempt("item-x", 2);
    run(second, 1, B, "passed", three("passed", "passed", "passed"));

    const atA = await get(`/api/autopilot/criteria?item=item-x&sha=${A}`);
    expect(atA.status).toBe(200);
    expect(statuses(atA.body)).toEqual([["one", "verified"], ["two", "failed"], [null, "unverified"]]);
    expect((atA.body.run as { runNo: number; attemptId: string }).runNo).toBe(2);
    expect((atA.body.history as Array<{ runNo: number; state: string }>).map((h) => [h.runNo, h.state])).toEqual([[1, "crashed"], [2, "failed"]]);

    const atB = await get(`/api/autopilot/criteria?item=item-x&sha=${B.slice(0, 7)}`);
    expect(statuses(atB.body)).toEqual([["one", "verified"], ["two", "verified"], [null, "verified"]]);
    expect(atB.body.sha).toBe(B);

    const list = await get("/api/autopilot/criteria?item=item-x");
    expect((list.body.shas as Array<{ sha: string; counts: unknown }>).map((s) => [s.sha, s.counts])).toEqual([
      [B, { verified: 3, failed: 0, unverified: 0 }],
      [A, { verified: 1, failed: 1, unverified: 1 }],
    ]);
  });

  it("a passed command in a run whose verdict does not stand is unverified, never verified", async () => {
    await boot();
    const id = attempt("item-y", 1);
    // Every command passed, but the run failed on the tree hash: no command failed, so the verdict is the run's.
    run(id, 1, A, "failed", three("passed", "passed", "passed"), "a command modified tracked files");
    const r = await get(`/api/autopilot/criteria?item=item-y&sha=${A}`);
    expect(statuses(r.body)).toEqual([["one", "unverified"], ["two", "unverified"], [null, "unverified"]]);
    expect((r.body.criteria as Array<{ reason: string }>)[0]!.reason).toBe("the run ended failed: a command modified tracked files");
    // A cut run: the passed command is unverified, the cut one and the pending one too.
    const cut = attempt("item-z", 1);
    run(cut, 1, A, "cut", three("passed", "cut", "pending"));
    expect(statuses((await get(`/api/autopilot/criteria?item=item-z&sha=${A}`)).body)).toEqual([["one", "unverified"], ["two", "unverified"], [null, "unverified"]]);
  });

  it("refuses a bad item or SHA, 404s a SHA with no run, and 409s an ambiguous prefix", async () => {
    await boot();
    const id = attempt("item-w", 1);
    run(id, 1, A, "passed", three("passed", "passed", "passed"));
    const id2 = attempt("item-w", 2);
    run(id2, 1, AB, "passed", three("passed", "passed", "passed"));
    expect((await get("/api/autopilot/criteria")).status).toBe(400);
    expect((await get("/api/autopilot/criteria?item=Bad_Id")).status).toBe(400);
    expect((await get("/api/autopilot/criteria?item=item-w&sha=XYZ")).status).toBe(400);
    expect((await get("/api/autopilot/criteria?item=item-w&sha=abc")).status).toBe(400);
    expect((await get(`/api/autopilot/criteria?item=item-w&sha=${B}`)).status).toBe(404);
    const amb = await get(`/api/autopilot/criteria?item=item-w&sha=${A.slice(0, 8)}`);
    expect(amb.status).toBe(409);
    expect(amb.body.shas).toEqual(expect.arrayContaining([A, AB]));
    expect((await get("/api/autopilot/criteria?item=unknown-item")).body).toEqual({ itemId: "unknown-item", shas: [] });
    const anon = await built!.app.inject({ method: "GET", url: "/api/autopilot/criteria?item=item-w" });
    expect(anon.statusCode).toBe(401);
  });
});
