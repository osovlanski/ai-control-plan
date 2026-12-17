/**
 * Task status v1 (docs/contracts/task-status-v1.md, API 2.45): `status` on `GET /api/tasks` rows and on
 * `GET /api/tasks/:id`, read from the plane's own rows with bounded queries and worded by core
 * `deriveStatus`. Seeded rows and fake assistants only; no secrets.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";
import { TASK_STATUS_VERBS } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";
import { STATUS_EVENT_WINDOW, TaskStatusReader } from "../src/modules/task-status.js";

const CONTRACT = join(import.meta.dirname, "../../../contracts/task-status/v1");
const schema = JSON.parse(readFileSync(join(CONTRACT, "task-status.schema.json"), "utf8")) as { properties: { verb: { enum: string[] } } };
const validate = new Ajv2020({ strict: true }).compile(schema);

let home: string | undefined;
let db: Db | undefined;
let built: BuiltServer | undefined;
afterEach(async () => {
  await built?.orchestrator.shutdown();
  await built?.app.close();
  db?.close();
  if (home) rmSync(home, { recursive: true, force: true });
  home = db = built = undefined;
});

async function boot(): Promise<{ b: BuiltServer; d: Db; headers: { authorization: string } }> {
  home = mkdtempSync(join(tmpdir(), "agent-plane-status-"));
  mkdirSync(join(home, "personal"), { recursive: true });
  writeFileSync(join(home, "personal", "config.yaml"), ["assistants:", "  fake-a:", "    provider: fake", "  personal-codex:", "    provider: openai", ""].join("\n"));
  const config = loadConfig({ AGENT_PLANE_HOME: home });
  db = openDb(config.dbPath);
  built = buildServer({ config, db });
  built.registry.init();
  return { b: built, d: db, headers: { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets[0]!.secret}` } };
}

const T0 = "2026-12-17T12:00:00.000Z";
const RESET = "2026-12-17T14:05:00.000Z";

function task(b: BuiltServer, d: Db, state: string, pauseKind: string | null = null): string {
  const id = b.tasks.create({ goal: `FAKE ${state}`, repoPath: home! }).taskId;
  d.prepare("UPDATE tasks SET state = ?, pause_kind = ? WHERE id = ?").run(state, pauseKind, id);
  return id;
}
function run(d: Db, id: string, taskId: string, state: string, startedAt = T0): void {
  d.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES (?, ?, 'fake-a', ?, ?)").run(id, taskId, state, startedAt);
}
function event(d: Db, runId: string, seq: number, type: string, payload: Record<string, unknown> = {}, summary = type): void {
  d.prepare("INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES (?, ?, ?, ?, ?, ?)")
    .run(runId, seq, `2026-12-17T12:00:${String(seq % 60).padStart(2, "0")}.000Z`, type, summary, JSON.stringify(payload));
}
function quotaWait(d: Db, taskId: string): void {
  d.prepare(`INSERT INTO wait_conditions (task_id, generation, state, kind, not_before, created_by, created_at, reason, blockers)
    VALUES (?, 1, 'active', 'quota', ?, 'test', ?, 'limit', ?)`)
    .run(taskId, RESET, T0, JSON.stringify([{ kind: "provider-reset", assistantId: "personal-codex", scope: {}, source: "runtime-probe", observedAt: T0, retryAt: RESET, resetProvenance: "provider-reported", reason: "FAKE limit" }]));
}

/** One task per state the drive also seeds. */
function seed(b: BuiltServer, d: Db): Record<string, string> {
  const approval = task(b, d, "RUNNING");
  run(d, "run-approval", approval, "ACTIVE");
  event(d, "run-approval", 1, "tool.started", { toolUseId: "t1", tool: "Read" });
  event(d, "run-approval", 2, "tool.completed", { toolUseId: "t1" });
  event(d, "run-approval", 3, "approval.requested", { requestId: "r1", tool: "Bash", input: { command: "FAKE-secret-not-real" } });

  const limit = task(b, d, "LIMIT_PAUSED");
  run(d, "run-limit", limit, "ENDED_ERROR");
  event(d, "run-limit", 1, "limit.hit");
  quotaWait(d, limit);

  const running = task(b, d, "RUNNING");
  run(d, "run-old", running, "ENDED_OK", "2026-12-17T11:00:00.000Z");
  event(d, "run-old", 1, "tool.failed", { toolUseId: "old", exitCode: 9 });
  run(d, "run-running", running, "ACTIVE");
  event(d, "run-running", 1, "tool.started", { toolUseId: "t2", tool: "Bash", command: "pnpm test" });
  for (let seq = 2; seq < 40; seq++) event(d, "run-running", seq, "message");

  const failed = task(b, d, "RUNNING");
  run(d, "run-failed", failed, "ACTIVE");
  event(d, "run-failed", 1, "tool.started", { toolUseId: "t3", tool: "Bash", command: "false" });
  event(d, "run-failed", 2, "tool.failed", { toolUseId: "t3", exitCode: 1, error: "FAKE stderr" });
  event(d, "run-failed", 3, "message");

  const done = task(b, d, "COMPLETED");
  run(d, "run-done", done, "ENDED_OK");
  event(d, "run-done", 1, "tool.failed", { toolUseId: "t4", exitCode: 2 });

  const queued = task(b, d, "CREATED");
  return { approval, limit, running, failed, done, queued };
}

