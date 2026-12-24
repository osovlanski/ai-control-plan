import { missionState, type Mission } from "../board/execution.js";
import { needsYouCounts } from "./NeedsYouBadge.js";
import { nextStep } from "./MissionShell.js";

const ATTENTION = new Set(["AWAITING_APPROVAL", "WAITING_INPUT", "LIMIT_PAUSED"]);

/**
 * One line above the Missions composer, only while something waits on you: the first such mission,
 * what it waits for, a way in, and how many more there are. It sorts the read Missions already holds
 * (the same plane task stage as the top-bar badge), so it adds no read and no state of its own.
 * A failed or pending read shows nothing: it cannot vouch that nothing needs you.
 */
export function NeedsYouRow({ tasks, loading, error }: { tasks: readonly Mission[]; loading: boolean; error: string | null }) {
  if (loading || error) return null;
  const [first, ...rest] = needsYouCounts(tasks).needsYou;
  if (!first) return null;
  const state = missionState(first);
  // The plane's stage says it needs you; say what for when the effective state names it, and never
  // borrow a running or unknown label for a mission that is waiting on you.
  const waitingFor = ATTENTION.has(state) ? nextStep(state, "Needs you") : "Needs you";
  return <section className="shell-needs-you" aria-label="Needs you">
    <span className="status-dot status-waiting" aria-hidden="true" />
    <span className="shell-needs-you-state">{waitingFor}</span>
    <span className="shell-needs-you-sep" aria-hidden="true">·</span>
    <strong dir="auto" title={first.goal}>{first.goal}</strong>
    <a className="btn shell-needs-you-open" href={`#/shell/${encodeURIComponent(first.id)}`}
      aria-label={`Review: ${first.goal}`}>Review</a>
    {rest.length > 0 && <a className="shell-needs-you-more" href="#/overview"
      aria-label={`${rest.length} more ${rest.length === 1 ? "mission needs" : "missions need"} you. Open Overview`}>+{rest.length} more</a>}
  </section>;
}
