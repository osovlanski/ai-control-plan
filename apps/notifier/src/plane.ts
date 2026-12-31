/**
 * The notifier's only view of the plane: two read routes under `tasks.read`, over loopback, with a
 * credential that holds read capabilities and nothing else. It never opens the plane database.
 */
import { readFileSync } from "node:fs";
import { assertPrivateFile } from "./config.js";

export interface CredentialSecret { kid: string; secret: string; capabilities: string[]; notAfter: string | null }

export class PlaneReadError extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = "PlaneReadError"; }
}

/** A credential is read-only when every capability it holds is a `*.read` grant. */
export const isReadOnly = (capabilities: readonly string[]): boolean =>
  capabilities.length > 0 && capabilities.every((c) => /^[a-z][a-z-]*\.read$/.test(c));

/**
 * The newest active secret in the plane credential file that holds `tasks.read`. Refuses a secret
 * that also holds a write, stream or operator grant: the notifier must not be able to act.
 */
export function readNotifierSecret(path: string, now = new Date()): CredentialSecret {
  assertPrivateFile(path, "plane credential file");
  let file: { version?: unknown; secrets?: unknown };
  try { file = JSON.parse(readFileSync(path, "utf8")); } catch { throw new PlaneReadError(`plane credential file ${path} is not JSON`); }
  if (file.version !== 1 || !Array.isArray(file.secrets)) throw new PlaneReadError(`plane credential file ${path} is not a version 1 credential file`);
  const active = (file.secrets as CredentialSecret[]).filter((s) =>
    s && typeof s.secret === "string" && Array.isArray(s.capabilities)
    && (s.notAfter === null || s.notAfter === undefined || Date.parse(s.notAfter) > now.getTime())
    && s.capabilities.includes("tasks.read"));
  const chosen = active.at(-1);
  if (!chosen) throw new PlaneReadError(`no active secret in ${path} holds tasks.read; mint one with: pnpm --filter @agent-plane/api rotate --name notifier --capabilities tasks.read`);
  if (!isReadOnly(chosen.capabilities)) {
    throw new PlaneReadError(`the secret ${chosen.kid} in ${path} holds more than read grants (${chosen.capabilities.filter((c) => !c.endsWith(".read")).join(", ")}); give the notifier its own read-only credential`);
  }
  return chosen;
}

/** The slice of a `GET /api/tasks` row the notifier reads. `goal` is never read or forwarded. */
export interface TaskRow { id: string; stage?: { value: string; rule: string }; place?: { laterUntil?: string }; /** Its pull request waits for the owner (API 2.86). */ follow?: { reason: string } }

export interface ReportView {
  window: { id: string; closesAt: string; closed: boolean } | null;
  outcomes: Record<string, number>;
  attempts: unknown[];
  unresolvedEffects: unknown[];
  autopilot: { status: string; stopReason: string | null };
}

export interface PlaneReader {
  tasks(signal?: AbortSignal): Promise<TaskRow[]>;
  report(signal?: AbortSignal): Promise<ReportView>;
}

export function planeReader(origin: string, secret: () => string, fetchImpl: typeof fetch = fetch): PlaneReader {
  async function get(path: string, signal?: AbortSignal): Promise<unknown> {
    // Outside the try: a credential problem (rotated to write grants, removed) must keep its own reason.
    const bearer = secret();
    let res: Response;
    try {
      res = await fetchImpl(`${origin}${path}`, { method: "GET", signal, redirect: "error", headers: { authorization: `Bearer ${bearer}`, accept: "application/json" } });
    } catch (e) {
      throw new PlaneReadError(`GET ${path}: no answer from the plane (${e instanceof Error ? e.name : "error"})`);
    }
    const text = await res.text();
    if (!res.ok) throw new PlaneReadError(`GET ${path}: HTTP ${res.status}`, res.status);
    try { return JSON.parse(text); } catch { throw new PlaneReadError(`GET ${path}: HTTP ${res.status} with a body that is not JSON`, res.status); }
  }
  return {
    async tasks(signal) {
      const body = await get("/api/tasks", signal);
      if (!Array.isArray(body)) throw new PlaneReadError("GET /api/tasks did not return a list");
      return body.filter((t): t is TaskRow => typeof t?.id === "string").map((t) => ({
        id: t.id,
        ...(t.stage && typeof t.stage.value === "string" && typeof t.stage.rule === "string" ? { stage: { value: t.stage.value, rule: t.stage.rule } } : {}),
        ...(typeof t.place?.laterUntil === "string" ? { place: { laterUntil: t.place.laterUntil } } : {}),
        ...(typeof t.follow?.reason === "string" ? { follow: { reason: t.follow.reason } } : {}),
      }));
    },
    async report(signal) {
      const body = await get("/api/autopilot/report", signal) as Partial<ReportView> | null;
      if (!body || typeof body !== "object") throw new PlaneReadError("GET /api/autopilot/report did not return an object");
      const w = body.window;
      return {
        window: w && typeof w.id === "string" ? { id: w.id, closesAt: String(w.closesAt), closed: w.closed === true } : null,
        outcomes: body.outcomes && typeof body.outcomes === "object" ? body.outcomes : {},
        attempts: Array.isArray(body.attempts) ? body.attempts : [],
        unresolvedEffects: Array.isArray(body.unresolvedEffects) ? body.unresolvedEffects : [],
        autopilot: { status: String(body.autopilot?.status ?? "unknown"), stopReason: body.autopilot?.stopReason ?? null },
      };
    },
  };
}
