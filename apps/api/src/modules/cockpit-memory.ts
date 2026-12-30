/**
 * The notes Cockpit keeps for the agents, and the proposals that wait there for a person, for the Memory page (API 2.73).
 * Read only, from Cockpit on loopback. A note goes out by its name, its one-line description and its links: never its
 * text, its file or the folder it lies in. What Cockpit answers in a way this version does not know is left out.
 */
import { basename } from "node:path";
import { askCockpit, count, FINDINGS, record, rows, time, type MemoryFinding } from "./cockpit-health.js";

export interface CockpitNote {
  name: string;
  about: string;
  /** The repository whose notes it belongs to, or null for a note that nobody wrote yet. */
  project: string | null;
  /** The index of a repository's notes, a note, or a name that notes link to and nobody wrote. */
  kind: "index" | "note" | "missing";
  changedAt: string | null;
  /** Its place on the map, 0 to 1. */
  x: number;
  y: number;
  tidy: MemoryFinding[];
}
export interface MemoryWaiting {
  id: string;
  kind: "decision" | "gotcha" | "fact";
  name: string;
  about: string;
  text: string;
  taskId: string;
  /** The group of notes it would join, or null when a person picks one. */
  into: string | null;
  replaces: string[];
  checksPassed: boolean | null;
  at: string | null;
}
export interface CockpitMemory {
  checkedAt: string;
  notes: CockpitNote[] | null;
  /** Pairs of places in `notes`. */
  links: Array<[number, number]>;
  /** Notes left out because there are too many to draw. */
  more: number;
  /** Whether the check for notes to tidy is on. Null when it did not answer. */
  checked: boolean | null;
  inbox: { on: boolean; waiting: MemoryWaiting[] } | null;
}

const MOST_NOTES = 400, MOST_WAITING = 100;
const KINDS = ["decision", "gotcha", "fact"] as const;
const text = (v: unknown, most: number): string => typeof v === "string" ? v.trim().slice(0, most) : "";
const unit = (v: unknown): number | null => typeof v === "number" && v >= 0 && v <= 1 ? v : null;

/** Claude Code names a project's folder by its path with every other sign as a dash. The repository's own name reads better than the end of that. */
export function projectName(folder: string, repositories: readonly string[], label: string | undefined): string | null {
  const own = repositories.map(path => ({ name: basename(path), folder: path.replace(/[^a-zA-Z0-9]/g, "-") }))
    .filter(r => folder === r.folder || folder.startsWith(`${r.folder}-`)).sort((a, b) => b.folder.length - a.folder.length)[0];
  return own?.name ?? (label || null);
}

export function readNotes(graph: unknown, garden: unknown, repositories: readonly string[]): Pick<CockpitMemory, "notes" | "links" | "more" | "checked"> {
  const nodes = rows(record(graph)?.nodes), edges = rows(record(graph)?.edges), layout = record(record(graph)?.layout);
  const report = record(garden), findings = rows(report?.findings);
  const checked = typeof report?.enabled === "boolean" && findings ? report.enabled : null;
  if (!nodes || !edges || !layout) return { notes: null, links: [], more: 0, checked };
  const tidy = new Map<unknown, Set<MemoryFinding>>();
  for (const f of findings ?? []) {
    const kind = FINDINGS.find(k => k === f.kind);
    if (!kind || f.status !== "open" || !Array.isArray(f.nodes)) continue;
    // Only "twice" is about two notes. The others name the note first, then the ones that link to it.
    for (const id of kind === "duplicate" ? f.nodes : f.nodes.slice(0, 1)) tidy.set(id, (tidy.get(id) ?? new Set()).add(kind));
  }
  const labels = new Map(nodes.filter(n => n.type === "index").map(n => [n.project, text(n.name, 120)]));
  const drawn = nodes.flatMap(n => {
    const spot = typeof n.id === "string" ? record(layout[n.id]) : null, x = unit(spot?.x), y = unit(spot?.y), name = text(n.name, 200);
    if (x === null || y === null || !name) return [];
    const folder = typeof n.project === "string" ? n.project : null, kind = n.ghost === true ? "missing" as const : n.type === "index" ? "index" as const : "note" as const;
    const project = folder === null ? null : projectName(folder, repositories, labels.get(folder));
    const note: CockpitNote = { name: kind === "index" && project ? project : name, about: text(n.description, 600), project, kind,
      changedAt: typeof n.mtimeMs === "number" && Number.isFinite(n.mtimeMs) && Math.abs(n.mtimeMs) < 8.64e15 ? new Date(n.mtimeMs).toISOString() : null,
      x, y, tidy: FINDINGS.filter(k => tidy.get(n.id)?.has(k)) };
    return [{ id: n.id, degree: count(n.degree) ?? 0, note }];
  });
  // Too many to draw: the indexes stay, then what has the most links.
  const kept = drawn.length <= MOST_NOTES ? drawn
    : [...drawn].sort((a, b) => Number(b.note.kind === "index") - Number(a.note.kind === "index") || b.degree - a.degree).slice(0, MOST_NOTES);
  const place = new Map(kept.map((n, i) => [n.id, i]));
  const pairs = new Map<string, [number, number]>();
  for (const e of edges) {
    const a = place.get(e.source), b = place.get(e.target);
    if (a !== undefined && b !== undefined && a !== b) pairs.set(`${Math.min(a, b)}-${Math.max(a, b)}`, [Math.min(a, b), Math.max(a, b)]);
  }
  return { notes: kept.map(n => n.note), links: [...pairs.values()], more: drawn.length - kept.length, checked };
}

export function readInbox(answer: unknown): CockpitMemory["inbox"] {
  const inbox = record(answer), proposals = rows(inbox?.proposals);
  if (!proposals || typeof inbox?.enabled !== "boolean") return null;
  const waiting = proposals.filter(p => p.status === "pending").flatMap((p): MemoryWaiting[] => {
    const kind = KINDS.find(k => k === p.kind), id = text(p.proposalId, 200), name = text(p.name, 200), taskId = text(p.taskId, 100);
    // An address is made of the mission's id, so only an id that looks like one goes out.
    if (!kind || !id || !name || !/^[\w-]+$/.test(taskId)) return [];
    const passed = record(p.evidence)?.verificationPassed;
    return [{ id, kind, name, about: text(p.description, 600), text: text(p.body, 8000), taskId, into: text(record(p.target)?.bundleId, 200) || null,
      replaces: Array.isArray(p.supersedes) ? p.supersedes.map(s => text(s, 200)).filter(Boolean).slice(0, 20) : [],
      checksPassed: typeof passed === "boolean" ? passed : null, at: time(p.at) }];
  });
  return { on: inbox.enabled, waiting: waiting.slice(0, MOST_WAITING) };
}

/** Null when Cockpit answered nothing at all. */
export async function readCockpitMemory(baseUrl: string, repositories: readonly string[], now: Date): Promise<CockpitMemory | null> {
  const [graph, garden, inbox] = await Promise.all(["graph", "garden", "proposals"].map(part => askCockpit(baseUrl, `/api/memory/${part}`)));
  if ([graph, garden, inbox].every(answer => answer === undefined)) return null;
  return { checkedAt: now.toISOString(), ...readNotes(graph, garden, repositories), inbox: readInbox(inbox) };
}
