import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import type { Schedule } from "@agent-plane/core";
import { summariseScope } from "../../api/src/modules/autopilot-scope.js";
import type { SessionSummary } from "../../web/src/api.js";
import { bearer, bootPlane, TWO_FAKES, type Plane } from "./helpers.js";

const run = promisify(execFile);
const bin = fileURLToPath(new URL("../bin/aos.mjs", import.meta.url));
let plane: Plane | undefined;

afterEach(async () => {
  const running = plane;
  plane = undefined;
  await running?.close();
});

function cli(running: Plane, ...args: string[]) {
  return run(process.execPath, [bin, ...args], {
    env: { ...process.env, AGENT_PLANE_HOME: running.home, AGENT_PLANE_WORKSPACE: "personal", AOS_API_URL: running.origin, AOS_CREDENTIAL_FILE: undefined },
  });
}

it("reads real routing history and Harness sessions through the bin", async () => {
  const running = plane = await bootPlane(`${TWO_FAKES}execution:\n  harnessModes:\n    single: true\n`);
  const headers = { authorization: `Bearer ${bearer(running)}` };
  const task = running.built.tasks.create({ goal: "Summarize the parser" }).taskId;
  const routingPath = `/api/tasks/${task}/routing`;
  const sessionsPath = `/api/tasks/${task}/sessions`;
  expect((await cli(running, "task", "routing", task)).stdout).toContain("No routing decisions recorded");
  expect(JSON.parse((await cli(running, "session", "ls", task, "--json")).stdout)).toEqual([]);

  const routed = await running.built.app.inject({ method: "POST", url: `/api/tasks/${task}/route`, headers, payload: {} });
  expect(routed.statusCode, routed.body).toBe(200);
  const started = await running.built.app.inject({ method: "POST", url: `/api/tasks/${task}/start`, headers, payload: { assistantId: "fake-a" } });
  expect(started.statusCode, started.body).toBe(200);
  await running.built.orchestrator.waitForSettled(task);

  const history = (await running.built.app.inject({ method: "GET", url: routingPath, headers })).json() as Array<{ explanation: { ruleFired: string } }>;
  expect(history).not.toHaveLength(0);
  expect(JSON.parse((await cli(running, "task", "routing", task, "--json")).stdout)).toEqual(history);
  expect((await cli(running, "task", "routing", task)).stdout).toContain(history[0]!.explanation.ruleFired);
  const sessions = (await running.built.app.inject({ method: "GET", url: sessionsPath, headers })).json() as SessionSummary[];
  expect(sessions).toHaveLength(1);
  const id = sessions[0]!.sessionId;
  expect(JSON.parse((await cli(running, "session", "ls", task, "--json")).stdout)).toEqual(sessions);
  const detail = (await running.built.app.inject({ method: "GET", url: `/api/sessions/${id}`, headers })).json();
  expect(JSON.parse((await cli(running, "session", "show", id, "--json")).stdout)).toEqual(detail);
  await expect(cli(running, "session", "show", "missing")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Unknown Harness session") });
}, 30_000);

it("reads Autopilot state, acceptance and schedules without changing them", async () => {
  const running = plane = await bootPlane();
  const headers = { authorization: `Bearer ${bearer(running)}` };
  const read = async (url: string) => {
    const response = await running.built.app.inject({ method: "GET", url, headers });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const created = await running.built.app.inject({
    method: "POST", url: "/api/schedules", headers,
    payload: { goal: "Read the daily report", cron: "0 8 * * *", timezone: "UTC" },
  });
  expect(created.statusCode, created.body).toBe(201);
  const schedule = created.json() as Schedule;
  const status = JSON.parse((await cli(running, "autopilot", "status", "--json")).stdout);
  expect(status).toMatchObject({ schemaVersion: "1.0", status: "stopped", recentAttempts: [] });
  const { observedAt, ...expectedStatus } = await read("/api/autopilot/state");
  expect(status).toEqual({ ...expectedStatus, observedAt: expect.any(String) });
  expect(observedAt).toEqual(expect.any(String));
  expect(JSON.parse((await cli(running, "autopilot", "acceptance", "missing", "--json")).stdout)).toEqual({ runs: [] });
  expect(JSON.parse((await cli(running, "schedule", "ls", "--json")).stdout)).toEqual(await read("/api/schedules"));
  expect(JSON.parse((await cli(running, "schedule", "show", schedule.scheduleId, "--json")).stdout)).toEqual(await read(`/api/schedules/${schedule.scheduleId}`));
  expect((await cli(running, "schedule", "show", schedule.scheduleId)).stdout).toContain("Read the daily report");
  expect(running.built.tasks.list()).toHaveLength(0);
}, 30_000);

it("reads the latest or selected morning report through the real bin", async () => {
  const running = plane = await bootPlane();
  const headers = { authorization: `Bearer ${bearer(running)}` };
  const insert = running.db.prepare(`
    INSERT INTO autopilot_windows (id, opens_at, closes_at, max_items, created_by, created_at)
    VALUES (?, ?, ?, 1, 'test', ?)
  `);
  const older = "older+window";
  insert.run(older, "2000-01-01T00:00:00Z", "2000-01-01T01:00:00Z", "2000-01-01T00:00:00Z");
  insert.run("latest-window", "2000-01-02T00:00:00Z", "2000-01-02T01:00:00Z", "2000-01-02T00:00:00Z");

  const text = await cli(running, "autopilot", "report");
  expect(text.stdout).toContain("Autopilot morning report");
  expect(text.stdout).toContain("Window latest-window:");
  const response = await running.built.app.inject({
    method: "GET", url: `/api/autopilot/report?${new URLSearchParams({ windowId: older })}`, headers,
  });
  expect(response.statusCode, response.body).toBe(200);
  const selected = JSON.parse((await cli(running, "autopilot", "report", "--window", older, "--json")).stdout);
  expect(selected).toEqual({ ...response.json(), asOf: expect.any(String) });
  expect(selected.window.id).toBe(older);
  await expect(cli(running, "autopilot", "report", "--window", "missing")).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining('No report for window "missing"'),
  });
  await expect(cli(running, "autopilot", "status", "--window", older)).rejects.toMatchObject({ code: 2 });
  expect(running.db.prepare("SELECT id FROM autopilot_windows ORDER BY opens_at").all()).toEqual([
    { id: older }, { id: "latest-window" },
  ]);
}, 30_000);

