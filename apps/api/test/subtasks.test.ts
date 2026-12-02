/**
 * qcq-06 S1: the subtask link (API 2.29, migration 063). `POST /api/tasks/:id/subtasks` creates an
 * ordinary task under a parent; the link is a record that nothing in dispatch reads. Plan section 8
 * items 9 and 10, plus the advisory check (a create writes no run, dispatch, wait or estimate).
 * Every credential here is FAKE-*-not-real.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { atomicWriteCredential, credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig } from "../src/config.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

async function boot(maxChildren?: number) {
  rig = await bootRig({
    assistants: { "fake-a": { provider: "fake" } },
    enabled: false,
    configure: (c) => { if (maxChildren !== undefined) c.subtasks = { maxChildren }; },
  });
  return rig;
}
const inject = (method: "GET" | "POST", url: string, payload?: unknown, headers = rig!.auth()) =>
  rig!.built.app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
const parent = (goal = "Ship the thing") => rig!.built.tasks.create({ goal }).taskId;
const sub = (parentId: string, body: Record<string, unknown> = {}, headers = rig!.auth()) =>
  inject("POST", `/api/tasks/${parentId}/subtasks`, { goal: "Part of it", ...body }, headers);
const created = async (parentId: string, body: Record<string, unknown> = {}) => {
  const res = await sub(parentId, body);
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { taskId: string }).taskId;
};
/** A credential like the MCP service's: tasks.read/create/start, no commands.write. */
function narrowAuth() {
  const path = credentialPath(rig!.config.dir);
  const file = readCredential(path);
  const next = { kid: `k_${randomBytes(4).toString("hex")}`, secret: randomBytes(32).toString("base64url"), capabilities: ["tasks.read", "tasks.create", "tasks.start"], createdAt: new Date().toISOString(), notAfter: null };
  file.secrets.push(next);
  atomicWriteCredential(path, file);
  return { authorization: `Bearer ${next.secret}` };
}
const rows = (table: string) => (rig!.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("POST /api/tasks/:id/subtasks", () => {
  it("creates an ordinary task under the parent and answers 201 with the link", async () => {
    await boot();
    const p = parent();
    const res = await sub(p, { goal: "Write the migration", constraints: ["no new deps"] });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { taskId: string; parentTaskId: string; goal: string; constraints: string[]; status: { state: string } };
    expect(body).toMatchObject({ parentTaskId: p, goal: "Write the migration", constraints: ["no new deps"], status: { state: "CREATED" } });
    expect(rig!.built.tasks.get(body.taskId)).toMatchObject({ parent_task_id: p, state: "CREATED" });
  });

  it("needs commands.write: a narrow credential and a missing one are refused, an unknown parent is 404", async () => {
    await boot();
    const p = parent();
    expect((await sub(p, {}, narrowAuth())).statusCode).toBe(403);
    expect((await rig!.built.app.inject({ method: "POST", url: `/api/tasks/${p}/subtasks`, payload: { goal: "x" } })).statusCode).toBe(401);
    expect((await sub(p, {}, rig!.usageAuth())).statusCode).toBe(403);
    expect((await sub("nope")).statusCode).toBe(404);
    expect(rig!.built.tasks.list()).toHaveLength(1);
  });

  it("refuses a terminal parent, a parent that is itself a subtask, and a mode other than single", async () => {
    await boot();
    const done = parent();
    rig!.built.tasks.transition(done, "CANCELLED");
    const res = await sub(done);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "invalid_state" });

    const p = parent();
    const child = await created(p);
    const deep = await sub(child);
    expect(deep.statusCode).toBe(409);
    expect(deep.json()).toMatchObject({ reason: "depth_exceeded" });

    for (const mode of ["compare", "race"]) {
      const bad = await sub(p, { mode });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ reason: "invalid_input" });
    }
    expect((await sub(p, { mode: "single" })).statusCode).toBe(201);
    expect(rig!.built.tasks.list()).toHaveLength(4); // done, p, child, one single-mode child
  });

  it("stops at subtasks.maxChildren (default 20) and counts only that parent's children", async () => {
    await boot(2);
    const p = parent(), other = parent("another");
    await created(p);
    await created(p);
    const over = await sub(p);
    expect(over.statusCode).toBe(409);
    expect(over.json()).toMatchObject({ reason: "subtask_limit" });
    expect((await sub(other)).statusCode).toBe(201);
    expect(rig!.config.subtasks).toEqual({ maxChildren: 2 });
  });

  it("a dependency wait may name only siblings", async () => {
    await boot();
    const p = parent(), other = parent("not a sibling");
    const first = await created(p);
    const stray = await sub(p, { wait: { kind: "dependency", dependsOn: [other] } });
    expect(stray.statusCode).toBe(400);
    expect(stray.json()).toMatchObject({ reason: "dependency_not_sibling" });
    const onParent = await sub(p, { wait: { kind: "dependency", dependsOn: [p] } });
    expect(onParent.statusCode).toBe(400);
    const second = await sub(p, { wait: { kind: "dependency", dependsOn: [first] } });
    expect(second.statusCode, second.body).toBe(201);
    expect(rig!.built.tasks.list().filter((t) => t.parent_task_id === p)).toHaveLength(2);
  });

  it("an idempotent replay returns the same child, and the same key under another parent conflicts", async () => {
    await boot();
    const p = parent(), q = parent("second parent");
    const key = "FAKE-subtask-key-not-real-0001";
    const first = await sub(p, { idempotencyKey: key });
    expect(first.statusCode, first.body).toBe(201);
    const again = await sub(p, { idempotencyKey: key });
    expect(again.statusCode).toBe(201);
    expect(again.json()).toMatchObject({ taskId: (first.json() as { taskId: string }).taskId, parentTaskId: p, replayed: true });
    const elsewhere = await sub(q, { idempotencyKey: key });
    expect(elsewhere.statusCode).toBe(409);
    expect(elsewhere.json()).toMatchObject({ reason: "idempotency_conflict" });
    expect(rig!.built.tasks.list().filter((t) => t.parent_task_id === p)).toHaveLength(1);
  });

  it("is a record only: no run, dispatch, wait or estimate is written and the parent stays untouched", async () => {
    await boot();
    const p = parent();
    const before = { runs: rows("runs"), dispatches: rows("dispatches"), waits: rows("wait_conditions"), estimates: rows("run_estimates"), decisions: rows("routing_decisions") };
    await created(p);
    await created(p);
    expect({ runs: rows("runs"), dispatches: rows("dispatches"), waits: rows("wait_conditions"), estimates: rows("run_estimates"), decisions: rows("routing_decisions") }).toEqual(before);
    expect(rig!.built.tasks.get(p)).toMatchObject({ state: "CREATED", parent_task_id: null });
  });
});

