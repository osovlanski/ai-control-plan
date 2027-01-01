import type { TaskDetail, TaskEvent, TaskVerificationSummary, VerificationView } from "../api.js";
export { agentName } from "../agent-name.js";
import { agentName } from "../agent-name.js";
import { modelIdentityView, verificationCheckView, verificationVerdict } from "../orbital.js";
import { modelName } from "./model-catalog.js";
import { isReply, messageText, replyText } from "./ProjectPlan.js";

/** What the chat says about one mission, read from the plane's own records. Nothing here is a second state. */

export const FINISHED = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/** What stands where the steps would, for a mission without any. Only one that completed answered. */
export const noSteps = (state: string): string => state === "COMPLETED" ? "It answered directly. No tools were used and no files changed."
  : FINISHED.has(state) ? "It ended before the agent took a step." : "No steps yet.";

/** Events that are the agent's own work (shown as steps); everything else is run plumbing. */
const STEP_EVENTS = /^(tool\.started|file\.|test\.|approval\.|error$)/;

export interface ChatTurnView {
  /** The agent's last message, once the mission finished. A thinking summary is never the reply. */
  reply?: { event: TaskEvent; text: string };
  steps: TaskEvent[];
  plumbing: TaskEvent[];
}

export function chatTurn(events: readonly TaskEvent[], finished: boolean): ChatTurnView {
  const messages = events.filter(isReply).map(event => ({ event, text: replyText(messageText(event)) })).filter(m => m.text);
  const reply = finished ? messages.at(-1) : undefined;
  const isStep = (e: TaskEvent) => e.type === "message" || STEP_EVENTS.test(e.type);
  return { reply, steps: events.filter(e => e !== reply?.event && isStep(e)), plumbing: events.filter(e => !isStep(e)) };
}

/** The model and effort a run really has, such as ["Opus 5.6", "high effort"]. What nobody reported is left out, never guessed from the plan. */
export function runModel(identity: TaskDetail["runs"][number]["modelIdentity"], observed: string): string[] {
  const view = modelIdentityView(identity, observed);
  return [
    ...(view.servedKnown ? [modelName({ modelId: view.served, provider: "" }).replace(/^Claude /, "").replace(/ \(.*\)$/, "")] : []),
    ...(identity?.reportedEffort ? [`${identity.reportedEffort} effort`] : []),
  ];
}

/** One question of the agent's `AskUserQuestion` call. */
export interface AskedQuestion {
  question: string;
  options: Array<{ label: string; description: string; preview: string }>;
  multiSelect: boolean;
}

type AskEvent = Pick<TaskEvent, "summary" | "payload"> | undefined;
const askInput = (event: AskEvent) => event?.payload as { tool?: unknown; input?: Record<string, unknown> } | null | undefined;
const words = (value: unknown) => typeof value === "string" ? value : "";

/** The questions an agent waits on, or null when it asks for permission instead (or the call has no usable question). */
export function askedQuestions(event: AskEvent): AskedQuestion[] | null {
  const payload = askInput(event);
  const list = payload?.input?.questions;
  if (payload?.tool !== "AskUserQuestion" || !Array.isArray(list) || list.length === 0) return null;
  const questions = list.map((q: Record<string, unknown> | null) => ({
    question: words(q?.question),
    multiSelect: q?.multiSelect === true,
    options: (Array.isArray(q?.options) ? q.options as Array<Record<string, unknown> | null> : [])
      .map(o => ({ label: words(o?.label), description: words(o?.description), preview: words(o?.preview) })).filter(o => o.label),
  }));
  return questions.every(q => q.question) ? questions : null;
}

export interface ApprovalAsk {
  title: string;
  /** The exact command, file or address, so nothing is approved unseen. */
  subject: string | null;
  note: string | null;
  /** A plan the agent wants to start on, as it wrote it. */
  plan?: string;
}

/** What an approval asks for, in plain words. */
export function approvalAsk(event: AskEvent, assistantId: string | null | undefined): ApprovalAsk {
  const who = agentName(assistantId);
  const payload = askInput(event);
  const input = payload?.input ?? {};
  const tool = words(payload?.tool);
  const text = (key: string) => words(input[key]).trim() ? input[key] as string : null;
  const note = text("reason") ?? text("description");
  const command = text("command");
  if (command) return { title: `${who} wants to run this command`, subject: command, note };
  const path = text("file_path") ?? text("notebook_path") ?? text("path");
  if (path && /^(write|edit|multiedit|notebookedit|filechange)$/i.test(tool)) return { title: `${who} wants to change this file`, subject: path, note };
  if (path && /^read$/i.test(tool)) return { title: `${who} wants to read this file`, subject: path, note };
  const url = text("url");
  if (url && tool === "WebFetch") return { title: `${who} wants to open this web page`, subject: url, note: text("prompt") ?? note };
  const query = text("query");
  if (query && tool === "WebSearch") return { title: `${who} wants to search the web for this`, subject: query, note };
  const plan = text("plan");
  if (plan && tool === "ExitPlanMode") return { title: `${who} wrote a plan and wants to start`, subject: null, note, plan };
  // Any other request shows what the agent sent, one field a line, minus IDs that mean nothing to a person.
  const subject = fields(input).join("\n") || null;
  if (/^filechange$/i.test(tool)) return { title: `${who} wants to change files`, subject, note };
  const [, server, action] = /^mcp__(.+?)__(.+)$/.exec(tool) ?? [];
  const named = server && action ? `${plainName(action)} in ${plainName(server)}` : tool;
  return { title: named ? `${who} wants to use ${named}` : `${who} is asking for your approval`, subject, note: note ?? (named ? null : event?.summary ?? null) };
}

