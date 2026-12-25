/**
 * Read-only pass, stage S1: shadow records only (docs/security/read-only-pass-proposal.md).
 *
 * `observe` runs at the pre-exec hook beside the tool gate. It classifies the call, checks the lane
 * preconditions the applied pass would need (§6.2), checks every path against the worktree with
 * `realpath` (§6.5) and records one row. It returns nothing and changes no answer: nothing in the
 * approval flow reads it. Any failure here is swallowed by the caller, so the gate is unaffected.
 *
 * The plane never runs a repository command here (G21): `realpath` and `lstat` are syscalls.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Db } from "../db/index.js";
import { READ_ONLY_PASS_SPEC_VERSION, classifyReadOnly, reemitReadOnly } from "@agent-plane/core";

/** Per-session would-pass budget (proposal §6.10, D9). Past it the verdict is `precondition: budget`. */
export const READ_ONLY_PASS_BUDGET = { perSession: 120, perWindow: 30, windowMs: 5 * 60_000 } as const;
/** The kill switch file, in the workspace directory. Present ⇒ the pass records nothing. */
export const READ_ONLY_PASS_KILL_FILE = "read-only-pass.disabled";

export type PreconditionReason =
  | "not-pre-exec"
  | "not-shell"
  | "plane-lane"
  | "adapter"
  | "approval-mode"
  | "no-worktree"
  | "path-outside-worktree"
  | "path-unreadable"
  | "git-dir"
  | "binary"
  | "budget";

export interface ReadOnlyPassObservation {
  hook: "pre-exec" | "post-start";
  sessionId: string;
  providerRequestId?: string;
  toolName: string;
  commandText?: string;
  shell?: boolean;
  approvalMode: string;
  worktreePath?: string;
  /** Present only for a repository-bound task; a scratch task's `worktreePath` is its scratch dir. */
  repoPath?: string;
}

export interface ReadOnlyPassDeps {
  db: Db;
  workspaceDir: string;
  taskOfSession: (sessionId: string) => string | undefined;
  assistantOfSession: (sessionId: string) => string | undefined;
  /** Whether an assistant id runs the Claude Code adapter (`provider: anthropic`), the only one with a pre-exec relay the pass could use. */
  isClaudeAssistant: (assistantId: string) => boolean;
  now?: () => Date;
  /** Test seam: whether an absolute binary is root-owned and not group- or world-writable. */
  binaryOk?: (path: string) => boolean;
}

export interface ReadOnlyPassRecord {
  verdict: "read-only" | "not-read-only" | "precondition";
  reason: string;
  specIds: string[];
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

function defaultBinaryOk(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() && st.uid === 0 && (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/** True when `p` is `root` or below it. Both are real paths. */
export function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && rel !== "..");
}

/** `realpath` of `p`, or of its nearest existing parent for a path that does not exist yet. */
export function realOrParent(p: string): string | undefined {
  let cur = p;
  for (let i = 0; i < 64; i += 1) {
    try {
      return realpathSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      const up = dirname(cur);
      if (up === cur) return undefined;
      cur = up;
    }
  }
  return undefined;
}

export class ReadOnlyPassShadow {
  private readonly now: () => Date;
  private readonly binaryOk: (path: string) => boolean;
  private readonly binaryCache = new Map<string, boolean>();

  constructor(private readonly d: ReadOnlyPassDeps) {
    this.now = d.now ?? (() => new Date());
    this.binaryOk = d.binaryOk ?? defaultBinaryOk;
  }

  /** The kill switch: one `stat` per call, so it works without a restart and while the API is wedged. */
  killed(): boolean {
    return existsSync(join(this.d.workspaceDir, READ_ONLY_PASS_KILL_FILE));
  }

