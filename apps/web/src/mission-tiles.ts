import type { TaskDetail, TaskEvent, TaskVerificationSummary, VerificationView } from "./api.js";
import { verificationCheckView, verificationSummaryLabel, verificationVerdict } from "./orbital.js";
import { agentName, runDuration, stepLabel, takeover } from "./shell/chat-turn.js";

/** The six questions Mission details answers, each as one tile. Read from the plane's records; no second state. */
export type TileName = "Time" | "Changes" | "Checks" | "Usage" | "Agent" | "Setup";
export interface MissionTile { name: TileName; big: string; sub: string; tone?: "good" | "bad" | "wait" }

type Run = TaskDetail["runs"][number];

const THINKING = "Thinking and writing";
const KIND: Record<string, string> = {
  "Read files": "Reading", "Edited files": "Editing", "Changed a file": "Editing", "Ran a command": "Running commands",
  "Ran tests": "Running tests", "Used a tool": "Using tools", "Asked for approval": "Waiting for an answer",
};

export interface TimeSlice { kind: string; ms: number; share: number }

/**
 * Where the time went, from the gaps between a run's events: a tool counts until the next event, and what no
 * tool or question covers is the agent thinking and writing. Finished runs only, so the parts add up to them.
 */
export function timeSpent(events: readonly TaskEvent[], runs: readonly Pick<Run, "id" | "started_at" | "ended_at">[]): TimeSlice[] {
  const spent = new Map<string, number>();
  let total = 0;
  for (const run of runs) {
    const end = Date.parse(run.ended_at ?? "");
    let at = Date.parse(run.started_at);
    let kind = THINKING;
    if (!Number.isFinite(at) || !Number.isFinite(end) || end <= at) continue;
    total += end - at;
    const add = (until: number) => {
      const to = Math.min(until, end);
      if (to > at) {
        spent.set(kind, (spent.get(kind) ?? 0) + to - at);
        at = to;
      }
    };
    for (const e of events.filter(event => event.run_id === run.id).sort((a, b) => a.seq - b.seq)) {
      const ts = Date.parse(e.ts);
      if (!Number.isFinite(ts)) continue;
      add(ts);
      if (e.type === "tool.started" || e.type === "approval.requested") kind = KIND[stepLabel(e)] ?? "Using tools";
      else kind = e.type === "limit.hit" ? "Waiting for a limit" : THINKING;
    }
    add(end);
  }
  return [...spent].map(([kind, ms]) => ({ kind, ms, share: ms / total })).sort((a, b) => b.ms - a.ms);
}

/** A length of time in the chat's own words. */
export const duration = (ms: number) => runDuration({ started_at: new Date(0).toISOString(), ended_at: new Date(ms).toISOString() });

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const fileName = (path: string) => path.split("/").at(-1) || path;

