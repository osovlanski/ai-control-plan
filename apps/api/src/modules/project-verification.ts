import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import {
  planVerification,
  type ProjectChecks,
  type VerificationCapability,
  type VerificationPlan,
} from "@agent-plane/core";
import type { NativeTestDependency } from "../config.js";
import type { Db } from "../db/index.js";
import { VERIFICATION_LIMIT_MS } from "./harness/control-plane-bridge.js";
import { WorkspaceAuthority } from "./harness/workspace-authority.js";

/** Only these blockers say nothing about whether the repository can run its checks. */
export const CHECK_QUEUE_TIMEOUT = "other checks were still running";
export function checkTimeout(ms: number): string {
  return `ran out of time after ${ms % 60_000 === 0 ? ms / 60_000 + " minutes" : ms / 1_000 + " seconds"}`;
}

/** The quick ones first: a run that ends during the tests still has their results. */
const SCRIPT_KINDS = ["typecheck", "lint", "test"] as const;
type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const PACKAGE_MANAGER = /^(npm|pnpm|yarn|bun)@[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"],
  ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"],
  ["bun.lock", "bun"], ["bun.lockb", "bun"],
];

/** Bounded, authority-produced input to the pure planner adapter. */
export interface ProjectVerificationSnapshot { packageJson?: string; lockfiles: string[] }
export interface ProjectVerificationDiscovery { plan?: VerificationPlan; warnings: string[] }
export interface ProjectVerificationCapabilities { capabilities: VerificationCapability[]; warnings: string[] }

const INSTALL_COMMANDS: Record<PackageManager, string> = {
  npm: "npm ci", pnpm: "pnpm install --frozen-lockfile", yarn: "yarn install", bun: "bun install --frozen-lockfile",
};

/** All filesystem access stays behind the Harness's existing authority. */
export function snapshotProjectVerification(authority: WorkspaceAuthority, worktreePath: string): ProjectVerificationSnapshot {
  const packageJson = authority.readRegularFile(worktreePath, "package.json", MAX_PACKAGE_JSON_BYTES);
  if (packageJson === undefined) return { lockfiles: [] };
  return { packageJson, lockfiles: projectLockfiles(authority, worktreePath) };
}

function projectLockfiles(authority: WorkspaceAuthority, worktreePath: string): string[] {
  return LOCKFILES.map(([name]) => name).filter((name) => authority.regularFileExists(worktreePath, name));
}

function packageManagerOf(declared: unknown, lockfiles: readonly string[]): { manager?: PackageManager; warning?: string } {
  if (declared !== undefined) {
    if (typeof declared !== "string" || !PACKAGE_MANAGER.test(declared)) {
      return { warning: "project verification skipped: malformed packageManager declaration" };
    }
    return { manager: declared.slice(0, declared.indexOf("@")) as PackageManager };
  }
  if (lockfiles.length !== 1) {
    return { warning: lockfiles.length === 0
      ? "project verification skipped: no packageManager declaration or recognized lockfile"
      : "project verification skipped: ambiguous package-manager lockfiles" };
  }
  return { manager: LOCKFILES.find(([name]) => name === lockfiles[0])?.[1] };
}

/** Pure conversion from a bounded project snapshot to the core planner. */
export function discoverProjectVerificationCapabilities(snapshot: ProjectVerificationSnapshot): ProjectVerificationCapabilities {
  if (snapshot.packageJson === undefined) return { capabilities: [], warnings: [] };
  let manifest: unknown;
  try { manifest = JSON.parse(snapshot.packageJson); }
  catch { return { capabilities: [], warnings: ["project verification skipped: malformed package.json"] }; }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { capabilities: [], warnings: ["project verification skipped: package.json must contain an object"] };
  }
  const record = manifest as Record<string, unknown>;
  const scripts = record.scripts;
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return { capabilities: [], warnings: [] };
  const scriptRecord = scripts as Record<string, unknown>;
  const discovered = SCRIPT_KINDS.filter(
    (name) => Object.prototype.hasOwnProperty.call(scriptRecord, name) && typeof scriptRecord[name] === "string",
  );
  if (discovered.length === 0) return { capabilities: [], warnings: [] };

  const resolved = packageManagerOf(record.packageManager, snapshot.lockfiles);
  if (!resolved.manager) return { capabilities: [], warnings: resolved.warning ? [resolved.warning] : [] };
  const capabilities = discovered.map((name) => ({
    checkId: `project:${name}`,
    name: `project ${name}`,
    kind: name === "test" ? "tests" as const : name,
    provider: "native",
    command: `${resolved.manager} run ${name}`,
    required: true,
  }));
  return { capabilities, warnings: [] };
}

/**
 * Why project checks cannot run in this worktree, or undefined when they can.
 * Only a lockfile with no installed tree counts: a project without a lockfile,
 * or one the authority cannot inspect, runs its checks as before.
 */