const plainName = (name: string) => name.replaceAll("_", " ");

/** "to: a@example.com" a line. A nested value is indented under its name, never shown as JSON. */
function fields(value: Record<string, unknown>, indent = ""): string[] {
  return Object.entries(value).filter(([key, v]) => !/id$/i.test(key) && (indent || (key !== "reason" && key !== "description")) && v != null && v !== "")
    .flatMap(([key, v]) => {
      if (typeof v !== "object") return [`${indent}${key}: ${String(v)}`];
      if (Array.isArray(v) && v.every(x => typeof x !== "object" || x === null)) return [`${indent}${key}: ${v.join(", ")}`];
      return [`${indent}${key}:`, ...fields(v as Record<string, unknown>, `${indent}  `)];
    });
}

const READS = /^(read|grep|glob|ls|notebookread)$/i;
const EDITS = /^(edit|write|multiedit|notebookedit|apply_patch)$/i;
const COMMANDS = /^(bash|shell|exec|command)/i;

/** One step in plain words. The event's own summary is shown beside it, so nothing is lost. */
export function stepLabel(e: Pick<TaskEvent, "type" | "payload">): string {
  if (e.type === "tool.started") {
    const tool = typeof e.payload?.tool === "string" ? e.payload.tool : "";
    if (READS.test(tool)) return "Read files";
    if (EDITS.test(tool)) return "Edited files";
    if (COMMANDS.test(tool)) return "Ran a command";
    return "Used a tool";
  }
  if (e.type.startsWith("file.")) return "Changed a file";
  if (e.type.startsWith("test.")) return "Ran tests";
  if (e.type === "approval.requested") return "Asked for approval";
  if (e.type.startsWith("approval.")) return "Approval answered";
  if (e.type === "error") return "Hit an error";
  return e.type.replaceAll(".", " · ").replaceAll("_", " ");
}

/** A run that ended well: the session state, and the older run vocabulary. */
const DONE_RUN = new Set(["COMPLETED", "ENDED_OK"]);

type Run = TaskDetail["runs"][number];

/**
 * The run whose result the mission stands on: the one its owner kept when two agents did the same work, else the latest.
 * The latest can be the result that was turned down.
 */
export const answeringRun = <R extends Pick<Run, "outcome">>(runs: readonly R[]): R | undefined => runs.find(r => r.outcome === "winner") ?? runs.at(-1);

/** What the mission's own story is told from: once a result was kept, only the run that made it. */
export function answeringEvents(events: readonly TaskEvent[], runs: readonly Pick<Run, "id" | "outcome">[]): readonly TaskEvent[] {
  const kept = runs.find(r => r.outcome === "winner");
  return kept ? events.filter(e => e.run_id === kept.id) : events;
}

/** "9 seconds", "1 min 48 s", "2 h 5 min"; empty while the run is open or its times are unusable. */
export function runDuration(run: Pick<Run, "started_at" | "ended_at"> | undefined): string {
  if (!run?.ended_at) return "";
  const s = Math.round((Date.parse(run.ended_at) - Date.parse(run.started_at)) / 1000);
  if (!Number.isFinite(s) || s < 0) return "";
  if (s === 0) return "under a second";
  if (s < 60) return s === 1 ? "1 second" : `${s} seconds`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/**
 * One agent stopped and another carried on. Only sequential runs count: a compare or a race runs agents
 * side by side, which is not a takeover. Says that it stopped, not why: the reason is in the steps.
 */
export function takeover(runs: readonly Pick<Run, "assistant_id" | "state" | "started_at" | "ended_at">[]): string | null {
  const last = runs.at(-1), prior = runs.at(-2);
  if (!last || !prior?.ended_at || prior.assistant_id === last.assistant_id || DONE_RUN.has(prior.state)) return null;
  if (!(Date.parse(prior.ended_at) <= Date.parse(last.started_at))) return null;
  const names = [agentName(prior.assistant_id), agentName(last.assistant_id)];
  const [from, to] = names[0] === names[1] ? [prior.assistant_id, last.assistant_id] : names;
  return `${from} stopped before finishing, so ${to} took over.`;
}

/**
 * The checks in a few words for the line under a reply. A verdict of "passed" where every check was
 * skipped checked nothing, so it says so instead of claiming a pass. Null when there is nothing to say.
 */
export function checksLabel(verification: VerificationView | null, summary: TaskVerificationSummary | null | undefined): string | null {
  if (verification) {
    const { label } = verificationVerdict(verification);
    const ran = verification.checks.some(c => verificationCheckView(c).label !== "skipped");
    return label === "passed" && !ran ? "nothing to check" : `checks ${label}`;
  }
  if (!summary) return null;
  if (summary.runState === "interrupted") return "checks interrupted";
  if (summary.runState !== "completed") return "checks in progress";
  const { passed, failed, blocked } = summary.checks;
  if (summary.passed === true) return passed + failed + blocked === 0 ? "nothing to check" : "checks passed";
  if (summary.passed === false) return blocked > 0 && failed === 0 ? "checks blocked" : "checks failed";
  return "checks have no result";
}
