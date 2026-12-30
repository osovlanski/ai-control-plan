/**
 * What Cockpit says about its own parts, for the Health page (API 2.72). Read only, from Cockpit on loopback.
 * Cockpit's answers hold account names, folders and log text, so nothing of theirs is passed on: every field here is
 * a known word, a number, a time or a yes or no. A part that Cockpit did not answer for, or answered in a way this
 * version does not know, is null and never "fine".
 */
import { readBounded } from "./registry-federation.js";

export interface CockpitJob {
  name: "ai-trends-scan" | "proposals-archive" | "context-check" | "ai-sync" | "self-update";
  installed: boolean;
  /** The last run ended with an error code. Null when the system keeps none. */
  failed: boolean | null;
  lastRunAt: string | null;
}
export interface CockpitHealth {
  checkedAt: string;
  jobs: CockpitJob[] | null;
  /** The search for new tools: whether the newest log names an error, the searches in a row that found nothing, and what waits for a decision. */
  search: { logErrors: boolean; emptyInARow: number; waiting: number } | null;
  sources: Array<{ id: "github" | "youtube" | "reddit"; state: "ok" | "limited" | "off" }> | null;
  /** Open findings of the memory check by kind. Null counts mean the check is off. */
  memory: { findings: Record<MemoryFinding, number> | null } | null;
  usage: { on: boolean; waiting: number; lastSentAt: string | null; stopped: boolean } | null;
}
export const FINDINGS = ["orphan", "ghost", "stale", "unindexed", "duplicate", "oversized"] as const;
export type MemoryFinding = typeof FINDINGS[number];
const JOBS: ReadonlyArray<CockpitJob["name"]> = ["ai-trends-scan", "proposals-archive", "context-check", "ai-sync", "self-update"];
const SOURCES = ["github", "youtube", "reddit"] as const;
const SOURCE_STATE = { ok: "ok", warn: "limited", disabled: "off" } as const;

export type Loose = Record<string, unknown>;
export const record = (v: unknown): Loose | null => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Loose : null;
export const rows = (v: unknown): Loose[] | null => Array.isArray(v) ? v.map(record).filter(row => row !== null) : null;
export const count = (v: unknown): number | null => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
export const time = (v: unknown): string | null => typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;

export function readJobs(status: unknown): CockpitHealth["jobs"] {
  const jobs = rows(record(status)?.schedulerJobs);
  return jobs && JOBS.flatMap(name => {
    const job = jobs.find(j => j.name === name);
    if (!job) return [];
    return [{ name, installed: job.installed === true, failed: typeof job.lastExitCode === "number" ? job.lastExitCode !== 0 : null, lastRunAt: time(job.lastRunAt) }];
  });
}

export function readSearch(status: unknown): CockpitHealth["search"] {
  const proposals = record(record(status)?.proposals), tooling = rows(record(status)?.toolingHealth);
  const emptyInARow = count(proposals?.emptyDigestStreak), waiting = count(proposals?.pendingCount);
  if (!tooling || emptyInARow === null || waiting === null) return null;
  return { logErrors: tooling.some(t => t.name === "trends-scan log" && t.status === "err"), emptyInARow, waiting };
}

export function readSources(status: unknown): CockpitHealth["sources"] {
  const parts = rows(record(status)?.integrationHealth);
  return parts && SOURCES.flatMap(id => {
    const state = SOURCE_STATE[parts.find(p => p.id === id)?.status as keyof typeof SOURCE_STATE];
    return state ? [{ id, state }] : [];
  });
}

export function readMemory(garden: unknown): CockpitHealth["memory"] {
  const report = record(garden), found = rows(report?.findings);
  if (!found || typeof report?.enabled !== "boolean") return null;
  if (!report.enabled) return { findings: null };
  // One that a person skipped, or that has a repair on its way, is not open.
  const open = found.filter(f => f.status === "open");
  return { findings: Object.fromEntries(FINDINGS.map(kind => [kind, open.filter(f => f.kind === kind).length])) as Record<MemoryFinding, number> };
}

export function readUsage(answer: unknown): CockpitHealth["usage"] {
  const usage = record(answer), drain = record(usage?.lastDrain), waiting = count(usage?.pending);
  if (typeof usage?.enabled !== "boolean" || waiting === null) return null;
  return { on: usage.enabled, waiting, lastSentAt: time(drain?.at), stopped: typeof drain?.stopped === "string" };
}

/** One read of Cockpit on loopback. Undefined for no answer, an error and an answer that is not JSON. */
export async function askCockpit(baseUrl: string, path: string): Promise<unknown> {
  try {
    const response = await fetch(new URL(path, baseUrl), { redirect: "error", signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } });
    if (!response.ok) { await response.body?.cancel(); return undefined; }
    return JSON.parse(await readBounded(response, 4 * 1024 * 1024)) as unknown;
  } catch { return undefined; }
}

/** One answer of Cockpit for everyone, for a minute. Null, for no answer at all, is never kept, so the next page asks again. */
export class KeptRead<T> {
  private last: { at: number; read: Promise<T | null> } | undefined;
  constructor(private readonly ask: () => Promise<T | null>, private readonly now: () => Date = () => new Date(), private readonly keepMs = 60_000) {}

  read(): Promise<T | null> {
    const at = this.now().getTime();
    if (this.last && at - this.last.at < this.keepMs && at >= this.last.at) return this.last.read;
    const entry = { at, read: this.ask() };
    this.last = entry;
    const drop = () => { if (this.last === entry) this.last = undefined; };
    entry.read.then(answer => { if (!answer) drop(); }, drop);
    return entry.read;
  }
}

/** Cockpit's status can take 15 seconds the first time and holds up its other answers, so it is asked last. Null when Cockpit answered nothing at all. */
export async function readCockpitHealth(baseUrl: string, now: Date): Promise<CockpitHealth | null> {
  const [garden, usage] = await Promise.all([askCockpit(baseUrl, "/api/memory/garden"), askCockpit(baseUrl, "/api/control-plane/usage-import")]);
  const status = await askCockpit(baseUrl, "/api/status");
  if ([garden, usage, status].every(answer => answer === undefined)) return null;
  return {
    checkedAt: now.toISOString(), jobs: readJobs(status), search: readSearch(status), sources: readSources(status),
    memory: readMemory(garden), usage: readUsage(usage),
  };
}
