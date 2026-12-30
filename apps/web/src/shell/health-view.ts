/**
 * What the Health page says about each part that hangs on Cockpit. A part it has no answer for is "unknown", never fine,
 * and a key that is only in place is not called working: nobody tried it.
 */
import { ApiError, type CockpitHealth, type ToolRegistry } from "../api.js";
import { agoText } from "./agent-room.js";
import { registryError } from "./AppsTabs.js";
import { failureText } from "./tool-shelf.js";

export type PartState = "ok" | "look" | "stopped" | "off" | "unknown";
export interface Row { state: PartState; name: string; words: string }
export interface Part { id: "tools" | "memory" | "usage" | "search" | "sources" | "jobs"; name: string; state: PartState; text: string; rows: Row[]; link?: { href: string; label: string } }
/** The answer, null when Cockpit gave none, undefined while it is asked. */
export type Asked = CockpitHealth | null | undefined;

const PART: Record<Part["id"], string> = { tools: "Tool list", memory: "Memory", usage: "Usage", search: "Tool search", sources: "Sources", jobs: "Daily jobs" };
export const STATE_WORD: Record<PartState, string> = { ok: "Working", look: "Needs a look", stopped: "Stopped", off: "Off", unknown: "Not known" };
const JOB: Record<string, string> = { "proposals-archive": "Old finds put away", "context-check": "Instruction files checked", "ai-sync": "Tools copied to each agent", "self-update": "Cockpit updated from what you merged" };
const SOURCE = { github: "GitHub", youtube: "YouTube", reddit: "Reddit" } as const;
const FINDING: Record<string, string> = { stale: "Not touched for months", orphan: "No other note links to it", ghost: "Linked, but nobody wrote it", duplicate: "Two notes that say the same", unindexed: "Missing from the index", oversized: "Too long" };
export const things = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function toolList(view: ToolRegistry, now: number): Omit<Part, "id" | "name"> {
  const link = { href: "#/tools", label: "Open Tools" };
  if (!view.enabled) return { state: "off", text: "The link to Cockpit is off. It is turned on in the settings file on your server.", rows: [] };
  const read = view.observedAt ? `${things(view.assets.length, "tool")}, read ${agoText(view.observedAt, now)}.` : "The list was not read yet.";
  if (view.lastFailure) return { state: "stopped", text: `${failureText(view.lastFailure)} ${view.observedAt ? `The last list has ${read}` : read}`, rows: [], link };
  return { state: view.stale || !view.observedAt ? "look" : "ok", text: view.stale && view.observedAt ? `The list is old: ${read}` : read, rows: [], link };
}

function memory(m: NonNullable<CockpitHealth["memory"]>): Omit<Part, "id" | "name"> {
  if (!m.findings) return { state: "off", text: "Cockpit’s check of the notes is off.", rows: [] };
  const rows = Object.entries(m.findings).filter(([, n]) => n > 0).map(([kind, n]): Row => ({ state: "look", name: FINDING[kind] ?? kind, words: String(n) }));
  const total = Object.values(m.findings).reduce((sum, n) => sum + n, 0);
  // Notes to tidy are ordinary upkeep, so they do not turn the part yellow.
  return { state: "ok", text: total ? `The notes are read. ${things(total, "thing")} to tidy.` : "The notes are read, and nothing needs tidying.", rows };
}

function usage(u: NonNullable<CockpitHealth["usage"]>, now: number): Omit<Part, "id" | "name"> {
  if (!u.on) return { state: "off", text: "Work done outside Agentic OS is not counted. Sending it is off in Cockpit.", rows: [] };
  const sent = u.lastSentAt ? `Last sent ${agoText(u.lastSentAt, now)}.` : "Nothing was sent yet.";
  const wait = u.waiting ? ` ${things(u.waiting, "record waits", "records wait")}.` : "";
  return u.stopped ? { state: "stopped", text: `The last send stopped before the end.${wait}`, rows: [] } : { state: "ok", text: `${sent}${wait}`, rows: [] };
}

type Job = NonNullable<CockpitHealth["jobs"]>[number];
function jobRow(job: Job, name: string, now: number): Row {
  if (!job.installed) return { state: "off", name, words: "Not set to run on this server" };
  const when = job.lastRunAt ? agoText(job.lastRunAt, now) : null;
  if (job.failed && when) return { state: "stopped", name, words: `Failed, ${when}` };
  return { state: when ? "ok" : "look", name, words: when ? `Ran ${when}` : "Has not run yet" };
}

function search(job: Job, more: CockpitHealth["search"], now: number): Omit<Part, "id" | "name"> {
  const row = jobRow(job, PART.search, now);
  const waiting = more?.waiting ? ` ${things(more.waiting, "find waits", "finds wait")} for you in Cockpit.` : "";
  if (row.state !== "ok") return { state: row.state, text: `${row.words}.${waiting}`, rows: [] };
  const ran = `${row.words}.`;
  if (more?.logErrors) return { state: "look", text: `${ran} Its log names an error.${waiting}`, rows: [] };
  if (more && more.emptyInARow > 2) return { state: "look", text: `${ran} The last ${more.emptyInARow} searches found nothing.${waiting}`, rows: [] };
  return { state: "ok", text: `${ran}${waiting}`, rows: [] };
}

