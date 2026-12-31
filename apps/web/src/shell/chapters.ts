import type { TaskDetail, TaskEvent, TaskVerificationSummary, VerificationView } from "../api.js";
import { approvalAsk, askedQuestions, checksLabel } from "./chat-turn.js";
import { fileName, type LiveStep } from "./live-steps.js";

/**
 * A mission's work told in a few chapters: what the agent looked at, changed, ran, checked and asked. Each is a
 * plain grouping of the steps the plane recorded, by their kind; no model sums anything up. What the agent thought
 * and wrote on the way is in none of them. The steps in the order they happened stay one press away.
 */
export type ChapterId = "looked" | "changed" | "ran" | "checked" | "asked" | "wrong";
export interface ChangedFile { path: string; added: number; removed: number; steps: LiveStep[] }
export interface Asked { id: string; title: string; subject: string | null; note: string | null; answer: AskedAnswer | null }
/** What came of a request, in a word or two, and the words you replied with. */
export interface AskedAnswer { label: string; tone: "yes" | "no" | "open"; reply?: string }
type Answers = TaskDetail["approvalAnswers"];
export interface Chapter {
  id: ChapterId;
  name: string;
  /** The chapter in two or three words, such as "2 files" or "Checks passed". */
  sub: string;
  bad?: boolean;
  steps: LiveStep[];
  /** What it read, by path, and what it searched for. */
  read?: string[];
  files?: ChangedFile[];
  asked?: Asked[];
}

