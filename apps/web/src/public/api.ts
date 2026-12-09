import {
  publicMissionRead, validPublicMissionBody, type PublicMissionDetail, type PublicMissionRouting,
  type PublicMissionSummary, type PublicMissionVerification,
} from "@agent-plane/core/public-mission-reads";
import { apiUrl } from "../api-origin.js";

export interface PublicSession {
  grants: string[];
  csrfToken: string | null;
  idleExpiresAt: string;
  expiresAt: string;
}

interface PublicWorkspace { workspace: string; repoAllowlist: string[] }

export class PublicRequestError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null) {
    super(`Gateway request returned HTTP ${status}`);
  }
}

export function publicError(error: unknown): string {
  if (error instanceof PublicRequestError) {
    if (error.status === 403) return "Your session does not have access to this view.";
    if (error.status === 404) return "This mission or its evidence is unavailable.";
    if (error.status === 429) return error.retryAfter && /^\d+$/.test(error.retryAfter)
      ? `Too many requests. Try again in ${error.retryAfter} seconds.`
      : "Too many requests. Wait a moment before retrying.";
  }
  return "The Gateway or Plane is unavailable. Try again shortly.";
}

async function request(path: string, signal?: AbortSignal, session?: PublicSession): Promise<Response> {
  const response = await fetch(apiUrl(path), {
    credentials: "include", cache: "no-store", redirect: "error", signal,
    ...(session ? { method: "POST", headers: { "x-csrf-token": session.csrfToken ?? "" } } : {}),
  });
  if (!response.ok) throw new PublicRequestError(response.status, response.headers.get("retry-after"));
  return response;
}

const isDate = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");

async function missionRead<T>(path: string, signal: AbortSignal): Promise<T> {
  const operation = publicMissionRead(path);
  if (!operation) throw new Error("Invalid public mission path");
  const body: unknown = await (await request(path, signal)).json();
  if (!validPublicMissionBody(operation, body)) throw new Error("Invalid public mission response");
  return body as T;
}

export const publicApi = {
  async session(signal: AbortSignal): Promise<PublicSession> {
    const body = await (await request("/api/auth/session", signal)).json();
    if (body?.mode !== "remote" || !isStringList(body.grants) || !isDate(body.expiresAt) || !isDate(body.idleExpiresAt)
      || !(body.csrfToken === null || typeof body.csrfToken === "string")) throw new Error("Invalid public session");
    return { grants: body.grants, csrfToken: body.csrfToken, expiresAt: body.expiresAt, idleExpiresAt: body.idleExpiresAt };
  },
  async logout(session: PublicSession) {
    await request("/api/auth/logout", undefined, session);
  },
  async activity(session: PublicSession, signal: AbortSignal): Promise<string> {
    const body = await (await request("/api/auth/activity", signal, session)).json();
    if (!isDate(body?.idleExpiresAt)) throw new Error("Invalid public idle deadline");
    return body.idleExpiresAt;
  },
  async workspace(_key: string, signal: AbortSignal): Promise<PublicWorkspace> {
    const body = await (await request("/api/workspace", signal)).json();
    if (typeof body?.workspace !== "string" || !isStringList(body.repoAllowlist)) throw new Error("Invalid public workspace");
    return { workspace: body.workspace, repoAllowlist: body.repoAllowlist };
  },
  list: (_key: string, signal: AbortSignal) => missionRead<PublicMissionSummary[]>("/api/tasks", signal),
  task: (id: string, signal: AbortSignal) => missionRead<PublicMissionDetail>(`/api/tasks/${id}`, signal),
  routing: (id: string, signal: AbortSignal) => missionRead<PublicMissionRouting>(`/api/tasks/${id}/routing`, signal),
  verification: (id: string, signal: AbortSignal) => missionRead<PublicMissionVerification>(`/api/sessions/${id}/verification`, signal),
};
