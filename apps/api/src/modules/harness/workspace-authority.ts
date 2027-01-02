/**
 * WorkspaceAuthority — the single Harness-side filesystem/process boundary (§3).
 *
 * Nothing else in the Harness touches paths or spawns processes. This class:
 *  - re-validates repo roots against the instance allowlist (canonicalized) — the
 *    Harness is a trust boundary, not a trusting callee;
 *  - contains generated writes to session-owned paths and does the write itself
 *    with O_NOFOLLOW so a symlink swapped in after the check cannot redirect it;
 *  - runs declared verification commands as its own child process: cwd pinned
 *    INSIDE the validated session worktree, environment rebuilt from a strict
 *    allowlist minus a dangerous-name blocklist (no provider credentials; HOME
 *    set to the worktree or an empty directory for a managed install), output and
 *    wall-clock capped, no dynamic interpolation of untrusted strings.
 *
 * Scope honesty (§3): this governs HARNESS-owned activity only. The provider
 * process the adapter launches is not confined here — that is an isolation-tier
 * fact reported on the result, never an implied guarantee (H-I11).
 *
 * ponytail: the timeout path kills the child's process group and resolves; it
 * does not reap a deeper descendant tree that escaped its group. Upgrade to a
 * cgroup/job-object confinement with the remote-runner boundary if it matters.
 */
import { execFile, spawn } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { INCARNATION_ENV } from "./provider-processes.js";
import { dirname, isAbsolute, resolve, sep } from "node:path";

export class WorkspaceError extends Error {
  constructor(
    readonly check: string,
    message: string,
  ) {
    super(`workspace authority rejected (${check}): ${message}`);
    this.name = "WorkspaceError";
  }
}

export interface CanonicalRoots {
  repoPath: string;
  worktreePath: string;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

const DEFAULT_ENV_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM"] as const;
/** Names that must never reach a child even if an operator adds them to the allowlist. */
const DANGEROUS_ENV = new Set([
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "SSH_AUTH_SOCK",
  "GIT_SSH_COMMAND",
  "PYTHONSTARTUP",
  "PERL5OPT",
]);
const SECRET_NAME = /(?:^|[_-])(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)(?:$|[_-])/i;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

export class WorkspaceAuthority {
  constructor(
    private opts: {
      repoAllowlist: string[];
      /** Canonical parent dir every session worktree must resolve under. */
      worktreeRoot: string;
      /** P0-A2: the agent tree, where an agent task's worktree lives. A second accepted parent. */
      agentWorktreeRoot?: string;
      /** Extra env var names allowed through to verification commands (blocklist still applies). */
      envAllowlist?: string[];
    },
    private readonly verification?: { home: string; incarnation?: string; onSpawn?: (pid: number) => void },
  ) {}

  /** A fresh authority for just this suite. No HOME shared with the agent or other suites. */
  forChecks(home: string, incarnation?: string, onSpawn?: (pid: number) => void): WorkspaceAuthority {
    return new WorkspaceAuthority(this.opts, { home, incarnation, onSpawn });
  }

  /** Both sides of a frozen install must still match the saved checkpoint. */
  async cleanAt(path: string, commit: string, signal: AbortSignal): Promise<boolean> {
    if (!this.ordinaryWorktree(path)) return false;
    const read = async (...args: string[]) => (await promisify(execFile)("git",
      ["-c", "core.fsmonitor=false", "-C", path, ...args],
      { env: this.reducedEnv(), signal, timeout: 15_000 })).stdout.trim();
    return await read("rev-parse", "HEAD") === commit && await read("status", "--porcelain", "--untracked-files=all") === "";
  }

  /** Resolve the operator's store outside any mission, before switching HOME. */
  async pnpmStore(signal: AbortSignal): Promise<string> {
    const home = homedir();
    const { stdout } = await promisify(execFile)("pnpm", ["store", "path"], {
      cwd: home, env: { ...this.reducedEnv(), HOME: home }, timeout: 15_000, signal,
    });
    const store = stdout.trim();
    if (!isAbsolute(store) || /[\r\n]/.test(store)) throw new Error("pnpm store path unavailable");
    return store;
  }

  /** Never allow install or cleanup at a root, in a checkout, or in the restricted tree. */
  ordinaryWorktree(path: string): boolean {
    const root = realpathSync(this.opts.worktreeRoot);
    const agent = this.opts.agentWorktreeRoot;
    return realpathSync(path) === path && contains(root, path) &&
      !(agent && existsSync(agent) && (path === realpathSync(agent) || contains(realpathSync(agent), path)));
  }

