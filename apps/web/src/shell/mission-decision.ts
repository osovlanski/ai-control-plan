import type { TaskDetail, VerificationView } from "../api.js";
import { pausedLine, verificationCheckView } from "../orbital.js";
import { agentName } from "./chat-turn.js";

/**
 * Why a mission stopped and waits for you, and the one step that moves it on. Read from the plane's own pause kind;
 * nothing here is a second state. An approval in the middle of the work is not one of these: its own card asks it.
 */
export interface FinishedResult {
  kind: "result";
  /** The run whose result it is: a decision is about the result you read, not about a later one. */
  runId: string;
  assistantId: string;
  title: string;
  /** The checks that did not pass, by name and what each said. */
  checks: Array<{ name: string; said: string }>;
}
export interface Pause {
  kind: "pause";
  lead: string;
  rest: string;
  /** What the button does. None: the step is somewhere else, or belongs to another part of the page. */
  step: "retry" | "again" | "restart" | "handoff" | "compare" | "details" | null;
}

type Waiting = Pick<TaskDetail, "state" | "pause_kind" | "runs" | "wait" | "schedulerEnabled" | "retryStart">;

const AGAIN = new Set(["limit", "provider_unavailable", "no_candidate", "harness_error", "window_replan"]);
const PAUSES: Readonly<Record<string, [lead: string, rest: string, step?: Pause["step"]]>> = {
  limit: ["The agent is at its limit.", "Nothing is scheduled, so this one needs you."],
  provider_unavailable: ["The agent was not available.", "Nothing is scheduled, so this one needs you."],
  no_candidate: ["No agent could take this mission.", "Each one was at its limit, turned off or not fit for it."],
  harness_error: ["It stopped on an error.", "What was done so far is kept."],
  window_replan: ["The time it was planned for passed before it could start.", "Nothing is scheduled now."],
  dependency_failed: ["A mission it was waiting for did not finish.", "You can start this one without it.", "handoff"],
  dependency_unchanged: ["The part before it finished without changing any file.", "You can start this one anyway.", "again"],
  comparison_pending: ["Two results are ready.", "Read both and keep one.", "compare"],
  handoff_requested: ["The agent asked to hand this over.", "Another agent continues from what was done so far.", "handoff"],
  budget_exhausted: ["It used up its budget.", "It goes on only after its budget is raised in the settings file.", "details"],
  continuation_evidence_missing: ["It ran out of room and could not go on in a fresh session.", "Another agent can continue from what was done so far.", "handoff"],
  continuation_limit_reached: ["It ran out of room too many times.", "Another agent can continue from what was done so far.", "handoff"],
  continuation_no_progress: ["It ran out of room and was no longer moving on.", "Another agent can continue from what was done so far.", "handoff"],
  successor_immediately_critical: ["It ran out of room and could not go on in a fresh session.", "Another agent can continue from what was done so far.", "handoff"],
};

const firstLine = (text: string) => text.trim().split("\n")[0]!.trim();

/** What waits for you on a mission that stopped, or null while it runs, finished or asks for an approval. */
export function missionDecision(detail: Waiting, verification: VerificationView | null): FinishedResult | Pause | null {
  const { state, pause_kind: kind, runs } = detail;
  if (state !== "WAITING_INPUT" || !kind || kind === "approval_pending") return null;
  if (kind === "intervention_required" && detail.retryStart) {
    return { kind: "pause", lead: "The selected agent couldn’t start.", rest: "Try again when it’s available. Your model and permissions will stay the same.", step: "retry" };
  }
  const run = runs.at(-1);
  if (kind === "verification_failed" && run?.ended_at) {
    const unmet = (verification?.checks ?? []).filter(c => c.required && !["passed", "skipped"].includes(verificationCheckView(c).label));
    const blocked = unmet.length > 0 && unmet.every(c => verificationCheckView(c).label === "blocked");
    return { kind: "result", runId: run.id, assistantId: run.assistant_id,
      title: blocked ? "The work is finished, but its checks could not run" : "The work is finished, but its checks did not pass",
      checks: unmet.map(c => ({ name: c.name, said: firstLine(c.summary) })) };
  }
  // An agent that never reported back is still held by the plane, and only a restart lets it go.
  const step = PAUSES[kind]?.[2] ?? (kind === "harness_error" && run && !run.ended_at ? "restart" : AGAIN.has(kind) ? "again" : "handoff");
  const paused = pausedLine({ state, wait: detail.wait, schedulerEnabled: detail.schedulerEnabled, pauseKind: kind, assistant: run?.assistant_id });
  if (paused) return { kind: "pause", lead: paused.lead, rest: paused.rest, step };
  const [lead, rest] = PAUSES[kind] ?? ["It stopped and needs your help.", "Another agent can continue from what was done so far."];
  return { kind: "pause", lead: run ? lead.replace(/^The agent /, `${agentName(run.assistant_id)} `) : lead, rest, step };
}
