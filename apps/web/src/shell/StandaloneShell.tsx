import { useEffect, useRef, useState, type Ref } from "react";
import { NewTask, type NewTaskDraftHandle } from "../NewTask.js";
import { useBoard } from "../board/useBoard.js";
import { POLL_MS, startPolling } from "../board/poll.js";
import { useMissionSnapshot } from "../board/useMissionSnapshot.js";
import { executionRead, missionState, type Mission } from "../board/execution.js";
import { ContextReadout, QuotaReadout } from "../board/readouts.js";
import { OrbitalField } from "../board/OrbitalField.js";
import { actualLifecycle, contextPercent, describeState, fieldPulse, latestRunVerification, modelIdentityView, observedModel } from "../orbital.js";
import { MissionConversation } from "./MissionShell.js";
import { HowItGotHere } from "./HowItGotHere.js";
import { FINISHED } from "./chat-turn.js";
import { MissionHistory } from "./MissionHistory.js";
import { NeedsYouRow } from "./NeedsYouRow.js";
import { RouteChip } from "./RouteChip.js";
import { ChatTurns, useChatThread } from "./ChatThread.js";
import { FINISHED_STATES } from "../chat-send.js";
import { FollowUpComposer } from "./FollowUpComposer.js";
import { DeliveryCommands, DeliveryStatus, useDeliveryCommand } from "./delivery.js";
import { api, type SessionInput } from "../api.js";

const destination = (id: string) => `#/shell/${encodeURIComponent(id)}`;

/** A second presentation of kernel records, not a second conversation store. */
export function StandaloneShell({ active, taskId, draftHandle }: {
  active: boolean;
  taskId?: string;
  draftHandle?: Ref<NewTaskDraftHandle>;
}) {
  const [revision, setRevision] = useState(0);
  const { tasks, error, loading } = useBoard(revision, active);
  const refresh = () => setRevision(n => n + 1);
  // Capability discovery, not a guess: a plane with the session-input contract
  // disabled (the default) leaves the composer exactly as it shipped.
  const [sessionInput, setSessionInput] = useState(false);
  // The same read names the workspace that keys the history's per-browser pins ("" if it failed).
  const [workspace, setWorkspace] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void api.workspace()
      .then(w => { if (!disposed) { setSessionInput(w.sessionInput?.enabled === true); setWorkspace(w.workspace ?? ""); } })
      .catch(() => { if (!disposed) { setSessionInput(false); setWorkspace(current => current ?? ""); } });
    return () => { disposed = true; };
  }, [active]);
  // On a phone an open mission owns the screen: the history waits behind a button in its header.
  const [historyOpen, setHistoryOpen] = useState(false);
  useEffect(() => setHistoryOpen(false), [taskId]);
  return <div className={`standalone-shell${taskId ? " has-mission" : ""}${historyOpen ? " is-history-open" : ""}`}>
    <MissionHistory tasks={tasks} loading={loading} error={error} taskId={taskId} workspace={workspace}
      onClose={historyOpen ? () => setHistoryOpen(false) : undefined} />
    <section className="shell-workspace" aria-label="Mission workspace">
      <div hidden={!!taskId} className="shell-new-mission">
        <div className="shell-welcome"><h1>What are we working on?</h1>
          <p>Write what you want done. Agentic OS picks an AI agent, runs it, and brings the answer back here.</p></div>
        {/* The needs-you line rides in the dock, so it stays on screen with the composer at every width. */}
        <div className="shell-dock"><NeedsYouRow tasks={tasks} loading={loading} error={error} /><NewTask active={active && !taskId} draftHandle={draftHandle} onPreviewed={refresh} onStarted={id => { refresh(); window.location.hash = destination(id); }} /></div>
      </div>
      {active && taskId && <ShellMission key={taskId} taskId={taskId} revision={revision} onChanged={refresh} sessionInput={sessionInput}
        historyOpen={historyOpen} onHistory={() => setHistoryOpen(true)} />}
    </section>
  </div>;
}

