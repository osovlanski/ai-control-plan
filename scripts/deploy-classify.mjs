#!/usr/bin/env node
// deploy-classify: labels the change between two commits `auto` or names the classes that need a
// human deploy (docs/autopilot/deploy-pipeline-design.md section 6.3). Phase 0 prints it in the
// deploy-readiness job summary; phase 1 installs a copy beside `aos-deploy` on the box. So it uses
// only Node built-ins and git: no package from this repository, no network.
//
//   node scripts/deploy-classify.mjs [--repo DIR] [--base REF] [--head REF] [--format text|json|markdown]
//
//   --repo    the checkout to read (default: the current directory)
//   --head    the commit to deploy (default HEAD)
//   --base    the deployed commit. Default: the newest `deploy/*` tag that is an ancestor of HEAD,
//             else the parent of HEAD. The tag only picks the base here; it is never an approval.
//   --format  text (default), json, or markdown (for $GITHUB_STEP_SUMMARY)
//
// Exit 0: class `auto`. 3: one or more human classes. 2: usage error or git could not answer.
import { execFileSync } from "node:child_process";
import process from "node:process";
import console from "node:console";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const CONTRACTS_FILE = "packages/core/src/contracts.ts";

// Order is the order a reader meets them in the design table. `auto` is the absence of all of them.
export const HUMAN_CLASSES = [
  {
    name: "migration",
    reason: "forward-only migration: rolling the code back then needs a DB restore and a stopped plane",
    match: (p) => p.startsWith("apps/api/src/db/migrations/"),
  },
  {
    name: "deps",
    reason: "dependency or toolchain pin: new install scripts would run as the plane user",
    match: (p) => {
      const base = p.split("/").pop();
      return (
        p === "pnpm-lock.yaml" ||
        p === "pnpm-workspace.yaml" ||
        base === "package.json" ||
        base === ".npmrc" ||
        base.startsWith(".pnpmfile.") ||
        p.startsWith("patches/")
      );
    },
  },
  {
    name: "host",
    reason: "host file under setup/: needs root (aos-setup with the password), never updates from git",
    match: (p) => p.startsWith("setup/"),
  },
  {
    name: "guard",
    reason: "deploy guard: the installed copy is what runs, so a change is a reinstall by itay",
    match: (p) => p === "scripts/verify-deploy.sh" || p === "scripts/deploy-classify.mjs" || p === "scripts/deploy-gate.mjs" || p === "scripts/pr-card.mjs" || p === "scripts/merge-lane.mjs",
  },
  {
    name: "ci",
    reason: "CI or readiness gate: a merge that edits the checks that judge it cannot approve its own deploy",
    match: (p) => p.startsWith(".github/") || p === "scripts/deploy-readiness.sh" || p === "scripts/merge-lane-run.mjs",
  },
];

/** Major of a "MAJOR.MINOR" API version string, or null when it cannot be read. */
export function apiMajor(version) {
  const m = typeof version === "string" ? /^(\d+)\./.exec(version) : null;
  return m ? Number(m[1]) : null;
}

/** Reads CONTROL_PLANE_API_VERSION out of the contracts source text, or null. */
export function readApiVersion(source) {
  const m = typeof source === "string" ? /CONTROL_PLANE_API_VERSION\s*=\s*"([^"]+)"/.exec(source) : null;
  return m ? m[1] : null;
}

/**
 * Pure classification. `paths` are repository-relative paths changed between base and head (both
 * sides of a rename). `apiBefore` / `apiAfter` are the declared API versions at base and head.
 * Returns { class: "auto" | "human", classes: [{ name, reason, paths }] }.
 */
export function classify(paths, { apiBefore = null, apiAfter = null } = {}) {
  const classes = [];
  for (const c of HUMAN_CLASSES) {
    const hit = paths.filter((p) => c.match(p));
    if (hit.length) classes.push({ name: c.name, reason: c.reason, paths: hit });
  }
  const before = apiMajor(apiBefore);
  const after = apiMajor(apiAfter);
  // An unreadable version on either side counts as a major change: never guess `auto`.
  if (before === null || after === null || before !== after) {
    classes.push({
      name: "contract-major",
      reason: `CONTROL_PLANE_API_VERSION ${apiBefore ?? "unreadable"} -> ${apiAfter ?? "unreadable"}: Cockpit checks the major`,
      paths: [CONTRACTS_FILE],
    });
  }
  return { class: classes.length ? "human" : "auto", classes };
}

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function tryGit(repo, args) {
  try {
    return git(repo, args);
  } catch {
    return null;
  }
}

