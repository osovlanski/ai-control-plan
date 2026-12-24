import { MISSION_IDEAS_PATH } from "./shell/routes.js";
import { messageText } from "./shell/ProjectPlan.js";
import { FoldedRequest } from "./shell/RichText.js";
import { Restart, namesRestartRoute, useRestartOffered } from "./Restart.js";
import { WaitingSummary } from "./WaitingSummary.js";
import { TaskRouting } from "./TaskRouting.js";
import { TaskEstimate } from "./TaskEstimate.js";
import { TaskPlan } from "./TaskPlan.js";
import { TaskProvenance } from "./TaskProvenance.js";
import { TaskReviews } from "./TaskReviews.js";
import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { answerFailure, eventKey, fromStream, liveSessions, mergeEvents, pendingApproval, type PendingApproval, type StreamEvent } from "./task-reconcile.js";
import {
  api,
  type Comparison,
  type SessionDetail,
  type SessionSummary,
  type TaskDetail as Detail,
  type TaskEvent,
} from "./api.js";
import { CompositionPanel } from "./Composition.js";
import { VerificationChecks, VerificationChip, VerificationVerdict } from "./VerificationChecks.js";
import { Button, Card, StateBadge, tokens } from "./ui.jsx";
import { apiUrl } from "./api-origin.js";
import { latestRunVerification } from "./orbital.js";

