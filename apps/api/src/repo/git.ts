import { execFile } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", repo, ...args], { maxBuffer: 10 * 1024 * 1024 });
  return stdout.trim();
}

/**
 * Git on a worktree an untrusted agent can write. The worktree's `.git` is a pointer file inside that
 * tree, so `git -C <worktree>` would follow whatever the agent wrote there: hooks, fsmonitor and
 * config then run as the plane's user. Instead the git dir is resolved from the plane-owned main
 * repository's own `worktrees/<n>/gitdir` records, handed to git through GIT_DIR, and hooks, fsmonitor
 * and system/global config are switched off.
 */
export function trustedWorktreeGitDir(commonDir: string, worktreePath: string): string {
  const want = join(realpathSync(worktreePath), ".git");
  const root = join(commonDir, "worktrees");
  for (const name of readdirSync(root)) {
    try {
      const recorded = readFileSync(join(root, name, "gitdir"), "utf8").trim();
      if (join(realpathSync(dirname(resolve(root, name, recorded))), ".git") === want) return join(root, name);
    } catch { /* an unreadable record is not a match */ }
  }
  throw new Error(`no plane-owned git dir is registered for worktree ${worktreePath}`);
}

export async function commonGitDir(repoPath: string): Promise<string> {
  return realpathSync(await git(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
}

export async function confinedGit(repoPath: string, worktreePath: string, args: string[], opt: { env?: NodeJS.ProcessEnv; timeout?: number } = {}): Promise<string> {
  const gitDir = trustedWorktreeGitDir(await commonGitDir(repoPath), worktreePath);
  const { stdout } = await run(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args],
    {
      cwd: realpathSync(worktreePath),
      maxBuffer: 10 * 1024 * 1024,
      timeout: opt.timeout,
      env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: realpathSync(worktreePath), GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", ...opt.env },
    },
  );
  return stdout.trim();
}

/** `confined` names the plane-owned main repository when the worktree belongs to an agent task. */
export interface ConfinedOpt { confined?: string }

function wtGit(worktreePath: string, args: string[], opt?: ConfinedOpt): Promise<string> {
  return opt?.confined ? confinedGit(opt.confined, worktreePath, args) : git(worktreePath, args);
}

export interface GitRepositoryIdentityObservation {
  canonicalGitDir: string;
  canonicalToplevel: string;
  remotes: Array<{ name: string; url: string }>;
}

/** Local inspection only: no fetch, credential helper, or network operation. */
export async function inspectGitRepositoryIdentity(repoPath: string): Promise<GitRepositoryIdentityObservation> {
  const [commonDir, toplevel, remoteNames] = await Promise.all([
    git(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    git(repoPath, ["rev-parse", "--show-toplevel"]),
    git(repoPath, ["remote"]),
  ]);
  const remotes: Array<{ name: string; url: string }> = [];
  for (const name of remoteNames.split("\n").filter(Boolean).sort()) {
    const url = await git(repoPath, ["config", "--get", `remote.${name}.url`]).catch(() => "");
    if (url) remotes.push({ name, url });
  }
  const commonPath = isAbsolute(commonDir) ? commonDir : resolve(repoPath, commonDir);
  return {
    canonicalGitDir: realpathSync(commonPath),
    canonicalToplevel: realpathSync(toplevel),
    remotes,
  };
}

export class DirtyWorktreeError extends Error {
  constructor(repoPath: string) {
    super(
      `Repository ${repoPath} has uncommitted changes. Commit or stash them first (or override with allowDirty).`,
    );
    this.name = "DirtyWorktreeError";
  }
}

export async function isGitRepo(path: string): Promise<boolean> {
  try {
    return (await git(path, ["rev-parse", "--is-inside-work-tree"])) === "true";
  } catch {
    return false;
  }
}

export async function isDirty(repoPath: string): Promise<boolean> {
  return (await git(repoPath, ["status", "--porcelain"])) !== "";
}

/** HEAD and `origin`'s last fetched commit of the checked-out branch, or undefined when there is no such pair. */
export async function branchUpstream(repoPath: string): Promise<{ branch: string; head: string; upstream: string } | undefined> {
  try {
    const branch = await git(repoPath, ["symbolic-ref", "--short", "HEAD"]);
    const [head, upstream] = await Promise.all(["HEAD", `refs/remotes/origin/${branch}`]
      .map((ref) => git(repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])));
    return { branch, head: head!, upstream: upstream! };
  } catch {
    return undefined; // no branch, no commit, never fetched, or no repository: the caller's own steps say which
  }
}

/** Updates `origin/<branch>` only: no local branch, tag or file moves. Never prompts, and gives up after 10 s. */
export async function fetchBranch(repoPath: string, branch: string): Promise<void> {
  await run("git", ["-c", "core.hooksPath=/dev/null", "-C", repoPath, "fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    { timeout: 10_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS_REQUIRE: "never" } });
}

export interface CommitFile { mode: string; id: string }

/** Every file of a commit, by path. A replacement object (`git replace`) is not followed: the id means what it says. */
export async function commitFiles(repoPath: string, commit: string): Promise<Map<string, CommitFile>> {
  const { stdout } = await run("git", ["-C", repoPath, "ls-tree", "-r", "-z", "--full-tree", commit],
    { maxBuffer: 50 * 1024 * 1024, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } });
  return new Map(stdout.split("\0").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t");
    const [mode, , id] = line.slice(0, tab).split(" ");
    return [line.slice(tab + 1), { mode: mode!, id: id! }];
  }));
}

