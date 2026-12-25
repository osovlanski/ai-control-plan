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
export const MIGRATIONS_DIR = "apps/api/src/db/migrations/";

// Order is the order a reader meets them in the design table. `auto` is the absence of all of them.
export const HUMAN_CLASSES = [
  {
    name: "migration",
    reason: "forward-only migration that does more than add new tables: rolling the code back could need a DB restore and a stopped plane",
    match: (p) => p.startsWith(MIGRATIONS_DIR),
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

// The existing tables a new table may point at. While a row of the new table points at a row of an old one, that old
// row cannot be deleted, and the release a rollback returns to does not know the new table. So only tables whose
// rows the plane never deletes are here; a test holds the list against the code and the schema.
export const KEPT_TABLES = [
  "agent_specs", "approvals", "assistants", "autopilot_attempts", "checkpoints", "composition_attempts", "dispatches",
  "execution_attempts", "execution_requests", "mission_ideas", "review_loops", "routing_decisions", "runs", "task_reviews", "tasks",
];

const TOKEN = /(\s+|--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\])|([A-Za-z_][A-Za-z0-9_]*)|([0-9][0-9A-Za-z_.]*|[-+*/%=<>!|&~(),;.])/y;

/** SQL as a flat token list: words in lower case, anything quoted as "'". Null when a character is not understood. */
function tokens(sql) {
  const out = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < sql.length) {
    const m = TOKEN.exec(sql);
    if (!m) return null;
    if (m[2]) out.push("'");
    else if (m[3]) out.push(m[3].toLowerCase());
    else if (m[4]) out.push(m[4]);
  }
  return out;
}

/** Splits at `;`, and a trigger only at the `;` after its END, as SQLite does. Null when the last one is not closed. */
function statements(list) {
  const out = [];
  let from = 0;
  list.forEach((t, i) => {
    if (t !== ";") return;
    const trigger = list[from] === "create" && list[from + 1] === "trigger";
    if (trigger && !(list[i - 1] === "end" && list[i - 2] === ";")) return;
    if (i > from) out.push(list.slice(from, i));
    from = i + 1;
  });
  return from === list.length ? out : null;
}

/**
 * Null when the SQL only adds new tables, with their own indexes and triggers; else a sentence that says why not.
 * `added` holds the tables that earlier migrations of the same range made, and gets the ones made here.
 * Anything it does not recognise is a reason: a false one costs a manual deploy, a missed one could cost data.
 */
export function whyNotAdditive(sql, added = new Set()) {
  const list = tokens(sql);
  const all = list && statements(list);
  if (!all) return "it cannot be read as plain SQL statements";
  if (!all.length) return "it has no statement";
  const word = (t) => /^[a-z_][a-z0-9_]*$/.test(t ?? "");
  for (const s of all) {
    const shown = s.slice(0, 4).join(" ");
    if (s[0] !== "create") return `\`${shown}\` does more than add a table`;
    if (s[1] === "table") {
      // Not IF NOT EXISTS: a name that is taken has to fail, not pass in silence.
      if (!word(s[2]) || s[3] !== "(") return `\`${shown}\` is not a plain new table`;
      // SQLite looks for a table before a built-in table function, so such a name would break json_each() everywhere.
      if (/^(json|pragma|sqlite|fts|rtree|dbstat|bytecode|tables_used|generate_series)/.test(s[2])) return `${s[2]} could hide a function of SQLite itself`;
      let depth = 0;
      const close = s.findIndex((t, i) => i > 2 && (depth += t === "(" ? 1 : t === ")" ? -1 : 0) === 0);
      if (close < 0 || !/^(strict|without rowid)?(,(strict|without rowid))?$/.test(s.slice(close + 1).join(" ").replace(" , ", ","))) return `\`${shown}\` is not a plain new table`;
      added.add(s[2]);
      const parent = s.find((t, i) => s[i - 1] === "references" && !added.has(t) && !KEPT_TABLES.includes(t));
      if (parent) return `${s[2]} points at ${parent === "'" ? "a quoted name" : parent}, which is not in KEPT_TABLES`;
    } else if (s[1] === "index" || (s[1] === "unique" && s[2] === "index")) {
      const on = s[1] === "index" ? 3 : 4;
      if (!word(s[on - 1]) || s[on] !== "on" || !added.has(s[on + 1])) return `\`${shown}\` is not on a table that is new here`;
    } else if (s[1] === "trigger") {
      const begin = s.indexOf("begin");
      const on = s.indexOf("on");
      if (!word(s[2]) || on < 0 || on > begin || !added.has(s[on + 1])) return `\`${shown}\` is not on a table that is new here`;
      // The body may only read or RAISE.
      if (s.some((t, i) => i > begin && (i === begin + 1 || s[i - 1] === ";") && t !== "select" && !(t === "end" && i === s.length - 1))) return `trigger ${s[2]} writes`;
    } else return `\`${shown}\` does more than add a table`;
  }
  return null;
}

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
 * sides of a rename). `apiBefore` / `apiAfter` are the declared API versions at base and head. `additive` are the
 * migrations known to only add tables; a caller that does not say (the merge lane) gets every migration as human.
 * Returns { class: "auto" | "human", classes: [{ name, reason, paths }] }.
 */
