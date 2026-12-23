import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { redactText, type TaskDiffContentSkip, type TaskDiffFileSummary, type TaskDiffStatus } from "@agent-plane/core";
import type { Db } from "../db/index.js";
import type { WorkspaceAuthority } from "./harness/workspace-authority.js";

/**
 * A guarded, read-only view of a mission's changes: base ref to its latest checkpoint commit. The diff
 * audit (C1) reads it and the diff viewer (B4) will too, so it carries no audit logic.
 *
 * Every read is of git objects, never of the worktree's files. The checkpoint commit is already in the
 * repository's shared object store, so git runs against the plane-owned main repository's git dir with
 * hooks, fsmonitor, external diff, textconv and system config off. Nothing an agent wrote into its
 * worktree (`.git` pointer file, hooks, config, symlinks) is followed. The workspace authority still
 * proves the repository is allowlisted and the worktree resolves inside the worktree root before any
 * git runs, so a task row pointing somewhere else is refused.
 */

export const TASK_DIFF_LIMITS = {
  /** Changed files listed. More are counted as truncation. */
  maxFiles: 1000,
  /** Files whose content (added lines) is read. */
  maxContentFiles: 400,
  /** A new-side blob larger than this is not read. */
  maxBlobBytes: 512 * 1024,
  /** Patch bytes read for one file. */
  maxPatchBytes: 1024 * 1024,
  /** Added lines kept for one file. */
  maxLinesPerFile: 2000,
  /** One added line is cut to this many characters after redaction. */
  maxLineChars: 1000,
  /** Raw/numstat output for the whole diff. */
  maxListingBytes: 8 * 1024 * 1024,
} as const;
export type TaskDiffLimits = { [K in keyof typeof TASK_DIFF_LIMITS]: number };

export interface TaskDiffAddedLine {
  /** 1-based line number in the new file. */
  line: number;
  /** Redacted and cut to `maxLineChars`. */
  text: string;
}

export interface TaskDiffFile extends TaskDiffFileSummary {
  /** Blob ids, for a later blob read (null on the side that does not exist). */
  oldSha: string | null;
  newSha: string | null;
  addedLines: TaskDiffAddedLine[];
  /** True when the patch or the line cap cut this file's added lines. */
  linesTruncated: boolean;
}

export interface CommitDiff {
  baseSha: string;
  headSha: string;
  files: TaskDiffFile[];
  truncated: boolean;
}

export class TaskDiffError extends Error {
  constructor(readonly reason: "ref-unresolved" | "git-failed", message: string) { super(message); }
}

const ZERO_SHA = /^0+$/;
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SYMLINK_MODE = "120000";
const SUBMODULE_MODE = "160000";

interface GitResult { code: number | null; stdout: Buffer; overflow: boolean; stderr: string }

/**
 * Git against a git dir only: no work tree, no hooks, no fsmonitor, no system or global config, no
 * optional locks. Output past `maxBytes` stops the process and reports `overflow`.
 */
