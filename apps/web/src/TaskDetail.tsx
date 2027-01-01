import { goalTitle } from "./goal-title.js";
import { MISSION_IDEAS_PATH } from "./shell/routes.js";
import { ApprovalCard, type ApprovalAnswer } from "./shell/ApprovalCard.js";
import { ComparedResults } from "./shell/ComparedResults.js";
import { DecisionCard, PauseNote } from "./shell/DecisionCard.js";
import { MissionNote } from "./shell/MissionNote.js";
import { agentName } from "./agent-name.js";
import { isCompared } from "./shell/compared.js";
import { missionDecision } from "./shell/mission-decision.js";
import { FoldedRequest, RichText } from "./shell/RichText.js";
import { OpenChapters } from "./shell/Chapters.js";
import { Tube } from "./shell/Tube.js";
import { missionChapters, splitLead } from "./shell/chapters.js";
import { liveSteps } from "./shell/live-steps.js";
import { FINISHED, chatTurn } from "./shell/chat-turn.js";
import { missionTiles, timeSpent, type TileName } from "./mission-tiles.js";
import { AgentPanel, ChangesPanel, ChecksPanel, Fold, SetupPanel, TimePanel, UsagePanel } from "./MissionPanels.js";
import { Restart, namesRestartRoute, useRestartOffered } from "./Restart.js";
import { WaitingSummary } from "./WaitingSummary.js";
import { failureWhy, useRunResult } from "./failure-why.js";
import { HeldPart, isHeldPart } from "./HeldPart.js";
import { TaskPlan } from "./TaskPlan.js";
import { TaskReviews } from "./TaskReviews.js";
import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { answerFailure, fromStream, liveSessions, mergeEvents, pendingApproval, type PendingApproval, type StreamEvent } from "./task-reconcile.js";
import {
  api,
  type Comparison,
  type SessionDetail,
  type SessionSummary,
  type TaskDetail as Detail,
  type TaskEvent,
} from "./api.js";
import { CompositionPanel } from "./Composition.js";
import { Button, MissionState } from "./ui.jsx";
import { apiUrl } from "./api-origin.js";
import { latestRunVerification } from "./orbital.js";

interface Notice {
  level: "info" | "warn";
  text: string;
  at: string;
}

/** Mounted on open; wait for the capability read before allowing the legacy probe. */
export function WorkspaceCompositionPanel(props: ComponentProps<typeof CompositionPanel>) {
  const [enabled, setEnabled] = useState<boolean | undefined | "loading">("loading");
  useEffect(() => {
    let active = true;
    void api.workspace().then(
      (workspace) => { if (active) setEnabled(workspace.composer?.enabled); },
      () => { if (active) setEnabled(undefined); },
    );
    return () => { active = false; };
  }, []);

  if (enabled === "loading") return <p role="status" className="fine-print">Reading…</p>;
  if (enabled === false) {
    return <div role="status"><h3>Added for this mission</h3><p>No skills or tools were added.</p>
      <p className="fine-print">The Composer is off for this workspace (<code>composer.enabled</code> is false), so this task has no composition revision and runs on routing alone.</p></div>;
  }
  return <CompositionPanel {...props} />;
}

export function openTaskEventStream(
  taskId: string,
  onMessage: (message: MessageEvent<string>) => void,
  handlers: { onOpen?: () => void; onError?: (source: EventSource) => void } = {},
): EventSource {
  const source = new EventSource(apiUrl(`/api/tasks/${encodeURIComponent(taskId)}/events/stream`), { withCredentials: true });
  let probed = false;
  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED && !probed) {
      probed = true;
      void api.workspace().catch(() => undefined);
    }
    handlers.onError?.(source);
  };
  if (handlers.onOpen) source.onopen = handlers.onOpen;
  source.onmessage = onMessage;
  return source;
}

/** Reopen backoff after the browser gives up on a stream (it retries a CONNECTING one itself). */
const REOPEN_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