export function classify(paths, { apiBefore = null, apiAfter = null, additive = [] } = {}) {
  const classes = [];
  for (const c of HUMAN_CLASSES) {
    const hit = paths.filter((p) => c.match(p) && !(c.name === "migration" && additive.includes(p)));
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

/** The migrations of base..head: which only add tables, and why the others do more. */
function readMigrations(repo, base, head) {
  const field = git(repo, ["diff", "--name-status", "--no-renames", "-z", base, head, "--", MIGRATIONS_DIR]).split("\0");
  const additive = [];
  const notes = {};
  const added = new Set();
  const last = git(repo, ["ls-tree", "-z", "--name-only", base, MIGRATIONS_DIR]).split("\0").filter(Boolean).sort().pop() ?? "";
  for (let i = 0; i + 1 < field.length; i += 2) {
    const [status, p] = [field[i], field[i + 1]];
    let why = null;
    if (status !== "A") why = "it changes or removes a migration that exists";
    else if (!/^\d{3}_[A-Za-z0-9_]+\.sql$/.test(p.slice(MIGRATIONS_DIR.length))) why = "its name is not a plain migration name";
    else if (p <= last) why = "it sorts before a migration that already ran";
    else why = whyNotAdditive(git(repo, ["show", `${head}:${p}`]), added);
    if (why) notes[p] = why;
    else additive.push(p);
  }
  // One that needs a person takes the rest with it: they run in one boot.
  return Object.keys(notes).length ? { additive: [], notes } : { additive, notes };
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
  const { additive, notes } = readMigrations(repo, baseSha, headSha);
  const result = classify(paths, { apiBefore, apiAfter, additive });
  return { ...result, migrations: additive, notes, base: { ref: baseRef, sha: baseSha, source: baseSource }, head: { ref: head, sha: headSha }, apiBefore, apiAfter, changed: paths.length };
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
      if (r.migrations.length) lines.push("", "Migrations that only add new tables:", ...r.migrations.map((p) => `- \`${p}\``));
    } else {
      lines.push(`**human**: ${r.classes.map((c) => `\`${c.name}\``).join(", ")}. Use the manual deploy sequence.`, "");
      for (const c of r.classes) {
        lines.push(`- \`${c.name}\`: ${c.reason}`);
        for (const p of shownPaths(c.paths)) lines.push(`  - \`${p}\`${r.notes[p] ? `: ${r.notes[p]}` : ""}`);
      }
    }
    return lines.join("\n");
  }
  const lines = [`range: ${range}`, `changed: ${r.changed}`, `api: ${r.apiBefore ?? "?"} -> ${r.apiAfter ?? "?"}`, `class: ${r.class}`];
  // aos-deploy reads these lines: it tries each of them on a copy of the database first.
  for (const p of r.migrations) lines.push(`adds tables: ${p.slice(MIGRATIONS_DIR.length)}`);
  for (const c of r.classes) {
    lines.push(`  ${c.name}: ${c.reason}`);
    for (const p of shownPaths(c.paths)) lines.push(`    ${p}${r.notes[p] ? ` (${r.notes[p]})` : ""}`);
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
