import { goalTitle } from "../goal-title.js";
import { describeState, nextStep } from "../orbital.js";
import { executionRead, missionState, type Mission } from "./execution.js";
import type { Snapshot } from "./useMissionSnapshot.js";
import { answeringEvents, chatTurn } from "../shell/chat-turn.js";
import { RichText } from "../shell/RichText.js";
import { StatusDot } from "../ui.js";

const ATTENTION = ["WAITING_INPUT", "AWAITING_APPROVAL", "LIMIT_PAUSED"];

/**
 * Orbit's card: one mission and one next action. Everything here is read from the same board state
 * the rest of the Overview uses; nothing is recomputed from the kernel.
 */
export function CalmOverview({ tasks, current, snapshot, loading, error, onSelect, onOpen, onNewMission }: {
  tasks: Mission[]; current: Mission | undefined; snapshot: Snapshot | null;
  loading: boolean; error: string | null;
  onSelect: (id: string) => void; onOpen: (id: string) => void; onNewMission: () => void;
}) {
  const unread = loading || (!!error && tasks.length === 0);
  if (!current) {
    return <section className="calm-overview" aria-label="Current mission">
      <span className="eyebrow">{loading ? "Connecting" : "Ready"}</span>
      <h2>{loading ? "Reading your workspace…" : error ? "Mission state unavailable" : tasks.length ? "No matching missions" : "Your first mission starts here."}</h2>
      <p className="calm-reason">{loading ? "Reading missions and provider state from the local plane."
        : error ? "The task read failed. Mission state will appear when the connection recovers."
        : tasks.length ? "Clear the filter or the search to see the rest."
        : "Describe a goal. The router previews which assistant it would choose, and why, before anything runs."}</p>
      {!loading && !error && <div className="calm-actions"><button type="button" className="btn btn-primary" onClick={onNewMission}>Describe a goal</button></div>}
    </section>;
  }

  const live = snapshot?.detail.id === current.id ? snapshot : null;
  const state = live ? missionState({ state: live.detail.state, execution: executionRead(live.detail, live.sessions) }) : missionState(current);
  const pauseKind = (live?.detail as { pause_kind?: string | null } | undefined)?.pause_kind;
  const described = describeState(state, pauseKind);
  const needsYou = ATTENTION.includes(state);
  const others = tasks.filter(t => ATTENTION.includes(missionState(t)) && t.id !== current.id);
  // A scheduler wait says when it wakes, which only the mission's own read knows.
  const next = !live && state === "WAITING_RESOURCE" ? "Waiting for the scheduler." : nextStep({
    state, wait: live?.detail.wait, schedulerEnabled: live?.detail.schedulerEnabled !== false,
    assistant: live ? executionRead(live.detail, live.sessions).assistants.join(", ") || undefined : undefined,
    pauseKind, resourceWait: live?.detail.resourceWait ?? null,
  });
  const finished = state === "COMPLETED" || state === "FAILED";
  const answer = live && state === "COMPLETED" ? chatTurn(answeringEvents(live.events, live.detail.runs), true).reply?.text ?? null : null;
  const action = needsYou ? "Review and decide" : state === "RUNNING" || state === "ROUTING" ? "Watch this mission" : "Open mission";

  return <section className={`calm-overview calm-${described.tone}`} aria-label="Current mission">
      <div className="calm-top">
        <span className="eyebrow">{needsYou ? "Needs you" : finished ? "Latest result" : "Current mission"}</span>
        <span className={`badge has-status-dot tone-${described.tone}`}><StatusDot state={state} pauseKind={pauseKind} />{described.label}</span>
      </div>
      <h2 dir="auto" title={current.goal}>{goalTitle(current.goal)}</h2>
      {answer ? <div className="calm-answer"><RichText text={answer} /></div> : <p className="calm-reason">{next}</p>}
      <div className="calm-actions">
        <button type="button" className="btn btn-primary" onClick={() => onOpen(current.id)} disabled={unread}>{action}</button>
        {others.length > 0 && <button type="button" className="btn" onClick={() => onSelect(others[0]!.id)}>
          {others.length === 1 ? "1 more mission needs you" : `${others.length} more missions need you`}
        </button>}
      </div>
      {!unread && error && <p className="calm-stale">Last successful snapshot</p>}
    </section>;
}
