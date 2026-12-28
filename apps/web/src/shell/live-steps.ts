import type { TaskEvent } from "../api.js";
import { chatTurn, stepLabel } from "./chat-turn.js";
import { isReasoning, messageText, replyText } from "./ProjectPlan.js";

/** What an agent did, one row a step, read from the mission's own events. A detail nobody recorded is left out. */

export interface CodeLine { sign: "+" | "-" | " "; text: string }
/** A command with its output, the changed lines of a file, or a list of files. */
export interface CodeBlock { head: string; lines: CodeLine[]; /** Lines left out here. */ more: number }
export type StepKind = "thought" | "note" | "read" | "search" | "edit" | "run" | "tool" | "asked" | "error";
export interface LiveStep {
  id: string;
  /** When it began; files read one after another began with the first. */
  at?: string;
  kind: StepKind;
  title: string;
  /** The same step while it is the one being done, such as "Reading api.ts". */
  live: string;
  state: "working" | "done" | "failed";
  added?: number;
  removed?: number;
  /** The file an edit touched. */
  path?: string;
  /** The words of a thought, a note or an error, when the title does not already say all of it. */
  text?: string;
  block?: CodeBlock;
}

/** Lines drawn for one step; Mission details and the repository hold the rest. */
export const MAX_LINES = 120;
const TITLE = 90;

type Payload = Record<string, unknown>;
const str = (value: unknown): string => typeof value === "string" ? value : "";
const obj = (value: unknown): Payload => value && typeof value === "object" && !Array.isArray(value) ? value as Payload : {};
const linesOf = (text: string): string[] => text === "" ? [] : text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
export const fileName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function block(head: string, lines: CodeLine[]): CodeBlock {
  return { head, lines: lines.slice(0, MAX_LINES), more: Math.max(0, lines.length - MAX_LINES) };
}

/** A command's output opens with what it did and ends with how it went, so a long one gives up its middle. */
function outputLines(output: string): CodeLine[] {
  const lines = linesOf(output), start = MAX_LINES / 3, left = lines.length - MAX_LINES;
  const shown = left <= 0 ? lines : [...lines.slice(0, start), `… ${left + 1} more lines …`, ...lines.slice(start + left + 1)];
  return shown.map(text => ({ sign: " ", text }));
}

/** The lines one replacement changed: what is the same at both ends stays as context, up to three lines a side. */
export function changedLines(before: string, after: string): CodeLine[] {
  const a = linesOf(before), b = linesOf(after);
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const line = (sign: CodeLine["sign"]) => (text: string): CodeLine => ({ sign, text });
  return [
    ...a.slice(Math.max(0, start - 3), start).map(line(" ")),
    ...a.slice(start, a.length - end).map(line("-")),
    ...b.slice(start, b.length - end).map(line("+")),
    ...a.slice(a.length - end, a.length - end + 3).map(line(" ")),
  ];
}

/** A unified diff as lines. A new file arrives as its bare text, so there every line is an added one. */
export function diffLines(diff: string, kind: string): CodeLine[] {
  const all = linesOf(diff);
  if (!all.some(l => l.startsWith("@@"))) {
    const sign = kind === "delete" ? "-" : kind === "add" || kind === "create" ? "+" : " ";
    return all.map(text => ({ sign, text }));
  }
  let inHunk = false;
  return all.flatMap((l): CodeLine[] => {
    if (l.startsWith("@@")) { inHunk = true; return []; }
    if (!inHunk || l.startsWith("\\")) return [];
    const sign = l[0] === "+" || l[0] === "-" ? l[0] : " ";
    return [{ sign, text: l.slice(1) }];
  });
}

