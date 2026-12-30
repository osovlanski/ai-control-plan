import { goalTitle } from "../goal-title.js";
import { useEffect, useRef, useState, type Ref } from "react";
import { NewTask, type NewTaskDraftHandle } from "../NewTask.js";
import { useBoard } from "../board/useBoard.js";
import { POLL_MS, startPolling } from "../board/poll.js";
import { useMissionSnapshot } from "../board/useMissionSnapshot.js";
import { executionRead, missionState, type Mission } from "../board/execution.js";
import { ContextReadout, QuotaReadout } from "../board/readouts.js";
import { contextPercent, describeState, latestRunVerification, modelIdentityView, observedModel, pausedLine, type PausedLine } from "../orbital.js";
import { MissionConversation, atChatEnd, showTurn } from "./MissionShell.js";
import { HowItGotHere } from "./HowItGotHere.js";
import { PauseNote } from "./DecisionCard.js";
import { missionDecision } from "./mission-decision.js";
import { FINISHED, noSteps } from "./chat-turn.js";
import { MissionsHome } from "./MissionsHome.js";
import { useWaitingPulls } from "./waiting-pulls.js";
import { failureWhy, useRunResult } from "../failure-why.js";
import { runModelWhy } from "../model-why.js";
import { FollowTrack } from "./FollowTrack.js";
import { RouteChip } from "./RouteChip.js";
import { ChatTurns, useChatThread } from "./ChatThread.js";
import { FINISHED_STATES } from "../chat-send.js";
import { FollowUpComposer } from "./FollowUpComposer.js";
import { DeliveryCommands, DeliveryStatus, useDeliveryCommand } from "./delivery.js";
import { api, type SessionInput } from "../api.js";

const destination = (id: string) => `#/shell/${encodeURIComponent(id)}`;

/** A second presentation of kernel records, not a second conversation store. */
export function StandaloneShell({ active, taskId, workspace, draftHandle }: {
  active: boolean;
  /** Keys what this browser has already seen; null while the name is read. */
  workspace: string | null;
  taskId?: string;
  draftHandle?: Ref<NewTaskDraftHandle>;
}) {
  const [revision, setRevision] = useState(0);
  const { tasks, error, loading } = useBoard(revision, active);
  const pulls = useWaitingPulls(active && !taskId);
  const refresh = () => setRevision(n => n + 1);
  // Capability discovery, not a guess: a plane with the session-input contract
  // disabled (the default) leaves the composer exactly as it shipped.
  const [sessionInput, setSessionInput] = useState(false);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void api.workspace()
      .then(w => { if (!disposed) setSessionInput(w.sessionInput?.enabled === true); })
      .catch(() => { if (!disposed) setSessionInput(false); });
    return () => { disposed = true; };
  }, [active]);
  return <div className={`standalone-shell${taskId ? " has-mission" : ""}`}>
    <section className="shell-workspace" aria-label="Mission workspace">
      <div hidden={!!taskId} className="shell-new-mission">
        <MissionsHome tasks={tasks} loading={loading} error={error} active={active && !taskId} workspace={workspace} onChanged={refresh} pulls={pulls} />
        <div className="shell-dock"><NewTask active={active && !taskId} draftHandle={draftHandle} onPreviewed={refresh} onStarted={id => { refresh(); window.location.hash = destination(id); }} /></div>
      </div>
      {active && taskId && <ShellMission key={taskId} taskId={taskId} revision={revision} onChanged={refresh} sessionInput={sessionInput} />}
    </section>
  </div>;
}

