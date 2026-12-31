/**
 * One poll: read the plane, decide what is new, send it, record it. Pure of timers, so the loop in
 * main.ts and the tests drive it the same way.
 *
 * - A task whose stage is `needs-you` is announced once per stage rule (`awaiting-approval`,
 *   `waiting-input`, `limit-paused`). Its key is dropped once the task leaves `needs-you`, so a later
 *   return is announced again.
 * - A finished mission whose pull request waits for the owner (`follow`, API 2.87) is announced the same way: once when all
 *   its checks passed (`pull-request-ready`), and once when it needs the owner for another reason (`pull-request`).
 * - A `limit-paused` task that leaves and re-enters `needs-you` is announced again only after
 *   `limitPausedCooldownMs` since its last `limit-paused` message (a usage limit that re-pauses a task
 *   after every cooldown would otherwise push each time).
 * - A morning report is announced once per Autopilot window, when the plane reports it closed.
 * - Only the sinks that have not yet taken a message are tried; a key is recorded per sink, so a
 *   failed sink is retried alone and a working one never repeats.
 */
import type { PlaneReader, ReportView } from "./plane.js";
import { pruneLimitPaused, pruneReports, type NotifierState } from "./state.js";
import type { Message, Sink } from "./sinks.js";

export interface PollDeps {
  plane: PlaneReader;
  sinks: readonly Sink[];
  state: NotifierState;
  notify: { needsYou: boolean; morningReport: boolean };
  webBaseUrl?: string;
  /**
   * Per-task quiet window for `limit-paused`: a task that re-enters it inside this many ms of its last
   * `limit-paused` message is not announced again. 0 or absent switches it off.
   */
  limitPausedCooldownMs?: number;
  now: () => Date;
  log: (line: string) => void;
  /**
   * Called after every change to `state`, before the next plane read or send, so a record never
   * waits on a later step that can fail. main.ts writes the state file here.
   */
  persist?: () => void;
}

export interface PollResult {
  sent: Array<{ key: string; sink: string }>;
  failed: Array<{ key: string; sink: string; error: string }>;
  /** True when the state changed and should be written. */
  changed: boolean;
}

const RULE_TEXT: Record<string, string> = {
  "awaiting-approval": "an approval is waiting",
  "waiting-input": "it is waiting for your input",
  "limit-paused": "it is paused at a usage limit",
  "pull-request-ready": "all checks of its pull request passed, and it waits for your merge",
  "pull-request": "its pull request can't go on without you",
};

/**
 * An awaiting-approval message links to the mission opened on its pending approval
 * (`#/missions/<id>/approval`). The link names no approval: the notifier's `tasks.read` credential does
 * not reach approval IDs, and the Web shows whichever approval is pending. It never answers one.
 */
const linkSuffix = (rule: string): string => (rule === "awaiting-approval" ? "/approval" : "");

/** IDs and rules come from the plane; keep them to a safe charset before they reach a message. */
const safeToken = (s: string): string => s.replace(/[^A-Za-z0-9_.:-]/g, "?").slice(0, 80);

export function needsYouMessage(taskId: string, rule: string, webBaseUrl?: string): Message {
  const id = safeToken(taskId);
  const r = safeToken(rule);
  return {
    title: `aos: task ${id} needs you`,
    body: `Task ${id} needs you: ${RULE_TEXT[rule] ?? r}.`,
    ...(webBaseUrl ? { link: `${webBaseUrl}/#/missions/${encodeURIComponent(taskId)}${linkSuffix(rule)}` } : {}),
    priority: rule === "awaiting-approval" ? "high" : "default",
    tags: ["aos", r],
  };
}

