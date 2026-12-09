import { TASK_STATES, type TaskState } from "./state-machine.js";

const taskIdPattern = "AG-[0-9a-z]{1,32}";
const sessionIdPattern = /^es_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const taskId = new RegExp(`^${taskIdPattern}$`);
const taskPath = new RegExp(`^/api/tasks/(${taskIdPattern})(/routing)?$`);
const sessionPath = /^\/api\/sessions\/([^/]+)\/verification$/;
const alias = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const OPERATIONS = {
  list: { template: "/api/tasks", grant: "tasks.read" },
  task: { template: "/api/tasks/:id", grant: "tasks.read" },
  routing: { template: "/api/tasks/:id/routing", grant: "routing.read" },
  verification: { template: "/api/sessions/:id/verification", grant: "verification.read" },
} as const;
export const PUBLIC_MISSION_GRANTS = [...new Set<string>(Object.values(OPERATIONS).map(({ grant }) => grant))];
export const PUBLIC_MISSION_LIST_LIMIT = 100;

type Operation = keyof typeof OPERATIONS;
export type PublicMissionRead = { operation: Operation; id?: string } & (typeof OPERATIONS)[Operation];

export function publicMissionRead(path: string): PublicMissionRead | undefined {
  if (path === OPERATIONS.list.template) return { operation: "list", ...OPERATIONS.list };
  const task = taskPath.exec(path);
  if (task?.[0] === path) {
    const operation = task[2] ? "routing" : "task";
    return { operation, id: task[1], ...OPERATIONS[operation] };
  }
  const target = sessionPath.exec(path);
  const session = target?.[1];
  if (target?.[0] === path && session && sessionIdPattern.test(session)) {
    return { operation: "verification", id: session, ...OPERATIONS.verification };
  }
}

export const PUBLIC_ROUTING_RULES = [
  "auto", "user-override", "no-eligible-candidate", "prefer-same", "preserve-quota",
  "fastest", "best-quality", "lowest-tokens", "lowest-cost", "other",
] as const;
export const PUBLIC_VERIFICATION_STATES = ["ready", "claimed", "completed", "interrupted"] as const;

export interface PublicMissionSummary {
  id: string;
  repository: string;
  state: TaskState;
  createdAt: string;
  updatedAt: string;
}
export interface PublicMissionDetail extends PublicMissionSummary {
  verificationSessionId: string | null;
}
export interface PublicMissionRouting {
  taskId: string;
  decision: { at: string; selected: boolean; rule: typeof PUBLIC_ROUTING_RULES[number] } | null;
}
export interface PublicMissionVerification {
  sessionId: string;
  taskId: string;
  result: { state: typeof PUBLIC_VERIFICATION_STATES[number]; passed: boolean | null } | null;
}

const SUMMARY_FIELDS = ["id", "repository", "state", "createdAt", "updatedAt"];
const objectWith = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key));
const matches = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.exec(value)?.[0] === value;
const validTimestamp = (value: unknown): boolean => {
  if (typeof value !== "string" || !matches(value, timestamp)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
};
const oneOf = (value: unknown, values: readonly string[]) => typeof value === "string" && values.includes(value);

function missionFields(body: Record<string, unknown>): boolean {
  return matches(body.id, taskId) && matches(body.repository, alias) && oneOf(body.state, TASK_STATES)
    && validTimestamp(body.createdAt) && validTimestamp(body.updatedAt);
}

export function validPublicMissionBody(read: PublicMissionRead, body: unknown): boolean {
  switch (read.operation) {
    case "list":
      return Array.isArray(body) && body.length <= PUBLIC_MISSION_LIST_LIMIT
        && body.every((row: unknown) => objectWith(row, SUMMARY_FIELDS) && missionFields(row))
        && new Set(body.map((row: PublicMissionSummary) => row.id)).size === body.length;
    case "task":
      return objectWith(body, [...SUMMARY_FIELDS, "verificationSessionId"]) && body.id === read.id && missionFields(body)
        && (body.verificationSessionId === null || matches(body.verificationSessionId, sessionIdPattern));
    case "routing":
      if (!objectWith(body, ["taskId", "decision"]) || body.taskId !== read.id) return false;
      return body.decision === null || (objectWith(body.decision, ["at", "selected", "rule"])
        && validTimestamp(body.decision.at) && typeof body.decision.selected === "boolean"
        && oneOf(body.decision.rule, PUBLIC_ROUTING_RULES));
    case "verification":
      if (!objectWith(body, ["sessionId", "taskId", "result"]) || body.sessionId !== read.id || !matches(body.taskId, taskId)) return false;
      return body.result === null || (objectWith(body.result, ["state", "passed"])
        && oneOf(body.result.state, PUBLIC_VERIFICATION_STATES)
        && (body.result.passed === null || (body.result.state === "completed" && typeof body.result.passed === "boolean")));
  }
}

export function publicMissionError(status: number): { error: string } {
  switch (status) {
    case 400: return { error: "bad request" };
    case 401: return { error: "unauthenticated" };
    case 403: return { error: "forbidden" };
    case 404: return { error: "not found" };
    case 429: return { error: "rate limited" };
    default: return { error: "mission read unavailable" };
  }
}

export function validPublicMissionError(status: number, body: unknown): boolean {
  return [400, 401, 403, 404, 429, 500].includes(status)
    && objectWith(body, ["error"]) && body.error === publicMissionError(status).error;
}

/** Fixed minute windows. Global admission bounds the number of per-key buckets even under churn. */
export class PublicMissionAdmission {
  private window = -1;
  private total = 0;
  private readonly addresses = new Map<string, number>();
  private readonly sessions = new Map<string, number>();

  admit(now: number, address: string, candidate?: string): number | undefined {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.window) {
      this.window = minute;
      this.total = 0;
      this.addresses.clear();
      this.sessions.clear();
    }
    const retry = Math.ceil(((minute + 1) * 60_000 - now) / 1000);
    if (this.total >= 480) return retry;
    this.total++;
    const fromAddress = this.addresses.get(address) ?? 0;
    if (fromAddress >= 180) return retry;
    this.addresses.set(address, fromAddress + 1);
    if (candidate !== undefined) {
      const fromSession = this.sessions.get(candidate) ?? 0;
      if (fromSession >= 120) return retry;
      this.sessions.set(candidate, fromSession + 1);
    }
  }
}
