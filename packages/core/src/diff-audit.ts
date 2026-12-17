/**
 * Diff audit (API 2.43, C1 of docs/agentic-os-ideas-3-plan.md): facts about a mission's diff that a
 * "done" summary can hide. Read-only and deterministic: no language model reads the diff, and a flag
 * is information only. It never fails verification, blocks a publication or changes a task's state.
 */

/** Git's name-status letters the plane reports (C copy and T type change included). */
export type TaskDiffStatus = "A" | "M" | "D" | "R" | "C" | "T";

/** Why a changed file's content was not read. Its status, modes and counts are still reported. */
export type TaskDiffContentSkip = "binary" | "symlink" | "submodule" | "size" | "file-limit";

export interface TaskDiffFileSummary {
  path: string;
  /** The source path of a rename or copy; null otherwise. */
  oldPath: string | null;
  status: TaskDiffStatus;
  /** Git file modes as octal strings (`100644`, `100755`, `120000`); null on the side that does not exist. */
  oldMode: string | null;
  newMode: string | null;
  binary: boolean;
  /** Numstat counts; null for a binary file. */
  added: number | null;
  deleted: number | null;
  contentSkipped: TaskDiffContentSkip | null;
}

export const DIFF_AUDIT_RULES = [
  /** A test file was modified, renamed or deleted (a deleted test is named in the detail). */
  "test-file-changed",
  /** An added line carries a skip/only/todo marker. */
  "skip-marker-added",
  /** AGENTS.md, CLAUDE.md, .claude/**, .codex/**, .github/workflows/** or package.json `scripts`. */
  "instruction-or-policy-file",
  /** A file's mode changed, or it was added executable or as a symlink. */
  "mode-changed",
  /** A changed file the final summary does not name. Evaluated only when there is a summary. */
  "not-in-summary",
  /** A changed file outside the declared file list. Evaluated only when a list exists. */
  "outside-declared-files",
] as const;
export type DiffAuditRule = (typeof DIFF_AUDIT_RULES)[number];

export interface DiffAuditFlag {
  rule: DiffAuditRule;
  file: string;
  /** Plain words; any quoted line is redacted and cut. */
  detail: string;
}

export type DiffAuditUnavailableReason =
  | "no-repository"
  | "no-base"
  | "no-checkpoint"
  | "checkpoint-without-commit"
  | "ref-unresolved";

export interface DiffAuditAvailable {
  taskId: string;
  available: true;
  /** Always true: nothing here gates verification, publication or task state. */
  informational: true;
  checkpoint: { id: string; at: string; gitRef: string };
  base: { ref: string; sha: string };
  files: TaskDiffFileSummary[];
  flags: DiffAuditFlag[];
  checked: {
    /** `checked` against the latest run's last message; `no-summary` when there is none. */
    summary: "checked" | "no-summary";
    /** `checked` against a backlog item's `files`; `none` when the task declares no list. */
    declaredFiles: "checked" | "none";
  };
  /** True when a cap cut the file list or the lines read; the flags may then be incomplete. */
  truncated: boolean;
}

export interface DiffAuditUnavailable {
  taskId: string;
  available: false;
  informational: true;
  reason: DiffAuditUnavailableReason;
}

/** `GET /api/tasks/:id/diff-audit` (tasks.read). */
export type TaskDiffAudit = DiffAuditAvailable | DiffAuditUnavailable;