  /** Classify and record one pre-exec call. Returns the row it wrote, or undefined when it wrote none. */
  observe(input: ReadOnlyPassObservation): ReadOnlyPassRecord | undefined {
    if (input.hook !== "pre-exec") return undefined;
    if (this.killed()) return undefined;
    const taskId = this.d.taskOfSession(input.sessionId);
    const decidedAt = this.now().toISOString();
    const write = (rec: ReadOnlyPassRecord, hashes: { command?: string; canonical?: string } = {}): ReadOnlyPassRecord => {
      this.d.db
        .prepare(
          `INSERT INTO read_only_pass_records
             (session_id, task_id, provider_request_id, mode, verdict, reason, spec_version, spec_ids, tool_name, command_sha256, canonical_sha256, decided_at)
           VALUES (?, ?, ?, 'shadow', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.sessionId,
          taskId ?? null,
          input.providerRequestId ?? null,
          rec.verdict,
          rec.reason,
          READ_ONLY_PASS_SPEC_VERSION,
          JSON.stringify(rec.specIds),
          input.toolName.slice(0, 128),
          hashes.command ?? null,
          hashes.canonical ?? null,
          decidedAt,
        );
      return rec;
    };
    const pre = (reason: PreconditionReason, specIds: string[] = [], hashes: { command?: string } = {}) =>
      write({ verdict: "precondition", reason, specIds }, hashes);

    const shell = input.shell ?? /^bash$/i.test(input.toolName);
    if (!shell || input.commandText === undefined || !/^bash$/i.test(input.toolName)) return pre("not-shell");
    const command = input.commandText;
    const commandHash = sha256(command);

    // The classifier first, so every Bash row says whether the shape would pass at all; the lane
    // preconditions then say whether the applied pass could have used it.
    const c = classifyReadOnly(command);
    if (c.verdict === "not-read-only") return write({ verdict: "not-read-only", reason: c.reason, specIds: [] }, { command: commandHash });

    const lane = this.lane(input, taskId);
    if (lane) return pre(lane, c.specIds, { command: commandHash });
    const worktree = input.worktreePath!;
    let root: string;
    try {
      root = realpathSync(worktree);
    } catch {
      return pre("no-worktree", c.specIds, { command: commandHash });
    }
    for (const p of c.paths) {
      const real = realOrParent(resolve(root, p));
      if (real === undefined) return pre("path-unreadable", c.specIds, { command: commandHash });
      if (!inside(root, real)) return pre("path-outside-worktree", c.specIds, { command: commandHash });
    }
    if (c.usesGit && !this.gitFileOk(root)) return pre("git-dir", c.specIds, { command: commandHash });
    for (const cmd of c.commands) {
      for (const bin of cmd.git ? ["/usr/bin/env", cmd.binary] : [cmd.binary]) {
        let ok = this.binaryCache.get(bin);
        if (ok === undefined) this.binaryCache.set(bin, (ok = this.binaryOk(bin)));
        if (!ok) return pre("binary", c.specIds, { command: commandHash });
      }
    }
    if (this.overBudget(input.sessionId)) return pre("budget", c.specIds, { command: commandHash });
    return write({ verdict: "read-only", reason: "ok", specIds: c.specIds }, { command: commandHash, canonical: sha256(reemitReadOnly(c, root)) });
  }

  /** §6.2: the agent lane, Claude with relay, `prompt-on-escalation`, a repository worktree. */
  private lane(input: ReadOnlyPassObservation, taskId: string | undefined): PreconditionReason | undefined {
    const runAs = taskId
      ? (this.d.db.prepare("SELECT run_as FROM tasks WHERE id = ?").get(taskId) as { run_as?: string | null } | undefined)?.run_as
      : undefined;
    if (runAs !== "agent") return "plane-lane";
    const assistant = this.d.assistantOfSession(input.sessionId);
    if (!assistant || !this.d.isClaudeAssistant(assistant)) return "adapter";
    if (input.approvalMode !== "prompt-on-escalation") return "approval-mode";
    if (!input.worktreePath || !input.repoPath) return "no-worktree";
    return undefined;
  }

  /** §6.6: the worktree's `.git` must be a regular file (a linked worktree), not a directory or link the agent made. */
  private gitFileOk(root: string): boolean {
    try {
      return lstatSync(join(root, ".git")).isFile();
    } catch {
      return false;
    }
  }

  private overBudget(sessionId: string): boolean {
    const row = this.d.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN decided_at >= ? THEN 1 ELSE 0 END) AS recent
           FROM read_only_pass_records WHERE session_id = ? AND verdict = 'read-only'`,
      )
      .get(new Date(this.now().getTime() - READ_ONLY_PASS_BUDGET.windowMs).toISOString(), sessionId) as { total: number; recent: number | null };
    return row.total >= READ_ONLY_PASS_BUDGET.perSession || (row.recent ?? 0) >= READ_ONLY_PASS_BUDGET.perWindow;
  }
}

export interface ReadOnlyPassSummary {
  mode: "off" | "shadow";
  killed: boolean;
  specVersion: string;
  since?: string;
  total: number;
  byVerdict: Record<string, number>;
  byReason: Record<string, number>;
  bySpec: Record<string, number>;
  sessions: number;
}

/** Counts for `GET /api/decisions/read-only-pass`. No command text. */
export function readOnlyPassSummary(db: Db, opts: { mode: "off" | "shadow"; killed: boolean; since?: string }): ReadOnlyPassSummary {
  const where = opts.since ? "WHERE decided_at >= ?" : "";
  const args = opts.since ? [opts.since] : [];
  const rows = db.prepare(`SELECT verdict, reason, spec_ids, session_id FROM read_only_pass_records ${where}`).all(...args) as Array<{
    verdict: string;
    reason: string;
    spec_ids: string;
    session_id: string;
  }>;
  const byVerdict: Record<string, number> = {};
  const byReason: Record<string, number> = {};
  const bySpec: Record<string, number> = {};
  const sessions = new Set<string>();
  for (const r of rows) {
    byVerdict[r.verdict] = (byVerdict[r.verdict] ?? 0) + 1;
    const key = `${r.verdict}:${r.reason}`;
    byReason[key] = (byReason[key] ?? 0) + 1;
    if (r.verdict === "read-only") for (const s of JSON.parse(r.spec_ids) as string[]) bySpec[s] = (bySpec[s] ?? 0) + 1;
    sessions.add(r.session_id);
  }
  return {
    mode: opts.mode,
    killed: opts.killed,
    specVersion: READ_ONLY_PASS_SPEC_VERSION,
    ...(opts.since ? { since: opts.since } : {}),
    total: rows.length,
    byVerdict,
    byReason,
    bySpec,
    sessions: sessions.size,
  };
}

export interface ReadOnlyPassReviewRow {
  id: number;
  sessionId: string;
  taskId: string | null;
  verdict: string;
  reason: string;
  specIds: string[];
  decidedAt: string;
  /** The command as the tool event persisted it (already redacted), or null when no event matched. */
  command: string | null;
}

/**
 * The S2 review list: the newest rows of one verdict, each joined to the command its
 * `approval.requested` event persisted. Served under `events.read`, the capability that already
 * reads that text.
 */
export function readOnlyPassReview(db: Db, opts: { verdict: "read-only" | "not-read-only" | "precondition"; limit: number; since?: string }): ReadOnlyPassReviewRow[] {
  const rows = db
    .prepare(
      `SELECT r.id, r.session_id, r.task_id, r.verdict, r.reason, r.spec_ids, r.decided_at,
              (SELECT COALESCE(json_extract(e.payload, '$.input.command'), json_extract(e.payload, '$.command'))
                 FROM events e
                WHERE e.run_id = r.session_id AND e.type = 'approval.requested'
                  AND r.provider_request_id IS NOT NULL
                  AND json_extract(e.payload, '$.requestId') = r.provider_request_id
                ORDER BY e.seq DESC LIMIT 1) AS command
         FROM read_only_pass_records r
        WHERE r.verdict = ? ${opts.since ? "AND r.decided_at >= ?" : ""}
        ORDER BY r.id DESC LIMIT ?`,
    )
    .all(...[opts.verdict, ...(opts.since ? [opts.since] : []), opts.limit]) as Array<{
    id: number;
    session_id: string;
    task_id: string | null;
    verdict: string;
    reason: string;
    spec_ids: string;
    decided_at: string;
    command: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    taskId: r.task_id,
    verdict: r.verdict,
    reason: r.reason,
    specIds: JSON.parse(r.spec_ids) as string[],
    decidedAt: r.decided_at,
    command: typeof r.command === "string" ? r.command : null,
  }));
}