export interface TaskWorktree {
  /** The agent's isolated working directory. */
  path: string;
  branch: string;
  baseRef: string;
}

/**
 * Creates the task branch `task/<id>` and a dedicated worktree for it under
 * the workspace dir — the user's own checkout is never touched (arch §11).
 * Refuses a dirty source tree unless allowDirty (uncommitted work would be
 * invisible to the agent and confuses diffing).
 */
export async function createTaskWorktree(
  repoPath: string,
  taskId: string,
  worktreesDir: string,
  /**
   * `baseCommit` pins the branch point to a full commit id already resolved (the M2 Composer's
   * repo signals were read there); without it the branch starts at HEAD, as before.
   */
  opts: { allowDirty?: boolean; baseCommit?: string } = {},
): Promise<TaskWorktree> {
  if (!(await isGitRepo(repoPath))) {
    throw new Error(`${repoPath} is not a git repository`);
  }
  if (!opts.allowDirty && (await isDirty(repoPath))) {
    throw new DirtyWorktreeError(repoPath);
  }
  if (opts.baseCommit !== undefined && !/^[0-9a-f]{40,64}$/.test(opts.baseCommit)) {
    throw new Error("baseCommit must be a full commit id");
  }
  const branch = `task/${taskId}`;
  const baseRef = opts.baseCommit === undefined
    ? await git(repoPath, ["rev-parse", "HEAD"])
    : await git(repoPath, ["rev-parse", "--verify", `${opts.baseCommit}^{commit}`]);
  mkdirSync(worktreesDir, { recursive: true });
  const path = join(worktreesDir, taskId);
  await git(repoPath, ["worktree", "add", "-b", branch, path, opts.baseCommit === undefined ? "HEAD" : baseRef]);
  return { path, branch, baseRef };
}

/**
 * A worktree on a branch that already exists: the one git has registered for it, or a new one
 * at `path` attached without `-b`. Never creates, resets or deletes the branch.
 */
export async function attachWorktree(repoPath: string, branch: string, path: string): Promise<string> {
  const listed = await git(repoPath, ["worktree", "list", "--porcelain"]);
  for (const entry of listed.split("\n\n")) {
    const lines = entry.split("\n");
    if (lines.includes(`branch refs/heads/${branch}`)) return lines[0]!.slice("worktree ".length);
  }
  await git(repoPath, ["worktree", "add", path, branch]);
  return path;
}

/** Diffstat of the task branch against its base (for checkpoints/handoff). */
export async function worktreeDiffStat(worktreePath: string, baseRef: string, opt?: ConfinedOpt): Promise<string> {
  return wtGit(worktreePath, ["diff", "--stat", baseRef], opt);
}

/** Paths changed on the task branch since its base, committed or not. */
export async function worktreeChangedFiles(worktreePath: string, baseRef: string, opt?: ConfinedOpt): Promise<string[]> {
  const out = await wtGit(worktreePath, ["diff", "--name-only", baseRef], opt);
  return out ? out.split("\n").filter(Boolean) : [];
}

/**
 * A failed checkpoint can still leave all work saved: HEAD may be the base or
 * an agent's own commit. Neither covers staged, unstaged or untracked edits.
 */
export async function worktreeSaved(worktreePath: string, baseRef: string, opt?: ConfinedOpt): Promise<boolean> {
  try {
    await wtGit(worktreePath, ["rev-parse", "--verify", `${baseRef}^{commit}`], opt);
    await wtGit(worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], opt);
    return (await wtGit(worktreePath, ["status", "--porcelain", "--untracked-files=normal"], opt)) === "";
  } catch {
    return false;
  }
}

/**
 * Commits everything in the worktree as a checkpoint. Returns the commit sha,
 * or null when the tree is clean (a checkpoint with nothing new is not an error —
 * the envelope snapshot still has value).
 */
export async function commitCheckpoint(worktreePath: string, message: string, opt?: ConfinedOpt): Promise<string | null> {
  await wtGit(worktreePath, ["add", "-A"], opt);
  const staged = await wtGit(worktreePath, ["diff", "--cached", "--name-only"], opt);
  if (!staged) return wtGit(worktreePath, ["rev-parse", "HEAD"], opt);
  try {
    await wtGit(worktreePath, ["commit", "-q", "--no-verify", "-m", message], opt);
  } catch (error) {
    // Concurrent completion/manual checkpoints may race after staging; if the
    // other checkpoint committed the same tree, this checkpoint still points
    // at that durable state.
    if ((await wtGit(worktreePath, ["status", "--porcelain"], opt)) !== "") throw error;
  }
  return wtGit(worktreePath, ["rev-parse", "HEAD"], opt);
}