describe("reads", () => {
  it("GET /api/tasks/:id serves parentTaskId and subtaskIds and never the raw column", async () => {
    await boot();
    const p = parent();
    const a = await created(p), b = await created(p);
    const plain = (await inject("GET", `/api/tasks/${parent("alone")}`)).json() as Record<string, unknown>;
    expect(plain).toMatchObject({ parentTaskId: null, subtaskIds: [] });
    expect(plain).not.toHaveProperty("parent_task_id");
    const read = (await inject("GET", `/api/tasks/${p}`)).json() as Record<string, unknown>;
    expect(read).toMatchObject({ parentTaskId: null, subtaskIds: [a, b] });
    const kid = (await inject("GET", `/api/tasks/${a}`)).json() as Record<string, unknown>;
    expect(kid).toMatchObject({ parentTaskId: p, subtaskIds: [] });
    expect(kid).not.toHaveProperty("parent_task_id");
  });

  it("GET /api/tasks?parentTaskId= lists one parent's subtasks with the unchanged row shape", async () => {
    await boot();
    const p = parent();
    const a = await created(p), b = await created(p);
    parent("unrelated");
    const list = (await inject("GET", `/api/tasks?parentTaskId=${p}`)).json() as Array<Record<string, unknown>>;
    expect(list.map((t) => t.id).sort()).toEqual([a, b].sort());
    expect(list[0]).not.toHaveProperty("parentTaskId");
    expect(list[0]).not.toHaveProperty("parent_task_id");
    expect(((await inject("GET", `/api/tasks?parentTaskId=${a}`)).json() as unknown[])).toEqual([]);
    expect(((await inject("GET", "/api/tasks")).json() as unknown[])).toHaveLength(4);
  });
});

describe("migration 063 triggers (a writer that skips the route still cannot break the link)", () => {
  it("rejects a self-parent, a missing parent, a subtask's subtask and any later change of the parent", async () => {
    await boot();
    const p = parent();
    const child = await created(p);
    const insert = (id: string, parentId: string) => rig!.db.prepare(
      "INSERT INTO tasks (id, goal, state, profile, envelope, intent_json, parent_task_id, created_at, updated_at) VALUES (?, 'g', 'CREATED', 'auto', '{}', '{}', ?, 't', 't')",
    ).run(id, parentId);
    expect(() => insert("AG-self", "AG-self")).toThrow(/own parent/);
    expect(() => insert("AG-orphan", "AG-missing")).toThrow(/does not exist/);
    expect(() => insert("AG-deep", child)).toThrow(/cannot have subtasks/);
    expect(() => insert("AG-ok", p)).not.toThrow();
    const other = parent("other");
    expect(() => rig!.db.prepare("UPDATE tasks SET parent_task_id = ? WHERE id = ?").run(other, child)).toThrow(/never changes/);
    expect(() => rig!.db.prepare("UPDATE tasks SET parent_task_id = NULL WHERE id = ?").run(child)).toThrow(/never changes/);
    expect(() => rig!.db.prepare("UPDATE tasks SET parent_task_id = ? WHERE id = ?").run(p, other)).toThrow(/never changes/);
    // An update that leaves the column alone is fine (state changes go through it constantly).
    expect(() => rig!.db.prepare("UPDATE tasks SET updated_at = 'u' WHERE id = ?").run(child)).not.toThrow();
  });
});

describe("subtasks config", () => {
  let root: string;
  const load = (yaml: string) => {
    root = mkdtempSync(join(tmpdir(), "subtasks-cfg-"));
    mkdirSync(join(root, "personal"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "personal", "config.yaml"), yaml);
    try { return loadConfig({ AGENT_PLANE_HOME: root }); } finally { rmSync(root, { recursive: true, force: true }); }
  };
  it("defaults to 20, accepts 1 to 100 and refuses anything else", () => {
    expect(load("workspace: default\n").subtasks).toEqual({ maxChildren: 20 });
    expect(load("subtasks:\n  maxChildren: 5\n").subtasks).toEqual({ maxChildren: 5 });
    for (const bad of ["0", "101", "2.5", '"many"']) expect(() => load(`subtasks:\n  maxChildren: ${bad}\n`)).toThrow(/subtasks.maxChildren/);
    expect(() => load("subtasks:\n  depth: 3\n")).toThrow(/unknown key/);
    expect(() => load("subtasks: 4\n")).toThrow(/must be a mapping/);
  });
});