export function projectDependenciesMissing(authority: WorkspaceAuthority, worktreePath: string): string | undefined {
  try {
    const snapshot = snapshotProjectVerification(authority, worktreePath);
    if (snapshot.packageJson === undefined || snapshot.lockfiles.length === 0) return undefined;
    const manifest = JSON.parse(snapshot.packageJson) as unknown;
    const declared = manifest && typeof manifest === "object" && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>).packageManager : undefined;
    const { manager } = packageManagerOf(declared, snapshot.lockfiles);
    if (!manager) return undefined;
    if (authority.artifactExists(worktreePath, "node_modules") ||
        authority.regularFileExists(worktreePath, ".pnp.cjs") ||
        authority.regularFileExists(worktreePath, ".pnp.js")) return undefined;
    return `dependencies not installed: ${snapshot.lockfiles.join(", ")} present, node_modules missing; ` +
      `run \`${INSTALL_COMMANDS[manager]}\` in the worktree to install them`;
  } catch {
    return undefined;
  }
}

/**
 * Positive evidence only. A mismatched pin, ambiguous install, link, unreadable file or
 * unrecognized binary runs the normal check. Never load code or interpret test output.
 */
export function nativeTestBlock(
  authority: WorkspaceAuthority, target: { repoPath: string; worktreePath: string }, pin: NativeTestDependency,
): { reason: string; fingerprint: string } | undefined {
  try {
    const { repoPath, worktreePath } = authority.validateRoots(target);
    if (repoPath !== pin.repoPath || worktreePath !== target.worktreePath) return undefined;
    const lockfiles = projectLockfiles(authority, worktreePath);
    if (lockfiles.length !== 1 || authority.regularFileExists(worktreePath, ".pnp.cjs") ||
        authority.regularFileExists(worktreePath, ".pnp.js")) return undefined;
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const manifest = authority.readRegularBytes(worktreePath, "package.json", MAX_PACKAGE_JSON_BYTES);
    const lock = authority.readRegularBytes(worktreePath, lockfiles[0]!, 4 * 1024 * 1024);
    if (!manifest || digest(manifest) !== pin.packageJsonSha256 || !lock || digest(lock) !== pin.lockfileSha256) return undefined;
    const addon = authority.readRegularBytes(worktreePath, pin.binary, 4 * 1024 * 1024, true);
    // All native formats need at least a magic number. Linux requires an ELF shared object.
    if (addon && addon.length >= 4 && (process.platform !== "linux" || addon.readUInt32BE() === 0x7f454c46)) return undefined;
    return {
      reason: `required native test dependency ${pin.binary} ${addon ? "has an invalid header" : "is missing"}`,
      fingerprint: JSON.stringify([pin, lockfiles[0], addon && digest(addon)]),
    };
  } catch {
    return undefined;
  }
}

export function planProjectVerification(
  snapshot: ProjectVerificationSnapshot,
  changedFiles: string[] = [],
): ProjectVerificationDiscovery {
  const discovery = discoverProjectVerificationCapabilities(snapshot);
  if (discovery.capabilities.length === 0) return { warnings: discovery.warnings };
  return {
    plan: planVerification({
      changedFiles,
      explicitRequiredKinds: discovery.capabilities.map(({ kind }) => kind),
      capabilities: discovery.capabilities,
    }),
    warnings: discovery.warnings,
  };
}

/**
 * The checks a run in this repository would get, by kind, and whether they are known to be able to run. Read from
 * its checkout and from earlier runs, so this is a forecast. Undefined when the metadata cannot be read.
 *
 * A mission's worktree is new and holds no `node_modules`, so with a lockfile its checks are blocked unless the
 * run installs first (`projectDependenciesMissing`). Nothing here prepares a worktree to find out. The proof is
 * the last run in the repository whose project checks were due: they ran, or they were blocked.
 */
export function projectChecksOf(db: Db, repoPath: string): ProjectChecks | undefined {
  try {
    const authority = new WorkspaceAuthority({ repoAllowlist: [repoPath], worktreeRoot: dirname(realpathSync(repoPath)) });
    const snapshot = snapshotProjectVerification(authority, repoPath);
    const { capabilities, warnings } = discoverProjectVerificationCapabilities(snapshot);
    if (capabilities.length === 0 && warnings.length > 0) return undefined;
    const kinds = capabilities.map(({ kind }) => kind);
    // Ignore runs with only queue/suite timeouts. Any other block in the most
    // recent informative run wins over a pass, including a timed-out install.
    const last = db.prepare(
      `SELECT MAX(json_extract(c.value, '$.status') = 'blocked') AS blocked
         FROM verification_runs v JOIN runs r ON r.id = v.session_id JOIN tasks t ON t.id = r.task_id,
              json_each(v.evaluation, '$.checks') c
        WHERE t.repo_path = ? AND t.run_as IS NULL AND v.state = 'completed'
          AND json_extract(c.value, '$.checkId') LIKE 'project:%'
          AND json_extract(c.value, '$.status') IN ('passed', 'failed', 'blocked')
          AND NOT (json_extract(c.value, '$.status') = 'blocked'
                   AND COALESCE(json_extract(c.value, '$.summary'), '') IN (?, ?))
        GROUP BY v.rowid ORDER BY v.rowid DESC LIMIT 1`,
    ).get(repoPath, CHECK_QUEUE_TIMEOUT, checkTimeout(VERIFICATION_LIMIT_MS)) as { blocked: number } | undefined;
    const held = last?.blocked === 1 ? "checks-blocked-last-time" : !last && snapshot.lockfiles.length > 0 ? "checks-not-proven-to-run" : undefined;
    return { kinds, ...(held ? { held } : {}) };
  } catch {
    return undefined;
  }
}
