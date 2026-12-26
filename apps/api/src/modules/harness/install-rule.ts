/**
 * The one standing yes (itay, 2026-12-26): a mission may install the packages `main` already has, without asking.
 *
 * It covers a single shape: `pnpm install --frozen-lockfile`, in the run's own worktree, before any packages are
 * there, while every file that decides what an install does is the same as on origin's main branch, asked now.
 * Anything else, and anything this file cannot read, asks a person as before. It never says no.
 *
 * What an install does is decided by more than the lockfile, so these ask too:
 * - a file at the top, or anything whose name starts with a dot, that is not the same as on main: pnpm, Corepack and the
 *   install scripts of packages look there for settings, under more names than a list can hold;
 * - `.npmrc`, a pnpmfile, `binding.gyp` and the like anywhere, even main's own: they can load or build other files;
 * - an install script in a package of the repository, even main's own: it can run a file the agent just changed;
 * - a setting in `pnpm-workspace.yaml` or `package.json` that is not on the short list below, a path that leaves the
 *   worktree, a `file:` or `link:` package, a link or a `node_modules` folder that main does not have.
 *
 * The files are read by the plane itself. Git is asked only in the repository the plane works from, never in the
 * worktree, whose `.git` file and settings belong to the agent.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { branchUpstream, commitFiles, fetchBranch, type CommitFile } from "../../repo/git.js";

export type InstallVerdict = { approve: true; commit: string } | { approve: false; reason: string };

/** Files that decide what an install does. Compared by lower-case name, for a file system that ignores case. */
const INPUTS = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
/** By the start of the name: Node also finds `.pnpmfile.cjs.js` when it is asked for `.pnpmfile.cjs`. */
const NEVER = /^(\.?npmrc|\.?pnpmfile|\.?pnpm-workspace|\.?prebuild-install|\.corepack|package\.json.|package\.yaml|binding\.gyp|\.yarnrc|\.pnp\.)/;
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare", "prepublish", "pnpm:devPreinstall"];
/** Settings that only name packages and versions. `packages`, `overrides` and `patchedDependencies` are checked further. */
const SETTINGS = new Set(["packages", "catalog", "catalogs", "overrides", "patchedDependencies", "onlyBuiltDependencies", "ignoredBuiltDependencies", "allowBuilds", "peerDependencyRules", "minimumReleaseAge", "minimumReleaseAgeExclude"]);
const LOCAL_PACKAGE = /^(file|link|portal):/i;
const MAIN = new Set(["main", "master"]);
const MAX_ENTRIES = 100_000;

class Ask extends Error {}

/** Whether this is the one command the rule is about. False means the rule has nothing to say. */
export function isFrozenInstall(payload: unknown, worktree: string): boolean {
  const { tool, input } = (payload ?? {}) as { tool?: unknown; input?: unknown };
  // Claude's shell tool only: it starts in the worktree and returns there when a command leaves it. A runtime that
  // names a folder of its own per call (Codex sends `cwd`) asks.
  if (tool !== "Bash" || !input || typeof input !== "object" || Array.isArray(input)) return false;
  const { command, description: _description, timeout: _timeout, ...rest } = input as Record<string, unknown>;
  if (typeof command !== "string" || Object.keys(rest).length > 0) return false;
  let text = command.trim();
  const cd = /^cd (?:"([^"]*)"|'([^']*)'|([^\s"']+)) && /.exec(text);
  if (cd) {
    if (!/^[\w/.@+-]+$/.test(worktree) || (cd[1] ?? cd[2] ?? cd[3]) !== worktree) return false;
    text = text.slice(cd[0].length);
  }
  return /^pnpm (install|i) --frozen-lockfile( --prefer-offline| --offline)?( 2>&1)?( \| tail -(n ?)?\d{1,4})?$/.test(text);
}

/** Reads the worktree against main. Never throws: what cannot be read asks. */
export async function checkInstall(worktree: string, repoPath: string, fetch = fetchBranch): Promise<InstallVerdict> {
  try {
    const known = await branchUpstream(repoPath);
    if (!known || !MAIN.has(known.branch)) throw new Ask("the repository is not on a main branch that has an origin");
    await fetch(repoPath, known.branch).catch(() => { throw new Ask("origin could not be asked what main is now"); });
    const main = await branchUpstream(repoPath);
    if (!main || main.branch !== known.branch) throw new Ask("the repository changed its branch");
    sameInputs(worktree, await commitFiles(repoPath, main.upstream));
    return { approve: true, commit: main.upstream };
  } catch (err) {
    return { approve: false, reason: err instanceof Ask ? err.message : "the package files could not be read" };
  }
}