it("adds scope estimates and preserves the report when scope is unavailable", async () => {
  const running = plane = await bootPlane();
  const day = "2026-12-06";
  const { summary, items } = summariseScope([], new Map());
  const scope = { day, backlogSha: "test-backlog", scope: summary, items };
  const source = vi.spyOn(running.built.dispatcher, "scope").mockResolvedValue(scope);
  const result = await cli(running, "autopilot", "report", "--scope", "--day", day, "--json");
  expect(JSON.parse(result.stdout)).toEqual({
    report: expect.objectContaining({ asOf: expect.any(String), window: null }), scope,
  });
  expect(source).toHaveBeenCalledExactlyOnceWith(day);
  expect((await cli(running, "autopilot", "report", "--scope")).stdout).toContain(`Scope (estimate) ${day}:`);
  source.mockResolvedValue({ problem: "Test backlog unavailable" });
  const failed = await cli(running, "autopilot", "report", "--scope", "--json").catch((error: unknown) => error);
  expect(failed).toMatchObject({
    code: 1, stderr: expect.stringContaining("Test backlog unavailable"),
    stdout: expect.any(String),
  });
  expect(JSON.parse((failed as { stdout: string }).stdout)).toEqual({
    report: expect.objectContaining({ asOf: expect.any(String), window: null }),
    scope: { error: expect.stringContaining("HTTP 503") },
  });
  await expect(cli(running, "autopilot", "report", "--day", day)).rejects.toMatchObject({ code: 2 });
}, 30_000);