export function gitObjects(gitDir: string, args: string[], opts: { maxBytes: number; input?: string }): Promise<GitResult> {
  return new Promise((done, fail) => {
    const child = spawn("git", [
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false",
      ...args,
    ], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/nonexistent", LANG: "C",
        GIT_DIR: gitDir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (overflow) return;
      if (size + chunk.length > opts.maxBytes) {
        chunks.push(chunk.subarray(0, opts.maxBytes - size));
        size = opts.maxBytes;
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
    child.on("error", fail);
    child.on("close", (code) => done({ code, stdout: Buffer.concat(chunks), overflow, stderr }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.input ?? "");
  });
}

/** The repository's common git dir, canonical. Asked of the plane-owned main repository, never a worktree. */
export async function commonGitDir(repoPath: string): Promise<string> {
  const real = realpathSync(repoPath);
  const probe = existsSync(resolve(real, ".git")) ? resolve(real, ".git") : real;
  const r = await gitObjects(probe, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { maxBytes: 64 * 1024 });
  const out = r.stdout.toString("utf8").trim();
  if (r.code !== 0 || !out || !isAbsolute(out)) throw new TaskDiffError("git-failed", `not a git repository: ${r.stderr.trim()}`);
  return realpathSync(out);
}

/** A ref the plane stored, resolved to a commit id. Anything that looks like an option is refused. */
export async function resolveCommit(gitDir: string, ref: string): Promise<string> {
  if (!ref || ref.startsWith("-") || /[\0\n]/.test(ref)) throw new TaskDiffError("ref-unresolved", "unusable ref");
  const r = await gitObjects(gitDir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { maxBytes: 1024 });
  const sha = r.stdout.toString("utf8").trim();
  if (r.code !== 0 || !SHA_RE.test(sha)) throw new TaskDiffError("ref-unresolved", `${ref} does not resolve to a commit`);
  return sha;
}

interface RawEntry { oldMode: string; newMode: string; oldSha: string; newSha: string; status: TaskDiffStatus; path: string; oldPath: string | null }

function parseRaw(out: string): RawEntry[] {
  const parts = out.split("\0");
  const entries: RawEntry[] = [];
  for (let i = 0; i < parts.length; ) {
    const head = parts[i++];
    if (!head) continue;
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDRCTUX])\d*$/.exec(head);
    if (!m) break;
    const letter = m[5] as string;
    const two = letter === "R" || letter === "C";
    const first = parts[i++] ?? "";
    const second = two ? parts[i++] ?? "" : null;
    if (letter === "U" || letter === "X") continue;
    entries.push({
      oldMode: m[1]!, newMode: m[2]!, oldSha: m[3]!, newSha: m[4]!, status: letter as TaskDiffStatus,
      path: second ?? first, oldPath: two ? first : null,
    });
  }
  return entries;
}

function parseNumstat(out: string): Map<string, { added: number | null; deleted: number | null }> {
  const counts = new Map<string, { added: number | null; deleted: number | null }>();
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; ) {
    const head = parts[i++];
    if (!head) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(head);
    if (!m) break;
    // A rename has an empty path field followed by the old and new paths.
    let path = m[3]!;
    if (path === "") { i++; path = parts[i++] ?? ""; }
    counts.set(path, { added: m[1] === "-" ? null : Number(m[1]), deleted: m[2] === "-" ? null : Number(m[2]) });
  }
  return counts;
}

const literal = (path: string) => `:(literal)${path}`;

/** Added lines of one file from a zero-context patch, with new-file line numbers. */
function parseAdded(patch: string, limits: TaskDiffLimits): { lines: TaskDiffAddedLine[]; cut: boolean } {
  const lines: TaskDiffAddedLine[] = [];
  let next = 0;
  let inHunk = false;
  let cut = false;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git ")) { inHunk = false; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { inHunk = true; next = Number(hunk[1]); continue; }
    if (!inHunk) continue;
    if (raw.startsWith("+")) {
      if (lines.length >= limits.maxLinesPerFile) { cut = true; break; }
      const text = redactText(raw.slice(1));
      lines.push({ line: next, text: text.length > limits.maxLineChars ? `${text.slice(0, limits.maxLineChars - 1)}…` : text });
      next++;
    } else if (raw.startsWith(" ")) {
      next++;
    }
  }
  return { lines, cut };
}

const COMMON = ["--no-ext-diff", "--no-textconv", "--no-color", "-M"];

