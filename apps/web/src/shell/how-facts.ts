import type { RoutingExplanation, TaskDetail, TaskEvent, VerificationView } from "../api.js";
import { checksTile, compactNumber, duration, timeSpent, usageTotals } from "../mission-tiles.js";
import { modelName, type ModelWhy } from "../model-why.js";
import { modelIdentityView, verificationCheckView } from "../orbital.js";
import { runningLow, whenText, windowName, type QuotaWindow, type Room } from "./agent-room.js";
import { agentName, runModel } from "./chat-turn.js";

/** What "How it got here" says about a mission: the same few lines for every agent, and none for what nobody recorded. */

type Run = TaskDetail["runs"][number];
type Decision = { chosen: string | null; at: string; explanation: RoutingExplanation };

/** The decision that sent this run to its agent; undefined when another agent handed the work over. */
export const decisionOf = (run: Pick<Run, "assistant_id" | "started_at">, routing: readonly Decision[]): Decision | undefined =>
  routing.filter(r => r.chosen === run.assistant_id && Date.parse(r.at) <= Date.parse(run.started_at)).at(-1);

/** Why this agent, in one line. A rule this page does not know, or one that ran on no measurement, says only who chose. */
export function agentWhy({ chosen, explanation }: Pick<Decision, "chosen" | "explanation">): string {
  if (!chosen) return "No agent could take this mission.";
  const rule = explanation.ruleFired;
  const who = agentName(chosen);
  if (explanation.userOverride) return `You chose ${who}.`;
  if (rule.startsWith("compare/race")) return `You chose ${who} for a comparison.`;
  if (rule.startsWith("prefer-same")) return `${who} already worked in this chat.`;
  const able = explanation.candidates.filter(c => c.passedFilters);
  if (able.length === 1) return `Only ${who} could take it.`;
  if (rule.startsWith("lowest estimated USD")) return `${who} had the lowest price estimate.`;
  if (rule.startsWith("fastest: lowest")) return `${who} has been the fastest here.`;
  if (rule.startsWith("best-quality: highest")) return `${who} has had the best results here.`;
  if (rule.startsWith("lowest-tokens: lowest")) return `${who} has used the fewest tokens here.`;
  // "The most left" is a claim about numbers, so it needs one for each agent that was compared.
  const own = able.find(c => c.assistantId === chosen)?.quota?.usedPercent;
  const most = own !== undefined && able.every(c => c.assistantId === chosen || (c.quota != null && c.quota.usedPercent > own));
  if (most && (rule.startsWith("auto:") || rule.startsWith("preserve-quota:"))) return `${who} had the most of its limit left.`;
  return `Agentic OS chose ${who}.`;
}

export interface ModelLine {
  /** What ran, or what was asked for when nobody said what ran. */
  text: string;
  note?: string;
}

