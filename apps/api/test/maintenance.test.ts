import Fastify from "fastify";
import { expect, test, vi } from "vitest";
import { installMaintenanceGate, maintenanceEnabled, startPlaneWork } from "../src/maintenance.js";

test("maintenance refuses boot recovery, sync and timers, including dispatch", async () => {
  const normal = vi.fn(async () => 3);
  const snapshot = vi.fn(async () => {});
  await startPlaneWork(true, normal, snapshot);
  expect(normal).not.toHaveBeenCalled();
  expect(snapshot).toHaveBeenCalledOnce();
  expect(await startPlaneWork(false, normal, snapshot)).toBe(3);
  expect(normal).toHaveBeenCalledOnce();
  expect(maintenanceEnabled(undefined)).toBe(false);
  expect(maintenanceEnabled("1")).toBe(true);
  expect(() => maintenanceEnabled("yes")).toThrow();
});

test("only explicit evidence routes survive, with authentication intact", async () => {
  const app = Fastify();
  installMaintenanceGate(app);
  app.addHook("preHandler", async (req, reply) => {
    if (!req.headers.authorization) return reply.code(401).send();
  });
  for (const path of ["/api/health", "/api/registry/assets", "/api/tasks/:id/start", "/api/assistants/:id/test"]) {
    app.get(path, () => "ok");
    app.post(path, () => "unsafe");
  }
  try {
    expect((await app.inject("/api/health")).statusCode).toBe(401);
    for (const url of ["/api/health", "/api/registry/assets", "/api/tasks/x/start", "/api/assistants/x/test"]) {
      const headers = { authorization: "FAKE-token-not-real" };
      expect((await app.inject({ url, headers })).statusCode).toBe(url.endsWith("start") || url.endsWith("test") ? 503 : 200);
      expect((await app.inject({ method: "POST", url, headers })).statusCode).toBe(503);
    }
  } finally { await app.close(); }
});
