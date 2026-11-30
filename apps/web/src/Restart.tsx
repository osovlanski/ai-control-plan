import { useEffect, useState } from "react";
import { api, type SessionSummary } from "./api.js";

type RestartOffer = { sessionId: string; decisionSeq: number };
type RestartAudit = { taskId: string; sessions: SessionSummary[]; offer: RestartOffer | null };

/** Recovery decisions are session audit facts, never inferred from a pause or approval. */
export function useRestartOffered(taskId: string | null, state: string, sessions: SessionSummary[]) {
  const eligibleTaskId = state === "WAITING_INPUT" ? taskId : null;
  const [audit, setAudit] = useState<RestartAudit | null>(null);

  useEffect(() => {
    if (!eligibleTaskId) {
      setAudit(null);
      return;
    }
    let active = true;
    const read = async () => {
      let offer: RestartOffer | null = null;
      try {
        const rows = await Promise.all(sessions.filter(s => !s.endedAt).map(s => api.session(s.sessionId)));
        for (const session of rows) {
          if (session.endedAt || session.taskId !== eligibleTaskId) continue;
          const decision = session.audit.filter(event =>
            event.type === "recovery.decision" && (event.payload as { action?: string } | null)?.action === "resume_offered"
          ).at(-1);
          if (decision) {
            offer = { sessionId: session.sessionId, decisionSeq: decision.seq };
            break;
          }
        }
      } catch {
        // Failed audit reads cannot enable a restart.
      }
      if (active) setAudit({ taskId: eligibleTaskId, sessions, offer });
    };
    void read();
    return () => { active = false; };
  }, [eligibleTaskId, sessions]);

  if (!audit?.offer || audit.taskId !== eligibleTaskId) return null;
  const { sessionId, decisionSeq } = audit.offer;
  if (!sessions.some(session => session.sessionId === sessionId && !session.endedAt)) return null;
  // Keep the confirmation mounted during rereads, but block submission until the audit matches.
  return { key: JSON.stringify([eligibleTaskId, sessionId, decisionSeq]), checking: audit.sessions !== sessions };
}

/** An error earns a Restart beside it only when it names the restart route; notices never do. */
export function namesRestartRoute(text: string): boolean {
  return /\/api\/tasks\/[^/\s]+\/restart\b/.test(text);
}

export function Restart({ taskId, busy, onRestart }: { taskId: string; busy: boolean; onRestart: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const style = { font: "inherit", color: "inherit", background: "transparent", border: "1px solid currentColor", borderRadius: 6, padding: "0.35rem 0.6rem", cursor: "pointer" };
  return <span role="group" aria-label="Restart task">
    {confirm ? <>Restart {taskId} from its checkpoint? <button style={style} type="button" disabled={busy} onClick={() => { setConfirm(false); onRestart(); }}>Confirm restart</button> <button style={style} type="button" onClick={() => setConfirm(false)}>Keep waiting</button></>
      : <button style={style} type="button" disabled={busy} onClick={() => setConfirm(true)}>Restart</button>}
  </span>;
}