/** The commit a local branch points at. */
export async function branchHead(repoPath: string, branch: string): Promise<string> {
  return git(repoPath, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
}

/** Whether `ancestor` is reachable from `commit` (a commit is its own ancestor). */
export async function isAncestor(repoPath: string, ancestor: string, commit: string): Promise<boolean> {
  try {
    await git(repoPath, ["merge-base", "--is-ancestor", ancestor, commit]);
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return false; // git's "no"; anything else is a failure
    throw err;
  }
}

/** Whether two commits hold the same files, whatever commits lie between them. */
export async function sameTree(repoPath: string, a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((ref) => git(repoPath, ["rev-parse", "--verify", `${ref}^{tree}`])));
  return x === y;
}

export async function removeTaskWorktree(repoPath: string, worktreePath: string): Promise<void> {
  await git(repoPath, ["worktree", "remove", "--force", worktreePath]);
}

/**
 * A worktree for ONE assistant in a parallel comparison. Each competitor gets
 * its own tree and branch off the shared task branch, so no two assistants ever
 * write to the same working tree (arch §11).
 */
export async function createAssistantWorktree(
  repoPath: string,
  taskId: string,
  assistantId: string,
  worktreesDir: string,
  baseBranch: string,
): Promise<TaskWorktree> {
  // A SIBLING of the task branch, not a child: git refs are a filesystem
  // hierarchy, so refs/heads/task/<id> existing as a file makes
  // refs/heads/task/<id>/<assistant> impossible to create.
  const branch = `${baseBranch}--${assistantId}`;
  const baseRef = await git(repoPath, ["rev-parse", baseBranch]);
  const path = join(worktreesDir, taskId, assistantId);
  mkdirSync(join(worktreesDir, taskId), { recursive: true });
  await git(repoPath, ["worktree", "add", "-b", branch, path, baseBranch]);
  return { path, branch, baseRef };
}

/**
 * Creates the shared task branch without checking it out anywhere.
 *
 * Idempotent: a task row carries its branch NAME from creation time, but the
 * git ref only exists once something creates it.
 */
export async function createTaskBranch(repoPath: string, taskId: string, baseCommit = "HEAD"): Promise<{ branch: string; baseRef: string }> {
  if (!(await isGitRepo(repoPath))) throw new Error(`${repoPath} is not a git repository`);
  const branch = `task/${taskId}`;
  const existing = await git(repoPath, ["rev-parse", "--verify", "--quiet", branch]).catch(() => "");
  if (existing) return { branch, baseRef: existing };
  const baseRef = await git(repoPath, ["rev-parse", "--verify", `${baseCommit}^{commit}`]);
  await git(repoPath, ["branch", branch, baseRef]);
  return { branch, baseRef };
}

/**
 * Merges the winning competitor's branch into the shared task branch. Uses a
 * real merge (never a reset) so a losing branch stays inspectable afterwards.
 */
export async function mergeWinner(
  repoPath: string,
  taskBranch: string,
  winnerBranch: string,
): Promise<{ mergedRef: string }> {
  await git(repoPath, ["fetch", ".", `${winnerBranch}:${winnerBranch}`]).catch(() => undefined);
  // Merge into the task branch without disturbing the user's own checkout.
  await git(repoPath, ["update-ref", `refs/heads/${taskBranch}`, `refs/heads/${winnerBranch}`]);
  return { mergedRef: await git(repoPath, ["rev-parse", taskBranch]) };
}

/** Per-run diff summary used to compare competitors side by side. */
export async function runDiffSummary(
  worktreePath: string,
  baseRef: string,
): Promise<{ diffStat: string; changedFiles: string[]; insertions: number; deletions: number }> {
  const diffStat = await git(worktreePath, ["diff", "--stat", baseRef]);
  const changedFiles = await worktreeChangedFiles(worktreePath, baseRef);
  const numstat = await git(worktreePath, ["diff", "--numstat", baseRef]);
  let insertions = 0;
  let deletions = 0;
  for (const line of numstat.split("\n").filter(Boolean)) {
    const [add, del] = line.split("\t");
    insertions += Number(add) || 0;
    deletions += Number(del) || 0;
  }
  return { diffStat, changedFiles, insertions, deletions };
}

/**
 * P0-A2: open a freshly created worktree to its group, so the agent Unix user (a member) can
 * edit it. Git writes the tree with this process's umask, which normally leaves the group
 * read-only. Directories get rwx and setgid (new entries keep the group), files get rw.
 * Symlinks are left alone. The parent must already carry the agent group (host setup).
 */
export function shareWorktreeWithGroup(worktreePath: string): void {
  const walk = (path: string) => {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      chmodSync(path, (st.mode & 0o7777) | 0o2070);
      for (const name of readdirSync(path)) walk(join(path, name));
    } else if (st.isFile()) {
      chmodSync(path, (st.mode & 0o7777) | 0o060);
    }
  };
  walk(worktreePath);
}