/** The model that ran. One that was only asked for says so, and one that is not what was asked for says both. */
export function modelLine(run: Pick<Run, "assistant_id" | "modelIdentity" | "ended_at">, observed: string): ModelLine {
  const view = modelIdentityView(run.modelIdentity, observed);
  const parts = runModel(run.modelIdentity, observed);
  const asked = run.modelIdentity?.requestedSelector ?? "";
  if (view.servedKnown) {
    const plain = asked.toLowerCase().replace(/\[.*$/, "");
    const other = plain !== "" && plain !== "default" && !view.served.toLowerCase().includes(plain);
    return { text: parts.join(" · "), ...(other ? { note: `Asked for ${modelName(asked)}.` } : {}) };
  }
  const text = [asked ? `Asked for ${modelName(asked)}` : "", ...parts].filter(Boolean).join(" · ");
  return { text, ...(run.ended_at ? { note: `${agentName(run.assistant_id)} didn't say which model ran.` } : {}) };
}

/** Why this model, beside its name: the size of the task without the name said twice. The rule behind the size is in Open all. */
export function whyLine(why: ModelWhy | null): string | null {
  const size = /^(.+) task, so (?:it runs on .+|.+ was asked for)\.$/.exec(why?.short ?? "")?.[1];
  return size ? `Chosen for a ${size.toLowerCase()} task.` : why?.short ?? null;
}

/** What the agent said it had left, from this run's own events: the newest reading of each limit. */
export function runRoom(events: readonly TaskEvent[], runId: string | undefined): Room {
  const newest = new Map<string, QuotaWindow>();
  for (const e of events) {
    if (e.run_id !== runId) continue;
    const quota = (e.payload as { quota?: unknown } | null | undefined)?.quota;
    if (!Array.isArray(quota)) continue;
    for (const q of quota as Array<{ window?: unknown; usedPercent?: unknown; resetsAt?: unknown } | null>) {
      if (typeof q?.window !== "string" || typeof q.usedPercent !== "number" || !Number.isFinite(q.usedPercent)) continue;
      const left = q.usedPercent >= 100 ? 0 : Math.min(100, Math.max(1, Math.round(100 - q.usedPercent)));
      newest.set(q.window, { id: q.window, name: windowName(q.window), left, readAt: e.ts, ...(typeof q.resetsAt === "string" ? { resetsAt: q.resetsAt } : {}) });
    }
  }
  const windows = [...newest.values()];
  const tightest = windows.reduce<QuotaWindow | null>((worst, w) => (!worst || (w.left ?? 0) < (worst.left ?? 0) ? w : worst), null);
  return { windows, tightest, old: false };
}

function limitName(w: QuotaWindow): string {
  if (w.id === "five_hour") return "5-hour limit";
  if (w.id === "seven_day") return "Weekly limit";
  return /limit/i.test(w.name) ? w.name : `${w.name} limit`;
}

export interface FailedCheck { key: string; name: string; label: string; detail: string }
export interface HowRow {
  id: "time" | "checks" | "changes" | "used" | "left";
  /** Sets apart two lines with one id. */
  key?: string;
  name: string;
  big: string;
  sub: string;
  tone?: "good" | "bad" | "wait";
  /** Every check that did not pass, with what it said. */
  checks?: FailedCheck[];
  room?: Room;
}

export function timeRow(runs: readonly Run[], events: readonly TaskEvent[]): HowRow {
  const last = runs.at(-1)!;
  if (!last.ended_at) return { id: "time", name: "Time", big: "Running", sub: `Since ${new Date(last.started_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` };
  const spent = timeSpent(events, runs);
  const ms = spent.reduce((all, s) => all + s.ms, 0);
  const most = ms >= 1000 ? `mostly ${spent[0]!.kind.toLowerCase()}` : "";
  const sub = [runs.length > 1 ? `over ${runs.length} runs` : "", most].filter(Boolean).join(", ");
  return { id: "time", name: "Time", big: duration(ms), sub: sub && sub[0]!.toUpperCase() + sub.slice(1) };
}

export function checksRow(verification: VerificationView | null, detail: Pick<TaskDetail, "verification">, events: readonly TaskEvent[] = []): HowRow | null {
  const tile = checksTile(verification, detail.verification, events);
  if (tile.big === "None") return null;
  const checks = (verification?.checks ?? []).map((check, i) => ({ key: check.checkId ?? `${check.name}-${i}`, name: check.name, view: verificationCheckView(check) }))
    .filter(c => c.view.label === "failed" || c.view.label === "blocked")
    .map(({ key, name, view }) => ({ key, name, label: view.required ? view.label : `${view.label}, not required`, detail: view.detail ?? "" }));
  const row = { id: "checks" as const, name: "Checks", ...(tile.tone ? { tone: tile.tone } : {}), ...(checks.length ? { checks } : {}) };
  if (tile.tone === "good") {
    const [passed, ran] = tile.big.split(" of ");
    const all = ran === "1" ? "The check passed" : ran === "2" ? "Both checks passed" : `All ${ran} checks passed`;
    return { ...row, big: passed === ran ? all : `${tile.big} checks passed`, sub: tile.sub.split(", ")[1] ?? "" };
  }
  if (tile.tone === "bad") {
    const failed = Number.parseInt(tile.big, 10);
    return { ...row, big: failed ? `${failed} ${failed === 1 ? "check" : "checks"} failed` : "The checks failed", sub: tile.sub === "0 of 1 passed" ? "" : tile.sub };
  }
  const words: Record<string, string> = { Blocked: "Checks blocked", "No result": "Checks have no result" };
  return { ...row, big: words[tile.big] ?? tile.big, sub: tile.sub };
}

export function usedRow(runs: readonly Pick<Run, "usage">[], contextPercent?: number): HowRow | null {
  const { input, output, costUsd } = usageTotals(runs);
  const cost = costUsd === null ? "" : `About $${costUsd.toFixed(costUsd < .1 ? 3 : 2)}`;
  const context = contextPercent === undefined ? "" : `Context ${contextPercent}% full`;
  if (input !== null || output !== null) {
    return { id: "used", name: "Used", big: `${compactNumber((input ?? 0) + (output ?? 0))} tokens`, sub: cost && context ? `${cost}, ${context.toLowerCase()}` : cost || context };
  }
  return context ? { id: "used", name: "Used", big: context, sub: "" } : null;
}

/** What every run together used, with the exact numbers under it. Never a zero for what no run reported. */
export function tokensRow(runs: readonly Pick<Run, "usage">[]): HowRow {
  const { input, output, costUsd } = usageTotals(runs);
  const cost = costUsd === null ? "" : `About $${costUsd.toFixed(4)}`;
  if (input === null && output === null) return { id: "used", name: "Used", big: "Tokens not reported", sub: cost || "The agent gave no token count" };
  const parts = [input === null ? "" : `${input.toLocaleString()} in`, output === null ? "" : `${output.toLocaleString()} out`].filter(Boolean).join(", ");
  return { id: "used", name: "Used", big: `${compactNumber((input ?? 0) + (output ?? 0))} tokens`, sub: [parts, cost].filter(Boolean).join(". ") };
}

/** Every limit the agent of this run reported, a line for each. */
export function limitRows(events: readonly TaskEvent[], run: Pick<Run, "id" | "ended_at">): HowRow[] {
  return runRoom(events, run.id).windows.map(w => {
    const refills = w.resetsAt && Date.parse(w.resetsAt) > Date.now();
    return { id: "left" as const, key: w.id, name: "Left", big: w.left ? `${w.left}% left` : "Nothing left", sub: `${limitName(w)}${run.ended_at ? ", when it ended" : ""}${refills ? `, full again ${whenText(w.resetsAt!)}` : ""}`,
      room: { windows: [w], tightest: w, old: false }, ...(runningLow(w.left ?? 0) ? { tone: "wait" as const } : {}) };
  });
}

/** Up to four lines: how long, how the checks went, what it used and what it had left. A line with nothing to say is left out. */
export function howRows({ detail, events, finished, verification, contextPercent }: {
  detail: Pick<TaskDetail, "runs" | "verification">;
  events: readonly TaskEvent[];
  finished: boolean;
  verification: VerificationView | null;
  contextPercent?: number;
}): HowRow[] {
  const { runs } = detail;
  const last = runs.at(-1);
  if (!last) return [];
  const rows = [timeRow(runs, events)];
  const checks = checksRow(verification, detail, events);
  if (checks) rows.push(checks);

  const used = usedRow(runs, contextPercent);
  if (used) rows.push(used);

  const room = runRoom(events, last.id);
  const tight = room.tightest;
  if (tight) {
    const refills = !finished && tight.resetsAt && Date.parse(tight.resetsAt) > Date.now();
    const when = refills ? `, full again ${whenText(tight.resetsAt!)}` : finished ? ", when it ended" : "";
    rows.push({ id: "left", name: "Left", big: tight.left ? `${tight.left}% left` : "Nothing left", sub: `${limitName(tight)}${when}`, room, ...(runningLow(tight.left ?? 0) ? { tone: "wait" as const } : {}) });
  }
  return rows;
}
