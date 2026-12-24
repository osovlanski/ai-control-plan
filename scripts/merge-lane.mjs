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

// Only a package's own test folder. A name alone (src/x.test.ts, src/test/) proves nothing: production can import it.
const isTest = (p) => /^(apps|packages)\/[^/]+\/(test|e2e)\//.test(p);

// Server code that holds no guard: it reads and advises, and no dispatch, budget, sign-in or approval depends on it.
// Every other file of the server waits, a new one too, so a forgotten file costs a click and opens nothing. Prices are
// not here, because a budget is counted with them. Adding a file here is a change to this script, so itay sees it.
const PLAIN_SERVER = new Set(["operator-preview", "parent-estimates", "run-estimate", "vals-benchmarks"].map((m) => `apps/api/src/modules/${m}.ts`));
// All that may be ordinary. The rules below still take their part out of it.
const isPlain = (p) => /^(docs|plans|apps\/web\/src)\//.test(p) || /^apps\/web\/public\/.*\.(png|svg|webmanifest)$/.test(p) || !p.includes("/") || isTest(p) || PLAIN_SERVER.has(p);

// The tests that would notice a guard that went missing, and the helpers they are built on. The browser tests (e2e)
// are not among them: `check` does not run them.
const GUARD_TEST = /^apps\/mcp\/test\/|\/test\/.*(auth|approv|admission|permission|capabilit|isolat|allowlist|read-only|redact|secret|credential|oidc|cimd|client-address|agent-user|agent-launch|scope-spawn|deploy|merge-lane|pr-card|exit-evidence|mcp-|helpers\/|harness\.ts)/i;

// What waits for a click besides the classes that need a human deploy. A path is enough here.
const CLICK_PATHS = [
  ["database", (p) => p.startsWith("apps/api/src/db/")],
  ["settings", (p) => p === "apps/api/src/config.ts" || /(^|\/)\.env/.test(p)],
  // Every script: CI, the box or root runs them.
  ["scripts", (p) => /^(apps\/[^/]+\/|packages\/[^/]+\/)?scripts\/|\.sh$|^apps\/web\/build-stamp\.ts$/.test(p)],
  // The configuration of the checks can turn a check off and stay green. So can a file that a tool finds in the
  // root by its name, so everything there waits except the texts.
  ["ci", (p) => /(^|\/)[^/]+\.config\.[a-z]+$|(^|\/)tsconfig[^/]*\.json$|^eval\/.*\.[cm]?[jt]s$/.test(p) || (!p.includes("/") && !/^(README|PLAN[A-Z-]*)\.md$/.test(p)) || /(^|\/)\.gitattributes$/.test(p)],
  // Markdown that tells agents what to do is code.
  ["agent-instructions", (p) => /(^|\/)(AGENTS|CLAUDE)[^/]*\.md$|(^|\/)\.(claude|codex|cursor|agents)\/|(^|\/)\.mcp\.json$/i.test(p) || p === "docs/PROJECT_MEMORY.md"],
  // The Autopilot runs what this file lists, with the commands it gives.
  ["autopilot", (p) => p === "docs/progress/backlog.yaml"],
  ["sign-in", (p) => !isTest(p) && /^(apps|packages)\/.*(\/o?auth\b|oidc|credential|secret|bootstrap-token)/i.test(p)],
  ["permissions", (p) => !isTest(p) && /^(apps|packages)\/.*(permission|capabilit|isolation|authority|allowlist|read-only-pass|redaction|unix-listener)/i.test(p)],
  ["approvals", (p) => !isTest(p) && /^(apps|packages)\/.*approv/i.test(p)],
  ["admission", (p) => !isTest(p) && /^(apps|packages)\/.*admission/i.test(p)],
  ["unlisted", (p) => !isPlain(p)],
];