export function compactNumber(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 100_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Tokens and cost over every run; null where no run reported it, which is not the same as zero. */
export function usageTotals(runs: readonly Pick<Run, "usage">[]) {
  const sum = (key: string) => runs.reduce<number | null>((all, r) => {
    const n = number(r.usage?.[key]);
    return n === null ? all : (all ?? 0) + n;
  }, null);
  return { input: sum("inputTokens"), output: sum("outputTokens"), costUsd: sum("costUsd") };
}

export function waitingForChecks(events: readonly TaskEvent[], runId: string): boolean {
  const latest = events.filter(e => e.run_id === runId && e.type === "phase" &&
    (e.payload?.note === "checks_waiting" || e.payload?.note === "checks_running")).sort((a, b) => b.seq - a.seq)[0];
  return latest?.payload?.note === "checks_waiting";
}

export function checksTile(verification: VerificationView | null, summary: TaskVerificationSummary | null | undefined,
  events: readonly TaskEvent[] = []): Omit<MissionTile, "name"> {
  const labels = verification?.checks.map(c => verificationCheckView(c).label);
  const n = (label: "passed" | "failed" | "skipped" | "blocked") => (labels ? labels.filter(l => l === label).length : summary?.checks[label] ?? 0);
  const word = verification ? verificationVerdict(verification).label : summary ? verificationSummaryLabel(summary) : null;
  if (!word) return { big: "None", sub: "Agentic OS ran none" };
  if (word === "in progress" && summary && waitingForChecks(events, summary.sessionId))
    return { big: "Waiting for a turn", sub: "Checks wait for another mission’s checks", tone: "wait" };
  if (word === "in progress") return { big: "Checking", sub: "Not finished yet", tone: "wait" };
  if (word === "interrupted") return { big: "No result", sub: "The checks were interrupted", tone: "wait" };
  if (word === "result unavailable") return { big: "No result", sub: "The checks left no result", tone: "wait" };
  const ran = n("passed") + n("failed") + n("blocked");
  const skipped = n("skipped") ? `, ${n("skipped")} skipped` : "";
  if (word === "failed") return { big: n("failed") ? `${n("failed")} failed` : "Failed", sub: `${n("passed")} of ${ran} passed${skipped}`, tone: "bad" };
  if (word === "blocked") {
    const why = verification?.checks.find(c => c.status === "blocked")?.summary.replace(/^blocked: /, "");
    return { big: "Blocked", sub: why || `${count(n("blocked"), "check")} could not run${skipped}`, tone: "wait" };
  }
  if (ran === 0 && verification?.checks.some(c => c.status === "skipped" && c.summary.includes("never run as the plane user for an agent task")))
    return { big: "Checks weren’t run", sub: "This mission ran as the restricted user", tone: "wait" };
  // A pass where every check was skipped checked nothing, so it doesn't claim one.
  if (ran === 0) return { big: "None", sub: "There was nothing to check" };
  return { big: `${n("passed")} of ${ran}`, sub: `Passed${skipped}`, tone: "good" };
}

function timeTile(detail: Pick<TaskDetail, "runs">, events: readonly TaskEvent[]): Omit<MissionTile, "name"> {
  const last = detail.runs.at(-1);
  if (!last) return { big: "Not started", sub: "Waiting to start" };
  if (!last.ended_at) return { big: "Running", sub: `Since ${new Date(last.started_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` };
  const spent = timeSpent(events, detail.runs);
  const ms = spent.reduce((all, s) => all + s.ms, 0);
  return { big: duration(ms), sub: ms >= 1000 ? `Mostly ${spent[0]!.kind.toLowerCase()}` : "From start to finish" };
}

function usageTile(runs: TaskDetail["runs"]): Omit<MissionTile, "name"> {
  const { input, output, costUsd } = usageTotals(runs);
  if (input === null && output === null) {
    return runs.length ? { big: "Not reported", sub: "The agent gave no token count" } : { big: "Estimate", sub: "What this is likely to take" };
  }
  const cost = costUsd === null ? "" : `, about $${costUsd.toFixed(costUsd < 1 ? 3 : 2)}`;
  return { big: compactNumber((input ?? 0) + (output ?? 0)), sub: `Tokens${cost}` };
}

function agentTile(runs: TaskDetail["runs"], chosen: string | null | undefined): Omit<MissionTile, "name"> {
  const last = runs.at(-1);
  if (!last) return chosen ? { big: agentName(chosen), sub: "Will run this" } : { big: "Not chosen", sub: "Chosen when it starts" };
  return { big: agentName(last.assistant_id), sub: takeover(runs)?.split(", so ")[1] ?? last.modelIdentity?.resolvedModelId ?? "Why it was chosen" };
}

/** Only the tiles that have something to say: a mission no agent has run has no time, changes or checks yet. */
export function missionTiles({ detail, events, verification, chosen }: {
  detail: Pick<TaskDetail, "runs" | "envelope" | "verification" | "repo_path" | "schedulerEvents">;
  events: readonly TaskEvent[]; verification: VerificationView | null;
  /** The assistant of the latest routing decision, for a mission no agent has run yet. */
  chosen: string | null | undefined;
}): MissionTile[] {
  const { runs, envelope } = detail;
  const files = envelope.artifacts.changedFiles;
  const tiles: MissionTile[] = [];
  if (runs.length || events.length || detail.schedulerEvents?.length) tiles.push({ name: "Time", ...timeTile(detail, events) });
  if (runs.length || envelope.constraints.length) {
    const more = files.length > 1 ? ` and ${files.length - 1} more` : "";
    tiles.push({ name: "Changes", big: files.length ? count(files.length, "file") : "None", sub: files.length ? `${fileName(files[0]!)}${more}` : "No files changed" });
  }
  if (runs.length || detail.verification) tiles.push({ name: "Checks", ...checksTile(verification, detail.verification, events) });
  tiles.push({ name: "Usage", ...usageTile(runs) }, { name: "Agent", ...agentTile(runs, chosen) },
    { name: "Setup", big: detail.repo_path ? fileName(detail.repo_path) : "No repository", sub: "Skills, tools and saved points" });
  return tiles;
}
