import { useEffect, useState } from "react";
import { api, isRateLimited, type SessionDetail } from "../api.js";
import type { Snapshot } from "../board/useMissionSnapshot.js";
import { POLL_MS, startPolling } from "../board/poll.js";
import type { ApprovalAnswer } from "./ApprovalCard.js";

/**
 * What one mission waits for you to allow or answer, and the answer itself. One implementation for the
 * conversation and the Missions home, so a decision is read and recorded the same way in both.
 */
export function useApprovals(taskId: string, snapshot: Snapshot | null, onChanged: () => void) {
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
        const list = await api.sessions(taskId);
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
  }, [taskId, revision]);
  const pending = sessions.flatMap(s => s.approvals.filter(a => a.state === "pending").map(a => ({ ...a, sessionId: s.sessionId, assistantId: s.assistantId })));
  const requestOf = (requestId: string) => snapshot?.events.find(e => e.type === "approval.requested" &&
    (e.payload as { requestId?: string } | null)?.requestId === requestId);
  const remembered = sessions.flatMap(s => s.approvals.filter(a => a.remembered)
    .map(a => ({ requestId: a.providerRequestId, kind: a.rememberable, event: requestOf(a.providerRequestId) })));
  const forget = async (requestId: string) => {
    setBusy(true); setNotice("");
    try { await api.forgetApproval(taskId, requestId); setNotice("You will be asked again."); setRevision(r => r + 1); }
    catch (e) { setNotice(`Nothing changed: ${e instanceof Error ? e.message : String(e)}`); }
    finally { setBusy(false); }
  };
  /** True when the plane recorded the decision. */
  const respond = async (requestId: string, { approved, ...reply }: ApprovalAnswer): Promise<boolean> => {
    setBusy(true); setNotice(""); setSent("");
    try {
      await api.approve(taskId, requestId, approved, reply);
      setSessions(rows => rows.map(s => ({ ...s, approvals: s.approvals.filter(a => a.providerRequestId !== requestId) })));
      setSent(reply.answers ? "Answer sent. Checking that the agent picked it up…" : approved ? "Approved. Checking that the agent picked it up…" : "Denied. Checking the mission…");
      setRevision(r => r + 1); onChanged();
      return true;
    } catch (e) { setNotice(`Your decision was not recorded: ${e instanceof Error ? e.message : String(e)}`); return false; }
    finally { setBusy(false); }
  };
  return { pending, requestOf, remembered, respond, forget, busy, loading, error, notice, setNotice, sent };
}