function ShellMission({ taskId, revision, onChanged, sessionInput, historyOpen, onHistory }: {
  taskId: string; revision: number; onChanged: () => void; sessionInput: boolean; historyOpen: boolean; onHistory: () => void;
}) {
  const { snapshot, error } = useMissionSnapshot(taskId, revision, true);
  // Re-read when this mission changes state, so the chat around it never lags the badge below.
  const chat = useChatThread(taskId, `${revision}:${snapshot?.detail.state ?? ""}`);
  const [orbit, setOrbit] = useState(false);
  const [details, setDetails] = useState(false);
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
    const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 240;
    if (seen.current && !atEnd) return;
    seen.current = true;
    // A pending approval leads the turn and must stay on screen, so nothing scrolls past it.
    if (el.querySelector(".shell-approval")) return;
    el.scrollIntoView({ block: el.offsetHeight > window.innerHeight * 0.6 ? "start" : "end" });
  }, [finished, chatRead]);
  const controls = `#/missions/${encodeURIComponent(taskId)}`;
  if (error) return <div className="shell-mission-unavailable"><h1>Mission unavailable</h1><p role="alert">{error}. Execution and delivery state cannot be confirmed.</p>
    <button className="btn" onClick={onChanged}>Refresh mission</button><a className="btn" href="#/shell">New mission</a></div>;
  if (!snapshot) return <p role="status">Reading mission…</p>;
  const { detail } = snapshot;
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
  const agent = <div className="how-facts">
    <RouteChip route={route} />
    {identities.length ? identities.map(run => {
      const identity = modelIdentityView(run.modelIdentity, observedModel(snapshot.events, run.id));
      return <dl key={run.id}>
        <div><dt>{run.ended_at ? "Last assistant" : "Assistant"}</dt><dd>{run.assistant_id}</dd></div>
        <div><dt>Observed model</dt><dd>{identity.served}</dd></div>
        <div><dt>Requested model</dt><dd>{identity.requested}</dd></div>
        <div><dt>Session</dt><dd>{run.id} · {run.state}</dd></div>
      </dl>;
    }) : <p>No execution session recorded.</p>}
    <dl><div><dt>Mission</dt><dd>{detail.id}</dd></div></dl>
    <p className="fine-print">Your goal is what Agentic OS recorded when you asked; this record does not confirm the agent received it.</p>
    <details className="shell-orbit" onToggle={e => setOrbit(e.currentTarget.open)}><summary>Orbit · this mission</summary>
      {orbit && <div className="orbit-field"><OrbitalField tasks={[task]} totalTasks={1} selectedId={task.id} onSelect={() => undefined}
        pulse={fieldPulse([task])} satellites={snapshot.assistants.filter(a => execution.assistants.includes(a.id)).map(assistant => ({ assistant, executing: true, cooling: false }))}
        models={[]} actual={{ assistantId: execution.assistants[0] ?? route?.chosen ?? null, modelSelector: null,
          running: execution.assistants.length > 0, lifecycle: actualLifecycle(missionState(task)) }}
        readAvailable={!snapshot.unavailable.includes("Sessions")} registerHref={controls} registerLabel="Mission details" /></div>}
    </details>
  </div>;
  return <div className={`shell-mission${details ? " has-details" : ""}`}>
    <div className="shell-chat">
      <header className="shell-mission-bar shell-conversation-head">
        <button type="button" className="shell-history-open" aria-label="Past missions" aria-expanded={historyOpen} onClick={onHistory}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10" /></svg></button>
        <h1 dir="auto" title={detail.goal}>{detail.goal}</h1>
        {/* A finished answer speaks for itself; any other state is said here too, in view while you scroll. */}
        {detail.state !== "COMPLETED" && <span className={`badge tone-${state.tone}`} title={state.reason}>{state.label}</span>}
        <nav aria-label="Mission evidence"><a href={controls}>Mission details</a></nav></header>
      {!!snapshot.unavailable.length && <p className="error" role="status">Unavailable reads: {snapshot.unavailable.join(", ")}.</p>}
      <div className="shell-chat-turns">
        <ChatTurns read={chat} taskId={detail.id} part="before" href={destination} />
        <div ref={turn} className="shell-current-turn">
          <MissionConversation task={task} snapshot={snapshot} onChanged={onChanged} detailsOpen={details}
            onToggleDetails={() => setDetails(open => !open)} />
          {occupancy !== undefined && occupancy >= 80 && !finished && <p className="shell-chat-note tone-human" role="status">The agent's context is {occupancy}% full. See Usage under All details before continuing.</p>}
          {/* The wait record outlives the wait: a mission that runs is not waiting. */}
          {detail.wait && !finished && !detail.active && <p className="shell-chat-note tone-resource" role="status">Waiting: {detail.wait.reason}</p>}
          {detail.state === "LIMIT_PAUSED" && <p className="shell-chat-note tone-limit" role="status">Paused at a usage limit. Mission details shows when it can continue.</p>}
        </div>
        <ChatTurns read={chat} taskId={detail.id} part="after" href={destination} />
      </div>
    {/* D5a: a finished mission cannot take input, so a message continues its chat as a new mission.
        Only on a plane that serves conversations (2.42 adds conversationId to this read). */}
    {FINISHED_STATES.has(detail.state) && detail.conversationId !== undefined
      ? <div className="shell-dock shell-thread-dock"><NewTask conversation={{ id: detail.conversationId ?? detail.id, repoPath: detail.repo_path }}
        onPreviewed={onChanged} onStarted={id => { onChanged(); window.location.hash = destination(id); }} /></div>
      : <SessionInputs enabled={sessionInput} sessionId={runs[0]?.id} onStopped={onChanged}
        stopTaskId={detail.active || detail.state === "WAITING_RESOURCE" || detail.state === "ROUTING" ? detail.id : undefined} />}
    </div>
    {details && <HowItGotHere events={snapshot.events} finished={!!finished} summary={detail.verification}
      verification={latestRunVerification(snapshot.events, detail.verification ?? null, detail.runs.at(-1)?.id)}
      agent={agent} detailsHref={controls} onClose={closeDetails}
      usage={<><ContextReadout context={context} /><QuotaReadout scheduler={snapshot.scheduler} unavailable={snapshot.unavailable.includes("Scheduler status")} /></>} />}
  </div>;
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
