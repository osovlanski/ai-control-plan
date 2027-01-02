import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { redactText } from "@agent-plane/core";
import { checkInstall } from "./harness/install-rule.js";
import { processAlive } from "./harness/provider-processes.js";
import type { WorkspaceAuthority } from "./harness/workspace-authority.js";

export const INSTALL_TIMEOUT = "The package install timed out";
export const INSTALL_COMMAND = "pnpm install --frozen-lockfile --prefer-offline";
export interface InstallTarget { worktreePath: string; repoPath: string }
export interface InstallOptions {
  dir: string;
  incarnation?: string;
  onSpawn?: (pid: number) => void;
}
export interface InstallEvent { commit: string; durationMs: number; ok: boolean }

export async function installRefusal(target: InstallTarget): Promise<string | undefined> {
  const verdict = await checkInstall(target.worktreePath, target.repoPath);
  return verdict.approve ? undefined : refusal(verdict.reason);
}

function refusal(reason: string): string {
  return `Installing packages needs your approval. ${redactText(reason).slice(0, 500)}`;
}

const git = promisify(execFile);
async function cleanAt(path: string, commit: string, signal: AbortSignal): Promise<boolean> {
  const read = async (...args: string[]) => (await git("git", ["-C", path, ...args], { signal, timeout: 15_000 })).stdout.trim();
  return await read("rev-parse", "HEAD") === commit && await read("status", "--porcelain", "--untracked-files=all") === "";
}

// checkInstall proved there was no node_modules anywhere. Do not follow links,
// including a workspace package swapped for a symlink during a test.
function removePackages(path: string): void {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.name === "node_modules") rmSync(child, { recursive: true, force: true });
    else if (entry.isDirectory() && entry.name !== ".git") removePackages(child);
  }
}

interface OwnedTree { path: string; dev: number; ino: number }

function cleanup(authority: WorkspaceAuthority, dir: string, { path, dev, ino }: OwnedTree): void {
  const tree = lstatSync(path, { throwIfNoEntry: false });
  if (tree && tree.dev === dev && tree.ino === ino && authority.ordinaryWorktree(path)) removePackages(path);
  rmSync(dir, { recursive: true, force: true });
}

/** Under the plane lock, after its orphan process groups are stopped and before recovery checkpoints. */
export function reapInstalls(authority: WorkspaceAuthority, dir: string): void {
  const root = join(dir, "check-installs");
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const owner = /^(\d+)-[a-zA-Z0-9]+$/.exec(entry.name);
    if (!entry.isDirectory() || !owner || processAlive(Number(owner[1]))) continue;
    const folder = join(root, entry.name);
    const file = join(folder, "owner.json");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) { rmSync(folder, { recursive: true, force: true }); continue; }
    if (!stat.isFile() || stat.size > 8192) continue;
    let ownerTree: OwnedTree;
    try { ownerTree = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
    if (typeof ownerTree?.path === "string") cleanup(authority, folder, ownerTree);
  }
}

/** Owned by the queue holder. Only the second approval, at grant, authorizes creating packages. */
export class CheckInstall {
  private owned?: { folder: string; tree: OwnedTree };
  constructor(private authority: WorkspaceAuthority, private options: InstallOptions, private eligible = () => true) {}

  async start(target: InstallTarget, saved: string, signal: AbortSignal, remainingMs: () => number,
    record: (event: InstallEvent) => void): Promise<WorkspaceAuthority | string> {
    const { worktreePath: path, repoPath } = this.authority.validateRoots(target);
    if (path !== target.worktreePath || !this.authority.ordinaryWorktree(path) || path === repoPath)
      return "Packages can only be installed in a mission worktree";
    const space = statfsSync(path);
    if (space.bavail * space.bsize < 2 * 1024 ** 3) return "Installing packages needs at least 2 GB of free space";
    const store = await this.authority.pnpmStore(signal);
    if (!await cleanAt(path, saved, signal)) return "The worktree changed after the work was saved";
    const verdict = await checkInstall(path, repoPath);
    if (!verdict.approve) return refusal(verdict.reason);
    signal.throwIfAborted();
    if (!this.eligible()) return "This run no longer has permission to install packages";
    const timeoutMs = Math.min(10 * 60_000, remainingMs());
    if (timeoutMs <= 0) return INSTALL_TIMEOUT;

    const root = join(this.options.dir, "check-installs");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const folder = mkdtempSync(join(root, process.pid + "-"));
    const { dev, ino } = lstatSync(path);
    const tree = { path, dev, ino };
    // Only a complete journal can authorize boot cleanup. No child has started yet.
    writeFileSync(join(folder, "owner.tmp"), JSON.stringify(tree), { flag: "wx", mode: 0o600 });
    renameSync(join(folder, "owner.tmp"), join(folder, "owner.json"));
    this.owned = { folder, tree };
    const home = join(folder, "home");
    mkdirSync(home, { mode: 0o700 });
    const scoped = this.authority.forChecks(home, this.options.incarnation, this.options.onSpawn);
    const started = Date.now();
    let ok = false;
    try {
      const result = await scoped.runCommand({ command: INSTALL_COMMAND, worktreePath: path, installStore: store, timeoutMs, signal });
      if (result.timedOut) return INSTALL_TIMEOUT;
      if (result.exitCode !== 0) return "The frozen pnpm install failed";
      if (!await cleanAt(path, saved, signal)) return "The install changed the worktree. Checks were blocked";
      ok = true;
      return scoped;
    } finally {
      record({ commit: verdict.commit, durationMs: Date.now() - started, ok });
    }
  }

  close(): void {
    if (this.owned) cleanup(this.authority, this.owned.folder, this.owned.tree);
    this.owned = undefined;
  }
}
