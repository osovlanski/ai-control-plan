import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WORKSPACE_CONTROL_CAPABILITY } from "../auth/operate-secret.js";
import type { Db } from "../db/index.js";
import { AdmissionRefused, recordAdmission } from "../db/workspace-admission.js";
import { StillOutstanding, admissionStatus, closeAdmission, settleAdmission, type AdmissionRequest } from "./admission-drain.js";
import type { AutopilotService } from "./autopilot.js";
import type { TaskAdmission } from "./task-admission.js";

type Body = { operation?: unknown; reason?: unknown; expected?: unknown; drainMinutes?: unknown } | null;

/**
 * Agentic OS D-1 and D-2, guarded composition only. Reading is `tasks.read`. Closing, settling and reopening need the
 * workspace's own operator secret on the loopback listener: no stored credential, browser session, remote session or
 * Autopilot operator holds it. Each request names the exact state its operator saw. Nothing here has a timer.
 */
export function registerAdmissionRoutes(app: FastifyInstance, d: { db: Db; workspace: string; admission: TaskAdmission; autopilot: AutopilotService; now: () => Date }): void {
  const status = () => admissionStatus(d.db, d.workspace, d.admission, d.now());
  app.get("/api/admission", { config: { auth: { require: "tasks.read" } } }, status);

  const control = { config: { auth: { require: WORKSPACE_CONTROL_CAPABILITY }, listener: "local" } } as const;
  const act = (run: (request: AdmissionRequest, body: Record<string, unknown>) => { generation: number; replay: boolean }) =>
    (req: FastifyRequest<{ Body: Body }>, reply: FastifyReply) => {
      const body = req.body ?? {};
      if (status().phase === "unknown") return reply.status(409).send({ error: "the admission state is missing or damaged", reason: "admission_unknown", status: status() });
      try {
        // Untyped on purpose: the store checks every field and compares `expected` with the recorded state as a whole.
        const request = { workspace: d.workspace, operation: body.operation, reason: body.reason, actor: req.cred!.kid, expected: body.expected ?? null } as AdmissionRequest;
        const done = run(request, body);
        app.log.info({ event: "workspace_admission", action: req.routeOptions.url, operator: req.cred!.kid, generation: done.generation, replay: done.replay }, "workspace admission moved");
        return { ...done, status: status() };
      } catch (err) {
        if (err instanceof StillOutstanding) return reply.status(409).send({ error: "work is still running", reason: "outstanding", status: status() });
        if (err instanceof AdmissionRefused) return reply.status(409).send({ error: err.message, reason: "admission_refused", status: status() });
        throw err;
      }
    };
  app.post<{ Body: Body }>("/api/admission/close", control, act((request, body) => closeAdmission(d.db, d.autopilot, request, body.drainMinutes as number)));
  app.post<{ Body: Body }>("/api/admission/settle", control, act(request => settleAdmission(d.db, d.admission, request)));
  app.post<{ Body: Body }>("/api/admission/reopen", control, act(request => recordAdmission(d.db, { ...request, action: "reopen" })));
}
