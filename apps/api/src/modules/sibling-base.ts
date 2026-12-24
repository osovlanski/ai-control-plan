/**
 * Where a subtask that waits on a sibling starts. A task branch is cut at the repository's HEAD, so
 * without this the "tests" part of a split task runs after the "code" part but never sees its work.
 *
 * A COMPLETED sibling in the same repository contributes the commit holding its work. A sibling that
 * did not complete contributes nothing: the only ways past one are the operator's run-now and
 * `onDependencyFailure: wake-anyway`, both explicit, and the caller reports them by name. A completed
 * sibling whose work cannot be read, or two whose work has diverged, refuse the start: beginning at
 * HEAD would silently drop work the subtask was told to build on.
 */
import { existsSync } from "node:fs";
import type { Db } from "../db/index.js";
import { branchHead, commitCheckpoint, isAncestor } from "../repo/git.js";

export class SiblingBaseError extends Error {
  readonly reason = "sibling_base_unavailable";
  constructor(detail: string) {
    super(`sibling_base_unavailable: ${detail}`);
    this.name = "SiblingBaseError";
  }
}

export interface SiblingBase {
  /** Undefined when no sibling contributes a commit: the branch starts where it always did. */
  baseCommit?: string;
  /** The sibling whose commit is the base. */
  from?: string;
  /** Siblings the subtask waited on that did not complete. */
  missing: string[];
}

interface SiblingRow { id: string; state: string; repo_path: string | null; worktree_path: string | null; branch: string | null; run_as: string | null }

export class SiblingBaseResolver {
  /** Two dependents of one sibling can start together; git allows one writer per worktree index. */
  private readonly reading = new Map<string, Promise<string>>();

  constructor(private readonly db: Db, private readonly settled: (taskId: string) => Promise<void>) {}

  async resolve(taskId: string, repoPath: string): Promise<SiblingBase> {
    const ids = this.waitedOn(taskId);
    const missing: string[] = [];
    let base: { id: string; commit: string } | undefined;
    for (const id of ids) {
      const row = this.db.prepare("SELECT id, state, repo_path, worktree_path, branch, run_as FROM tasks WHERE id = ?").get(id) as SiblingRow | undefined;
      if (row?.state !== "COMPLETED") { missing.push(id); continue; }
      if (row.repo_path !== repoPath) continue; // its work is not in this repository
      const commit = await this.commitOf(row, repoPath);
      if (!base || await isAncestor(repoPath, base.commit, commit)) base = { id, commit };
      else if (!await isAncestor(repoPath, commit, base.commit)) {
        throw new SiblingBaseError(`the work of ${base.id} and ${id} has diverged; make one of them wait on the other`);
      }
    }
    return { missing, ...(base ? { baseCommit: base.commit, from: base.id } : {}) };
  }

  /** The siblings of the task's last dependency wait. A later pool or quota wait does not erase it. */
  private waitedOn(taskId: string): string[] {
    const row = this.db.prepare(`SELECT w.depends_on FROM wait_conditions w JOIN tasks t ON t.id = w.task_id
      WHERE w.task_id = ? AND w.kind = 'dependency' AND t.parent_task_id IS NOT NULL ORDER BY w.generation DESC LIMIT 1`).get(taskId) as { depends_on: string } | undefined;
    return row ? JSON.parse(row.depends_on) as string[] : [];
  }

  private commitOf(row: SiblingRow, repoPath: string): Promise<string> {
    const pending = this.reading.get(row.id);
    if (pending) return pending;
    const work = this.readCommit(row, repoPath).finally(() => this.reading.delete(row.id));
    this.reading.set(row.id, work);
    return work;
  }

  private async readCommit(row: SiblingRow, repoPath: string): Promise<string> {
    // The legacy path marks a task COMPLETED before its completion checkpoint is committed.
    await this.settled(row.id);
    try {
      if (row.worktree_path && existsSync(row.worktree_path)) {
        // A completion checkpoint tolerates a failed commit, so the tree is committed here if it is still dirty.
        const commit = await commitCheckpoint(row.worktree_path, `checkpoint(${row.id}): base of a dependent subtask`,
          row.run_as === "agent" ? { confined: repoPath } : undefined);
        if (commit) return commit;
      }
      if (row.branch) return await branchHead(repoPath, row.branch);
    } catch (err) {
      throw new SiblingBaseError(`the work of ${row.id} could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
    throw new SiblingBaseError(`${row.id} completed without a branch`);
  }
}