describe("task status v1 contract", () => {
  it("its fixtures pass and fail the schema as named, and its verbs are core's", () => {
    for (const kind of ["valid", "invalid"] as const) {
      for (const name of readdirSync(join(CONTRACT, "fixtures", kind))) {
        const body = JSON.parse(readFileSync(join(CONTRACT, "fixtures", kind, name), "utf8")) as unknown;
        expect(validate(body), `${kind}/${name}`).toBe(kind === "valid");
      }
    }
    expect(schema.properties.verb.enum).toEqual([...TASK_STATUS_VERBS]);
  });
});

describe("task status v1 on the task reads", () => {
  it("serves the same status on the list and the detail read for each seeded state", async () => {
    const { b, d, headers } = await boot();
    const ids = seed(b, d);
    const list = (await b.app.inject({ method: "GET", url: "/api/tasks", headers })).json() as Array<{ id: string; status: unknown }>;
    const byId = new Map(list.map((t) => [t.id, t.status]));
    const expected: Record<string, unknown> = {
      approval: { text: "Waiting for your approval: Bash", verb: "waiting-approval", tool: "Bash", object: "Bash", since: "2026-12-17T12:00:03.000Z" },
      limit: { text: "Codex at its limit, retrying after the reset", verb: "limit", object: "Codex", until: RESET },
      running: { text: "Running tests", verb: "running", object: "tests", tool: "Bash", since: "2026-12-17T12:00:01.000Z" },
      failed: { text: "Bash failed: exit 1", verb: "failed", tool: "Bash", object: "Bash", since: "2026-12-17T12:00:02.000Z" },
      done: { text: "Done", verb: "done" },
      queued: { text: "Queued", verb: "queued" },
    };
    for (const [name, id] of Object.entries(ids)) {
      expect(byId.get(id), name).toEqual(expected[name]);
      const detail = (await b.app.inject({ method: "GET", url: `/api/tasks/${id}`, headers })).json() as { status: unknown };
      expect(detail.status, name).toEqual(expected[name]);
    }
    // Every served status validates against the published schema.
    for (const t of list) expect(validate(t.status), JSON.stringify(validate.errors)).toBe(true);
    // Neither the approval input nor the failed tool's stderr reaches the read.
    expect(JSON.stringify(list)).not.toMatch(/FAKE-secret|FAKE stderr/);
  });

  it("redacts the sentence like an event summary", async () => {
    const { b, d, headers } = await boot();
    const id = task(b, d, "RUNNING");
    run(d, "run-r", id, "ACTIVE");
    event(d, "run-r", 1, "tool.started", { toolUseId: "t", tool: "api_key=FAKE-tool-key-not-real" });
    const detail = (await b.app.inject({ method: "GET", url: `/api/tasks/${id}`, headers })).json() as { status: { text: string; tool: string } };
    expect(detail.status.text).toBe("Running api_key=[REDACTED]");
    expect(detail.status.tool).toBe("api_key=[REDACTED]");
  });

  it("looks only at the newest events of the latest run", async () => {
    const { b, d } = await boot();
    const id = task(b, d, "RUNNING");
    run(d, "run-w", id, "ACTIVE");
    event(d, "run-w", 1, "tool.started", { toolUseId: "t", tool: "Bash", command: "pnpm test" });
    for (let seq = 2; seq <= STATUS_EVENT_WINDOW + 1; seq++) event(d, "run-w", seq, "message");
    const stage = { value: "working", rule: "live-run" } as const;
    const reader = new TaskStatusReader(d);
    expect(reader.of({ id, state: "RUNNING", pauseKind: null, stage, wait: undefined })).toEqual({ text: "Working", verb: "working" });
  });

  it("reads 500 tasks with index lookups, never a scan of events", async () => {
    const { b, d, headers } = await boot();
    const insertRun = d.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES (?, ?, 'fake-a', ?, ?)");
    const insertEvent = d.prepare("INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES (?, ?, ?, ?, ?, ?)");
    d.transaction(() => {
      for (let i = 0; i < 500; i++) {
        const id = task(b, d, i % 5 === 0 ? "COMPLETED" : "RUNNING");
        insertRun.run(`run-${i}`, id, i % 5 === 0 ? "ENDED_OK" : "ACTIVE", T0);
        for (let seq = 1; seq <= 20; seq++) insertEvent.run(`run-${i}`, seq, T0, seq % 2 ? "tool.started" : "tool.completed", "x", JSON.stringify({ toolUseId: `u${seq}`, tool: "Read" }));
      }
    })();
    const plan = (d.prepare(`EXPLAIN QUERY PLAN ${TaskStatusReader.SQL}`).all({ task: null }) as Array<{ detail: string }>).map((r) => r.detail);
    expect(plan.join("\n")).toMatch(/SEARCH x USING INDEX idx_events_run \(run_id=\? AND seq>\?\)/);
    expect(plan.filter((p) => /^SCAN (events|m|x|s|a|ap)\b/.test(p))).toEqual([]);
    const t0 = performance.now();
    const res = await b.app.inject({ method: "GET", url: "/api/tasks", headers });
    const ms = performance.now() - t0;
    const rows = res.json() as Array<{ status: { verb: string } }>;
    expect(rows).toHaveLength(500);
    expect(rows.filter((r) => r.status.verb === "working")).toHaveLength(400);
    expect(ms).toBeLessThan(2_000);
  });
});