function sources(list: NonNullable<CockpitHealth["sources"]>): Omit<Part, "id" | "name"> {
  const rows = list.map(({ id, state }): Row => ({
    name: SOURCE[id], state: state === "ok" ? "ok" : state === "limited" ? "look" : "off",
    words: state === "ok" ? "Its key is in place" : state === "off" ? "Off, it has no key" : id === "reddit" ? "No key, so it may refuse" : "No key, so few searches an hour",
  }));
  const keyed = rows.filter(r => r.state === "ok").length;
  return { state: rows.some(r => r.state === "look") ? "look" : keyed ? "ok" : "off", text: `${keyed} of ${rows.length} places to search have a key.`, rows };
}

function jobs(list: Job[], now: number): Omit<Part, "id" | "name"> {
  const rows = list.map(job => jobRow(job, JOB[job.name] ?? job.name, now));
  const on = rows.filter(r => r.state !== "off").length;
  const state = (["stopped", "look", "ok"] as const).find(s => rows.some(r => r.state === s)) ?? "off";
  return { state, text: on ? `${on} of ${rows.length} jobs run by themselves.` : "No daily job runs on this server.", rows };
}

/** The six parts, in the order they stand around Cockpit. */
export function healthParts(view: ToolRegistry, health: Asked, now: number): Part[] {
  const none = (): Omit<Part, "id" | "name"> => ({ state: "unknown", rows: [],
    text: !view.enabled ? "The link to Cockpit is off." : health === undefined ? "Asking Cockpit." : health ? "Cockpit did not say." : "Cockpit did not answer." });
  const find = health?.jobs?.find(j => j.name === "ai-trends-scan");
  const daily = health?.jobs?.filter(j => j.name !== "ai-trends-scan");
  const parts: Array<[Part["id"], Omit<Part, "id" | "name">]> = [
    ["tools", toolList(view, now)],
    ["memory", health?.memory ? memory(health.memory) : none()],
    ["usage", health?.usage ? usage(health.usage, now) : none()],
    ["search", find ? search(find, health?.search ?? null, now) : none()],
    ["sources", health?.sources?.length ? sources(health.sources) : none()],
    ["jobs", daily?.length ? jobs(daily, now) : none()],
  ];
  return parts.map(([id, part]) => ({ id, name: PART[id], ...part }));
}

export const NUMBER = ["No", "One", "Two", "Three", "Four", "Five", "Six"];
export function healthHeadline(view: ToolRegistry | undefined, health: Asked, parts: readonly Part[], failed: boolean): string {
  if (!view) return failed ? "Health can’t be read." : "Asking Cockpit";
  if (!view.enabled) return "The link to Cockpit is off.";
  if (health === undefined) return "Asking Cockpit";
  if (health === null) return "Cockpit does not answer.";
  const n = (state: PartState) => parts.filter(p => p.state === state).length;
  const say = (count: number, one: string, many: string) => `${NUMBER[count]} ${count === 1 ? `part ${one}` : `parts ${many}`}.`;
  if (n("stopped")) return say(n("stopped"), "stopped", "stopped");
  if (n("look")) return say(n("look"), "needs a look", "need a look");
  if (n("unknown")) return say(n("unknown"), "did not answer", "did not answer");
  return n("off") ? "Everything that is on works." : "Everything works.";
}

/** The part to open first: what stopped, then what needs a look. */
export const firstPart = (parts: readonly Part[]): Part =>
  parts.find(p => p.state === "stopped") ?? parts.find(p => p.state === "look") ?? parts[0]!;
/** Where a part stands on the ring, in percent of the picture. The first is on top. */
export const ringSpot = (i: number, of: number, radius: number): { x: number; y: number } => {
  const angle = (i / of) * 2 * Math.PI - Math.PI / 2;
  return { x: 50 + Math.cos(angle) * radius, y: 48 + Math.sin(angle) * radius };
};

/** The headline of a page that Cockpit left without an answer, or undefined when something else went wrong. */
export const cockpitDown = (error: Error): string | undefined => !(error instanceof ApiError) ? undefined
  : error.status === 503 ? "The link to Cockpit is off." : error.status === 502 ? "Cockpit does not answer." : undefined;
/** What to do about a page of Cockpit's that could not be read, or null when the headline says it all. */
export function cockpitTrouble(error: Error, grant: string, what: string): string | null {
  if (!(error instanceof ApiError)) return registryError(error);
  if (error.status === 502) return null;
  if (error.status === 503) return "It is turned on in the settings file on your server.";
  if (error.status === 403 && error.message === `${grant} required`) return `This sign-in may not read ${what}. Add ${grant} to its grants in the settings file on your server, and restart.`;
  return registryError(error);
}