function ShellMission({ taskId, revision, onChanged, sessionInput }: {
  taskId: string; revision: number; onChanged: () => void; sessionInput: boolean;
}) {
  const { snapshot, error } = useMissionSnapshot(taskId, revision, true);
  // Re-read when this mission changes state, so the chat around it never lags the badge below.
  const chat = useChatThread(taskId, `${revision}:${snapshot?.detail.state ?? ""}`);
  const [details, setDetails] = useState(false);
  const lastRun = snapshot?.detail.runs.at(-1);
  const failed = snapshot?.detail.state === "FAILED";
  const result = useRunResult(lastRun?.id, failed);
  const turn = useRef<HTMLDivElement>(null);
  const closeDetails = () => {
    setDetails(false);
    const find = (selector: string) => turn.current?.querySelector<HTMLElement>(selector);
    (find(".live-details") ?? find(".live-toggle"))?.focus();
  };
  // Open on the answer: the end of this turn sits above the composer, or its start is at the top when it
  // is longer than the screen. Again when the mission finishes, unless you scrolled away to read.
  const finished = snapshot ? FINISHED.has(snapshot.detail.state) : null;
  const seen = useRef(false);
  const chatRead = chat.thread !== null;
  useEffect(() => {
    const el = turn.current;
    if (finished === null || !el) return;
    if (seen.current && !atChatEnd()) return;
    seen.current = true;
    showTurn(el);
  }, [finished, chatRead]);
  const controls = `#/missions/${encodeURIComponent(taskId)}`;
  if (error) return <div className="shell-mission-unavailable"><h1>Mission unavailable</h1><p role="alert">{error}. Execution and delivery state cannot be confirmed.</p>
    <button className="btn" onClick={onChanged}>Refresh mission</button><a className="btn" href="#/shell">New mission</a></div>;
  if (!snapshot) return <p role="status">Reading mission…</p>;
  const { detail } = snapshot;
  const failure = failed ? failureWhy(result, snapshot.events, lastRun?.id, detail.attachedApps) : null;
  const execution = executionRead(detail, snapshot.sessions);
  const task: Mission = { id: detail.id, goal: detail.goal, state: detail.state, phase: detail.activity_phase,
    profile: detail.profile, repoPath: detail.repo_path, createdAt: detail.created_at ?? "", updatedAt: "", execution };
  const runs = detail.runs.filter(r => !r.ended_at);
  const identities = runs.length ? runs : detail.runs.slice(-1);
  const route = snapshot.routing.at(-1);
  const context = snapshot.context;
  const occupancy = context?.status === "known" && context.observation?.effectiveWindowSource !== "unavailable" && context.observation
    ? contextPercent(context.observation) : undefined;
  const state = describeState(missionState(task));
  const paused = detail.active ? null : pausedLine({ state: detail.state, wait: detail.wait, schedulerEnabled: detail.schedulerEnabled, pauseKind: detail.pause_kind, assistant: detail.runs.at(-1)?.assistant_id });
  // What this mission waits for you to decide. The card of a finished result has its own words for what comes next.
  const waits = detail.active ? null : missionDecision(detail, latestRunVerification(snapshot.events, detail.verification ?? null, lastRun?.id));
  const agent = <div className="how-facts">
    <RouteChip route={route} />
    {identities.length ? identities.map(run => {
      const identity = modelIdentityView(run.modelIdentity, observedModel(snapshot.events, run.id));
      const why = runModelWhy(run, snapshot.routing);
      return <dl key={run.id}>
        <div><dt>{run.ended_at ? "Last assistant" : "Assistant"}</dt><dd>{run.assistant_id}</dd></div>
        <div><dt>Observed model</dt><dd>{identity.served}</dd></div>
        <div><dt>Requested model</dt><dd>{identity.requested}</dd></div>
        {why && <div><dt>Why this model</dt><dd>{why.short}{why.detail && <span className="how-why">{why.detail}</span>}</dd></div>}
        <div><dt>Session</dt><dd>{run.id} · {run.state}</dd></div>
      </dl>;
    }) : <p>No execution session recorded.</p>}
    <dl><div><dt>Mission</dt><dd>{detail.id}</dd></div></dl>
    <p className="fine-print">Your goal is what Agentic OS recorded when you asked; this record does not confirm the agent received it.</p>
  </div>;
  return <div className={`shell-mission${details ? " has-details" : ""}`}>
    <div className="shell-chat">
      <header className="shell-mission-bar shell-conversation-head">
        <h1 dir="auto" title={detail.goal}>{goalTitle(detail.goal)}</h1>
        {/* A finished answer speaks for itself; any other state is said here too, in view while you scroll. */}
        {detail.state !== "COMPLETED" && <span className={`badge tone-${state.tone}`} title={state.reason}>{state.label}</span>}
        <nav aria-label="Mission evidence"><a href={controls}>Open all</a></nav></header>
      {!!snapshot.unavailable.length && <p className="error" role="status">Unavailable reads: {snapshot.unavailable.join(", ")}.</p>}
      <div className="shell-chat-turns">
        <ChatTurns read={chat} taskId={detail.id} part="before" href={destination} />
        <div ref={turn} className="shell-current-turn">
          <MissionConversation task={task} snapshot={snapshot} failure={failure} onChanged={onChanged} detailsOpen={details}
            onToggleDetails={() => setDetails(open => !open)} />
          {occupancy !== undefined && occupancy >= 80 && !finished && <p className="shell-chat-note tone-human" role="status">The agent's context is {occupancy}% full. See Usage under All details before continuing.</p>}
          {/* The wait record outlives the wait: a mission that runs is not waiting. */}
          {waits?.kind === "pause" ? <PauseNote task={detail} pause={waits} href={controls} onChanged={onChanged} />
            : waits ? null
            : paused ? <PausedNote paused={paused} />
            : detail.wait && !finished && !detail.active && <p className="shell-chat-note tone-resource" role="status">Waiting: {detail.wait.reason}</p>}
          <FollowTrack taskId={detail.id} state={detail.state} changed={detail.envelope.artifacts.changedFiles.length} />
        </div>
        <ChatTurns read={chat} taskId={detail.id} part="after" href={destination} />
      </div>
    {/* D5a: a finished mission cannot take input, so a message continues its chat as a new mission.
        Only on a plane that serves conversations (2.42 adds conversationId to this read). */}
    {FINISHED_STATES.has(detail.state) && detail.conversationId !== undefined
      ? <div className="shell-dock shell-thread-dock"><NewTask conversation={{ id: detail.conversationId ?? detail.id, repoPath: detail.repo_path }}
        onPreviewed={onChanged} onStarted={id => { onChanged(); window.location.hash = destination(id); }} /></div>
      : waits && !runs.length ? null
      : <SessionInputs enabled={sessionInput} sessionId={runs[0]?.id} onStopped={onChanged}
        stopTaskId={detail.active || detail.state === "WAITING_RESOURCE" || detail.state === "ROUTING" ? detail.id : undefined} />}
    </div>
    {details && <HowItGotHere events={snapshot.events} finished={!!finished} noSteps={noSteps(detail.state)} failure={failure} summary={detail.verification}
      verification={latestRunVerification(snapshot.events, detail.verification ?? null, detail.runs.at(-1)?.id)}
      agent={agent} detailsHref={controls} onClose={closeDetails}
      usage={<><ContextReadout context={context} /><QuotaReadout scheduler={snapshot.scheduler} unavailable={snapshot.unavailable.includes("Scheduler status")} /></>} />}
  </div>;
}

/** Why a mission stopped at a limit and when it continues, or that it needs you. */
function PausedNote({ paused }: { paused: PausedLine }) {
  return <p className={`shell-chat-paused tone-${paused.row ? "neutral" : "human"}`} role="status">
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d={paused.row ? "M12 7v5l3 2M21 12a9 9 0 1 1-18 0a9 9 0 0 1 18 0" : "M12 7v6M12 17h.01M21 12a9 9 0 1 1-18 0a9 9 0 0 1 18 0"} /></svg>
    <span><b>{paused.lead}</b> {paused.rest}</span></p>;
}

/**
 * The follow-ups you addressed to this session, read back from the plane's own
 * ledger rather than remembered by this browser — so a reload, a second tab and
 * a scheduler-owned redelivery all show the same truth.
 *
 * With the capability off (the default) nothing is read, and one line says when
 * the person can write again.
 */
function SessionInputs({ enabled, sessionId, stopTaskId, onStopped }: {
  enabled: boolean; sessionId?: string; stopTaskId?: string; onStopped: () => void;
}) {
  const [inputs, setInputs] = useState<SessionInput[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision(n => n + 1);
  useEffect(() => {
    if (!enabled || !sessionId) return;
    let disposed = false;
    // Polled, because delivery state also changes without this browser acting:
    // the scheduler redelivers a queued message when its condition clears.
    const load = async () => {
      try {
        const page = await api.sessionInputs(sessionId);
        if (!disposed) { setInputs(page.inputs); setError(null); }
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : String(e));
      }
    };
    const poller = startPolling(load, POLL_MS);
    return () => { disposed = true; poller.stop(); };
  }, [enabled, sessionId, revision]);
  return <>
    {enabled && sessionId && <SessionInputTranscript inputs={inputs} error={error} onChanged={reload} />}
    <FollowUpComposer enabled={enabled} sessionId={sessionId} inputs={inputs} onSent={reload}
      stopTaskId={stopTaskId} onStopped={onStopped} />
  </>;
}

function SessionInputTranscript({ inputs, error, onChanged }: {
  inputs: SessionInput[]; error: string | null; onChanged: () => void;
}) {
  const { busy, error: commandError, run } = useDeliveryCommand(onChanged);
  if (error) return <p className="error" role="alert">Can't load your replies: {error}. Anything you sent is still recorded.</p>;
  if (!inputs.length) return null;
  return <section className="shell-inputs" aria-label="Your replies">
    {inputs.map(input => <article key={input.id} className="chat-turn chat-turn-user shell-input">
      <strong className="sr-only">You · {new Date(input.createdAt).toLocaleTimeString()}{(input.generation ?? 1) > 1 && ` · retry ${input.generation}`}</strong>
      <div className="chat-request"><p dir="auto">{input.text}</p></div>
      <DeliveryStatus input={input} />
      <div className="shell-input-actions"><DeliveryCommands input={input} busy={busy} run={run} /></div>
    </article>)}
    {commandError && <p className="error" role="alert">Refused: {commandError}. Nothing changed.</p>}
  </section>;
}