  /**
   * Re-validate + canonicalize the repo/worktree roots. A rejection here is
   * `FAILED(workspace)` before any adapter call, with the failed check named.
   */
  validateRoots(input: { repoPath: string; worktreePath: string }): CanonicalRoots {
    const repoPath = this.canonical(input.repoPath, "repo-realpath");
    if (!this.allowed(repoPath)) {
      throw new WorkspaceError("repo-allowlist", `${repoPath} is not in the instance repo allowlist`);
    }
    const worktreePath = this.canonical(input.worktreePath, "worktree-realpath");
    if (!this.underWorktreeRoot(worktreePath, false) && !contains(repoPath, worktreePath) && worktreePath !== repoPath) {
      throw new WorkspaceError(
        "worktree-containment",
        `${worktreePath} resolves outside both the worktree root and the repo`,
      );
    }
    return { repoPath, worktreePath };
  }

  /**
   * Resolve a path for a generated write inside `worktreePath`. `..` escapes,
   * absolute paths and symlink escapes on the existing prefix are rejected.
   * This returns a string for inspection; use {@link writeOwnedFile} to actually
   * write (it re-checks and opens with O_NOFOLLOW to close the TOCTOU window).
   */
  resolveWrite(worktreePath: string, relative: string): string {
    if (isAbsolute(relative)) {
      throw new WorkspaceError("write-absolute", `${relative} must be relative to the session worktree`);
    }
    const canonicalRoot = this.canonical(worktreePath, "worktree-realpath");
    const target = resolve(canonicalRoot, relative);
    if (!contains(canonicalRoot, target) && target !== canonicalRoot) {
      throw new WorkspaceError("write-escape", `${relative} escapes the session worktree`);
    }
    const existingReal = this.deepestRealpath(target);
    if (!contains(canonicalRoot, existingReal) && existingReal !== canonicalRoot) {
      throw new WorkspaceError("write-symlink-escape", `${relative} resolves via a symlink outside the worktree`);
    }
    return target;
  }

