import type { FastifyInstance } from "fastify";

export function maintenanceEnabled(value: string | undefined): boolean {
  if (value === "1") return true;
  if (value === undefined || value === "0") return false;
  throw new Error("AOS_MAINTENANCE must be 0 or 1");
}

// No route may start a provider, even indirectly via a hook, sync or resume.
// Only serve these authenticated reads. Capability data is the cached manifest.
// `/api/admission` exists only in the guarded server, where it says why the plane is held.
export function installMaintenanceGate(app: FastifyInstance): void {
  const reads = new Set(["/api/health", "/api/meta", "/api/registry/assets", "/api/registry/changes", "/api/admission"]);
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET" || !reads.has(req.routeOptions.url ?? "")) {
      return reply.code(503).send({ error: "maintenance" });
    }
    reply.header("X-AOS-Maintenance", "1");
  });
}

export async function startPlaneWork<T>(
  maintenance: boolean, normal: () => Promise<T>, snapshot: () => Promise<void>,
): Promise<T | undefined> {
  if (!maintenance) return normal();
  await snapshot();
  return undefined;
}
