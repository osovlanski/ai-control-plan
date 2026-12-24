#!/usr/bin/env node
// merge-lane: which of the two merge lanes a pull request is in (docs/autopilot/deploy-pipeline-design.md, 13).
//   ordinary  it merges by itself once `check` is green and its card fits (scripts/merge-lane-run.mjs)
//   click     it waits for itay to press Merge
// The box runs a copy installed beside `aos-deploy`, to judge again what was merged without a click. So it uses
// only Node built-ins, git and its two sibling scripts: no package from this repository, no network.
//
//   node scripts/merge-lane.mjs [--repo DIR] [--base REF] [--head REF] [--branch NAME]
//        The pull request base..head (default origin/main..HEAD). --branch is its branch name on GitHub.
//        Exit 0 ordinary, 3 click, 2 git could not answer.
import process from "node:process";
import console from "node:console";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { classify, CONTRACTS_FILE, readApiVersion } from "./deploy-classify.mjs";
import { git, GitError, readCard } from "./pr-card.mjs";

/** The Autopilot's publication branches: agents wrote them unattended, so itay always looks. */
export const PUBLICATION_PREFIX = "os/";

const isTest = (p) => /(^|\/)(test|tests|e2e)\/|\.(test|spec)\.[a-z]+$/.test(p);
// Code that runs with the plane's authority. The web is apart (WEB_LINES): the server decides what a browser may do.
const isServerCode = (p) => /^(apps\/(?!web\/)[^/]+|packages\/[^/]+)\/.*\.[cm]?[jt]sx?$/.test(p) && !isTest(p);

// What waits for a click besides the classes that need a human deploy. A path is enough here.
const CLICK_PATHS = [
  ["database", (p) => p.startsWith("apps/api/src/db/")],
  ["settings", (p) => p === "apps/api/src/config.ts" || /(^|\/)\.env/.test(p)],
  ["deploy-tool", (p) => /^scripts\/(deploy-|verify-deploy|rehearse-|pr-card|merge-lane)/.test(p)],
  // The configuration of the checks: a change here can turn a check off and stay green.
  ["ci", (p) => /(^|\/)(vitest|vite|playwright|eslint)\.config\.[a-z]+$|(^|\/)tsconfig[^/]*\.json$/.test(p)],
  // Markdown that tells agents what to do is code.
  ["agent-instructions", (p) => /(^|\/)(AGENTS|CLAUDE)[^/]*\.md$|(^|\/)\.(claude|codex|cursor|agents)\/|(^|\/)\.mcp\.json$/i.test(p) || p === "docs/PROJECT_MEMORY.md"],
  // The Autopilot runs what this file lists, with the commands it gives.
  ["autopilot", (p) => p === "docs/progress/backlog.yaml"],
  ["sign-in", (p) => !isTest(p) && /^(apps|packages)\/.*(\/o?auth\b|oidc|credential|secret|bootstrap-token)/i.test(p)],
  ["permissions", (p) => !isTest(p) && /^(apps|packages)\/.*(permission|capabilit|isolation|authority|allowlist|read-only-pass|redaction|unix-listener)/i.test(p)],
  ["approvals", (p) => !isTest(p) && /^(apps|packages)\/.*approv/i.test(p)],
  ["admission", (p) => !isTest(p) && /^(apps|packages)\/.*admission/i.test(p)],
];

// The same four areas also live inside large shared files (server.ts, orchestrator.ts), so in server code every
// added or removed line is read too. A comment that only mentions a word costs a click, which is the safe side.
const CLICK_LINES = [
  ["sign-in", /auth(?!or(?!i))|credential|secret|oidc|cookie|bearer/i],
  ["permissions", /permission|capabilit|allowlist|sandbox|bypass|\boperate\b/i],
  ["approvals", /approv/i],
  ["admission", /admission|admit/i],
];

// In the web only what sends an approval or handles its button, not every sentence with the word in it.
const isWebCode = (p) => /^apps\/web\/.*\.[cm]?[jt]sx?$/.test(p) && !isTest(p);
const WEB_LINES = [["approvals", /\/approv|approv\w*\(/i]];

function changedLines(repo, from, to, file) {
  // --text: a .gitattributes must not hide a file's lines as binary.
  const out = git(repo, ["diff", "-U0", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--text", from, to, "--", `:(literal)${file}`]);
  const start = out.indexOf("\n@@");
  return start < 0 ? [] : out.slice(start + 1).split("\n").filter((l) => l.startsWith("+") || l.startsWith("-"));
}

function apiVersion(repo, commit) {
  try {
    return readApiVersion(git(repo, ["show", `${commit}:${CONTRACTS_FILE}`]));
  } catch (err) {
    if (err instanceof GitError) return null; // unreadable counts as a major change
    throw err;
  }
}

/** Why the change from..to waits for a click: [{ name, detail }], empty when it is ordinary. */
export function clickReasons(repo, from, to, branch = "") {
  const reasons = new Map();
  const add = (name, detail) => { if (!reasons.has(name)) reasons.set(name, detail); };
  if (branch.startsWith(PUBLICATION_PREFIX)) add("autopilot", `the branch ${branch} was written by the Autopilot`);
  const files = git(repo, ["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);
  for (const c of classify(files, { apiBefore: apiVersion(repo, from), apiAfter: apiVersion(repo, to) }).classes) add(c.name, c.paths[0]);
  for (const file of files) {
    for (const [name, match] of CLICK_PATHS) if (match(file)) add(name, file);
    const rules = isServerCode(file) ? CLICK_LINES : isWebCode(file) ? WEB_LINES : [];
    if (!rules.length) continue;
    for (const line of changedLines(repo, from, to, file)) {
      for (const [name, match] of rules) if (match.test(line)) add(name, `${file}: ${line.slice(0, 120)}`);
    }
  }
  return [...reasons].map(([name, detail]) => ({ name, detail }));
}

/** Why the pull request base..head may not merge without a click; empty when it may. The card is one of them. */
export function laneOf(repo, base, head, branch = "") {
  const reasons = clickReasons(repo, git(repo, ["merge-base", base, head]), head, branch);
  return [...reasons, ...cardReason(repo, base, head)];
}

/** The same question about a merge commit that is on main already, by what it really changed there. */
export function laneOfMerge(repo, sha, branch = "") {
  return [...clickReasons(repo, `${sha}^1`, sha, branch), ...cardReason(repo, `${sha}^1`, `${sha}^2`)];
}

function cardReason(repo, base, head) {
  const card = readCard(repo, base, head);
  return card.state === "ok" ? [] : [{ name: "card", detail: `${card.state}: ${card.detail}` }];
}

function main(argv) {
  const o = { repo: ".", base: "origin/main", head: "HEAD", branch: "" };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, "");
    if (!(key in o) || argv[i + 1] === undefined) {
      console.error(`merge-lane: unknown argument or no value: ${argv[i]}`);
      return 2;
    }
    o[key] = argv[i + 1];
  }
  try {
    const reasons = laneOf(o.repo, o.base, o.head, o.branch);
    console.log(reasons.length ? "lane: click (itay merges)" : "lane: ordinary (merges by itself when check is green)");
    for (const r of reasons) console.log(`  ${r.name}: ${r.detail}`);
    return reasons.length ? 3 : 0;
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    console.error(`merge-lane: could not tell: ${err.message}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
