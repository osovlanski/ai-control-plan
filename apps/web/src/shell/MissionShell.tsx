import { ProjectPlan, messageText } from "./ProjectPlan.js";
import { useEffect, useState } from "react";
import { api, isRateLimited, type SessionDetail } from "../api.js";
import type { Snapshot } from "../board/Inspector.js";
import { missionState, type Mission } from "../board/execution.js";
import { POLL_MS, startPolling } from "../board/poll.js";
import { describeState, latestRunVerification, verificationSummaryLabel } from "../orbital.js";
import { VerificationChecks, VerificationVerdict } from "../VerificationChecks.js";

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

export function MissionConversation({ task, snapshot, onChanged, onOpen, expanded = false }: {
  task: Mission; snapshot: Snapshot | null; onChanged: () => void; onOpen: () => void;
  expanded?: boolean;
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
  const Heading = expanded ? "h1" : "h2";
  const events = snapshot?.events.filter(e => expanded || ["message", "approval.requested", "completed", "error"].includes(e.type)).slice(expanded ? -100 : -3) ?? [];
  const verificationSummary = snapshot?.detail.verification ?? null;
  const verification = snapshot ? latestRunVerification(snapshot.events, verificationSummary, snapshot.detail.runs.at(-1)?.id) : null;
  const verificationLabel = verificationSummary ? verificationSummaryLabel(verificationSummary) : "in progress";
  const pending = sessions.flatMap(s => s.approvals.filter(a => a.state === "pending").map(a => ({ ...a, sessionId: s.sessionId })));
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
  return <div className="mission-conversation">
    <div className="shell-conversation-head"><Heading>{task.goal}</Heading><span className={`badge tone-${state.tone}`} title={state.reason}>{state.label}</span></div>
    <p className="fine-print shell-next-step">{nextStep(effective, state.label)}</p>
    {attachedApps.length > 0 && <span className="badge">Uses: {attachedApps.join(", ")}</span>}
    {noAssistant && matchingApps.length > 0 && <div className="status-line" role="status">
      <strong>No eligible assistant</strong>
      {matchingApps.map(name => <p key={name}>{name} needs a runtime with skill + MCP support. None is available now.</p>)}
    </div>}
    {loading && <p role="status">Checking for approvals…</p>}
    {error && <p role="alert" className="error">Couldn't check for approvals: {error}</p>}
    {pending.map(a => {
      const event = snapshot?.events.find(e => e.type === "approval.requested" &&
        (e.payload as { requestId?: string } | null)?.requestId === a.providerRequestId);
      return <div key={a.id} className="shell-approval" role="group" aria-label="Mission approval">
        <div><strong>{event?.summary ?? "Approval requested"}</strong><p className="fine-print">Session {a.sessionId} · request {a.providerRequestId}</p></div>
        <button className="btn btn-primary" disabled={busy} onClick={() => void respond(a.providerRequestId, true)}>Approve</button>
        <button className="btn btn-danger" disabled={busy} onClick={() => void respond(a.providerRequestId, false)}>Deny</button>
      </div>;
    })}
    {expanded && snapshot && <ProjectPlan events={snapshot.events} />}
    {expanded && snapshot && <section className="shell-result-summary" aria-label="Mission result and verification">
      <div><strong>Result &amp; verification</strong><a href={`#/missions/${encodeURIComponent(task.id)}`}>Mission details</a></div>
      <p>Mission status <strong>{state.label}</strong></p>
      {verification || verificationSummary ? <>
        <p>Verification <strong>{verification ? <VerificationVerdict verification={verification} /> : verificationLabel}</strong></p>
        {verification && <VerificationChecks verification={verification} />}
        {!verification && verificationSummary && <p className="fine-print">{[
          verificationSummary.checks.passed && `${verificationSummary.checks.passed} passed`,
          verificationSummary.checks.failed && `${verificationSummary.checks.failed} failed`,
          verificationSummary.checks.skipped && `${verificationSummary.checks.skipped} skipped`,
          verificationSummary.checks.blocked && `${verificationSummary.checks.blocked} blocked`,
        ].filter(Boolean).join(" · ") || "No checks recorded"}. Mission details lists each check.</p>}
        {verificationSummary && <p className="fine-print">Session {verificationSummary.sessionId}</p>}
      </> : <p className="fine-print">No verification result has been recorded yet.</p>}
    </section>}
    {expanded && <div className="shell-user-goal"><strong>{asked ? `You asked · ${asked}` : "You asked"}</strong><p>{task.goal}</p></div>}
    <div className="shell-messages" aria-label={expanded ? "Mission transcript" : "Recent mission messages"}>
      {!snapshot ? <p>Reading mission messages…</p> : snapshot.unavailable.includes("Events") ? <p>Mission messages unavailable.</p>
        : events.length ? events.map(e => <p key={`${e.run_id}:${e.seq}`}><span>{e.type === "message" ? "Agent" : e.type.replaceAll(".", " · ").replaceAll("_", " ")}</span>{expanded && e.type === "message" ? <span style={{ whiteSpace: "pre-wrap" }}>{messageText(e)}</span> : e.summary}{expanded && <small>{e.assistant_id} · session {e.run_id} · <time dateTime={e.ts}>{new Date(e.ts).toLocaleTimeString()}</time></small>}</p>)
        : <p>No agent messages recorded yet.</p>}
    </div>
    {expanded && (snapshot?.events.length ?? 0) > 100 && <p className="fine-print">Showing the latest 100 events. Mission details has the full history.</p>}
    <p className="shell-notice" role="status">{notice}</p>
    <div className="shell-conversation-actions"><button className="btn" onClick={onOpen}>Mission details</button>
      {/* Expanded, the follow-up area below says what can be sent; say it here only where nothing follows. */}
      {!expanded && <span className="fine-print">Replying to the agent isn't available yet. Approve or deny here, or open Mission details.</span>}</div>
  </div>;
}