const TOOL = /(?:^|[;&|(]\s*)(?:(?:pnpm|npm|yarn|bun|npx|bunx|uv|poetry|python3?|node)\s+(?:(?:-\S+|exec|run|dlx|-m)\s+)*)?(?:vitest|jest|pytest|mocha|playwright|tsc|eslint|ruff|mypy|clippy)\b(?![./])/;
const SCRIPT = /(?:^|[;&|(]\s*)(?:pnpm|npm|yarn|bun|cargo|go|dotnet|mvn|gradle|\.\/gradlew|make|deno|swift)\s+(?!install\b|add\b|remove\b|i\b)(?:[^;&|\n]*?\s)?(?:test|tests|check|lint|typecheck|type-check|clippy|vet)(?::[\w:-]+)?(?=\s|$|[;&|)])/;
/** A command that runs tests, types or lint: a check, not only a command. */
export const isCheck = (step: Pick<LiveStep, "kind" | "title" | "block">): boolean => step.kind === "run" &&
  (step.title.startsWith("Ran tests: ") || TOOL.test(commandOf(step)) || SCRIPT.test(commandOf(step)));
/** The command as it was typed, without the prompt sign. */
export const commandOf = (step: Pick<LiveStep, "block">) => step.block?.head.replace(/^\$ /, "") ?? "";

/** The chapter a step is told in; none for what the agent thought or wrote on the way. */
export function chapterOf(step: LiveStep): ChapterId | null {
  if (step.kind === "read" || step.kind === "search") return "looked";
  if (step.kind === "edit") return "changed";
  if (step.kind === "run" || step.kind === "tool") return isCheck(step) ? "checked" : "ran";
  if (step.kind === "asked") return "asked";
  return step.kind === "error" ? "wrong" : null;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const capital = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`;

/** Every file it changed, once, with its lines added up over all its edits. One still being made is listed, not counted. */
function changedFiles(steps: readonly LiveStep[]): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const step of steps) {
    if (step.state === "failed" || !step.path) continue;
    const file = files.get(step.path) ?? { path: step.path, added: 0, removed: 0, steps: [] };
    const made = step.state === "done";
    files.set(step.path, { ...file, added: file.added + (made ? step.added ?? 0 : 0), removed: file.removed + (made ? step.removed ?? 0 : 0), steps: [...file.steps, step] });
  }
  return [...files.values()];
}

/** The plane's own record of the answer. A request it holds none for says nothing, never a guess. */
function answerOf(record: NonNullable<Answers>[number] | undefined, question: boolean): AskedAnswer | null {
  if (!record) return null;
  if (record.answer === "waiting") return { label: "Waiting for you", tone: "open" };
  if (record.answer === "not-answered") return { label: "Not answered", tone: "open" };
  const reply = record.replies?.join("\n");
  if (question) return record.answer === "approved" ? { label: "You answered", tone: "yes", ...(reply ? { reply } : {}) } : { label: "You skipped it", tone: "no" };
  if (record.by !== "user") return record.answer === "approved" ? { label: "Approved by your rule", tone: "yes" } : { label: "Denied by your rule", tone: "no" };
  return record.answer === "denied" ? { label: "Denied", tone: "no" } : { label: record.always ? "Always allowed" : "Approved", tone: "yes" };
}

/** What the agent asked a person for, once for each request, and how it was answered. */
function askedFor(events: readonly TaskEvent[], answers: Answers): Asked[] {
  const all = new Map<string, Asked>();
  const told = new Map(answers?.map(a => [a.requestId, a]));
  // "Always" answers the same command by itself later in the run; the plane notes it and asks nobody.
  const always = new Set(events.map(e => e.payload as { note?: unknown; providerRequestId?: unknown } | null).filter(p => p?.note === "approval_remembered").map(p => p!.providerRequestId));
  for (const e of events) {
    if (e.type !== "approval.requested") continue;
    const id = String((e.payload as { requestId?: unknown } | null)?.requestId ?? `${e.run_id}:${e.seq}`);
    const questions = askedQuestions(e);
    const ask = approvalAsk(e, e.assistant_id);
    const answer = answerOf(told.get(id), !!questions) ?? (always.has(id) ? { label: "Always allowed", tone: "yes" as const } : null);
    all.set(id, questions ? { id, title: questions.map(q => q.question).join("\n"), subject: null, note: null, answer }
      : { id, title: ask.title, subject: ask.subject, note: ask.note, answer });
  }
  return [...all.values()];
}

function checksSub(steps: readonly LiveStep[], label: string | null): Pick<Chapter, "sub" | "bad"> {
  if (label) return { sub: capital(label.replace(/^checks /, "")), bad: /failed|blocked/.test(label) };
  const last = steps.at(-1)!;
  if (last.state === "working") return { sub: "Running" };
  const counted = last.title.startsWith("Ran tests: ") ? last.title.slice("Ran tests: ".length) : "";
  return last.state === "failed" ? { sub: counted || "Failed", bad: true } : { sub: counted || "Passed" };
}

export function missionChapters({ steps, events, verification = null, summary, pending = 0, answers }: {
  steps: readonly LiveStep[]; events: readonly TaskEvent[];
  verification?: VerificationView | null; summary?: TaskVerificationSummary | null;
  /** How many requests wait for the person now. */
  pending?: number;
  /** How the plane says each request was answered (API 2.81); absent on an older plane. */
  answers?: Answers;
}): Chapter[] {
  const by = (id: ChapterId) => steps.filter(s => chapterOf(s) === id);
  const out: Chapter[] = [];

  const looked = by("looked");
  if (looked.length) {
    const read = [...new Set(looked.filter(s => s.kind === "read").flatMap(s => s.block?.lines.map(l => l.text) ?? []))];
    const searches = looked.filter(s => s.kind === "search").length;
    out.push({ id: "looked", name: "Looked", steps: looked, read,
      sub: read.length ? count(read.length, "file") : searches ? count(searches, "search", "searches") : count(looked.length, "time") });
  }

  const changed = by("changed");
  if (changed.length) {
    const files = changedFiles(changed);
    // Some agents say that they edited and not which file.
    const made = files.filter(f => f.steps.some(s => s.state === "done")).length || changed.filter(s => s.state === "done").length;
    out.push({ id: "changed", name: "Changed", steps: changed, files, bad: changed.every(s => s.state === "failed"), sub: made ? count(made, "file") : "Nothing" });
  }

  const ran = by("ran");
  if (ran.length) {
    const commands = ran.filter(s => s.kind === "run").length, tools = ran.length - commands;
    out.push({ id: "ran", name: "Ran", steps: ran,
      sub: commands && tools ? count(ran.length, "step") : commands ? count(commands, "command") : count(tools, "tool") });
  }

  const checked = by("checked");
  const label = checksLabel(verification, summary);
  const said = label === "nothing to check" ? null : label;
  if (checked.length || said) out.push({ id: "checked", name: "Checked", steps: checked, ...checksSub(checked, said) });

  const asked = askedFor(events, answers);
  if (pending) out.push({ id: "asked", name: "Needs you", steps: by("asked"), asked, sub: pending > 1 ? `${pending} requests` : "1 request" });
  else if (asked.length) out.push({ id: "asked", name: "Asked", steps: by("asked"), asked, sub: count(asked.length, "time") });

  const wrong = by("wrong");
  if (wrong.length) out.push({ id: "wrong", name: "Problem", steps: wrong, bad: true, sub: count(wrong.length, "error") });
  // A mission that only answered, or only asked, has no work to tell in chapters.
  return out.some(c => c.id !== "asked" && c.id !== "wrong") ? out : [];
}

/** The chapter the newest step belongs to: what a running mission shows open. Thinking keeps the one before it. */
export function chapterNow(steps: readonly LiveStep[]): { id: ChapterId; live: string | null } | null {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const id = chapterOf(steps[i]!);
    if (id && id !== "asked" && id !== "wrong") return { id, live: i === steps.length - 1 && steps[i]!.state === "working" ? steps[i]!.live : null };
  }
  return null;
}

/**
 * Every step in the order it happened with the time until the next one, so a line drawn from them has the length of
 * the work. A step whose time nobody recorded has none. `end` is when the last run ended, or now while it runs.
 */
export function stepTimes(steps: readonly LiveStep[], end: string | number): { step: LiveStep; ms: number }[] {
  const at = steps.map(s => Date.parse(s.at ?? "")), last = typeof end === "number" ? end : Date.parse(end);
  return steps.map((step, i) => {
    const until = at.slice(i + 1).find(Number.isFinite) ?? last;
    return { step, ms: Math.max(0, until - at[i]!) || 0 };
  });
}

/** A path as its file name and the folders before it. */
export function pathParts(path: string): { name: string; folder: string } {
  const name = fileName(path);
  const at = path.lastIndexOf(name);
  return { name, folder: at > 0 ? path.slice(0, at) : "" };
}

/**
 * The answer's first sentence when it is a short one, and the rest, so the point reads as a headline. Every word stays,
 * in its place. A list, a heading, code, a link or a long sentence is left as it is.
 */
export function splitLead(text: string): { lead: string; rest: string } | null {
  const [, lead, rest] = /^\s*([^\n]{8,72}?[.!?])(?=\s)([\s\S]+)$/.exec(text) ?? [];
  if (!lead || !rest?.trim() || /^(?:[-*•#>|]|\d+[.)])|[`*[\]|]|https?:/.test(lead)) return null;
  // "e.g. this" and "v2. and so on" are not the end of a sentence.
  if (/^\s+[a-z]/.test(rest) || !/\s/.test(lead)) return null;
  return { lead, rest: rest.trim() };
}
