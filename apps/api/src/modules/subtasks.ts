/**
 * qcq-06 S1: the producer side of the subtask link. A subtask is an ordinary task created under a
 * parent by `POST /api/tasks/:id/subtasks` (commands.write only). Nothing here dispatches, defers or
 * budgets anything: the link is a record, read by the task reads and the advisory parent estimate.
 *
 * The rules about the link itself (no self, depth one, immutable) are database triggers (migration
 * 063). The rules that read live state are checked here, inside the transaction that inserts the
 * child, so the per-parent cap and the sibling check cannot be raced.
 */
import { isTerminal, type TaskState, type WaitInput } from "@agent-plane/core";
import type { Db } from "../db/index.js";

export const DEFAULT_MAX_SUBTASKS = 20;

export type SubtaskRefusal = "not_found" | "invalid_state" | "depth_exceeded" | "subtask_limit" | "invalid_input" | "dependency_not_sibling";

export class SubtaskError extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly reason: SubtaskRefusal, message: string) {
    super(message);
    this.name = "SubtaskError";
  }
}

export class SubtaskService {
  constructor(private db: Db, private maxChildren: number = DEFAULT_MAX_SUBTASKS) {}

  /** Children of a parent, oldest first. */
  childIds(parentId: string): string[] {
    return (this.db.prepare("SELECT id FROM tasks WHERE parent_task_id = ? ORDER BY created_at, rowid").all(parentId) as Array<{ id: string }>).map((r) => r.id);
  }

  parentOf(taskId: string): string | null {
    return (this.db.prepare("SELECT parent_task_id FROM tasks WHERE id = ?").get(taskId) as { parent_task_id: string | null } | undefined)?.parent_task_id ?? null;
  }

  /** Throws SubtaskError unless `parentId` may take one more child with this input. Call inside the insert's transaction. */
  assertCanAdopt(parentId: string, input: { mode?: string; wait?: WaitInput }): void {
    const parent = this.db.prepare("SELECT state, parent_task_id FROM tasks WHERE id = ?").get(parentId) as { state: TaskState; parent_task_id: string | null } | undefined;
    if (!parent) throw new SubtaskError(404, "not_found", `Unknown task ${parentId}`);
    if (parent.parent_task_id !== null) throw new SubtaskError(409, "depth_exceeded", "a subtask cannot have subtasks");
    if (isTerminal(parent.state)) throw new SubtaskError(409, "invalid_state", `the parent task is ${parent.state}`);
    if (input.mode !== undefined && input.mode !== "single") throw new SubtaskError(400, "invalid_input", "a subtask runs in single mode");
    const children = this.childIds(parentId);
    if (children.length >= this.maxChildren) throw new SubtaskError(409, "subtask_limit", `this parent already has ${children.length} subtasks (limit ${this.maxChildren})`);
    if (input.wait?.kind === "dependency") {
      const siblings = new Set(children);
      const stray = input.wait.dependsOn.filter((id) => !siblings.has(id));
      if (stray.length) throw new SubtaskError(400, "dependency_not_sibling", `a subtask may wait only on its siblings; not siblings: ${stray.join(", ")}`);
    }
  }
}
