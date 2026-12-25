import { ProjectPlan } from "./ProjectPlan.js";
import { FINISHED, agentName, askedQuestions, chatTurn, checksLabel, runDuration, runModel, takeover } from "./chat-turn.js";
import { ApprovalCard, RememberedApprovals, type ApprovalAnswer } from "./ApprovalCard.js";
import { LiveSteps } from "./LiveSteps.js";
import { filesChanged } from "./live-steps.js";
import { useEffect, useRef, useState } from "react";
import { api, isRateLimited, type SessionDetail } from "../api.js";
import type { Snapshot } from "../board/Inspector.js";
import { missionState, type Mission } from "../board/execution.js";
import { POLL_MS, startPolling } from "../board/poll.js";
import { describeState, latestRunVerification, observedModel } from "../orbital.js";
import { FoldedRequest, RichText } from "./RichText.js";

/** What the mission is doing, said as the next thing that happens. The full state reason stays on the badge tooltip. */
const NEXT_STEP: Record<string, string> = {
  CREATED: "Not started yet",
  ROUTING: "Choosing an agent",
  RUNNING: "Working on it",
  AWAITING_APPROVAL: "Waiting for your approval",
  WAITING_INPUT: "Waiting for your answer",
  LIMIT_PAUSED: "Paused at a usage limit",
  WAITING_RESOURCE: "Waiting for its turn",
  HANDING_OFF: "Handing off to another agent",
  RUNTIME_UNKNOWN: "Running · live status unavailable",
  COMPLETED: "Done",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};
export const nextStep = (state: string, fallback: string) => NEXT_STEP[state] ?? fallback;