/** The changes between two commits, read from git objects only. */
export async function readCommitDiff(gitDir: string, baseRef: string, headRef: string, limits: TaskDiffLimits = TASK_DIFF_LIMITS): Promise<CommitDiff> {
  const baseSha = await resolveCommit(gitDir, baseRef);
  const headSha = await resolveCommit(gitDir, headRef);
  const raw = await gitObjects(gitDir, ["diff", ...COMMON, "--raw", "-z", "--no-abbrev", baseSha, headSha, "--"], { maxBytes: limits.maxListingBytes });
  const num = await gitObjects(gitDir, ["diff", ...COMMON, "--numstat", "-z", baseSha, headSha, "--"], { maxBytes: limits.maxListingBytes });
  if ((raw.code !== 0 && !raw.overflow) || (num.code !== 0 && !num.overflow)) {
    throw new TaskDiffError("git-failed", `git diff failed: ${raw.stderr.trim() || num.stderr.trim()}`);
  }
  let truncated = raw.overflow || num.overflow;
  let entries = parseRaw(raw.stdout.toString("utf8"));
  if (entries.length > limits.maxFiles) { entries = entries.slice(0, limits.maxFiles); truncated = true; }
  const counts = parseNumstat(num.stdout.toString("utf8"));

  // One batch call for every new-side blob size, so a huge file is skipped before its patch is read.
  const wanted = entries.filter((e) => !ZERO_SHA.test(e.newSha) && e.newMode !== SUBMODULE_MODE).map((e) => e.newSha);
  const sizes = new Map<string, number>();
  if (wanted.length > 0) {
    const batch = await gitObjects(gitDir, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], { maxBytes: limits.maxListingBytes, input: `${wanted.join("\n")}\n` });
    for (const line of batch.stdout.toString("utf8").split("\n")) {
      const [sha, size] = line.split(" ");
      if (sha && size && /^\d+$/.test(size)) sizes.set(sha, Number(size));
    }
  }

  const files: TaskDiffFile[] = [];
  let contentReads = 0;
  for (const e of entries) {
    const count = counts.get(e.path) ?? { added: null, deleted: null };
    const oldExists = !ZERO_SHA.test(e.oldSha) && e.oldMode !== "000000";
    const newExists = !ZERO_SHA.test(e.newSha) && e.newMode !== "000000";
    const binary = count.added === null && count.deleted === null && newExists && e.newMode !== SYMLINK_MODE && e.newMode !== SUBMODULE_MODE;
    let skip: TaskDiffContentSkip | null = null;
    if (e.newMode === SYMLINK_MODE) skip = "symlink";
    else if (e.newMode === SUBMODULE_MODE) skip = "submodule";
    else if (binary) skip = "binary";
    else if (newExists && (sizes.get(e.newSha) ?? Infinity) > limits.maxBlobBytes) skip = "size";
    else if (newExists && (count.added ?? 0) > 0 && contentReads >= limits.maxContentFiles) skip = "file-limit";

    let addedLines: TaskDiffAddedLine[] = [];
    let linesTruncated = false;
    if (!skip && newExists && (count.added ?? 0) > 0) {
      contentReads++;
      const paths = e.oldPath ? [literal(e.oldPath), literal(e.path)] : [literal(e.path)];
      const patch = await gitObjects(gitDir, ["diff", ...COMMON, "-U0", baseSha, headSha, "--", ...paths], { maxBytes: limits.maxPatchBytes });
      const parsed = parseAdded(patch.stdout.toString("utf8"), limits);
      addedLines = parsed.lines;
      linesTruncated = parsed.cut || patch.overflow;
    }
    if (skip === "file-limit" || linesTruncated) truncated = true;
    files.push({
      path: e.path, oldPath: e.oldPath, status: e.status,
      oldMode: oldExists ? e.oldMode : null, newMode: newExists ? e.newMode : null,
      binary, added: count.added, deleted: count.deleted, contentSkipped: skip,
      oldSha: oldExists ? e.oldSha : null, newSha: newExists ? e.newSha : null,
      addedLines, linesTruncated,
    });
  }
  return { baseSha, headSha, files, truncated };
}

/** One blob as text, or null when it is missing or larger than `maxBytes`. */
export async function readBlob(gitDir: string, sha: string, maxBytes: number): Promise<string | null> {
  if (!SHA_RE.test(sha)) return null;
  const r = await gitObjects(gitDir, ["cat-file", "blob", sha], { maxBytes });
  return r.code === 0 && !r.overflow ? r.stdout.toString("utf8") : null;
}

