/**
 * What a shell command changed in a run's worktree. A provider reports the edits of its own edit tools, but not a
 * file that a command wrote (`cat > notes.md`, a script), so the plane compares the worktree before and after.
 *
 * Each look is a git tree written through an index and an object directory of our own in a temporary folder: the
 * task's index, branch and repository are only read, and ignored files (dependencies, build output, `.env`) are left out.
 */
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keptText } from "@agent-plane/adapters";
import type { FileChangedPayload } from "@agent-plane/core";
import { commonGitDir, confinedGit, trustedWorktreeGitDir } from "./git.js";

/** More files than this in one command is a checkout or a generator, not something to read step by step. */
const MAX_FILES = 50;
const TIMEOUT_MS = 5_000;
const KINDS: Record<string, FileChangedPayload["kind"]> = { A: "create", D: "delete" };

export class CommandChanges {
  private last: string | undefined;

  private constructor(private readonly dir: string, private readonly git: (...args: string[]) => Promise<string>) {}

  /** The worktree as it is now. Throws when it is not a worktree the plane registered. */
  static async watch(repoPath: string, worktreePath: string): Promise<CommandChanges> {
    const common = await commonGitDir(repoPath), own = join(trustedWorktreeGitDir(common, worktreePath), "index");
    const dir = mkdtempSync(join(tmpdir(), "aos-steps-"));
    mkdirSync(join(dir, "objects"));
    const env = { GIT_INDEX_FILE: join(dir, "index"), GIT_OBJECT_DIRECTORY: join(dir, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: join(common, "objects") };
    const watch = new CommandChanges(dir, (...args) => confinedGit(repoPath, realpathSync(worktreePath), args, { env, timeout: TIMEOUT_MS }));
    try {
      // A copy of the task's index knows which files are unchanged, so the first look does not read all of them.
      copyFileSync(own, env.GIT_INDEX_FILE);
      await watch.settle();
    } catch (error) { watch.close(); throw error; }
    return watch;
  }

  /** Takes the worktree as it is, without reporting: the change was already told by the provider. */
  async settle(): Promise<string> {
    await this.git("add", "-A");
    return this.last = await this.git("write-tree");
  }

  /** The files that differ from the last look, paths relative to the worktree. */
  async take(): Promise<Array<Required<Pick<FileChangedPayload, "path" | "kind">> & Pick<FileChangedPayload, "diff">>> {
    const before = this.last!, after = await this.settle();
    if (before === after) return [];
    const compare = (...how: string[]) => this.git("diff-tree", "-r", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", ...how, before, after);
    const names = (await compare("--name-status", "-z")).split("\0").filter(Boolean);
    const count = names.length / 2;
    // Both lists are in tree order, and a line of a file's content never starts with "diff".
    const patches = count > MAX_FILES ? [] : (await compare("-p").catch(() => "")).split(/^diff --git /m).slice(1);
    return Array.from({ length: Math.min(count, MAX_FILES) }, (_, i) => {
      const hunks = patches.length === count ? patches[i]!.search(/^@@/m) : -1;
      return { path: names[2 * i + 1]!, kind: KINDS[names[2 * i]!] ?? "update", ...(hunks < 0 ? {} : { diff: keptText(patches[i]!.slice(hunks).replace(/\n$/, ""), "start") }) };
    });
  }

  close(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
