/**
 * A mission's place in the list (API 2.79): pin, done, seen and later, kept by the plane. Real server and database with
 * the fake assistant, and the clock of the plane moved by the test. No secrets.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { MissionPlace } from "@agent-plane/core";
import { credentialPath, readCredential, rotateNamedCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";
import { poll } from "./helpers/wait.js";

interface ListRow { id: string; state: string; stage: { value: string; rule: string }; updatedAt: string; place?: MissionPlace; need?: string | null }
let home: string, db: Db, built: BuiltServer, config: ResolvedConfig, offset = 0;
const now = () => new Date(Date.now() + offset);
const HOUR = 3_600_000;
const inHours = (h: number) => new Date(now().getTime() + h * HOUR).toISOString();

async function boot() {
  config = loadConfig({ AGENT_PLANE_HOME: home });
  db = openDb(config.dbPath);
  built = buildServer({ config, db, now });
  built.registry.init();
  await built.registry.syncAll();
}
beforeEach(async () => {
  offset = 0;
  home = mkdtempSync(join(tmpdir(), "mission-places-"));
  mkdirSync(join(home, "personal"), { recursive: true });
  writeFileSync(join(home, "personal", "config.yaml"), "assistants:\n  fake-a:\n    provider: fake\npolicy:\n  approvalMode: prompt-on-escalation\nexecution:\n  harnessModes:\n    single: true\n");
  await boot();
});
afterEach(async () => {
  await built.orchestrator.shutdown();
  await built.app.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

const main = () => readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret;
async function call(method: "GET" | "PUT" | "POST", url: string, payload?: unknown, secret = main()) {
  const res = await built.app.inject({ method, url, headers: { authorization: `Bearer ${secret}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}
const put = (id: string, patch: unknown, secret?: string) => call("PUT", `/api/mission-places/${id}`, patch, secret);
const row = async (id: string) => ((await call("GET", "/api/tasks")).body as unknown as ListRow[]).find((t) => t.id === id)!;
const settled = (state: string, pause: string | null = null) => {
  const { taskId } = built.tasks.create({ goal: `a ${state} mission` });
  db.prepare("UPDATE tasks SET state = ?, pause_kind = ?, updated_at = '2026-01-01T10:00:00.000Z' WHERE id = ?").run(state, pause, taskId);
  return taskId;
};
const pending = (taskId: string) => db.prepare("SELECT a.id, a.session_id, a.provider_request_id AS request FROM approvals a JOIN runs r ON r.id = a.session_id WHERE r.task_id = ? AND a.state = 'pending'").all(taskId) as Array<{ id: string; session_id: string; request: string }>;
async function asking() {
  const { taskId } = built.tasks.create({ goal: "needs sign-off [FAKE:APPROVAL]" });
  expect((await call("POST", `/api/tasks/${taskId}/start`, { assistantId: "fake-a" })).status).toBe(200);
  await poll(() => row(taskId), (t) => t.stage.rule === "awaiting-approval" && pending(taskId).length === 1);
  return taskId;
}

it("keeps pin, seen and done for every device, and gives them with the task list", async () => {
  const id = settled("COMPLETED");
  expect(await row(id)).not.toHaveProperty("place");
  expect((await put(id, { pinned: true, seenAt: "2026-01-01T09:00:00.000Z" })).status).toBe(200);
  const place = (await row(id)).place!;
  expect(place).toEqual({ pinnedAt: expect.any(String), seenAt: "2026-01-01T09:00:00.000Z" });
  // Seen moves forward only, and never past the mission's own last change: a browser's clock can't say it saw the future.
  await put(id, { seenAt: "2025-01-01T00:00:00.000Z" });
  expect((await row(id)).place!.seenAt).toBe("2026-01-01T09:00:00.000Z");
  await put(id, { seenAt: "2099-01-01T00:00:00.000Z" });
  expect((await row(id)).place!.seenAt).toBe("2026-01-01T10:00:00.000Z");
  await put(id, { pinned: false, done: true });
  expect((await call("GET", "/api/mission-places")).body).toEqual({ places: { [id]: { doneAt: expect.any(String), seenAt: "2026-01-01T10:00:00.000Z" } } });
  await put(id, { done: false });
  expect((await row(id)).place).toEqual({ seenAt: "2026-01-01T10:00:00.000Z" });
});

it("never changes the mission: the task row stays byte for byte the same", async () => {
  const id = settled("WAITING_INPUT", "limit");
  const before = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  for (const patch of [{ pinned: true }, { seenAt: inHours(0) }, { laterUntil: inHours(2) }, { laterUntil: null }]) expect((await put(id, patch)).status).toBe(200);
  expect(db.prepare("SELECT * FROM tasks WHERE id = ?").get(id)).toEqual(before);
});

it("survives a restart, and returns at its time", async () => {
  const id = settled("COMPLETED"), until = inHours(3);
  await put(id, { laterUntil: until });
  await built.app.close(); db.close();
  await boot();
  expect((await row(id)).place).toEqual({ laterUntil: until });
  offset = 4 * HOUR;
  // It says when it came back until it is opened, so an old mission does not return unnoticed.
  expect((await row(id)).place).toEqual({ backAt: expect.any(String) });
  await put(id, { seenAt: "2026-01-01T10:00:00.000Z" });
  expect((await row(id)).place).toEqual({ seenAt: "2026-01-01T10:00:00.000Z" });
  // Brought back by hand it is no news.
  await put(id, { laterUntil: inHours(3) });
  await put(id, { laterUntil: null });
  expect((await row(id)).place).toEqual({ seenAt: "2026-01-01T10:00:00.000Z" });
});

it("returns early for a new question, and stays back after that question was answered", async () => {
  const id = await asking();
  const { need } = await row(id);
  expect(need).toMatch(/^[0-9a-f]{16}$/);
  expect((await put(id, { laterUntil: inHours(20), need })).status).toBe(200);
  // What it already needed when it was put off does not bring it back.
  expect((await row(id)).place!.laterUntil).toBeDefined();
  const [first] = pending(id);
  const at = now().toISOString();
  db.prepare("INSERT INTO approvals (id, session_id, provider_request_id, state, created_at, updated_at) VALUES ('ap_second', ?, 'req-second', 'pending', ?, ?)").run(first!.session_id, at, at);
  expect((await row(id)).place).toEqual({ backAt: expect.any(String) });
  db.prepare("DELETE FROM approvals WHERE id = 'ap_second'").run();
  expect((await row(id)).place).toEqual({ backAt: expect.any(String) });
});

it("refuses to put off a question that the owner has not seen", async () => {
  const id = await asking();
  expect(await put(id, { laterUntil: inHours(2), need: null })).toMatchObject({ status: 409, body: { reason: "need_changed" } });
  expect(await row(id)).not.toHaveProperty("place");
  expect((await put(id, { laterUntil: inHours(2), need: (await row(id)).need })).status).toBe(200);
});

it("returns early when it fails or pauses for the owner, but not when it only finishes", async () => {
  const until = inHours(20);
  for (const [to, pause, back] of [["FAILED", null, true], ["WAITING_INPUT", "limit", true], ["COMPLETED", null, false], ["CANCELLED", null, false]] as const) {
    const id = settled("CREATED");
    await put(id, { laterUntil: until });
    db.prepare("UPDATE tasks SET state = ?, pause_kind = ? WHERE id = ?").run(to, pause, id);
    expect([to, (await row(id)).place?.laterUntil]).toEqual([to, back ? undefined : until]);
  }
  // Already failed when it was put off: that failure is not news. A later pause after another run is.
  const failed = settled("FAILED");
  await put(failed, { laterUntil: until });
  expect((await row(failed)).place).toEqual({ laterUntil: until });
  const paused = settled("WAITING_INPUT", "limit");
  await put(paused, { laterUntil: until });
  expect((await row(paused)).place).toEqual({ laterUntil: until });
  db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES ('run_next', ?, 'fake-a', 'ENDED_OK', ?)").run(paused, now().toISOString());
  expect((await row(paused)).place).toEqual({ backAt: expect.any(String) });
});

it("does not mark a mission done while it needs an answer, and keeps done and later apart", async () => {
  const waiting = await asking();
  expect(await put(waiting, { done: true })).toMatchObject({ status: 409, body: { reason: "mission_active" } });
  const id = settled("COMPLETED");
  await put(id, { done: true });
  await put(id, { laterUntil: inHours(2) });
  expect((await row(id)).place).toEqual({ laterUntil: expect.any(String) });
  await put(id, { done: true });
  expect((await row(id)).place).toEqual({ doneAt: expect.any(String) });
});

it("marks many done in one request, and leaves what needs an answer", async () => {
  const [a, b, waiting] = [settled("COMPLETED"), settled("CREATED"), settled("WAITING_INPUT", "limit")];
  const out = await call("PUT", "/api/mission-places", { ids: [a, b, a, waiting, "AG-gone"], done: true });
  expect(out).toEqual({ status: 200, body: { places: { [a!]: { doneAt: expect.any(String) }, [b!]: { doneAt: expect.any(String) } }, refused: [waiting, "AG-gone"] } });
  expect((await call("PUT", "/api/mission-places", { ids: [a, b], done: false })).body).toEqual({ places: { [a!]: {}, [b!]: {} }, refused: [] });
  expect((await call("GET", "/api/mission-places")).body).toEqual({ places: {} });
  expect((await call("PUT", "/api/mission-places", { ids: [], done: true })).status).toBe(400);
});

it("refuses times that are no plan, unknown fields and unknown missions", async () => {
  const id = settled("COMPLETED");
  for (const patch of [{ laterUntil: inHours(-1) }, { laterUntil: "soon" }, { laterUntil: "2099-01-01T00:00:00Z" }, { seenAt: "x" }, {}, { state: "FAILED" }, { done: true, laterUntil: inHours(1) }])
    expect([patch, (await put(id, patch)).status]).toEqual([patch, 400]);
  expect((await put("AG-nothere", { pinned: true })).status).toBe(404);
  expect((await call("GET", "/api/mission-places")).body).toEqual({ places: {} });
});

it("joins what a browser kept without removing anything, and can be sent twice", async () => {
  const [a, b, c, off] = [settled("COMPLETED"), settled("COMPLETED"), settled("FAILED"), settled("COMPLETED")];
  const running = settled("WAITING_INPUT", "limit"), until = inHours(5);
  await put(a, { done: true });
  await put(off, { laterUntil: until });
  const kept = { pinned: [b, c], done: [c, off, running, "AG-gone"], seen: { [a]: "2026-01-01T10:00:00.000Z", __proto__: null } };
  const { done: _done, ...missing } = kept;
  expect((await call("POST", "/api/mission-places/import", missing)).status).toBe(400);
  for (let i = 0; i < 2; i++) expect(await call("POST", "/api/mission-places/import", kept)).toEqual({ status: 200, body: { joined: 5, skipped: 1 } });
  const { places } = (await call("GET", "/api/mission-places")).body as { places: Record<string, MissionPlace> };
  expect(places).toEqual({
    [a!]: { doneAt: expect.any(String), seenAt: "2026-01-01T10:00:00.000Z" }, [b!]: { pinnedAt: expect.any(String) },
    [c!]: { pinnedAt: expect.any(String), doneAt: expect.any(String) }, [off!]: { laterUntil: until },
  });
  expect(places[c!]!.pinnedAt! > places[b!]!.pinnedAt!).toBe(true); // the newest pin stays the newest
});

it("tasks.arrange opens this route alone, and reading does not grant it", async () => {
  const id = settled("COMPLETED");
  const arrange = rotateNamedCredential(config.dir, "phone", 0, ["tasks.read", "tasks.arrange"]).secret;
  const reader = rotateNamedCredential(config.dir, "reader", 0, ["tasks.read"]).secret;
  expect((await put(id, { pinned: true }, arrange)).status).toBe(200);
  expect((await put(id, { pinned: false }, reader)).status).toBe(403);
  expect((await call("POST", "/api/mission-places/import", { pinned: [], done: [], seen: {} }, reader)).status).toBe(403);
  for (const [url, payload] of [["/api/tasks", { goal: "x" }], [`/api/tasks/${id}/start`, {}], [`/api/tasks/${id}/cancel`, {}], [`/api/tasks/${id}/checkpoint`, {}], [`/api/tasks/${id}/input`, { kind: "approval", requestId: "r", approved: true }]] as const)
    expect([url, (await call("POST", url, payload, arrange)).status]).toEqual([url, 403]);
  const { places } = (await call("GET", "/api/mission-places", undefined, reader)).body as { places: Record<string, MissionPlace> };
  expect(places[id]).toHaveProperty("pinnedAt");
});