// The plain server files run inside the server too, so every added or removed line of them is read. A comment that
// only mentions a word costs a click, which is the safe side.
const CLICK_LINES = [
  ["sign-in", /auth(?!or(?!i))|credential|secret|oidc|cookie|bearer/i],
  ["permissions", /permission|capabilit|allowlist|sandbox|bypass|\boperate\b|allowed\b|forbidden|\b40[13]\b|loopback|0\.0\.0\.0|127\.0\.0\.1|localhost|listen\(|agent-?user|agentLaunch|sudo|child_process|spawn\(|execFile/i],
  ["approvals", /approv/i],
  ["admission", /admission|admit/i],
  ["test-import", /["'][^"']*\/(test|e2e)\//], // test folders are not read, so production may not use them
];

// The web shows itay what waits for his approval and sends his answer. `approved` can become `true`, or a button can
// get the other one's action, without a word on the changed line. So a file that takes part in it, before or after the
// change, waits whole. It is found by what it contains, so a new or a renamed one is found too.
const isWebCode = (p) => /^apps\/web\/.*\.[cm]?[jt]sx?$/.test(p) && !isTest(p);
export const WEB_APPROVAL = /\bapprove\w*\s*[(:=,}?]|\bapproval\w*\s*\(|\/approv|\/input\b|["'`](approve|approval|deny)["'`]|pendingApproval|providerRequestId/i;
// The same for sign-in: a sign-out that no longer reaches the server, or an app without its gate.
export const WEB_SIGN_IN = /csrf|AuthGate|sign(in|out)|log(in|out)\b|publicReadOnlyMode|publicGatewayConfigured|auth\/remote|\/auth\//i;

const WHOLE_FILE = 1_000_000; // lines of context
function changedLines(repo, from, to, file, context = 0) {
  // --text: a .gitattributes must not hide a file's lines as binary.
  const out = git(repo, ["diff", `-U${context}`, "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--text", from, to, "--", `:(literal)${file}`]);
  const start = out.indexOf("\n@@");
  return start < 0 ? [] : out.slice(start + 1).split("\n").filter((l) => /^[+-]/.test(l) || (context && l.startsWith(" ")));
}

/** How a change to a test file could make it notice less, or null. */
function weakened(lines, guards) {
  const off = lines.find((l) => l.startsWith("+") && /\.(skip|only|todo|fails|skipIf|runIf)\b|\bx(it|describe|test)\(/.test(l));
  if (off) return off.slice(0, 120);
  if (!guards) return null;
  // Most API changes only move the version number that these tests name.
  const plain = (sign) => lines.filter((l) => l[0] === sign).map((l) => l.slice(1).replace(/(["'])2\.\d+\1/g, "VERSION")).join("\n");
  return plain("-") === plain("+") ? null : "it guards sign-in, permissions, approvals, admission or a deploy";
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
  const removed = new Set(git(repo, ["diff", "--name-only", "--no-renames", "--diff-filter=D", "-z", from, to]).split("\0"));
  const add = (name, detail) => { if (!reasons.has(name)) reasons.set(name, detail); };
  if (branch.startsWith(PUBLICATION_PREFIX)) add("autopilot", `the branch ${branch} was written by the Autopilot`);
  const files = git(repo, ["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);
  for (const c of classify(files, { apiBefore: apiVersion(repo, from), apiAfter: apiVersion(repo, to) }).classes) add(c.name, c.paths[0]);
  for (const file of files) {
    for (const [name, match] of CLICK_PATHS) if (match(file)) add(name, file);
    if (isTest(file) || /\.(test|spec)\.[a-z]+$/.test(file)) {
      const why = removed.has(file) ? "the file is removed" : weakened(changedLines(repo, from, to, file), GUARD_TEST.test(file));
      if (why) add("tests", `${file}: ${why}`);
    }
    if (isWebCode(file)) {
      const all = changedLines(repo, from, to, file, WHOLE_FILE);
      if (all.some((l) => WEB_APPROVAL.test(l))) add("approvals", `${file} takes part in approvals`);
      if (all.some((l) => WEB_SIGN_IN.test(l))) add("sign-in", `${file} takes part in sign-in`);
    }
    if (!PLAIN_SERVER.has(file)) continue;
    for (const line of changedLines(repo, from, to, file)) {
      for (const [name, match] of CLICK_LINES) if (match.test(line)) add(name, `${file}: ${line.slice(0, 120)}`);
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
