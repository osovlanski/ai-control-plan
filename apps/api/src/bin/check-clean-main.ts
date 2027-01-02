/** From apps/api, while the plane is idle: node --import tsx src/bin/check-clean-main.ts /path/to/repo
 * Explicit one-shot qualification. No workspace configuration or task database writes.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchUpstream, fetchBranch } from "../repo/git.js";
import { VERIFICATION_LIMIT_MS } from "../modules/harness/control-plane-bridge.js";
import { DEFAULT_VERIFICATION_PROVIDERS } from "../modules/harness/verification-providers.js";
import { WorkspaceAuthority } from "../modules/harness/workspace-authority.js";
import { CheckInstall, installRefusal } from "../modules/install-for-checks.js";
import { planProjectVerification, snapshotProjectVerification } from "../modules/project-verification.js";

async function qualify(repoPath: string): Promise<void> {
  if ((await branchUpstream(repoPath))?.branch !== "main") throw new Error("Choose a main checkout tracking origin/main");
  await fetchBranch(repoPath, "main");
  const main = await branchUpstream(repoPath);
  if (main?.branch !== "main") throw new Error("The branch changed");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aos-check-main-")));
  const worktreePath = join(root, "copy");
  const target = { repoPath, worktreePath };
  const git = (...args: string[]) => execFileSync("git", ["-C", repoPath, "-c", "core.hooksPath=/dev/null", "worktree", ...args], { stdio: "pipe" });
  const authority = new WorkspaceAuthority({ repoAllowlist: [repoPath], worktreeRoot: root });
  const turn = new CheckInstall(authority, { dir: root });
  let added = false;
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    git("add", "--detach", worktreePath, main.upstream);
    added = true;
    const { plan } = planProjectVerification(snapshotProjectVerification(authority, worktreePath));
    if (!plan?.checks.length || plan.checks.some(c => !c.command?.startsWith("pnpm run ")))
      throw new Error("No pnpm project checks were found");
    const refusal = await installRefusal(target);
    if (refusal) throw new Error(refusal);
    const end = Date.now() + VERIFICATION_LIMIT_MS;
    const remainingMs = () => Math.max(0, end - Date.now());
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(VERIFICATION_LIMIT_MS)]);
    const scoped = await turn.start(target, main.upstream, signal, remainingMs, event => {
      console.log(`Install ${event.commit} ${event.durationMs} ms ${event.ok ? "PASS" : "FAIL"}`);
    });
    if (typeof scoped === "string") throw new Error(scoped);
    let start = Date.now();
    const result = await DEFAULT_VERIFICATION_PROVIDERS.run(plan.checks, {
      authority: scoped, worktreePath, signal, remainingMs,
      onCheck: check => {
        console.log(`${check.name} ${Date.now() - start} ms ${check.status === "passed" ? "PASS" : "FAIL"}`);
        start = Date.now();
      },
    });
    if (signal.aborted || !result?.evaluation.checks.every(c => c.status === "passed")) throw new Error("Project checks did not all pass");
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    try { turn.close(); } finally {
      try { if (added) git("remove", "--force", worktreePath); }
      finally { rmSync(root, { recursive: true, force: true }); }
    }
  }
}

try {
  if (process.argv.length !== 3) throw new Error("Supply the path to a main checkout");
  await qualify(realpathSync(process.argv[2]!));
} catch (error) {
  console.error("FAIL", error instanceof Error ? error.message : "Could not qualify main");
  process.exitCode = 1;
}
