import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepositoryBase } from "../src/modules/repository-base.js";
import { createTaskBranch, fetchBranch } from "../src/repo/git.js";

let root: string, origin: string, clone: string;
const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const commit = (repo: string, file: string) => { writeFileSync(join(repo, file), file); git(repo, "add", "."); git(repo, "commit", "-qm", file); return git(repo, "rev-parse", "HEAD"); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-plane-base-"));
  origin = join(root, "origin"); clone = join(root, "clone");
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  commit(origin, "first");
  execFileSync("git", ["clone", "-q", origin, clone], { stdio: "pipe" });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("where new work on a repository starts", () => {
  it("is origin's current commit, and the checkout does not move", async () => {
    const old = git(clone, "rev-parse", "HEAD"), current = commit(origin, "second");
    expect(await new RepositoryBase().resolve(clone)).toEqual({ commit: current, stale: false });
    expect(git(clone, "rev-parse", "HEAD")).toBe(old);
    expect((await createTaskBranch(clone, "AG-1", current)).baseRef).toBe(current);
  });

  it("is the last fetched commit when origin cannot be asked, and says so", async () => {
    const fetched = commit(origin, "second");
    git(clone, "fetch", "-q", "origin");
    git(clone, "remote", "set-url", "origin", join(root, "gone"));
    expect(await new RepositoryBase().resolve(clone)).toEqual({ commit: fetched, stale: true });
  });

  it("is HEAD for a clone with commits of its own, a branch origin never had, no branch, and no origin", async () => {
    commit(origin, "second");
    git(clone, "checkout", "-q", "-b", "mine");
    expect(await new RepositoryBase().resolve(clone)).toEqual({ stale: false });
    git(clone, "checkout", "-q", "main");
    commit(clone, "local");
    expect(await new RepositoryBase().resolve(clone)).toEqual({ stale: false });
    git(clone, "checkout", "-q", "--detach");
    expect(await new RepositoryBase().resolve(clone)).toEqual({ stale: false });
    expect(await new RepositoryBase().resolve(origin)).toEqual({ stale: false });
  });

  it("asks origin once for a preview and the start after it, and again a minute later", async () => {
    let at = 0;
    const fetch = vi.fn(fetchBranch);
    const base = new RepositoryBase(() => at, fetch);
    const [first] = await Promise.all([base.resolve(clone), base.resolve(clone)]);
    expect(first).toEqual({ stale: false });
    const current = commit(origin, "second");
    expect(await base.resolve(clone)).toEqual({ stale: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    at = 60_000;
    expect(await base.resolve(clone)).toEqual({ commit: current, stale: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
