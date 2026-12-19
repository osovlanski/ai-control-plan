import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { buildServer } from "../src/server.js";

const assistants = ["fake-a", "fake-b"] as AssistantId[];
type Event = { run_id: string; type: string; payload: { requestId?: string } | null };

function plane(home: string) {
  const config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = Object.fromEntries(assistants.map(id => [id, { provider: "fake" as const }]));
  config.execution.harnessModes.single = true;
  config.policy.approvalMode = "prompt-on-escalation";
  const db = openDb(config.dbPath);
  const { app, registry, orchestrator, scheduler } = buildServer({ config, db });

  const headers = { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret}` };
  const request = async (path: string, payload?: object, status = 200) => {
    const res = await app.inject({ method: payload ? "POST" : "GET", url: "/api/tasks" + path, headers, payload });
    expect(res.statusCode).toBe(status);
    return res.json();
  };
  const events = async (id: string): Promise<Event[]> => request(`/${id}/events`);
  return { request, events, db, orchestrator, registry, scheduler, app };
}

async function withPlane<T>(home: string, check: (p: ReturnType<typeof plane>) => Promise<T>) {
  const built = plane(home);
  const { registry, scheduler, orchestrator, app, db } = built;

  try {
    registry.init();
    await orchestrator.reconcileOnBoot();
    await registry.syncAll();
    await scheduler.reconcileOnBoot();
    return await check(built);
  } finally {
    // A failed assertion may leave both fake providers waiting for input.
    const live = db.prepare("SELECT task_id FROM runs WHERE ended_at IS NULL").all() as { task_id: string }[];
    for (const { task_id: id } of live) {
      await scheduler.cancel(id);
      await orchestrator.waitForSettled(id);
    }
    await orchestrator.shutdown();
    await app.close();
    db.close();
  }
}

it("isolates simultaneous approvals and preserves each mission's evidence across a cold boot", async () => {
  const home = mkdtempSync(join(tmpdir(), "mission-isolation-"));
  try {
    const before = await withPlane(home, async ({ request, events, db, orchestrator }) => {
      const missions = await Promise.all(assistants.map(async assistantId => {
        const goal = `Check ${assistantId} [FAKE:APPROVAL]`;
        const id: string = (await request("", { goal }, 201)).taskId;
        await request(`/${id}/start`, { assistantId });
        const approvalId = async () => (await events(id)).find(e => e.type === "approval.requested")?.payload?.requestId;
        await expect.poll(approvalId).toBeTruthy();
        return { id, assistantId, goal, requestId: (await approvalId())! };
      }));
      const [a, b] = [missions[0]!, missions[1]!];
      expect(a.requestId).not.toBe(b.requestId);
      const answer = (id: string, requestId: string, status: number) =>
        request(`/${id}/input`, { kind: "approval", requestId, approved: true }, status);
      const pending = db.prepare(`
        SELECT r.session_state, a.provider_request_id, a.state, a.decision
        FROM runs r JOIN approvals a ON a.session_id = r.id WHERE r.task_id = ?
      `);
      const expectPending = ({ id, requestId }: typeof a) => {
        expect(pending.all(id)).toEqual([{
          session_state: "AWAITING_APPROVAL", provider_request_id: requestId, state: "pending", decision: null,
        }]);
      };
      await answer(b.id, a.requestId, 409);
      missions.forEach(expectPending);
      await answer(a.id, a.requestId, 200);
      expect(await orchestrator.waitForSettled(a.id)).toBe("COMPLETED");
      expectPending(b);
      await answer(b.id, b.requestId, 200);
      expect(await orchestrator.waitForSettled(b.id)).toBe("COMPLETED");

      return Promise.all(missions.map(async mission => {
        const { state, runs } = await request(`/${mission.id}`);
        expect(state).toBe("COMPLETED");
        expect(runs).toHaveLength(1);
        return { ...mission, runId: runs[0].id, history: await events(mission.id) };
      }));
    });

    await withPlane(home, async ({ request, events }) => {
      for (const { id, assistantId, goal, requestId, runId, history } of before) {
        const task = await request(`/${id}`);
        expect(task).toMatchObject({ goal, state: "COMPLETED", runs: [{ id: runId, assistant_id: assistantId }] });
        expect(history.every(e => e.run_id === runId)).toBe(true);
        expect(history.filter(e => e.type === "approval.requested").map(e => e.payload?.requestId)).toEqual([requestId]);
        expect(history.filter(e => e.type === "run.ended")).toHaveLength(1);
        expect(await events(id)).toEqual(history);
      }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