function sameInputs(worktree: string, main: Map<string, CommitFile>): void {
  const root = realpathSync(worktree);
  const here = new Map<string, Buffer>();
  let entries = 0;
  /** `strict`: every file here has to be main's. */
  const walk = (folder: string, strict: boolean): void => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      if (++entries > MAX_ENTRIES) throw new Ask("the worktree has too many files to check");
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      const name = entry.name.toLowerCase();
      if (path === ".git") {
        // In a worktree this is a small file that names the real folder. A folder could hold packages of its own.
        if (!entry.isFile()) throw new Ask(".git is not the file a worktree has");
        continue;
      }
      if (name === "node_modules") throw new Ask("packages are already installed in this worktree");
      if (!INPUTS.has(name) && NEVER.test(name)) throw new Ask(`${path} can change what an install does`);
      if (entry.isSymbolicLink()) {
        if (!same(main.get(path), "120000", readlinkSync(join(root, path), { encoding: "buffer" }))) throw new Ask(`${path} is a link that main does not have`);
        if (INPUTS.has(name)) throw new Ask(`${path} is a link`);
      } else if (entry.isDirectory()) walk(path, (strict && folder !== "") || name.startsWith("."));
      else if (!entry.isFile()) throw new Ask(`${path} is not an ordinary file`);
      else if (INPUTS.has(name)) here.set(path, readFileSync(join(root, path)));
      else if ((strict || name.startsWith(".")) && !same(main.get(path), "100", readFileSync(join(root, path)))) throw new Ask(`${path} is not the same as on main`);
    }
  };
  walk("", true);

  for (const [path, content] of here) if (!same(main.get(path), "100", content)) throw new Ask(`${path} is not the same as on main`);
  for (const path of main.keys()) {
    if (INPUTS.has(path.slice(path.lastIndexOf("/") + 1).toLowerCase()) && !here.has(path)) throw new Ask(`${path} is missing`);
  }
  // Without a workspace file of its own, pnpm looks for one in the folders above the worktree.
  for (const path of INPUTS) if (!here.has(path)) throw new Ask(`main has no ${path} at its top`);

  const patches = settings(parse(here.get("pnpm-workspace.yaml")!.toString("utf8")), "pnpm-workspace.yaml");
  for (const [path, content] of here) {
    if (!path.endsWith("package.json")) continue;
    const manifest = record(JSON.parse(content.toString("utf8")), path);
    const script = INSTALL_SCRIPTS.find((name) => Object.hasOwn(record(manifest.scripts, path), name));
    if (script) throw new Ask(`${path} has a script that runs on install (${script})`);
    for (const group of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "resolutions"]) noLocalPackage(record(manifest[group], path), path);
    patches.push(...settings(manifest.pnpm, path));
  }
  for (const patch of patches) {
    // Read through plain folders only, so the file compared is the file pnpm opens.
    if (patch.split("/").some((part) => !part || part === "." || part === "..")) throw new Ask(`the patch ${patch} is not a plain path`);
    if (!lstatSync(join(root, patch), { throwIfNoEntry: false })?.isFile() || realpathSync(join(root, patch)) !== join(root, patch)
      || !same(main.get(patch), "100", readFileSync(join(root, patch)))) throw new Ask(`${patch} is not the same as on main`);
  }
}

/** Refuses a setting that could reach other files; returns the patch files it names. */
function settings(value: unknown, from: string): string[] {
  const all = record(value, from);
  const unknown = Object.keys(all).find((key) => !SETTINGS.has(key));
  if (unknown) throw new Ask(`${from} has a setting this rule does not know (${unknown})`);
  for (const pattern of Array.isArray(all.packages) ? all.packages as unknown[] : []) {
    if (typeof pattern !== "string" || pattern.startsWith("/") || pattern.includes("..")) throw new Ask(`${from} names packages outside the worktree`);
  }
  noLocalPackage(record(all.overrides, from), from);
  noLocalPackage(record(all.catalog, from), from);
  for (const catalog of Object.values(record(all.catalogs, from))) noLocalPackage(record(catalog, from), from);
  return Object.values(record(all.patchedDependencies, from)).map(String);
}

function noLocalPackage(versions: Record<string, unknown>, from: string): void {
  for (const [name, version] of Object.entries(versions)) {
    if (typeof version !== "string" || LOCAL_PACKAGE.test(version.trim())) throw new Ask(`${from} takes ${name} from a folder`);
  }
}

function record(value: unknown, from: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Ask(`${from} cannot be read`);
  return value as Record<string, unknown>;
}

/** Git's own id of the content, so nothing has to be read out of the repository. */
function same(file: CommitFile | undefined, mode: string, content: Buffer): boolean {
  if (!file?.mode.startsWith(mode)) return false;
  return createHash(file.id.length === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex") === file.id;
}