  /**
   * Create + write a session-owned file. `O_EXCL | O_NOFOLLOW` on the final
   * component means an existing file (owned or not) and a symlink swapped in
   * after {@link resolveWrite} both fail the open instead of redirecting it.
   */
  writeOwnedFile(worktreePath: string, relative: string, contents: string): string {
    const target = this.resolveWrite(worktreePath, relative);
    mkdirSync(dirname(target), { recursive: true });
    let fd: number;
    try {
      fd = openSync(
        target,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
        0o600,
      );
    } catch (err) {
      throw new WorkspaceError("write-open", `${relative}: ${(err as Error).message}`);
    }
    try {
      writeSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    return target;
  }

  /**
   * Run a declared verification command as a child of the authority. The command
   * string is operator-declared (Control Plane built the request); no provider
   * output is interpolated into it.
   */
  async runCommand(spec: {
    command: string;
    installStore?: string;
    /** The validated session worktree (from {@link validateRoots}). */
    worktreePath: string;
    /** Working dir — defaults to `worktreePath`; if given, must resolve inside it. */
    cwd?: string;
    timeoutMs: number;
    maxOutputBytes?: number;
    /** Ends the command and everything it started: nobody waits for its answer any more. */
    signal?: AbortSignal;
  }): Promise<CommandResult> {
    const worktree = this.canonical(spec.worktreePath, "command-worktree-realpath");
    if (!this.underWorktreeRoot(worktree, true)) {
      throw new WorkspaceError("command-worktree", `${worktree} is not under the worktree root`);
    }
    const cwd = spec.cwd ? this.canonical(spec.cwd, "command-cwd-realpath") : worktree;
    if (!contains(worktree, cwd) && cwd !== worktree) {
      throw new WorkspaceError("command-cwd", `${cwd} is not inside the session worktree`);
    }
    const cap = spec.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const env = this.reducedEnv();
    env.HOME = this.verification?.home ?? worktree;
    if (this.verification?.incarnation) env[INCARNATION_ENV] = this.verification.incarnation;
    if (spec.installStore) {
      if (!this.verification || !isAbsolute(spec.installStore)) throw new WorkspaceError("install", "missing private HOME or store");
      env.npm_config_store_dir = spec.installStore;
      env.CI = "true";
    }
    if (spec.signal?.aborted) throw new WorkspaceError("cancelled", "command cancelled");

    return new Promise((resolveResult) => {
      const child = spawn(spec.installStore ? "nice -n 10 " + spec.command : spec.command, {
        cwd,
        env,
        shell: true,
        detached: true, // own process group so a shell-spawned grandchild dies too
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (child.pid) this.verification?.onSpawn?.(child.pid);
      let stdout = "";
      let stderr = "";
      let bytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      const clamp = (buf: string, chunk: Buffer): string => {
        const room = cap - bytes;
        if (room <= 0) {
          truncated = true;
          return buf;
        }
        if (chunk.byteLength > room) {
          truncated = true;
          bytes = cap;
          return buf + chunk.subarray(0, room).toString("utf8");
        }
        bytes += chunk.byteLength;
        return buf + chunk.toString("utf8");
      };
      child.stdout.on("data", (c: Buffer) => (stdout = clamp(stdout, c)));
      child.stderr.on("data", (c: Buffer) => (stderr = clamp(stderr, c)));

      const finish = (exitCode: number | null, extraStderr = ""): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        spec.signal?.removeEventListener("abort", stop);
        resolveResult({ exitCode, stdout, stderr: stderr + extraStderr, timedOut, truncated });
      };

      const stop = (): void => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
        finish(null);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, spec.timeoutMs);
      spec.signal?.addEventListener("abort", stop, { once: true });
      if (spec.signal?.aborted) stop();

      child.on("close", (code) => finish(code));
      child.on("error", (err) => finish(null, String((err as Error).message)));
    });
  }

  /**
   * Contained existence check for a `VerificationSpec` of kind `artifact_exists`
   * (§2). The relative path is validated the same way a write is (no `..`, no
   * absolute, no symlink escape on the existing prefix); the answer is a plain
   * boolean. All Harness filesystem activity goes through this class (H-I11) —
   * `SessionRunner` never stats a path itself.
   */
  artifactExists(worktreePath: string, relative: string): boolean {
    if (isAbsolute(relative)) {
      throw new WorkspaceError("artifact-absolute", `${relative} must be relative to the session worktree`);
    }
    const canonicalRoot = this.canonical(worktreePath, "worktree-realpath");
    const target = resolve(canonicalRoot, relative);
    if (!contains(canonicalRoot, target) && target !== canonicalRoot) {
      throw new WorkspaceError("artifact-escape", `${relative} escapes the session worktree`);
    }
    const existingReal = this.deepestRealpath(target);
    if (!contains(canonicalRoot, existingReal) && existingReal !== canonicalRoot) {
      throw new WorkspaceError("artifact-symlink-escape", `${relative} resolves via a symlink outside the worktree`);
    }
    // Containment is proven; decide existence independently of realpath equality
    // so an in-worktree symlinked artifact still reads as present (a symlink
    // makes realpath(target) !== target). `existsSync` follows links, so a
    // dangling in-worktree symlink correctly reads as missing.
    return existsSync(target);
  }

  /**
   * Bounded metadata discovery read. The final component must be a regular
   * file and is opened with O_NOFOLLOW; existing-prefix containment is checked
   * before open. Provider-controlled symlinks and oversized manifests are
   * rejected rather than followed or partially parsed.
   */
  readRegularFile(worktreePath: string, relative: string, maxBytes: number): string | undefined {
    return this.readRegularBytes(worktreePath, relative, maxBytes)?.toString("utf8");
  }

  /** Byte-exact pins. For an installed addon require a real node_modules and no links,
   * including dangling parent links that would otherwise look like a missing file. */
  readRegularBytes(worktreePath: string, relative: string, maxBytes: number, installed = false): Buffer | undefined {
    const target = this.discoveryPath(worktreePath, relative);
    if (installed) {
      let parent = this.canonical(worktreePath, "discovery-worktree-realpath");
      const dirs = relative.split("/").slice(0, -1);
      if (dirs[0] !== "node_modules" || dirs.some((part) => !part || part === "." || part === "..")) {
        throw new WorkspaceError("discovery-directory", "expected a path under node_modules");
      }
      for (const [index, part] of dirs.entries()) {
        parent = resolve(parent, part);
        const stat = lstatSync(parent, { throwIfNoEntry: false });
        if (!stat && index !== 0) return undefined;
        if (!stat?.isDirectory()) throw new WorkspaceError("discovery-directory", "expected a plain installed directory");
      }
    }
    let fd: number;
    try {
      fd = openSync(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | fsConstants.O_NONBLOCK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      throw new WorkspaceError("discovery-open", `${relative}: ${(err as Error).message}`);
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new WorkspaceError("discovery-type", `${relative} is not a regular file`);
      if (stat.size > maxBytes) {
        throw new WorkspaceError("discovery-size", `${relative} exceeds ${maxBytes} bytes`);
      }
      if (installed && process.platform === "linux" && realpathSync(`/proc/self/fd/${fd}`) !== target) {
        throw new WorkspaceError("discovery-directory", "installed file moved or linked during open");
      }
      const buffer = Buffer.allocUnsafe(maxBytes + 1);
      let offset = 0;
      while (offset < buffer.byteLength) {
        const read = readSync(fd, buffer, offset, buffer.byteLength - offset, null);
        if (read === 0) break;
        offset += read;
      }
      if (offset > maxBytes) throw new WorkspaceError("discovery-size", `${relative} exceeds ${maxBytes} bytes`);
      return buffer.subarray(0, offset);
    } finally {
      closeSync(fd);
    }
  }

  /** Regular-file presence check with the same no-follow boundary. */
  regularFileExists(worktreePath: string, relative: string): boolean {
    const target = this.discoveryPath(worktreePath, relative);
    let fd: number;
    try {
      fd = openSync(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | fsConstants.O_NONBLOCK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return false;
      throw new WorkspaceError("discovery-open", `${relative}: ${(err as Error).message}`);
    }
    try {
      if (!fstatSync(fd).isFile()) throw new WorkspaceError("discovery-type", `${relative} is not a regular file`);
      return true;
    } finally {
      closeSync(fd);
    }
  }

  /** The env a verification command sees — allowlist minus the dangerous-name blocklist. */
  reducedEnv(): Record<string, string> {
    const allow = new Set<string>([...DEFAULT_ENV_ALLOWLIST, ...(this.opts.envAllowlist ?? [])]);
    const env: Record<string, string> = {};
    for (const key of allow) {
      if (DANGEROUS_ENV.has(key) || SECRET_NAME.test(key)) {
        throw new WorkspaceError("command-env-name", `refusing dangerous/secret-shaped env var ${key}`);
      }
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    return env;
  }

  /** `path` (canonical) is below one of the worktree roots, or is one when `orRoot`. */
  private underWorktreeRoot(path: string, orRoot: boolean): boolean {
    const agent = this.opts.agentWorktreeRoot;
    // The agent tree exists only on a set-up host; a missing one accepts nothing. With it
    // configured, the workspace's own root may not exist yet (no ordinary task has run), and
    // then accepts nothing either; without it a missing root is the error it always was.
    const roots = agent && !existsSync(this.opts.worktreeRoot) ? [] : [this.canonical(this.opts.worktreeRoot, "worktree-root-realpath")];
    if (agent && existsSync(agent)) roots.push(this.canonical(agent, "worktree-root-realpath"));
    return roots.some((root) => contains(root, path) || (orRoot && path === root));
  }

  private allowed(repoPath: string): boolean {
    return this.opts.repoAllowlist.some((entry) => {
      let allowed = entry;
      try {
        allowed = realpathSync(entry);
      } catch {
        // Unresolvable allowlist entry — compare the raw string as a fallback.
      }
      return repoPath === allowed || contains(allowed, repoPath);
    });
  }

  private discoveryPath(worktreePath: string, relative: string): string {
    const worktree = this.canonical(worktreePath, "discovery-worktree-realpath");
    if (!this.underWorktreeRoot(worktree, true)) {
      throw new WorkspaceError("discovery-worktree", `${worktree} is not under the worktree root`);
    }
    if (isAbsolute(relative)) throw new WorkspaceError("discovery-absolute", `${relative} must be relative`);
    const target = resolve(worktree, relative);
    if (!contains(worktree, target)) throw new WorkspaceError("discovery-escape", `${relative} escapes the worktree`);
    const existingReal = this.deepestRealpath(target);
    if (!contains(worktree, existingReal) && existingReal !== worktree) {
      throw new WorkspaceError("discovery-symlink-escape", `${relative} resolves outside the worktree`);
    }
    return target;
  }

  private canonical(path: string, check: string): string {
    try {
      return realpathSync(path);
    } catch (err) {
      throw new WorkspaceError(check, `${path} could not be resolved: ${(err as Error).message}`);
    }
  }

  private deepestRealpath(target: string): string {
    let probe = target;
    for (;;) {
      try {
        return realpathSync(probe);
      } catch {
        const parent = resolve(probe, "..");
        if (parent === probe) return probe;
        probe = parent;
      }
    }
  }
}

function contains(root: string, child: string): boolean {
  return child.startsWith(root.endsWith(sep) ? root : root + sep);
}
