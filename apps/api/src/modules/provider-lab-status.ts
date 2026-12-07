import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

export const PROVIDER_LAB_STATUS_ROUTE = "/api/provider-lab/status";
const MAX_STATE_BYTES = 256 * 1024;

export interface ProviderLabDecision {
  model: string;
  status: "eligible" | "concluded" | "recommend";
  attempts: number;
  blockers: string[];
  evidenceCount: number;
  deferredCount: number;
  recommendation: "operator_approval_required" | null;
}

export interface ProviderLabStatus {
  schemaVersion: "1";
  state: "not-configured" | "available";
  updatedAt: string | null;
  decisions: ProviderLabDecision[];
}

interface SavedDecision {
  model: string;
  status: ProviderLabDecision["status"];
  attempts: number;
  blockers: string[];
  evidence: string[];
  deferred: string[];
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function savedDecision(value: unknown): SavedDecision {
  if (!object(value)
    || typeof value.model !== "string" || !/^gemini-[a-z0-9][a-z0-9.-]{0,78}$/.test(value.model)
    || (value.status !== "eligible" && value.status !== "concluded" && value.status !== "recommend")
    || !Number.isSafeInteger(value.attempts) || (value.attempts as number) < 0 || (value.attempts as number) > 100
    || !Array.isArray(value.blockers) || value.blockers.length > 100
    || !value.blockers.every((item) => typeof item === "string" && item.length <= 1000)
    || !Array.isArray(value.evidence) || !value.evidence.every((item) => typeof item === "string" && item.length <= 128)
    || !Array.isArray(value.deferred) || !value.deferred.every((item) => typeof item === "string" && item.length <= 128)) {
    throw new Error("invalid provider lab decision");
  }
  return value as unknown as SavedDecision;
}

/** Reads only the scheduled lab's bounded summary. Provider runs are never started by this route. */
export function readProviderLabStatus(stateDir: string): ProviderLabStatus {
  const path = join(stateDir, "autopilot.json");
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch (error) {
    if (object(error) && error.code === "ENOENT") {
      return { schemaVersion: "1", state: "not-configured", updatedAt: null, decisions: [] };
    }
    throw error;
  }
  if (!stat.isFile() || stat.size > MAX_STATE_BYTES) throw new Error("invalid provider lab state file");

  const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!object(saved) || !Array.isArray(saved.decisions) || saved.decisions.length > 100
    || !Array.isArray(saved.recommendations)) throw new Error("invalid provider lab state");
  const decisions = saved.decisions.map(savedDecision);
  const models = new Set(decisions.map((decision) => decision.model));
  if (models.size !== decisions.length) throw new Error("duplicate provider lab model");

  const recommended = new Set<string>();
  for (const item of saved.recommendations) {
    if (!object(item) || typeof item.model !== "string" || item.operatorApproval !== "required"
      || !models.has(item.model) || recommended.has(item.model)) throw new Error("invalid provider lab recommendation");
    recommended.add(item.model);
  }
  if (decisions.some((decision) => (decision.status === "recommend") !== recommended.has(decision.model))) {
    throw new Error("provider lab recommendation does not match its decision");
  }

  return {
    schemaVersion: "1",
    state: "available",
    updatedAt: stat.mtime.toISOString(),
    decisions: decisions.map((decision) => ({
      model: decision.model,
      status: decision.status,
      attempts: decision.attempts,
      blockers: decision.blockers,
      evidenceCount: decision.evidence.length,
      deferredCount: decision.deferred.length,
      recommendation: recommended.has(decision.model) ? "operator_approval_required" : null,
    })),
  };
}

export function defaultProviderLabStateDir(): string {
  return process.env.AOS_PROVIDER_LAB_STATE_DIR ?? join(homedir(), ".local", "state", "aos", "provider-lab");
}

export function registerProviderLabStatusRoute(
  app: FastifyInstance,
  guard: { config: { auth: { require: string } } },
  stateDir: string,
): void {
  app.get(PROVIDER_LAB_STATUS_ROUTE, guard, (req, reply) => {
    try {
      return readProviderLabStatus(stateDir);
    } catch {
      req.log.error({ event: "provider_lab_status", outcome: "unavailable" }, "Provider Lab state could not be read");
      return reply.status(500).send({ error: "Provider Lab status is invalid or unavailable" });
    }
  });
}
