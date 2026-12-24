/**
 * Cancelling a task that was split also ends what the person approved with it: the parts that never ran and the
 * review loop on any part. Work that already runs is left to end by itself, and nothing starts after it.
 *
 * Runs inside the transaction that cancels the parent, so a crash leaves all of it or none.
 */
import { TERMINAL_STATES } from "@agent-plane/core";
import type { Db } from "../db/index.js";

export interface PartsCancelled {
  /** The parts this call cancelled. */
  cancelled: string[];
  /** Parts, and reviews or fixes of their loops, that had started and have not ended. */
  stillRunning: string[];
}

export function cancelParts(db: Db, parentId: string, act: { cancel(taskId: string): void; stopLoop(taskId: string): void }): PartsCancelled {
  const ended = JSON.stringify(TERMINAL_STATES);
  const parts = db.prepare("SELECT id FROM tasks WHERE parent_task_id = ? ORDER BY created_at, rowid").pluck().all(parentId) as string[];
  // The loop first: it must not see a cancelled part as work that failed.
  for (const id of parts) act.stopLoop(id);
  const cancelled = db.prepare(`SELECT id FROM tasks t WHERE parent_task_id = ? AND state NOT IN (SELECT value FROM json_each(?))
    AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.id) ORDER BY created_at, rowid`).pluck().all(parentId, ended) as string[];
  for (const id of cancelled) act.cancel(id);
  const stillRunning = db.prepare(`SELECT id FROM tasks WHERE state NOT IN (SELECT value FROM json_each(@ended)) AND (parent_task_id = @parentId
    OR id IN (SELECT lt.task_id FROM review_loop_tasks lt JOIN review_loops l ON l.id = lt.loop_id JOIN tasks p ON p.id = l.task_id WHERE p.parent_task_id = @parentId))
    ORDER BY created_at, rowid`).pluck().all({ parentId, ended }) as string[];
  return { cancelled, stillRunning };
}