/** "2:20 PM" today, "Dec 14, 2:20 PM" on another day; nothing when the record has no usable time. */
export function askedAt(iso: string, now = new Date()): string {
  const at = new Date(iso);
  if (!iso || Number.isNaN(at.getTime())) return "";
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === now.toDateString() ? time : `${at.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/** One quiet line under a reply: what the mission is doing, which agent, when; and a way into it. */
export function StatusLine({ state, assistantId, at, href, label, extra }: {
  state: string; assistantId?: string | null; at?: string; href?: string; label?: string; extra?: string;
}) {
  const view = describeState(state);
  const parts = [nextStep(state, view.label), assistantId ? agentName(assistantId) : "", at ? askedAt(at) : "", extra].filter(Boolean);
  return <p className="chat-status">
    <span className={`chat-status-dot tone-${view.tone}`} aria-hidden="true" />
    <span>{parts.join(" · ")}</span>
    {href && <a href={href} aria-label={label}>Open</a>}
  </p>;
}

/**
 * Shows the end of a turn above the composer, or its start when it is longer than the screen. What waits for
 * your answer is the last thing in the turn, so it is what must be on screen.
 */
export function showTurn(turn: HTMLElement) {
  const el = turn.querySelector<HTMLElement>(".shell-approval") ?? turn;
  el.scrollIntoView({ block: el.offsetHeight > window.innerHeight * 0.6 ? "start" : "end" });
}
/** You are reading the end of the chat. `added` is the height of what was just put there. */
export const atChatEnd = (added = 0) => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - added - 240;

/**
 * One mission as a chat turn: what you asked, one line that says what the agent does or did (LiveSteps), then
 * its answer. The steps and their code are one press away, so a one-line answer reads as one line.
 */
export function MissionConversation({ task, snapshot, onChanged, detailsOpen, onToggleDetails }: {
  task: Mission; snapshot: Snapshot | null; onChanged: () => void; detailsOpen: boolean; onToggleDetails: () => void;
}) {
  const [sessions, setSessions] = useState<SessionDetail[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  // Said while nothing waits for you: beside a new ask it would read as if that one was answered.
  const [sent, setSent] = useState("");
  useEffect(() => {
    let disposed = false;
    const load = async () => {
      try {
        const list = await api.sessions(task.id);
        const live = list.filter(s => !s.endedAt);
        const details: SessionDetail[] = [];
        // Bounded reads for parallel runs. Never pick an arbitrary approval owner.
        for (let i = 0; i < live.length && !disposed; i += 6) {
          details.push(...await Promise.all(live.slice(i, i + 6).map(s => api.session(s.sessionId))));
        }
        if (!disposed) { setSessions(details); setError(null); }
      } catch (e) {
        // A refused read (429) keeps the approvals already shown; any other failure clears them.
        if (!disposed) { if (!isRateLimited(e)) setSessions([]); setError(e instanceof Error ? e.message : String(e)); }
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    const poller = startPolling(load, POLL_MS);
    return () => { disposed = true; poller.stop(); };
  }, [task.id, revision]);
  const effective = missionState(task);
  const state = describeState(effective);
  const asked = askedAt(task.createdAt);
  const pending = sessions.flatMap(s => s.approvals.filter(a => a.state === "pending").map(a => ({ ...a, sessionId: s.sessionId, assistantId: s.assistantId })));
  const requestOf = (requestId: string) => snapshot?.events.find(e => e.type === "approval.requested" &&
    (e.payload as { requestId?: string } | null)?.requestId === requestId);
  const remembered = sessions.flatMap(s => s.approvals.filter(a => a.remembered)
    .map(a => ({ requestId: a.providerRequestId, kind: a.rememberable, event: requestOf(a.providerRequestId) })));
  const forget = async (requestId: string) => {
    setBusy(true); setNotice("");
    try { await api.forgetApproval(task.id, requestId); setNotice("You will be asked again."); setRevision(r => r + 1); }
    catch (e) { setNotice(`Nothing changed: ${e instanceof Error ? e.message : String(e)}`); }
    finally { setBusy(false); }
  };
  const respond = async (requestId: string, { approved, ...reply }: ApprovalAnswer) => {
    setBusy(true); setNotice(""); setSent("");
    try {
      await api.approve(task.id, requestId, approved, reply);
      setSessions(rows => rows.map(s => ({ ...s, approvals: s.approvals.filter(a => a.providerRequestId !== requestId) })));
      setSent(reply.answers ? "Answer sent. Checking that the agent picked it up…" : approved ? "Approved. Checking that the agent picked it up…" : "Denied. Checking the mission…");
      setRevision(r => r + 1); onChanged();
    } catch (e) { setNotice(`Your decision was not recorded: ${e instanceof Error ? e.message : String(e)}`); }
    finally { setBusy(false); }
  };
  // A new ask comes into view, unless you scrolled away to read. What was said about the previous one is over.
  const turn = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const asking = snapshot ? pending[0]?.id : undefined;
  useEffect(() => {
    if (loading || !snapshot) return;
    const card = turn.current?.querySelector<HTMLElement>(".shell-approval");
    if (asking !== undefined && turn.current && card) {
      setNotice("");
      if (!opened.current || atChatEnd(card.offsetHeight)) showTurn(turn.current);
    }
    opened.current = true;
  }, [asking, loading, !snapshot]);
  const route = snapshot?.routing.at(-1);
  const noAssistant = route?.explanation.ruleFired === "no-eligible-candidate";
  const attachedApps = snapshot?.detail.attachedApps ?? [];
  const matchingApps = snapshot?.detail.matchingApps ?? [];
  // The card waits for the request itself: before that it could only say that something asks for something.
  const approvals = pending.map(a => <div key={a.id} className="shell-approval" role="group" aria-label="Mission approval">
    {snapshot ? <ApprovalCard event={requestOf(a.providerRequestId)} assistantId={a.assistantId} rememberable={a.rememberable} busy={busy}
      onAnswer={answer => void respond(a.providerRequestId, answer)} /> : <p>Reading what the agent asks…</p>}
  </div>);
  const asksQuestion = pending.length > 0 && pending.every(a => askedQuestions(requestOf(a.providerRequestId)));
  const next = asksQuestion && effective === "AWAITING_APPROVAL" ? "Waiting for your answer" : nextStep(effective, state.label);
  const finished = FINISHED.has(effective);
  const { reply } = chatTurn(snapshot?.events ?? [], finished);
  const runs = snapshot?.detail.runs ?? [];
  const run = runs.at(-1);
  const assistant = run?.assistant_id ?? route?.chosen ?? null;
  const summary = snapshot?.detail.verification ?? null;
  const verification = snapshot ? latestRunVerification(snapshot.events, summary, run?.id) : null;
  const checks = checksLabel(verification, summary);
  const switched = takeover(runs);
  // The model and effort stay beside the agent, while it works and after.
  const agent = [assistant ? agentName(assistant) : "", ...(run ? runModel(run.modelIdentity, observedModel(snapshot?.events ?? [], run.id)) : [])].filter(Boolean);
  const facts = [next, runDuration(run), filesChanged(snapshot?.events ?? []), checks === "nothing to check" ? "" : checks ?? ""].filter(Boolean);
  return <div className="mission-conversation is-chat">
    {attachedApps.length > 0 && <span className="badge">Uses: {attachedApps.join(", ")}</span>}
    {noAssistant && matchingApps.length > 0 && <div className="status-line" role="status">
      <strong>No eligible assistant</strong>
      {matchingApps.map(name => <p key={name}>{name} needs a runtime with skill + MCP support. None is available now.</p>)}
    </div>}
    {loading && <p role="status" className="sr-only">Checking for approvals…</p>}
    {error && <p role="alert" className="error">Couldn't check for approvals: {error}</p>}
    <div className="chat-turn chat-turn-user shell-user-goal">
      <strong className="sr-only">{asked ? `You asked · ${asked}` : "You asked"}</strong>
      <FoldedRequest text={task.goal} />
    </div>
    <div className="chat-turn chat-turn-agent">
      <div className="chat-turn-body">
        {switched && <p className="chat-takeover">{switched}</p>}
        {snapshot && !snapshot.unavailable.includes("Events") && <section className="chat-result" aria-label="Mission result and verification">
          <LiveSteps events={snapshot.events} finished={finished} running={effective === "RUNNING"} waiting={next}
            since={run?.started_at} facts={facts} agent={agent} reason={state.reason} detailsOpen={detailsOpen} onDetails={onToggleDetails} />
        </section>}
        <div className="shell-messages chat-messages" aria-label="Mission transcript">
          {!snapshot ? <p className="chat-waiting">Reading mission messages…</p> : snapshot.unavailable.includes("Events") ? <p className="chat-waiting">Mission messages unavailable.</p>
            : reply ? <RichText text={reply.text} className={isShort(reply.text) ? "chat-reply is-short" : "chat-reply"} />
            : finished && <p className="chat-waiting">No agent reply recorded.</p>}
        </div>
        {snapshot && <ProjectPlan events={snapshot.events} />}
      </div>
    </div>
    <RememberedApprovals items={remembered} busy={busy} onForget={id => void forget(id)} />
    {approvals}
    <p className="shell-notice" role="status">{finished ? "" : notice || (pending.length ? "" : sent)}</p>
  </div>;
}

/** A one-line answer is set larger, so "1 + 1 = 2." reads as the answer and not as a caption. */
const isShort = (text: string) => text.length <= 80 && !text.includes("\n");
