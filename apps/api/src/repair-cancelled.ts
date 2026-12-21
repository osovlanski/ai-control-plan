import { EventRetention } from "./modules/retention.js";
import type { Db } from "./db/index.js";

interface Candidate {
  taskId: string;
  sessionId: string;
  approvalId: string;
  requestId: string;
  eligible: number;
}

// One writer transaction, including the eligibility read and audit sequence.
// This is deliberately narrower than general session recovery.
export function repairCancelled(db: Db, tasks: string[], apply: boolean) {
  if (!tasks.length || new Set(tasks).size !== tasks.length) throw new Error("Specify distinct task IDs");
  const run = db.transaction(() => {
    const at = new Date().toISOString();
    const pending = db.prepare(`
      SELECT t.id AS taskId, r.id AS sessionId, a.id AS approvalId, a.provider_request_id AS requestId,
        (t.state = 'CANCELLED' AND r.session_state = 'CANCELLED'
         AND r.execution_request_id IS NOT NULL AND a.decision IS NULL AND a.settled_reason IS NULL
         AND (r.lease_token IS NULL OR julianday(r.lease_expires_at) <= julianday(?))
         AND EXISTS (SELECT 1 FROM execution_results e WHERE e.session_id=r.id
                     AND e.terminal_state='CANCELLED' AND e.outcome='cancelled')
         AND NOT EXISTS (SELECT 1 FROM execution_attempts x WHERE x.session_id=r.id
                         AND x.state NOT IN ('settled','dropped'))) AS eligible
      FROM tasks t JOIN runs r ON t.id=r.task_id JOIN approvals a ON a.session_id=r.id
      WHERE t.id=? AND a.state='pending' ORDER BY r.id,a.id`);
    const rows = tasks.flatMap(id => {
      if (!db.prepare("SELECT 1 FROM tasks WHERE id=? AND state='CANCELLED'").get(id)) {
        throw new Error("Expected an existing cancelled task: " + id);
      }
      return pending.all(at, id) as Candidate[];
    });
    if (rows.some(row => row.eligible !== 1)) throw new Error("Unsafe pending approval: aborting entire repair");
    // Retention moves whole tasks into gzip snapshots. Sequence numbers
    // belong to individual runs and live events can follow an archive.
    const archived = new Map<string, number>();
    const retention = new EventRetention(db);
    for (const taskId of new Set(rows.map(row => row.taskId))) {
      const events = retention.events(taskId);
      const count = db.prepare("SELECT event_count FROM event_archives WHERE task_id=?").pluck().get(taskId);
      if (events.length !== (count ?? 0)) throw new Error("Incomplete event archive");
      for (const { run_id, seq } of events) {
        if (typeof run_id !== "string" || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
          throw new Error("Invalid archived event sequence");
        }
        archived.set(run_id, Math.max(archived.get(run_id) ?? 0, seq));
      }
    }
    if (!apply || !rows.length) return rows;
    const expire = db.prepare(`UPDATE approvals SET state='expired', settled_reason='cancelled_with_task', updated_at=?
      WHERE id=? AND session_id=? AND state='pending' AND decision IS NULL`);
    const audit = db.prepare(`INSERT INTO events (run_id, seq, ts, type, summary, payload)
      SELECT ?, MAX(?, COALESCE(MAX(seq),0))+1, ?, 'approval.settled', ?, ? FROM events WHERE run_id=?`);
    for (const { sessionId, approvalId, requestId } of rows) {
      if (expire.run(at, approvalId, sessionId).changes !== 1) throw new Error("Approval changed");
      const payload = { requestId, reason: "cancelled_with_task", terminalState: "CANCELLED" };
      if (audit.run(sessionId, archived.get(sessionId) ?? 0, at, "Operator backfill: cancelled_with_task", JSON.stringify(payload), sessionId).changes !== 1) {
        throw new Error("Missing settlement audit event");
      }
    }
    return rows;
  });
  return apply ? run.immediate() : run.deferred();
}
