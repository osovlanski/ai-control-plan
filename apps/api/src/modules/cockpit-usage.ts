/**
 * How much ran as missions, how much ran in a terminal, and what slowed it down, for the Usage page (API 2.74). The missions
 * are the plane's own. The rest is read from Cockpit on loopback, which reads Claude Code's records on this machine. Cockpit's
 * sentences and prompts hold folders and commands, so they are not passed on: a finding is a known kind, a number and at
 * most a repository's or a model's name.
 */
import { sep } from "node:path";
import type { Db } from "../db/index.js";
import { askCockpit, count, record, rows, time } from "./cockpit-health.js";

export const USAGE_DAYS = 14;
/** Cockpit serves at most this many sessions, the ones with the most trouble first. */
const MOST_SESSIONS = 200, MOST_TOOLS = 6;
const HOURS = USAGE_DAYS * 24;

export interface OutsideSession { id: string; folder: string; startedAt: string }
export interface UsageFinding {
  kind: "repeats" | "denied" | "unused-tools" | "unused-servers" | "slow-hooks" | "long-instructions" | "instructions-differ" | "one-model";
  n: number;
  /** The repository of `repeats` or the model of `one-model`. */
  name?: string;
}
export interface CockpitUsage {
  checkedAt: string;
  sessions: OutsideSession[] | null;
  tools: Array<{ name: string; kind: "skill" | "plugin"; uses: number }> | null;
  findings: UsageFinding[] | null;
}

export function readSessions(answer: unknown): OutsideSession[] | null {
  const list = rows(record(answer)?.sessions);
  return list && list.flatMap(s => {
    const startedAt = time(s.start);
    return typeof s.id === "string" && s.id && startedAt ? [{ id: s.id, folder: typeof s.repo === "string" ? s.repo : "", startedAt }] : [];
  });
}

export function readTools(answer: unknown): CockpitUsage["tools"] {
  const list = rows(record(answer)?.skills);
  return list && list.flatMap(s => {
    const uses = count(s.uses);
    return typeof s.name === "string" && s.name && uses ? [{ name: s.name.slice(0, 200), kind: s.kind === "plugin" ? "plugin" as const : "skill" as const, uses }] : [];
  }).sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name)).slice(0, MOST_TOOLS);
}

const KIND: Record<string, UsageFinding["kind"]> = {
  "denied-tools": "denied", "unused-skills": "unused-tools", "unused-mcp-servers": "unused-servers", "slow-hook": "slow-hooks",
  "claude-md-size": "long-instructions", "context-drift": "instructions-differ", "right-size-model": "one-model",
};
export function readFindings(answer: unknown): CockpitUsage["findings"] {
  const facts = record(record(answer)?.facts), actions = rows(record(answer)?.actions);
  return actions && actions.flatMap((a): UsageFinding[] => {
    const id = typeof a.id === "string" ? a.id : "", n = count(a.score);
    // One that a person skipped, or that has a repair on its way, is not open.
    if (a.status !== "open" || !n) return [];
    if (id === "friction" || id.startsWith("friction-")) {
      const worst = record(facts?.topFriction), errors = count(worst?.toolErrors), retries = count(worst?.retries);
      if (errors === null || retries === null || !(errors + retries)) return [];
      const repo = typeof worst?.repo === "string" && /^[\w.-]{1,100}$/.test(worst.repo) ? worst.repo : undefined;
      return [{ kind: "repeats", n: errors + retries, ...(repo ? { name: repo } : {}) }];
    }
    const kind = Object.hasOwn(KIND, id) ? KIND[id] : undefined;
    if (!kind) return [];
    if (kind !== "one-model") return [{ kind, n }];
    const model = record(facts?.topModel)?.model;
    return typeof model === "string" && /^[\w.:-]{1,100}$/.test(model) ? [{ kind, n, name: model }] : [];
  });
}

/** Each of these reads every record of the window, so they are asked one after the other. Null when Cockpit answered nothing at all. */
export async function readCockpitUsage(baseUrl: string, now: Date): Promise<CockpitUsage | null> {
  const sessions = await askCockpit(baseUrl, `/api/retro/sessions?windowHours=${HOURS}&limit=${MOST_SESSIONS}`);
  const skills = await askCockpit(baseUrl, `/api/retro/skills?windowHours=${HOURS}`);
  const summary = await askCockpit(baseUrl, `/api/retro/summary?windowHours=${HOURS}`);
  if ([sessions, skills, summary].every(answer => answer === undefined)) return null;
  return { checkedAt: now.toISOString(), sessions: readSessions(sessions), tools: readTools(skills), findings: readFindings(summary) };
}

export interface UsageDays {
  /** Oldest first, today last. `outside` is null when Cockpit did not give its sessions. */
  days: Array<{ date: string; missions: number; outside: number | null }>;
  missions: number;
  outside: number | null;
  /** More sessions ran than Cockpit gives, so the numbers outside are the least there were. */
  atLeast: boolean;
}

/**
 * A mission counts once on each day a run of it started, and once in the total. A session that the plane started is not
 * outside: it is a run's own session, or it worked inside one of the plane's folders (a review, a judge).
 */
export function usageDays(db: Db, sessions: readonly OutsideSession[] | null, at: { now: Date; timezone: string; ownDirs: readonly string[] }): UsageDays {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: at.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const dayOf = (iso: string) => format.format(new Date(iso));
  const [y, m, d] = format.format(at.now).split("-").map(Number) as [number, number, number];
  const dates = Array.from({ length: USAGE_DAYS }, (_, i) => new Date(Date.UTC(y, m - 1, d - (USAGE_DAYS - 1 - i))).toISOString().slice(0, 10));
  const known = new Set(dates);
  const since = new Date(at.now.getTime() - (USAGE_DAYS + 1) * 86_400_000).toISOString();
  const runs = db.prepare("SELECT task_id, started_at FROM runs WHERE started_at >= ?").all(since) as Array<{ task_id: string; started_at: string }>;
  const missions = new Map<string, Set<string>>();
  for (const run of runs) {
    const date = dayOf(run.started_at);
    if (known.has(date)) missions.set(date, (missions.get(date) ?? new Set()).add(run.task_id));
  }
  const ownRun = db.prepare("SELECT 1 FROM runs WHERE provider_session_ref = ? LIMIT 1");
  const own = at.ownDirs.map(dir => dir.endsWith(sep) ? dir : dir + sep);
  const outside = new Map<string, number>();
  for (const s of sessions ?? []) {
    const date = dayOf(s.startedAt);
    if (!known.has(date) || own.some(dir => `${s.folder}${sep}`.startsWith(dir)) || ownRun.get(s.id)) continue;
    outside.set(date, (outside.get(date) ?? 0) + 1);
  }
  return {
    days: dates.map(date => ({ date, missions: missions.get(date)?.size ?? 0, outside: sessions ? outside.get(date) ?? 0 : null })),
    missions: new Set([...missions.values()].flatMap(ids => [...ids])).size,
    outside: sessions ? [...outside.values()].reduce((sum, n) => sum + n, 0) : null,
    atLeast: (sessions?.length ?? 0) >= MOST_SESSIONS,
  };
}
