/**
 * Where new work on a repository starts. The plane works from a clone nobody pulls: its checkout stays at the
 * commit it was cloned at while `origin` moves on, and a branch cut at HEAD then builds on old code without a
 * word. So work starts at `origin/<checked-out branch>` whenever that only adds commits to HEAD.
 *
 * The checkout itself is never moved. HEAD still wins when it holds commits origin does not have, when it is on
 * no branch, and when the branch was never fetched: that is somebody's own work or a purely local repository.
 */
import { branchUpstream, fetchBranch, isAncestor } from "../repo/git.js";

export interface RepositoryStart {
  /** Undefined ⇒ HEAD. */
  commit?: string;
  /** Origin could not be asked, so this is only as new as the last fetch. */
  stale: boolean;
}

/** A preview and the start it leads to ask within this time, so they normally share one fetch and one answer. */
const FRESH_MS = 60_000;

export class RepositoryBase {
  private readonly answers = new Map<string, { at: number; start: Promise<RepositoryStart> }>();

  constructor(private readonly now: () => number = Date.now, private readonly fetch = fetchBranch) {}

  resolve(repoPath: string): Promise<RepositoryStart> {
    const known = this.answers.get(repoPath);
    if (known && this.now() - known.at < FRESH_MS) return known.start;
    const start = this.read(repoPath);
    this.answers.set(repoPath, { at: this.now(), start });
    return start;
  }

  private async read(repoPath: string): Promise<RepositoryStart> {
    const before = await branchUpstream(repoPath);
    if (!before) return { stale: false };
    const stale = await this.fetch(repoPath, before.branch).then(() => false, () => true);
    const { head, upstream } = await branchUpstream(repoPath) ?? before;
    return head !== upstream && await isAncestor(repoPath, head, upstream) ? { commit: upstream, stale } : { stale };
  }
}