/** A file at a commit, as text, or null. Used for files the plane itself owns (the backlog). */
export async function readFileAt(gitDir: string, rev: string, path: string, maxBytes: number): Promise<string | null> {
  if (!SHA_RE.test(rev) || path.startsWith("-") || isAbsolute(path)) return null;
  const r = await gitObjects(gitDir, ["cat-file", "blob", `${rev}:${path}`], { maxBytes });
  return r.code === 0 && !r.overflow ? r.stdout.toString("utf8") : null;
}

export type TaskDiffRead =
  | {
      available: true;
      gitDir: string;
      checkpoint: { id: string; at: string; gitRef: string };
      base: { ref: string; sha: string };
      diff: CommitDiff;
    }
  | { available: false; reason: "no-repository" | "no-base" | "no-checkpoint" | "checkpoint-without-commit" | "ref-unresolved" };

interface TaskRow { id: string; repo_path: string | null; worktree_path: string | null; base_ref: string | null }
interface CheckpointRow { id: string; run_id: string | null; git_ref: string | null; at: string }

/**
 * The task-scoped reader. The workspace is the process's own database: a task of another workspace
 * does not resolve, so the caller answers 404 for it like for any unknown id.
 */
export class TaskDiffReader {
  constructor(
    private db: Db,
    private authority: Pick<WorkspaceAuthority, "validateRoots">,
    private limits: TaskDiffLimits = TASK_DIFF_LIMITS,
  ) {}

  /**
   * Undefined for an unknown task. Throws `WorkspaceError` when the authority refuses the task's paths.
   * `baseSha` reads the change since an earlier commit than the task's own base (a fix round's whole change).
   */
  async forTask(taskId: string, baseSha?: string): Promise<TaskDiffRead | undefined> {
    const task = this.db.prepare("SELECT id, repo_path, worktree_path, base_ref FROM tasks WHERE id = ?").get(taskId) as TaskRow | undefined;
    if (!task) return undefined;
    if (!task.repo_path) return { available: false, reason: "no-repository" };
    if (!task.base_ref) return { available: false, reason: "no-base" };
    const cp = this.db
      .prepare("SELECT id, run_id, git_ref, at FROM checkpoints WHERE task_id = ? ORDER BY at DESC, rowid DESC LIMIT 1")
      .get(taskId) as CheckpointRow | undefined;
    if (!cp) return { available: false, reason: "no-checkpoint" };
    if (!cp.git_ref) return { available: false, reason: "checkpoint-without-commit" };

    // The checkpoint's own session worktree when the run recorded one (a parallel competitor), else the task's.
    const runWorktree = cp.run_id
      ? (this.db.prepare("SELECT worktree_path FROM runs WHERE id = ?").get(cp.run_id) as { worktree_path: string | null } | undefined)?.worktree_path ?? null
      : null;
    const worktree = runWorktree ?? task.worktree_path;
    // A worktree removed after the mission ended is fine: the read is of git objects. One that still
    // exists must resolve inside the worktree root or the repository (a symlink out is refused).
    const roots = this.authority.validateRoots({
      repoPath: task.repo_path,
      worktreePath: worktree && existsSync(worktree) ? worktree : task.repo_path,
    });
    if (worktree && !existsSync(worktree) && pathLooksLikeLink(worktree)) {
      // A dangling symlink is still a path that points somewhere the plane did not put it.
      this.authority.validateRoots({ repoPath: task.repo_path, worktreePath: worktree });
    }

    const gitDir = await commonGitDir(roots.repoPath);
    try {
      const diff = await readCommitDiff(gitDir, baseSha ?? task.base_ref, cp.git_ref, this.limits);
      return { available: true, gitDir, checkpoint: { id: cp.id, at: cp.at, gitRef: cp.git_ref }, base: { ref: baseSha ?? task.base_ref, sha: diff.baseSha }, diff };
    } catch (err) {
      if (err instanceof TaskDiffError && err.reason === "ref-unresolved") return { available: false, reason: "ref-unresolved" };
      throw err;
    }
  }
}

function pathLooksLikeLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