type Tab = "activity" | "usage" | "routing" | "provenance" | "reviews" | "composition" | "progress" | "handoff" | "compare" | "sessions";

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

  if (enabled === "loading") return <p role="status" className="fine-print">Reading composition capability…</p>;
  if (enabled === false) {
    return <p className="comp-off" role="status">The Composer is off for this workspace (<code>composer.enabled</code> is false), so this task has no composition revision and runs on routing alone.</p>;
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
  const [tab, setTab] = useState<Tab>("activity");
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
    if (tab !== "sessions" || sessionsTaskId.current !== taskId || selectedSessionId.current || sessions.length === 0) return;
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
        const requestId = (event.payload as { requestId?: unknown } | null)?.requestId;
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
  const respond = async (requestId: string, approved: boolean) => {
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
      await api.approve(taskId, requestId, approved);
      markAnswered();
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

  if (!detail) return <div><Button variant="secondary" onClick={() => { window.location.hash = "/overview"; }}>Back to Overview</Button>
    <p role={readError ? "alert" : "status"} className={readError ? "error" : "muted"}>
      {readError ? `Mission unavailable: ${readError}` : "Reading mission…"}</p></div>;

  const usage = detail.runs.at(-1)?.usage as
    | { inputTokens?: number; outputTokens?: number; costUsd?: number }
    | null
    | undefined;

  return (
    <div className="task-detail">
      {readError && <p role="alert" className="error">Mission refresh unavailable: {readError}</p>}
      {eventError && <p role="status" className="error">{eventError}</p>}
      {!!unavailable.length && <p role="status" className="error">Unavailable evidence: {unavailable.join(", ")}</p>}
      <div className="task-detail-toolbar">
        <Button variant="secondary" onClick={onBack}>
          ← Missions
        </Button>
        <h2 className="task-detail-id">{detail.id}</h2>
        <StateBadge state={state} />
        <VerificationChip
          verification={latestRunVerification(events, detail.verification, detail.runs.at(-1)?.id)}
          summary={detail.verification}
          onOpen={() => setTab("sessions")}
        />
        {restartControl}
        {state === "WAITING_RESOURCE" && detail?.wait && (
          <Button disabled={busy} onClick={() => { setBusy(true); void api.runNow(taskId, detail.wait!.generation).then(refresh).catch((e: Error) => setNotices(prev => [...prev, { level: "warn", text: e.message, at: new Date().toISOString() }])).finally(() => setBusy(false)); }}>Run now</Button>
        )}
        <span className="task-detail-actions">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void api
                .checkpoint(taskId)
                .then(refresh)
                .finally(() => setBusy(false));
            }}
          >
            Checkpoint
          </Button>
          <Button
            variant="secondary"
            disabled={busy || ["COMPLETED", "FAILED", "CANCELLED", "WAITING_RESOURCE", "ROUTING"].includes(state)}
            onClick={() => {
              setBusy(true);
              void api
                .handoff(taskId)
                .then(refresh)
                .catch((e: Error) =>
                  setNotices((p) => [...p, { level: "warn", text: e.message, at: new Date().toISOString() }]),
                )
                .finally(() => setBusy(false));
            }}
          >
            Hand off
          </Button>
          {(detail.active || state === "WAITING_RESOURCE" || state === "ROUTING") && (
            <Button variant="danger" onClick={() => void api.cancel(taskId).then(refresh)}>
              Cancel
            </Button>
          )}
        </span>
      </div>
      <section className="task-detail-ask" aria-label="Mission request">
        <strong className="chat-meta">You asked</strong>
        <FoldedRequest text={detail.goal} />
      </section>
      {state === "CREATED" && <TaskPlan taskId={taskId} />}
      {detail.sourceIdea && <p>
        <a href={`#/${MISSION_IDEAS_PATH}/${encodeURIComponent(detail.sourceIdea.ideaId)}`}>Source idea</a>
        {" · Revision "}{detail.sourceIdea.revision}
      </p>}
      {state === "WAITING_RESOURCE" && detail?.wait && (
        <WaitingSummary wait={detail.wait} enabled={detail.schedulerEnabled !== false} />
      )}

      {detail.schedulerEvents && detail.schedulerEvents.length > 0 && (
        <details style={{ marginBottom: '1rem', color: tokens.muted }}>
          <summary>Scheduling history</summary>
          <ul>{detail.schedulerEvents.map(event => <li key={event.id}>
            <time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time> · {event.type}
            {typeof event.payload.reason === 'string' ? ` · ${event.payload.reason}` : ''}
          </li>)}</ul>
        </details>
      )}
      {sessionActionError && <p role="alert">{sessionActionError}{namesRestartRoute(sessionActionError) && <> {restartControl}</>}</p>}
      {notices.map((n, i) => (
        <Card
          key={i}
          style={{
            borderColor: n.level === "warn" ? tokens.warn : tokens.accent,
            background: `${n.level === "warn" ? tokens.warn : tokens.accent}0d`,
            marginBottom: "0.6rem",
            padding: "0.65rem 0.9rem",
          }}
        >
          <span style={{ fontSize: "0.88rem" }}>
            <strong>{n.level === "warn" ? "Failover" : "Handoff"}</strong> · {n.text}
          </span>
        </Card>
      ))}

      {approvalNote && <p role="status" className="muted">{approvalNote}</p>}
      {approval && (
        <Card style={{ borderColor: tokens.warn, background: `${tokens.warn}0d`, marginBottom: "1rem" }}>
          <div ref={approvalCard} tabIndex={-1} role="group" aria-label="Approval requested">
            <strong style={{ fontSize: "0.9rem" }}>Approval requested</strong>
            <p style={{ margin: "0.4rem 0 0.7rem", fontSize: "0.9rem" }}>{approval.summary}</p>
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <Button disabled={answering === approval.requestId} onClick={() => void respond(approval.requestId, true)}>Approve</Button>
              <Button variant="danger" disabled={answering === approval.requestId} onClick={() => void respond(approval.requestId, false)}>
                Deny
              </Button>
            </div>
          </div>
        </Card>
      )}

      <nav className="task-detail-tabs" aria-label="Mission detail sections">
        {(["activity", "usage", "routing", "provenance", "reviews", "composition", "progress", "handoff", "compare", "sessions"] as Tab[]).map((t) => (
          <button key={t} type="button" className="task-detail-tab" aria-pressed={tab === t} onClick={() => setTab(t)}>
            {t === "sessions" ? "Runs & results" : t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </nav>

      {tab === "activity" && (
        <Card>
          <div ref={timelineRef} style={{ maxHeight: 460, overflowY: "auto" }}>
            {events.length === 0 && <p style={{ color: tokens.muted, fontSize: "0.9rem" }}>No events yet.</p>}
            {events.map((e) => (
              <div
                key={eventKey(e)}
                data-event-key={eventKey(e)}
                style={{
                  display: "grid",
                  gridTemplateColumns: "62px 130px 1fr",
                  gap: "0.75rem",
                  padding: "0.3rem 0",
                  borderBottom: `1px solid ${tokens.border}`,
                  fontSize: "0.85rem",
                }}
              >
                <span style={{ color: tokens.muted, fontFamily: tokens.mono }}>
                  {new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                </span>
                <span style={{ fontFamily: tokens.mono, color: eventColor(e.type) }}>{e.type}</span>
                <span>
                  {e.type === "message" ? <span style={{ whiteSpace: "pre-wrap" }}>{messageText(e)}</span> : e.summary}
                  {e.phase && <em style={{ color: tokens.muted }}> · {e.phase}</em>}
                </span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {tab === "usage" && (
        <Card>
          <h3 style={{ marginTop: 0, fontSize: "0.95rem" }}>Runs</h3>
          {/* r.state is the legacy `runs.state` vocab (ACTIVE/ENDED_OK/…), still
              dual-written for harness rows; the unified vocab comes from
              comparison()/telemetry read-time derivation (execution-harness §5). */}
          {detail.runs.map((r) => (
            <div key={r.id} style={{ fontSize: "0.88rem", marginBottom: "0.6rem" }}>
              <strong>{r.assistant_id}</strong> · {r.state} · started{" "}
              {new Date(r.started_at).toLocaleTimeString()}
              {r.usage && (
                <div style={{ color: tokens.muted }}>
                  tokens in/out: {String((r.usage as Record<string, unknown>).inputTokens ?? "?")}/
                  {String((r.usage as Record<string, unknown>).outputTokens ?? "?")}
                </div>
              )}
            </div>
          ))}
          {usage?.costUsd !== undefined && (
            <p style={{ fontSize: "0.85rem", color: tokens.muted }}>
              Estimated cost: ${usage.costUsd.toFixed(4)}
            </p>
          )}
        </Card>
      )}

      {tab === "usage" && (
        <Card>
          <TaskEstimate taskId={taskId} refreshKey={`${state}:${detail.runs.length}`} />
        </Card>
      )}

      {tab === "routing" && (
        <Card>
          <TaskRouting routing={routing} unavailable={unavailable.includes("Routing")} runs={readError ? null : detail.runs} />
        </Card>
      )}

      {tab === "provenance" && (
        <Card>
          <TaskProvenance taskId={taskId} refreshKey={`${state}:${detail.runs.length}`} />
        </Card>
      )}

      {tab === "reviews" && (
        <Card>
          <TaskReviews taskId={taskId} state={state} refreshKey={`${state}:${detail.runs.length}`} />
        </Card>
      )}

      {tab === "composition" && (
        <Card>
          <WorkspaceCompositionPanel taskId={taskId} runs={detail.runs} refreshKey={`${state}:${detail.runs.length}`} />
        </Card>
      )}

      {tab === "progress" && (
        <Card>
          <Section title="Constraints (user-imposed)" items={detail.envelope.constraints} />
          <Section title="Completed" items={detail.envelope.completed} />
          <Section title="Remaining" items={detail.envelope.remaining} />
          <Section title="Changed files" items={detail.envelope.artifacts.changedFiles} />
          <h4 style={{ fontSize: "0.85rem", marginBottom: "0.3rem" }}>Decisions</h4>
          {detail.envelope.decisions.length === 0 && (
            <p style={{ color: tokens.muted, fontSize: "0.85rem" }}>None recorded.</p>
          )}
          {detail.envelope.decisions.map((d, i) => (
            <div key={i} style={{ fontSize: "0.85rem" }}>
              {d.text} <span style={{ color: tokens.muted }}>({d.madeBy})</span>
            </div>
          ))}
          <p style={{ marginTop: "1rem", fontSize: "0.82rem", color: tokens.muted }}>
            <a href={apiUrl(`/api/tasks/${encodeURIComponent(taskId)}/files/progress.md`)} target="_blank" rel="noopener">
              View rendered progress.md →
            </a>
          </p>
        </Card>
      )}

      {tab === "compare" && (
        <Card>
          {!comparison || comparison.competitors.length < 2 ? (
            <p style={{ color: tokens.muted, fontSize: "0.9rem", margin: 0 }}>
              This task ran on a single assistant. Start a task in Compare mode to see competitors side by side.
            </p>
          ) : (
            <>
              <p style={{ marginTop: 0, fontSize: "0.85rem", color: tokens.muted }}>
                {comparison.decided
                  ? `Decided by ${comparison.decided.decidedBy}${comparison.decided.mergedRef ? ` · merged ${comparison.decided.mergedRef.slice(0, 8)}` : ""}`
                  : "Both finished — pick the result to keep. The rejected branch stays inspectable."}
              </p>
              <div style={{ display: "grid", gridTemplateColumns: `repeat(${comparison.competitors.length}, minmax(0, 1fr))`, gap: "0.8rem" }}>
                {comparison.competitors.map((c) => (
                  <div
                    key={c.runId}
                    style={{
                      border: `1px solid ${c.outcome === "winner" ? tokens.ok : tokens.border}`,
                      background: c.outcome === "winner" ? `${tokens.ok}0d` : "transparent",
                      borderRadius: 8,
                      padding: "0.75rem",
                      opacity: c.outcome === "rejected" ? 0.6 : 1,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
                      <strong style={{ fontSize: "0.9rem" }}>{c.assistantId}</strong>
                      {c.outcome && (
                        <span style={{ fontSize: "0.72rem", fontWeight: 600, color: c.outcome === "winner" ? tokens.ok : tokens.muted }}>
                          {c.outcome.toUpperCase()}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: "0.8rem", color: tokens.muted, marginTop: "0.35rem" }}>
                      {c.durationMs !== null && <>⏱ {(c.durationMs / 1000).toFixed(1)}s</>}
                      {c.tests && <> · ✓{c.tests.passed ?? 0}/✗{c.tests.failed ?? 0}</>}
                      {c.usage?.outputTokens !== undefined && <> · {(c.usage.inputTokens ?? 0) + c.usage.outputTokens} tok</>}
                    </div>
                    {c.diff && (
                      <div style={{ fontSize: "0.8rem", marginTop: "0.35rem" }}>
                        <span style={{ color: tokens.ok }}>+{c.diff.insertions}</span>{" "}
                        <span style={{ color: tokens.danger }}>−{c.diff.deletions}</span>{" "}
                        <span style={{ color: tokens.muted }}>across {c.diff.changedFiles.length} file(s)</span>
                      </div>
                    )}
                    {c.branch && (
                      <code style={{ fontFamily: tokens.mono, fontSize: "0.72rem", color: tokens.muted }}>{c.branch}</code>
                    )}
                    {!comparison.decided && state === "WAITING_INPUT" && (
                      <div style={{ marginTop: "0.6rem" }}>
                        <Button
                          disabled={busy}
                          onClick={() => {
                            setBusy(true);
                            void api
                              .resolveComparison(taskId, c.runId)
                              .then(refresh)
                              .finally(() => setBusy(false));
                          }}
                        >
                          Keep this
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </Card>
      )}

      {tab === "handoff" && (
        <Card>
          <h3 style={{ marginTop: 0, fontSize: "0.95rem" }}>Handoffs</h3>
          {handoffs.length === 0 && (
            <p style={{ color: tokens.muted, fontSize: "0.85rem" }}>
              This task has stayed with one assistant.
            </p>
          )}
          {handoffs.map((h) => (
            <div key={h.id} style={{ fontSize: "0.88rem", marginBottom: "0.5rem" }}>
              <span
                style={{
                  fontFamily: tokens.mono,
                  fontSize: "0.78rem",
                  color: h.trigger === "manual" ? tokens.accent : tokens.warn,
                }}
              >
                {h.trigger}
              </span>{" "}
              {h.from_assistant ?? "—"} → <strong>{h.to_assistant ?? "(pending)"}</strong>
              <span style={{ color: tokens.muted }}> · {new Date(h.at).toLocaleString()}</span>
            </div>
          ))}

          <h3 style={{ fontSize: "0.95rem", marginTop: "1.2rem" }}>Checkpoints</h3>
          {checkpoints.length === 0 && (
            <p style={{ color: tokens.muted, fontSize: "0.85rem" }}>No checkpoints yet.</p>
          )}
          {checkpoints.map((c) => (
            <div key={c.id} style={{ fontSize: "0.85rem" }}>
              <span style={{ fontFamily: tokens.mono, fontSize: "0.78rem", color: tokens.muted }}>
                {c.reason}
              </span>{" "}
              {new Date(c.at).toLocaleString()}
              {c.gitRef && (
                <code style={{ fontFamily: tokens.mono, color: tokens.muted }}> · {c.gitRef.slice(0, 8)}</code>
              )}
            </div>
          ))}

          {checkpoints.length > 0 && (
            <p style={{ marginTop: "1rem", fontSize: "0.82rem", color: tokens.muted }}>
              <a href={apiUrl(`/api/tasks/${encodeURIComponent(taskId)}/files/handoff.md`)} target="_blank" rel="noopener">
                View the handoff package the next assistant would receive →
              </a>
            </p>
          )}
        </Card>
      )}

      {tab === "sessions" && (
        <Card>
          <h3 style={{ marginTop: 0, fontSize: "0.95rem" }}>Mission runs and results</h3>
          {sessions.length === 0 && (
            <p style={{ color: tokens.muted, fontSize: "0.85rem" }}>
              No Harness sessions recorded for this task yet.
            </p>
          )}
          {sessions.map((s) => (
            <div key={s.sessionId} style={{ fontSize: "0.86rem", marginBottom: "0.4rem" }}>
              <button
                onClick={() => openSession(s.sessionId)}
                style={{
                  fontFamily: tokens.mono,
                  fontSize: "0.78rem",
                  background: "none",
                  border: "none",
                  color: tokens.accent,
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                {s.sessionId}
              </button>{" "}
              <strong>{s.sessionState}</strong>
              <span style={{ color: tokens.muted }}> ({s.state}) · attempt {s.attempt}</span>
              {s.cancelRequested && <span style={{ color: tokens.warn }}> · cancel requested</span>}
            </div>
          ))}

          {session && (
            <div style={{ marginTop: "1rem", borderTop: `1px solid ${tokens.muted}33`, paddingTop: "0.8rem" }}>
              <h4 style={{ fontSize: "0.88rem", margin: "0 0 0.4rem" }}>
                {session.sessionId} — {session.sessionState}
                <span style={{ color: tokens.muted, fontWeight: 400 }}> / legacy {session.state}</span>
              </h4>
              {session.approvals.filter(a => a.state === "pending").map(a => (
                <div key={a.id} role="group" aria-label="Pending session approval" style={{ margin: "12px 0" }}>
                  <p>Approval requested: <code>{a.providerRequestId}</code>. Review the recorded request below.</p>
                  <div className="controls">
                    {[true, false].map(approved => (
                      <Button key={String(approved)} disabled={busy || answering === a.providerRequestId} variant={approved ? "primary" : "danger"}
                        onClick={() => void respond(a.providerRequestId, approved)}>{approved ? "Approve" : "Deny"}</Button>
                    ))}
                  </div>
                </div>
              ))}
              {session.correlation?.parentTaskId && (
                <p style={{ fontSize: "0.82rem", margin: "0 0 0.4rem", color: tokens.muted }}>
                  parent {session.correlation.parentTaskId}
                  {session.correlation.groupId && ` · group ${session.correlation.groupId}`}
                </p>
              )}
              {session.result && (
                <p style={{ fontSize: "0.84rem", margin: "0 0 0.4rem" }}>
                  outcome <strong>{session.result.outcome}</strong>
                  {session.result.enforcement && (
                    <>
                      {" · "}enforcement: tools {session.result.enforcement.tools}, budget{" "}
                      {session.result.enforcement.budget}, isolation {session.result.enforcement.isolation}
                    </>
                  )}
                  {session.result.verification && (
                    <>
                      {" · "}verification <VerificationVerdict verification={session.result.verification} />
                    </>
                  )}
                </p>
              )}
              {session.result?.verification && <VerificationChecks verification={session.result.verification} />}
              {session.audit.length > 0 && (
                <ul style={{ margin: "0.3rem 0 0", paddingLeft: "1.1rem", fontSize: "0.82rem" }}>
                  {session.audit.map((e) => (
                    <li key={e.seq}>
                      <span style={{ fontFamily: tokens.mono, color: tokens.muted }}>{e.type}</span> {e.summary}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

function Section({ title, items }: { title: string; items: string[] }) {
  return (
    <div style={{ marginBottom: "0.9rem" }}>
      <h4 style={{ fontSize: "0.85rem", margin: "0 0 0.3rem" }}>{title}</h4>
      {items.length === 0 ? (
        <p style={{ color: tokens.muted, fontSize: "0.85rem", margin: 0 }}>—</p>
      ) : (
        <ul style={{ margin: 0, paddingLeft: "1.1rem", fontSize: "0.85rem" }}>
          {items.map((i) => (
            <li key={i}>{i}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function eventColor(type: string): string {
  if (type.startsWith("limit.")) return tokens.warn;
  if (type === "error" || type === "tool.failed") return tokens.danger;
  if (type === "approval.requested") return tokens.warn;
  if (type === "run.ended") return tokens.ok;
  return tokens.muted;
}