/** The newest deploy/* tag (by creator date) that is an ancestor of head, else null. */
export function newestDeployTag(repo, head) {
  const tags = (tryGit(repo, ["tag", "--list", "deploy/*", "--sort=-creatordate"]) ?? "").split("\n").filter(Boolean);
  for (const tag of tags) {
    try {
      execFileSync("git", ["-C", repo, "merge-base", "--is-ancestor", `${tag}^{commit}`, head], { stdio: "ignore" });
      return tag;
    } catch {
      // not an ancestor of head: skip
    }
  }
  return null;
}

/** Classifies base..head in a checkout. Throws when git cannot resolve a ref. */
export function classifyRange(repo, { base, head = "HEAD" } = {}) {
  const headSha = git(repo, ["rev-parse", "--verify", `${head}^{commit}`]);
  let baseSource;
  let baseRef = base;
  if (!baseRef) {
    const tag = newestDeployTag(repo, headSha);
    if (tag) {
      baseRef = tag;
      baseSource = "deploy-tag";
    } else {
      baseRef = `${headSha}^`;
      baseSource = "parent";
    }
  } else {
    baseSource = "given";
  }
  const baseSha = git(repo, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  const paths = baseSha === headSha
    ? []
    : git(repo, ["diff", "--name-only", "--no-renames", "-z", baseSha, headSha]).split("\0").filter(Boolean);
  const apiBefore = readApiVersion(tryGit(repo, ["show", `${baseSha}:${CONTRACTS_FILE}`]));
  const apiAfter = readApiVersion(tryGit(repo, ["show", `${headSha}:${CONTRACTS_FILE}`]));
  const result = classify(paths, { apiBefore, apiAfter });
  return { ...result, base: { ref: baseRef, sha: baseSha, source: baseSource }, head: { ref: head, sha: headSha }, apiBefore, apiAfter, changed: paths.length };
}

const MAX_PATHS_SHOWN = 20;

function shownPaths(paths) {
  const shown = paths.slice(0, MAX_PATHS_SHOWN);
  return paths.length > shown.length ? [...shown, `... and ${paths.length - shown.length} more`] : shown;
}

export function render(r, format) {
  if (format === "json") return JSON.stringify(r, null, 2);
  const range = `${r.base.sha.slice(0, 7)} (${r.base.source === "deploy-tag" ? r.base.ref : r.base.source}) .. ${r.head.sha.slice(0, 7)}`;
  if (format === "markdown") {
    const lines = ["### Deploy class", "", `Range: \`${range}\`, ${r.changed} changed path(s), API ${r.apiBefore ?? "?"} -> ${r.apiAfter ?? "?"}.`, ""];
    if (r.class === "auto") {
      lines.push("**auto**: an automated deploy could take this range.");
    } else {
      lines.push(`**human**: ${r.classes.map((c) => `\`${c.name}\``).join(", ")}. Use the manual deploy sequence.`, "");
      for (const c of r.classes) {
        lines.push(`- \`${c.name}\`: ${c.reason}`);
        for (const p of shownPaths(c.paths)) lines.push(`  - \`${p}\``);
      }
    }
    return lines.join("\n");
  }
  const lines = [`range: ${range}`, `changed: ${r.changed}`, `api: ${r.apiBefore ?? "?"} -> ${r.apiAfter ?? "?"}`, `class: ${r.class}`];
  for (const c of r.classes) {
    lines.push(`  ${c.name}: ${c.reason}`);
    for (const p of shownPaths(c.paths)) lines.push(`    ${p}`);
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = { repo: process.cwd(), base: undefined, head: "HEAD", format: "text" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--repo") opts.repo = value();
    else if (a === "--base") opts.base = value();
    else if (a === "--head") opts.head = value();
    else if (a === "--format") opts.format = value();
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!["text", "json", "markdown"].includes(opts.format)) throw new Error(`--format must be text, json or markdown`);
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`deploy-classify: ${err.message}`);
    return 2;
  }
  let result;
  try {
    result = classifyRange(opts.repo, { base: opts.base, head: opts.head });
  } catch (err) {
    const detail = String(err.stderr ?? err.message).trim().split("\n")[0];
    console.error(`deploy-classify: git could not answer: ${detail}`);
    return 2;
  }
  console.log(render(result, opts.format));
  return result.class === "auto" ? 0 : 3;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