export function TaskDetail({ taskId, onBack, focusApproval = false }: { taskId: string; onBack: () => void; focusApproval?: boolean }) {
  const [eventError, setEventError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [state, setState] = useState<string>("");
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  // Approve-once: the request in flight from this tab, and the requests this tab has answered.
  // Both are refs so a double tap inside one render frame still sees the first press.
  const [answering, setAnswering] = useState<string | null>(null);
  const [approvalNote, setApprovalNote] = useState<string | null>(null);
  // The notifier's link opens the mission on its pending approval: scroll to it and focus the card
  // (not a button), once per request, so a stray Enter can never answer it.
  const approvalCard = useRef<HTMLDivElement>(null);
  const focusedApproval = useRef<string | null>(null);
  const loaded = detail !== null;
  useEffect(() => {
    if (!focusApproval || !approval || focusedApproval.current === approval.requestId) return;
    const card = approvalCard.current;
    if (!card) return;
    focusedApproval.current = approval.requestId;
    card.scrollIntoView?.({ block: "center" });
    card.focus({ preventScroll: true });
    // `loaded`: the stream can deliver the approval before the task is read, and the card renders only after it.
  }, [focusApproval, approval, loaded]);
  const inFlight = useRef(new Set<string>());
  const answeredHere = useRef(new Set<string>());
  // Bumped by every stream approval frame, so a durable read that started earlier cannot clear it.
  const streamApprovals = useRef(0);
  const resyncs = useRef(0);
  const refreshGeneration = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const [routing, setRouting] = useState<Awaited<ReturnType<typeof api.routing>>>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [handoffs, setHandoffs] = useState<
    Array<{ id: string; trigger: string; at: string; from_assistant: string | null; to_assistant: string | null }>
  >([]);
  const [checkpoints, setCheckpoints] = useState<
    Array<{ id: string; reason: string; at: string; gitRef: string | null }>
  >([]);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const sessionsTaskId = useRef(taskId);
  const [session, setSession] = useState<SessionDetail | null>(null);
  const selectedSessionId = useRef<string | null>(null);
  const [sessionActionError, setSessionActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The open tile. None on arrival: the answer and the work come first. */
  const [tab, setTab] = useState<TileName | null>(null);
  const restartOffered = useRestartOffered(readError ? null : taskId, state, sessions);
  const restartControl = restartOffered && <Restart key={restartOffered.key} taskId={taskId} busy={busy || answering !== null || refreshing || restartOffered.checking} onRestart={() => {
    setBusy(true);
    void api.restart(taskId).then(refresh).catch((e: Error) => setSessionActionError(e.message)).finally(() => setBusy(false));
  }} />;
  const timelineRef = useRef<HTMLDivElement>(null);

  /**
   * Durable reconcile (B1): `/events` merged by `(run, seq)`, and the pending approval replaced by
   * what the sessions' approval rows (or, for legacy runs, the events) say now. The newest call
   * wins; an older read that lands late is dropped.
   */
  const reconcile = () => {
    const generation = ++resyncs.current;
    const approvalsSeen = streamApprovals.current;
    void Promise.allSettled([api.events(taskId), api.sessions(taskId), api.task(taskId)]).then(async ([rows, runs, task]) => {
      const sessionList = runs.status === "fulfilled" ? runs.value : [];
      const details = await Promise.allSettled(liveSessions(sessionList).map(s => api.session(s.sessionId)));
      if (generation !== resyncs.current) return;
      if (rows.status === "fulfilled") {
        setEventError(null);
        setEvents(prev => mergeEvents(prev, rows.value));
      } else setEventError("Mission event read unavailable");
      if (rows.status !== "fulfilled" || runs.status !== "fulfilled" || task.status !== "fulfilled" || details.some(d => d.status === "rejected")) return;
      const current = pendingApproval({
        state: task.value.state,
        events: rows.value,
        sessions: sessionList,
        sessionDetails: details.flatMap(d => (d.status === "fulfilled" ? [d.value] : [])),
      });
      const shown = current && !answeredHere.current.has(current.requestId) ? current : null;
      // A stream approval that arrived while this read was in flight is newer than its answer.
      if (!shown && approvalsSeen !== streamApprovals.current) return;
      setApproval(shown);
    });
  };

  const refresh = () => {
    const generation = ++refreshGeneration.current;
    // Block restart from the start of the refresh, before the new session list reaches the audit reader.
    setRefreshing(true);
    reconcile();
    void Promise.allSettled([api.task(taskId), api.routing(taskId), api.handoffs(taskId),
      api.checkpoints(taskId), api.comparison(taskId), api.sessions(taskId)]).then(([task, routes, transfers, points, compared, runs]) => {
      if (generation !== refreshGeneration.current) return;
      if (task.status === "fulfilled") { setDetail(task.value); setState(task.value.state); setReadError(null); }
      else setReadError(task.reason instanceof Error ? task.reason.message : String(task.reason));
      setRouting(routes.status === "fulfilled" ? routes.value : []);
      setHandoffs(transfers.status === "fulfilled" ? transfers.value : []);
      setCheckpoints(points.status === "fulfilled" ? points.value : []);
      setComparison(compared.status === "fulfilled" ? compared.value : null);
      setSessions(runs.status === "fulfilled" ? runs.value : []);
      setRefreshing(false);
      setUnavailable([routes.status === "rejected" ? "Routing" : "", transfers.status === "rejected" ? "Handoffs" : "",
        points.status === "rejected" ? "Checkpoints" : "", runs.status === "rejected" ? "Sessions" : ""].filter(Boolean));
    });
    if (selectedSessionId.current) void api.session(selectedSessionId.current).then(setSession).catch(() => setSession(null));
  };

  const openSession = useCallback((id: string) => {
    selectedSessionId.current = id;
    setSessionActionError(null);
    setSession(null);
    void api.session(id).then(setSession).catch(() => setSession(null));
  }, []);

  // Make the most recent run's result the first thing users see when opening this
  // destination. The API returns runs in start order; keep an explicit selection
  // (including an older run) when the user has already chosen one.
  useEffect(() => {
    if (tab !== "Checks" || sessionsTaskId.current !== taskId || selectedSessionId.current || sessions.length === 0) return;
    openSession(sessions[sessions.length - 1]!.sessionId);
  }, [openSession, tab, sessions, taskId]);

  useEffect(() => {
    // A new task: drop anything shown for the previous one before refetching.
    sessionsTaskId.current = taskId;
    setSession(null);
    setSessionActionError(null);
    setSessions([]);
    setEvents([]);
    setApproval(null);
    setApprovalNote(null);
    inFlight.current.clear();
    answeredHere.current.clear();
    selectedSessionId.current = null;
    refresh();

    // Live tail: SSE carries normalized events and authoritative state changes. Frames lost while
    // the phone was locked, the tab hidden or the network gone are recovered from durable reads.
    const onMessage = (msg: MessageEvent<string>) => {
      const payload = JSON.parse(msg.data) as {
        kind: "event" | "state" | "notice";
        event?: StreamEvent;
        state?: { state: string };
        notice?: { level: "info" | "warn"; text: string };
      };
      if (payload.kind === "state" && payload.state) {
        setState(payload.state.state);
        refresh();
      }
      if (payload.kind === "notice" && payload.notice) {
        // Automatic failover is never silent — it lands here as a banner.
        setNotices((prev) => [...prev, { ...payload.notice!, at: new Date().toISOString() }]);
      }
      if (payload.kind === "event" && payload.event) {
        const event = fromStream(payload.event);
        if (!event) return;
        setEvents((prev) => mergeEvents(prev, [event]));
        const { requestId, note, providerRequestId } = (event.payload ?? {}) as { requestId?: unknown; note?: unknown; providerRequestId?: unknown };
        // "Always", or the rule for main's own packages, answered this one: nobody has to.
        if (event.type === "phase" && (note === "approval_remembered" || note === "approval_by_rule") && typeof providerRequestId === "string") {
          answeredHere.current.add(providerRequestId);
          setApproval(current => (current?.requestId === providerRequestId ? null : current));
        }
        if (event.type === "approval.requested" && typeof requestId === "string" && !answeredHere.current.has(requestId)) {
          streamApprovals.current += 1;
          setApproval({ requestId, summary: event.summary });
        }
      }
    };

    let source: EventSource | null = null;
    let disposed = false;
    let lost = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      clearTimeout(timer);
      source?.close();
      source = openTaskEventStream(taskId, onMessage, {
        onOpen: () => {
          attempt = 0;
          // The browser reconnected a dropped stream on its own: read what it missed.
          if (lost) { lost = false; reconcile(); }
        },
        onError: (failed) => {
          if (disposed || failed !== source) return;
          lost = true;
          // CONNECTING: the browser retries itself. CLOSED: it gave up, so reopen with backoff.
          if (failed.readyState === EventSource.CLOSED) {
            timer = setTimeout(() => { if (!disposed) open(); }, REOPEN_MS[Math.min(attempt++, REOPEN_MS.length - 1)]);
          }
        },
      });
    };
    open();

    // Returning from the background or back online: a stream that looks open may be dead (a locked
    // phone drops the socket silently), so reopen it, then reconcile. Stream first, read second, so
    // nothing falls between them; the merge drops the overlap.
    const wake = () => {
      if (disposed || document.visibilityState !== "visible") return;
      open();
      refresh();
    };
    const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) wake(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      disposed = true;
      clearTimeout(timer);
      source?.close();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [taskId]);

  useEffect(() => {
    timelineRef.current?.scrollTo({ top: timelineRef.current.scrollHeight });
  }, [events.length]);

  /**
   * Approve-once: the first press sends, every later press of the same request is ignored, and
   * nothing is ever re-sent on reconnect. An identical re-answer is a success on the plane; a 409
   * means it was already answered elsewhere, so the card takes the server's state.
   */
  const respond = async (requestId: string, { approved, ...reply }: ApprovalAnswer) => {
    if (inFlight.current.has(requestId) || answeredHere.current.has(requestId)) return;
    inFlight.current.add(requestId);
    setAnswering(requestId);
    setApprovalNote(null);
    setSessionActionError(null);
    const markAnswered = () => {
      answeredHere.current.add(requestId);
      setApproval(current => (current?.requestId === requestId ? null : current));
    };
    try {
      await api.approve(taskId, requestId, approved, reply);
      markAnswered();
      if (reply.remember) setApprovalNote("Always allowed until this run ends. To be asked again, open the mission in Missions.");
    } catch (e) {
      const text = (e as Error).message;
      if (namesRestartRoute(text)) setSessionActionError(text);
      else if (answerFailure(e) === "already-answered") {
        markAnswered();
        setApprovalNote(`This approval was already answered (${text}). Showing the current state.`);
      } else setApprovalNote(`Could not confirm the answer reached the plane (${text}). It was not re-sent; the current state was re-read.`);
    } finally {
      inFlight.current.delete(requestId);
      setAnswering(null);
      refresh();
    }
  };

  const failedResult = useRunResult(detail?.runs.at(-1)?.id, detail?.state === "FAILED");
  if (!detail) return <div><Button variant="secondary" onClick={() => { window.location.hash = "/overview"; }}>Back to Overview</Button>
    <p role={readError ? "alert" : "status"} className={readError ? "error" : "muted"}>
      {readError ? `Mission unavailable: ${readError}` : "Reading mission…"}</p></div>;

  const requestOf = (requestId: string) => events.find(e => e.type === "approval.requested" && (e.payload as { requestId?: unknown } | null)?.requestId === requestId);
  // Once one of the compared results was kept, the page tells that one: its answer, its checks and its agent.
  const keptId = isCompared(comparison) ? comparison.decided?.winnerRunId : null;
  const lastRun = detail.runs.find(r => r.id === keptId) ?? detail.runs.at(-1);
  const other = lastRun !== detail.runs.at(-1);
  const verification = latestRunVerification(events, other ? null : detail.verification, lastRun?.id);
  const waits = missionDecision(detail, verification);
  const result = waits?.kind === "result" && !approval ? waits : null;
  // A part that was held has its own note, a choice between two results stands below, and this page is where a budget is read.
  const paused = waits?.kind === "pause" && !approval && !isHeldPart(detail) && waits.step !== "compare" ? { ...waits, step: waits.step === "details" || (waits.step === "restart" && restartOffered) ? null : waits.step } : null;
  const parts = state === "CREATED" && !!detail.subtaskIds?.length;
  // A result that waits for its owner is finished work: the agent is through with it.
  const finished = FINISHED.has(state);
  const told = finished || !!result;
  // Once a result was kept, the steps and the chapters are of the run that made it, like the answer.
  const own = other ? events.filter(e => e.run_id === lastRun?.id) : events;
  const reply = chatTurn(own, told).reply?.text;
  const tiles = missionTiles({ detail: other ? { ...detail, verification: null, runs: [...detail.runs.filter(r => r !== lastRun), lastRun!] } : detail, events, verification, chosen: routing.at(-1)?.chosen });
  const checks = tiles.find(t => t.name === "Checks");
  const open = tiles.find(t => t.name === tab);
  const spent = timeSpent(events, detail.runs);
  const refreshKey = `${state}:${detail.runs.length}`;
  const steps = liveSteps(own, told);
  const chapters = missionChapters({ steps, events: own, verification: told ? verification : null, summary: told && !other ? detail.verification : null, pending: approval ? 1 : 0, answers: detail.approvalAnswers });
  const failure = state === "FAILED" ? failureWhy(failedResult, events, lastRun?.id, detail.attachedApps) : null;
  const title = goalTitle(detail.goal);
  // A comparison that waits for a choice is the person's next step, so it isn't left inside a tile.
  const compared = isCompared(comparison) ? comparison : null;
  const comparisonView = compared && (
    <ComparedResults taskId={taskId} comparison={compared} runs={detail.runs} events={events} waiting={state === "WAITING_INPUT"} onKept={refresh} />
  );
  const act = (work: Promise<unknown>) => {
    setBusy(true);
    void work.then(refresh)
      .catch((e: Error) => setNotices(prev => [...prev, { level: "warn", text: e.message, at: new Date().toISOString() }]))
      .finally(() => setBusy(false));
  };

  return (
    <div className="task-detail">
      {readError && <p role="alert" className="error">Mission refresh unavailable: {readError}</p>}
      {eventError && <p role="status" className="error">{eventError}</p>}
      {!!unavailable.length && <p role="status" className="error">Unavailable evidence: {unavailable.join(", ")}</p>}
      <div className="task-detail-toolbar">
        <Button variant="secondary" onClick={onBack}>Back to chat</Button>
        <h2 className="task-detail-title" dir="auto">{title}</h2>
        <MissionState state={approval ? "AWAITING_APPROVAL" : state} label={parts ? "In parts" : undefined} />
        {restartControl}
        {(detail.active || state === "WAITING_RESOURCE" || state === "ROUTING") && (
          <Button variant="danger" onClick={() => void api.cancel(taskId).then(refresh)}>Cancel</Button>
        )}
        <MoreActions>
          <button type="button" disabled={busy} onClick={() => act(api.checkpoint(taskId))}>Save a checkpoint</button>
          <button type="button" disabled={busy || finished || state === "ROUTING" || (state === "WAITING_RESOURCE" && !detail.handoffFromWait)}
            onClick={() => act(api.handoff(taskId))}>Hand off to another agent</button>
          <p className="fine-print">Mission ID <span className="task-detail-id">{detail.id}</span></p>
        </MoreActions>
      </div>
      {detail.goal.trim() !== title ? (
        <Fold title="Full request"><FoldedRequest text={detail.goal} /></Fold>
      ) : null}
      {state === "CREATED" && <TaskPlan taskId={taskId} />}
      <HeldPart task={detail} onStarted={refresh} />
      {detail.sourceIdea && <p>
        <a href={`#/${MISSION_IDEAS_PATH}/${encodeURIComponent(detail.sourceIdea.ideaId)}`}>Source idea</a>
        {" · Revision "}{detail.sourceIdea.revision}
      </p>}
      {state === "WAITING_RESOURCE" && detail.wait && (
        <WaitingSummary wait={detail.wait} enabled={detail.schedulerEnabled !== false} started={detail.runs.length > 0} resourceWait={detail.resourceWait}>
          <Button variant="secondary" disabled={busy} onClick={() => act(api.runNow(taskId, detail.wait!.generation))}>Run now</Button>
        </WaitingSummary>
      )}
      {paused && <PauseNote task={detail} pause={paused} href={`#/missions/${encodeURIComponent(taskId)}`} onChanged={refresh} />}

      {sessionActionError && <p role="alert">{sessionActionError}{namesRestartRoute(sessionActionError) && <> {restartControl}</>}</p>}
      {notices.map((n, i) => (
        <MissionNote key={i} sign={n.level === "warn" ? "you" : "said"} rest={withNames(n.text, detail.runs.map(r => r.assistant_id))} />
      ))}

      {approvalNote && <p role="status" className="muted">{approvalNote}</p>}
      {approval && (
        <div ref={approvalCard} tabIndex={-1} className="shell-approval" role="group" aria-label="Approval requested">
          <ApprovalCard key={approval.requestId} event={requestOf(approval.requestId) ?? { summary: approval.summary, payload: null }}
            assistantId={requestOf(approval.requestId)?.assistant_id} rememberable={approval.rememberable}
            busy={answering === approval.requestId} onAnswer={answer => void respond(approval.requestId, answer)} />
        </div>
      )}

      {compared && !compared.decided && comparisonView}
      {failure && <p className="chat-failure mission-failure">{failure.short}{failure.detail && <span className="how-why" dir="auto">{failure.detail}</span>}</p>}
      {result && <DecisionCard key={result.runId} taskId={taskId} result={result} reply={reply ? <RichText text={reply} /> : null} onChanged={refresh} />}
      {reply && !result && (
        <section className="task-answer" aria-label="Answer">
          <Answer key={reply} text={reply} />
          {checks?.tone && <p className={`task-answer-checks is-${checks.tone}`}>{checks.tone === "good" ? "Checks passed" : checks.tone === "bad" ? "Checks failed" : `Checks: ${checks.big.toLowerCase()}`}</p>}
        </section>
      )}

      <Tube key={taskId} steps={steps} end={lastRun?.ended_at ?? Date.now()} />
      <OpenChapters chapters={chapters} verification={told ? verification : null} />

      <div className="task-tiles" role="group" aria-label="Mission details">
        {tiles.map(t => (
          <button key={t.name} type="button" className="task-tile" aria-expanded={tab === t.name}
            aria-controls={tab === t.name ? "task-tile-panel" : undefined} onClick={() => setTab(tab === t.name ? null : t.name)}>
            <span className="task-tile-name">{t.name}</span>
            <span className={`task-tile-big${t.tone ? ` is-${t.tone}` : ""}`}>{t.big}</span>
            <span className="task-tile-sub">{t.sub}</span>
          </button>
        ))}
      </div>

      {open && (
        <section key={open.name} id="task-tile-panel" className="task-tile-panel" aria-label={open.name}>
          <h2>{open.name}</h2>
          {open.name === "Time" && <TimePanel spent={spent} events={events} finished={finished} schedulerEvents={detail.schedulerEvents} logRef={timelineRef} />}
          {open.name === "Changes" && <ChangesPanel taskId={taskId} progress={detail.envelope} compared={compared?.decided ? comparisonView : null} />}
          {open.name === "Checks" && <ChecksPanel verification={verification} finished={finished} sessions={sessions} session={session} onOpen={openSession}
            reviews={<TaskReviews taskId={taskId} state={state} refreshKey={refreshKey} />}
            requestOf={requestOf} busy={busy} answering={answering} onRespond={(requestId, answer) => void respond(requestId, answer)} />}
          {open.name === "Usage" && <UsagePanel taskId={taskId} runs={detail.runs} lastRun={lastRun} events={events} refreshKey={refreshKey} />}
          {open.name === "Agent" && <AgentPanel taskId={taskId} runs={detail.runs} lastRun={lastRun} routing={routing} events={events} handoffs={handoffs}
            unavailable={unavailable.includes("Routing")} readFailed={!!readError} refreshKey={refreshKey} />}
          {open.name === "Setup" && <SetupPanel taskId={taskId} repo={detail.repo_path} branch={detail.branch} saved={checkpoints}
            composition={<WorkspaceCompositionPanel taskId={taskId} runs={detail.runs} refreshKey={refreshKey} brief />} />}
        </section>
      )}
    </div>
  );
}

/** The plane writes an agent's id in its messages; people know it by name. */
const withNames = (text: string, ids: readonly string[]) => [...new Set(ids)].reduce((said, id) => said.replaceAll(id, agentName(id)), text);

function MoreActions({ children }: { children: ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const close = () => { if (menu.current) menu.current.open = false; };
  return (
    <details ref={menu} className="task-more" onKeyDown={e => { if (e.key === "Escape") { close(); menu.current?.querySelector("summary")?.focus(); } }}>
      <summary>More actions</summary>
      <div onClick={e => { if ((e.target as Element).closest("button")) close(); }}>{children}</div>
    </details>
  );
}

const ANSWER_FOLD = 700;
/** The mission's answer, short enough to leave the tiles in view; the chat has it in full too. */
function Answer({ text }: { text: string }) {
  const split = splitLead(text), rest = split?.rest ?? text;
  const long = rest.length > ANSWER_FOLD;
  const [open, setOpen] = useState(false);
  return (
    <div className="task-answer-text">
      {split && <p className="task-lead" dir="auto">{split.lead}</p>}
      <div className={long && !open ? "is-clamped" : undefined}><RichText text={rest} /></div>
      {long && <button type="button" className="chat-fold" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show the whole answer"}</button>}
    </div>
  );
}
