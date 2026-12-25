import { ProjectPlan } from "./ProjectPlan.js";
import { FINISHED, agentName, approvalAsk, chatTurn, checksLabel, liveStep, runDuration, runModel, takeover } from "./chat-turn.js";
import { HOW_PANEL_ID } from "./HowItGotHere.js";
import { useEffect, useState } from "react";
import { api, isRateLimited, type SessionDetail } from "../api.js";
import type { Snapshot } from "../board/Inspector.js";
import { missionState, type Mission } from "../board/execution.js";
import { POLL_MS, startPolling } from "../board/poll.js";
import { describeState, latestRunVerification, observedModel } from "../orbital.js";
import { FoldedRequest, RichText, agentInitial } from "./RichText.js";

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
 * One mission as a chat turn: what you asked, then the agent's answer. How it got there is one press away
 * (HowItGotHere), so a one-line answer reads as one line.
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
  const respond = async (requestId: string, approved: boolean) => {
    setBusy(true); setNotice("");
    try {
      await api.approve(task.id, requestId, approved);
      setSessions(rows => rows.map(s => ({ ...s, approvals: s.approvals.filter(a => a.providerRequestId !== requestId) })));
      setNotice(approved ? "Approved. Checking that the agent picked it up…" : "Denied. Checking the mission…");
      setRevision(r => r + 1); onChanged();
    } catch (e) { setNotice(`Your decision was not recorded: ${e instanceof Error ? e.message : String(e)}`); }
    finally { setBusy(false); }
  };
  const route = snapshot?.routing.at(-1);
  const noAssistant = route?.explanation.ruleFired === "no-eligible-candidate";
  const attachedApps = snapshot?.detail.attachedApps ?? [];
  const matchingApps = snapshot?.detail.matchingApps ?? [];
  const approvals = pending.map(a => {
      const event = snapshot?.events.find(e => e.type === "approval.requested" &&
        (e.payload as { requestId?: string } | null)?.requestId === a.providerRequestId);
      const ask = approvalAsk(event, a.assistantId);
      return <div key={a.id} className="shell-approval" role="group" aria-label="Mission approval">
        <div><strong>{ask.title}</strong>{ask.subject && <pre className="shell-approval-subject" dir="ltr"><code>{ask.subject}</code></pre>}
          {ask.note && <p className="fine-print" dir="auto">{ask.note}</p>}</div>
        <button className="btn btn-primary" disabled={busy} onClick={() => void respond(a.providerRequestId, true)}>Approve</button>
        <button className="btn btn-danger" disabled={busy} onClick={() => void respond(a.providerRequestId, false)}>Deny</button>
      </div>;
    });
  const finished = FINISHED.has(effective);
  const { reply, steps } = chatTurn(snapshot?.events ?? [], finished);
  const runs = snapshot?.detail.runs ?? [];
  const run = runs.at(-1);
  const assistant = run?.assistant_id ?? route?.chosen ?? null;
  const summary = snapshot?.detail.verification ?? null;
  const verification = snapshot ? latestRunVerification(snapshot.events, summary, run?.id) : null;
  const checks = checksLabel(verification, summary);
  const switched = takeover(runs);
  const live = effective === "RUNNING" ? liveStep(steps) : null;
  const facts = [nextStep(effective, state.label), assistant ? agentName(assistant) : "",
    ...(run ? runModel(run.modelIdentity, observedModel(snapshot?.events ?? [], run.id)) : []), finished ? runDuration(run) : "",
    checks === "nothing to check" ? "" : checks ?? ""].filter(Boolean);
  return <div className="mission-conversation is-chat">
    {attachedApps.length > 0 && <span className="badge">Uses: {attachedApps.join(", ")}</span>}
    {noAssistant && matchingApps.length > 0 && <div className="status-line" role="status">
      <strong>No eligible assistant</strong>
      {matchingApps.map(name => <p key={name}>{name} needs a runtime with skill + MCP support. None is available now.</p>)}
    </div>}
    {loading && <p role="status" className="sr-only">Checking for approvals…</p>}
    {error && <p role="alert" className="error">Couldn't check for approvals: {error}</p>}
    {approvals}
    <div className="chat-turn chat-turn-user shell-user-goal">
      <strong className="sr-only">{asked ? `You asked · ${asked}` : "You asked"}</strong>
      <FoldedRequest text={task.goal} />
    </div>
    <div className="chat-turn chat-turn-agent">
      <div className="chat-turn-body">
        {switched && <p className="chat-takeover">{switched}</p>}
        <div className="shell-messages chat-messages" aria-label="Mission transcript">
          {!snapshot ? <p className="chat-waiting">Reading mission messages…</p> : snapshot.unavailable.includes("Events") ? <p className="chat-waiting">Mission messages unavailable.</p>
            : reply ? <RichText text={reply.text} className={isShort(reply.text) ? "chat-reply is-short" : "chat-reply"} />
            : <p className={finished ? "chat-waiting" : "chat-waiting is-live"}>{finished ? "No agent reply recorded." : `${live ?? nextStep(effective, state.label)}…`}</p>}
        </div>
        {snapshot && <ProjectPlan events={snapshot.events} />}
        {snapshot && <section className="chat-result" aria-label="Mission result and verification">
          <button type="button" className="chat-how" aria-expanded={detailsOpen} aria-controls={detailsOpen ? HOW_PANEL_ID : undefined} onClick={onToggleDetails}>
            <span className="chat-avatar" aria-hidden="true">{agentInitial(assistant)}</span>
            <span className="chat-how-facts" title={state.reason}>{facts.join(" · ")}</span>
            <span className="chat-how-label">{detailsOpen ? "Hide details" : "How it got here"}</span>
          </button>
        </section>}
      </div>
    </div>
    <p className="shell-notice" role="status">{finished ? "" : notice}</p>
  </div>;
}

/** A one-line answer is set larger, so "1 + 1 = 2." reads as the answer and not as a caption. */
const isShort = (text: string) => text.length <= 80 && !text.includes("\n");