/** The first line of a thought or note, without its markdown. */
function firstWords(text: string): string {
  const line = linesOf(text.trim()).find(l => l.trim()) ?? "";
  const plain = line.replace(/^#+\s*/, "").replace(/\*\*|`/g, "").trim();
  const sentence = /^.*?[.!?](?=\s)/.exec(plain)?.[0] ?? plain;
  return (sentence.length > TITLE ? `${sentence.slice(0, TITLE).trimEnd()}…` : sentence).replace(/([^.])\.$/, "$1");
}

function said(id: string, kind: "thought" | "note", text: string): LiveStep {
  const title = firstWords(text);
  const all = text.trim();
  return { id, kind, title, live: "Thinking", state: "done", ...(all.replace(/\.$/, "") === title ? {} : { text: all }) };
}

const READ = /^(read|notebookread)$/i;
const SEARCH = /^(grep|glob|ls|websearch|webfetch)$/i;
const EDIT = /^(edit|write|multiedit|notebookedit|apply_patch)$/i;
const RUN = /^(bash|shell|exec|command)/i;

function editLines(tool: string, input: Payload): CodeLine[] {
  if (/^write$/i.test(tool)) return linesOf(str(input.content)).map(text => ({ sign: "+", text }));
  const edits = Array.isArray(input.edits) ? input.edits.map(obj) : [input];
  return edits.flatMap(e => changedLines(str(e.old_string), str(e.new_string) || str(e.new_source)));
}

function toolStep(id: string, started: TaskEvent, result: TaskEvent | undefined, open: boolean): LiveStep {
  const payload = obj(started.payload), input = obj(payload.input), end = obj(result?.payload);
  const tool = str(payload.tool);
  const failed = result?.type === "tool.failed" || (typeof end.exitCode === "number" && end.exitCode !== 0);
  const state = failed ? "failed" as const : result || !open ? "done" as const : "working" as const;
  const error = failed ? str(end.error) : "";
  const base = { id, state, ...(error ? { text: error } : {}) };
  const path = str(input.file_path) || str(input.notebook_path) || str(input.path);
  if (READ.test(tool)) return { ...base, kind: "read", title: path ? `Read ${fileName(path)}` : "Read files", live: path ? `Reading ${fileName(path)}` : "Reading files",
    ...(path ? { block: block("Files", [{ sign: " ", text: path }]) } : {}) };
  if (SEARCH.test(tool)) {
    const what = str(input.pattern) || str(input.query) || str(input.url) || path;
    return { ...base, kind: "search", title: what ? `Searched for ${what}` : "Searched", live: "Searching" };
  }
  if (EDIT.test(tool)) {
    const lines = editLines(tool, input), name = path ? fileName(path) : "files";
    const added = lines.filter(l => l.sign === "+").length, removed = lines.filter(l => l.sign === "-").length;
    return { ...base, kind: "edit", title: failed ? `Could not edit ${name}` : `Edited ${name}`, live: `Editing ${name}`, ...(path ? { path } : {}),
      ...(failed ? {} : { added, removed }), ...(lines.length ? { block: block(path, lines) } : {}) };
  }
  if (RUN.test(tool)) {
    const command = str(payload.command) || str(input.command), about = str(input.description);
    return { ...base, kind: "run", title: about || "Ran a command", live: "Running a command",
      ...(command ? { block: block(`$ ${command}`, outputLines(str(end.output))) } : {}) };
  }
  if (tool === "AskUserQuestion") return { ...base, kind: "asked", title: "Asked you a question", live: "Asking you a question" };
  const [, server, action] = /^mcp(?:__|:)(.+?)(?:__|\.)(.+)$/.exec(tool) ?? [];
  const name = server && action ? `${action.replaceAll("_", " ")} in ${server.replaceAll("_", " ")}` : tool;
  return { ...base, kind: "tool", title: name ? `Used ${name}` : "Used a tool", live: name ? `Using ${name}` : "Using a tool" };
}

function fileStep(id: string, e: TaskEvent): LiveStep {
  const payload = obj(e.payload), path = str(payload.path), name = fileName(path) || "a file", kind = str(payload.kind);
  if (payload.ok === false) return { id, kind: "edit", title: `Could not edit ${name}`, live: `Editing ${name}`, state: "failed", ...(path ? { path } : {}) };
  const lines = diffLines(str(payload.diff), kind);
  return { id, kind: "edit", title: `${kind === "delete" ? "Deleted" : "Edited"} ${name}`, live: `Editing ${name}`, state: "done", ...(path ? { path } : {}),
    ...(lines.length ? { added: lines.filter(l => l.sign === "+").length, removed: lines.filter(l => l.sign === "-").length, block: block(path, lines) } : {}) };
}

/**
 * The steps of a mission in the order they happened. A tool call and its result are one step, and files read one
 * after another are one step too. A call without a
 * result is still open while the mission is.
 */
export function liveSteps(events: readonly TaskEvent[], finished: boolean): LiveStep[] {
  const callKey = (e: TaskEvent) => { const id = str(obj(e.payload).toolUseId); return id ? `${e.run_id}:${id}` : ""; };
  const results = new Map<string, TaskEvent>(), calls = new Set<string>();
  for (const e of events) {
    const key = callKey(e);
    if (key && e.type === "tool.started") calls.add(key);
    if (key && (e.type === "tool.completed" || e.type === "tool.failed")) results.set(key, e);
  }
  const { steps, plumbing } = chatTurn(events, finished);
  // Codex reports an outside tool only once it is done, so that result is the step itself.
  const lone = new Set(plumbing.filter(e => /^tool\.(completed|failed)$/.test(e.type) && str(obj(e.payload).tool) && !calls.has(callKey(e))));
  const last = events.filter(e => e.type === "tool.started").at(-1);
  const out: LiveStep[] = [];
  for (const e of lone.size ? events.filter(e => lone.has(e) || steps.includes(e)) : steps) {
    const id = `${e.run_id}:${e.seq}`, count = out.length;
    if (lone.has(e)) out.push(toolStep(id, e, e, false));
    else if (isReasoning(e)) out.push(said(id, "thought", messageText(e)));
    else if (e.type === "message") { const text = replyText(messageText(e)); if (text.trim()) out.push(said(id, "note", text)); }
    else if (e.type === "tool.started") {
      const key = callKey(e);
      // Without a call id a result cannot be matched, so only the newest call can still be open.
      const step = toolStep(id, e, results.get(key), !finished && (key ? true : e === last && events.at(-1) === e));
      const before = out.at(-1);
      if (step.kind === "read" && before?.kind === "read" && step.state !== "failed" && before.state !== "failed" && step.block && before.block) {
        const files = [...before.block.lines, ...step.block.lines.filter(l => !before.block!.lines.some(b => b.text === l.text))];
        out[out.length - 1] = { ...step, id: before.id, ...(before.at ? { at: before.at } : {}), title: files.length > 1 ? `Read ${files.length} files` : step.title, block: block("Files", files) };
      } else out.push(step);
    }
    // Claude's edit is already a step with its lines; this event only confirms that it was saved.
    else if (e.type.startsWith("file.")) { if (!str(obj(e.payload).tool)) out.push(fileStep(id, e)); }
    else if (e.type === "test.result") {
      const p = obj(e.payload), failed = Number(p.failed) > 0;
      out.push({ id, kind: "run", title: `Ran tests: ${e.summary}`, live: "Running tests", state: failed ? "failed" : "done" });
    }
    else if (e.type === "error") out.push({ id, kind: "error", title: stepLabel(e), live: "Thinking", state: "failed", text: e.summary });
    else out.push({ id, kind: "asked", title: stepLabel(e), live: "Thinking", state: "done" });
    if (out.length > count) out[count] = { ...out[count]!, at: e.ts };
  }
  return out;
}

/** What a running agent does now; null before its first step. Between two steps it is thinking about the next one. */
export function liveNow(steps: readonly LiveStep[]): string | null {
  const last = steps.at(-1);
  return !last ? null : steps.filter(s => s.state === "working").at(-1)?.live ?? "Thinking";
}

/** "1 file changed", or nothing. A file edited twice counts once. */
export function filesChanged(events: readonly TaskEvent[]): string {
  const paths = new Set(events.filter(e => e.type === "file.changed" && obj(e.payload).ok !== false).map(e => str(obj(e.payload).path)).filter(Boolean));
  return paths.size === 0 ? "" : paths.size === 1 ? "1 file changed" : `${paths.size} files changed`;
}

/** "16 s", "1 min 5 s", for the clock beside the running step. */
export function elapsed(from: string | undefined, now: number): string {
  const s = Math.floor((now - Date.parse(from ?? "")) / 1000);
  if (!Number.isFinite(s) || s < 0) return "";
  if (s < 60) return `${s} s`;
  return s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}
