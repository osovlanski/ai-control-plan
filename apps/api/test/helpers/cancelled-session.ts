import { expect } from "vitest";
import type { Db } from "../../src/db/index.js";

// Task cancellation records intent. The runner writes the result, disposes the
// profile and only then releases its lease. Keep SQLite open through that handback.
export async function expectCancelledSession(db: Db, taskId: string) {
  const sessions = db.prepare(`
    SELECT r.session_state, e.terminal_state, r.lease_token IS NULL AS released
    FROM runs r LEFT JOIN execution_results e ON e.session_id = r.id
    WHERE r.task_id = ?
  `);
  await expect.poll(() => sessions.all(taskId)).toEqual([
    { session_state: "CANCELLED", terminal_state: "CANCELLED", released: 1 },
  ]);
}