export function reportMessage(report: ReportView, webBaseUrl?: string): Message {
  const w = report.window!;
  const outcomes = Object.entries(report.outcomes)
    .filter(([, n]) => typeof n === "number")
    .map(([k, n]) => `${safeToken(k)} ${n}`)
    .join(", ");
  const lines = [
    `Autopilot window ${safeToken(w.id)} closed.`,
    `Attempts: ${report.attempts.length}${outcomes ? ` (${outcomes})` : ""}.`,
    `Unresolved effects: ${report.unresolvedEffects.length}.`,
    `Autopilot: ${safeToken(report.autopilot.status)}${report.autopilot.stopReason ? ` (${safeToken(report.autopilot.stopReason)})` : ""}.`,
    "Read it with: aos autopilot report",
  ];
  return {
    title: "aos: morning report ready",
    body: lines.join("\n"),
    ...(webBaseUrl ? { link: `${webBaseUrl}/` } : {}),
    priority: report.unresolvedEffects.length > 0 ? "high" : "default",
    tags: ["aos", "morning-report"],
  };
}

async function deliver(key: string, rule: string, message: Message, d: PollDeps, result: PollResult): Promise<void> {
  const entry = d.state.sent[key];
  const done = new Set(entry && entry.rule === rule ? entry.sinks : []);
  const todo = d.sinks.filter((s) => !done.has(s.name));
  if (todo.length === 0) return;
  for (const sink of todo) {
    try {
      await sink.send(message);
      done.add(sink.name);
      result.sent.push({ key, sink: sink.name });
      d.log(`sent ${key} (${rule}) via ${sink.name}`);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      result.failed.push({ key, sink: sink.name, error });
      d.log(`FAILED ${key} (${rule}) via ${sink.name}: ${error}`);
    }
  }
  if (done.size > 0) {
    const at = d.now().toISOString();
    d.state.sent[key] = { rule, sinks: [...done].sort(), at };
    if (rule === "limit-paused" && key.startsWith("task:") && (d.limitPausedCooldownMs ?? 0) > 0) {
      (d.state.limitPausedAt ??= {})[key.slice(5)] = at;
    }
    result.changed = true;
    d.persist?.();
  }
}

export async function pollOnce(d: PollDeps): Promise<PollResult> {
  const result: PollResult = { sent: [], failed: [], changed: false };

  if (d.notify.needsYou) {
    const tasks = await d.plane.tasks();
    const needing = new Map<string, string>();
    // The plane takes `place.laterUntil` off when the time comes or the mission needs something new; then it is announced again.
    for (const t of tasks) {
      if (t.place?.laterUntil) continue;
      if (t.stage?.value === "needs-you") needing.set(t.id, t.stage.rule);
      else if (t.follow) needing.set(t.id, t.follow.reason === "ready" ? "pull-request-ready" : "pull-request");
    }
    for (const key of Object.keys(d.state.sent)) {
      if (key.startsWith("task:") && !needing.has(key.slice(5))) { delete d.state.sent[key]; result.changed = true; }
    }
    if (result.changed) d.persist?.();
    const cooldownMs = d.limitPausedCooldownMs ?? 0;
    if (cooldownMs > 0 && pruneLimitPaused(d.state, d.now(), cooldownMs)) { result.changed = true; d.persist?.(); }
    for (const [id, rule] of needing) {
      const key = `task:${id}`;
      if (rule === "limit-paused" && cooldownMs > 0 && d.state.sent[key]?.rule !== rule) {
        const last = Date.parse(d.state.limitPausedAt?.[id] ?? "");
        if (Number.isFinite(last) && d.now().getTime() - last < cooldownMs) {
          // Recorded for every sink, so the task is not announced when the window lapses while it stays paused.
          d.state.sent[key] = { rule, sinks: d.sinks.map((s) => s.name).sort(), at: d.now().toISOString(), suppressed: true };
          result.changed = true;
          d.persist?.();
          d.log(`held ${key} (${rule}): announced ${d.state.limitPausedAt![id]}, inside the ${cooldownMs / 60_000} min cooldown`);
          continue;
        }
      }
      await deliver(key, rule, needsYouMessage(id, rule, d.webBaseUrl), d, result);
    }
  }

  if (d.notify.morningReport) {
    const report = await d.plane.report();
    if (report.window?.closed) await deliver(`report:${report.window.id}`, "closed", reportMessage(report, d.webBaseUrl), d, result);
    const before = Object.keys(d.state.sent).length;
    pruneReports(d.state);
    if (Object.keys(d.state.sent).length !== before) { result.changed = true; d.persist?.(); }
  }

  return result;
}
