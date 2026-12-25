/**
 * API 2.59: a write whose answer was lost is asked for again with the same `Idempotency-Key`, and the plane
 * repeats its answer instead of its work. Seen on 2026-12-25: a mission started, the browser read "Failed to
 * fetch", and the second press was refused with "only CREATED tasks can start".
 */
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootRig, reaches, type Rig } from "./helpers/composer-cockpit.js";

let rig: Rig | undefined;
afterEach(async () => { await rig?.close(); rig = undefined; });

const KEY = "FAKE-request-key-not-real-1";
const boot = async () => {
  rig = await bootRig({ enabled: false });
  return { ...rig, taskId: rig.built.tasks.create({ goal: "Fix the typo", repoPath: rig.repo }).taskId };
};
const post = (url: string, payload: object, key?: string, headers: Record<string, string> = rig!.auth()) =>
  rig!.built.app.inject({ method: "POST", url, payload, headers: { ...headers, ...(key ? { "idempotency-key": key } : {}) } });
const runs = () => (rig!.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;

describe("a repeated write", () => {
  it("gets the start's answer after the connection that asked for it was cut", async () => {
    const { built, taskId } = await boot();
    await built.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = built.app.server.address() as AddressInfo;
    // The client leaves as soon as the plane has the request.
    await new Promise<void>((resolve) => {
      const body = "{}";
      const req = request({ port, host: "127.0.0.1", method: "POST", path: `/api/tasks/${taskId}/start`,
        headers: { ...rig!.auth(), "content-type": "application/json", "content-length": body.length, "idempotency-key": KEY } });
      req.on("error", () => resolve());
      built.app.server.once("request", () => setImmediate(() => req.destroy()));
      req.end(body);
    });
    await vi.waitFor(() => expect(built.tasks.get(taskId)?.state).not.toBe("CREATED"));

    const again = await post(`/api/tasks/${taskId}/start`, {}, KEY);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.json()).toMatchObject({ runId: expect.any(String) });
    // Without the key it is a second command, and refused as before.
    expect((await post(`/api/tasks/${taskId}/start`, {})).statusCode).toBe(409);
    await reaches(built, taskId, ["COMPLETED", "FAILED"]);
    expect(runs()).toBe(1);
  });

  it("waits for the first request when both are open, and starts one run", async () => {
    const { built, taskId } = await boot();
    const [a, b] = await Promise.all([post(`/api/tasks/${taskId}/start`, {}, KEY), post(`/api/tasks/${taskId}/start`, {}, KEY)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(b.json()).toEqual(a.json());
    await reaches(built, taskId, ["COMPLETED", "FAILED"]);
    expect(runs()).toBe(1);
  });

  it("refuses one key for two different bodies, and a malformed key", async () => {
    await boot();
    expect((await post("/api/tasks", { goal: "One" }, KEY)).statusCode).toBe(201);
    expect((await post("/api/tasks", { goal: "Two" }, KEY)).json()).toMatchObject({ reason: "idempotency_conflict" });
    expect((await post("/api/tasks", { goal: "Two" }, "short")).statusCode).toBe(400);
    expect(rig!.built.tasks.list().filter((t) => t.goal === "Two")).toHaveLength(0);
  });

  it("never answers a caller who is not allowed the command", async () => {
    await boot();
    expect((await post("/api/tasks", { goal: "One" }, KEY)).statusCode).toBe(201);
    expect((await post("/api/tasks", { goal: "One" }, KEY, {})).statusCode).toBe(401);
    expect((await post("/api/tasks", { goal: "One" }, KEY, rig!.usageAuth())).statusCode).toBe(403);
  });
});
