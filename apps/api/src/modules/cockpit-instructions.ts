/**
 * The instructions every agent reads, for the Instructions page (API 2.76). A person writes them once, in parts, and Cockpit
 * writes a file for each agent from them. Read only, from Cockpit on loopback. The text of a part or of a file, the folder it
 * lies in and Cockpit's own error text are not passed on: a place goes by its repository's name and a file by its own.
 */
import { basename } from "node:path";
import { askCockpit, count, record, rows, type Loose } from "./cockpit-health.js";

const ASSISTANTS = ["claude", "codex", "cursor", "copilot"] as const;
type Assistant = typeof ASSISTANTS[number];
const STATE = { "drifted-local": "edited", outdated: "behind", missing: "unwritten", orphan: "left", clean: "ok" } as const;
type State = typeof STATE[keyof typeof STATE];
/** Cursor has a file for each part. Together they are one row, in the state that most needs a person. */
const WORST: readonly State[] = ["edited", "behind", "unwritten", "left", "ok"];

export interface InstructionFile {
  assistant: Assistant;
  /** The file's own name, or "rules" for Cursor's folder. */
  name: string;
  state: State;
  /** How many of `files` are in that state. */
  inState: number;
  files: number;
  parts: string[];
  size: number;
}
export interface CockpitInstructions {
  checkedAt: string;
  on: boolean;
  parts: Array<{ name: string; about: string; assistants: Assistant[]; size: number; long: boolean }>;
  /** Null is every project of this user. */
  places: Array<{ name: string | null; files: InstructionFile[] }>;
  /** Files of parts that Cockpit could not read. */
  unreadable: string[];
  /** The files each agent has today, asked only while no part is written. Null when Cockpit did not say. */
  today: Array<{ assistant: Assistant; place: string | null; name: string }> | null;
}

const text = (v: unknown, most: number): string => typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, most) : "";
const isAssistant = (v: unknown): v is Assistant => ASSISTANTS.includes(v as Assistant);
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : [];
const fileName = (assistant: Assistant, path: string): string => assistant === "cursor" ? "rules" : basename(path);

function filesOf(targets: readonly Loose[]): InstructionFile[] {
  return ASSISTANTS.flatMap(assistant => {
    const own = targets.flatMap(t => {
      const state = Object.hasOwn(STATE, String(t.status)) ? STATE[t.status as keyof typeof STATE] : undefined;
      return t.assistant === assistant && typeof t.path === "string" && state ? [{ path: t.path, state, parts: strings(t.fragments), size: count(t.bytes) ?? 0 }] : [];
    });
    if (!own.length) return [];
    const state = WORST.find(s => own.some(t => t.state === s))!;
    return [{
      assistant, name: fileName(assistant, own[0]!.path), state, inState: own.filter(t => t.state === state).length, files: own.length,
      parts: [...new Set(own.flatMap(t => t.parts))], size: own.reduce((sum, t) => sum + t.size, 0),
    }];
  });
}

export function readInstructions(answer: unknown): Omit<CockpitInstructions, "checkedAt" | "today"> | null {
  const report = record(answer), fragments = rows(report?.fragments), targets = rows(report?.targets);
  if (!report || !fragments || !targets) return null;
  // Two repositories can have one name, so they are kept apart by their folder and named by it only here.
  const folders = new Map<string | null, Loose[]>();
  for (const t of targets) {
    const folder = t.scope === "global" ? null : typeof t.repo === "string" && t.repo ? t.repo : undefined;
    if (folder !== undefined) folders.set(folder, [...folders.get(folder) ?? [], t]);
  }
  return {
    on: report.enabled === true,
    parts: fragments.flatMap(f => typeof f.name === "string" && f.name
      ? [{ name: f.name.slice(0, 120), about: text(f.description, 300), assistants: strings(f.applies).filter(isAssistant), size: count(f.bytes) ?? 0, long: f.oversized === true }] : []),
    places: [...folders].map(([folder, own]) => ({ name: folder === null ? null : basename(folder), files: filesOf(own) })).filter(p => p.files.length),
    unreadable: (rows(report.errors) ?? []).flatMap(e => typeof e.file === "string" ? [basename(e.file)] : []),
  };
}

export function readToday(answer: unknown): CockpitInstructions["today"] {
  const list = rows(record(answer)?.sources);
  if (!list) return null;
  const seen = new Set<string>();
  return list.flatMap(s => {
    if (!isAssistant(s.assistant) || typeof s.path !== "string") return [];
    const place = typeof s.repo === "string" && s.repo ? basename(s.repo) : null, name = fileName(s.assistant, s.path), key = JSON.stringify([s.assistant, place, name]);
    return seen.has(key) ? [] : (seen.add(key), [{ assistant: s.assistant, place, name }]);
  });
}

export async function readCockpitInstructions(baseUrl: string, now: Date): Promise<CockpitInstructions | null> {
  const read = readInstructions(await askCockpit(baseUrl, "/api/context"));
  if (!read) return null;
  return { checkedAt: now.toISOString(), ...read, today: read.parts.length ? null : readToday(await askCockpit(baseUrl, "/api/context/importable")) };
}
