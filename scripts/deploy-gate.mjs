#!/usr/bin/env node
// deploy-gate: decides whether merging into `main` approves an automatic deploy of a commit
// (docs/autopilot/deploy-pipeline-design.md section 11.3, and gates 2 to 4 of 11.4). It reads git and
// the public GitHub REST API without a credential. It never deploys anything. The box runs a copy
// installed beside `aos-deploy`, so it uses only Node built-ins, git and
// its sibling scripts: no package from this repository.
//
//   node scripts/deploy-gate.mjs --github OWNER/REPO --deployed SHA --target SHA
//        [--repo DIR] [--main REF] [--owner LOGIN] [--min-age-minutes N] [--now ISO] [--format text|json]
//        [--cache FILE] [--require-rules]
//
//   --repo             a checkout with a freshly fetched main (default: the current directory)
//   --main             the ref of main in that checkout (default origin/main)
//   --deployed         the commit running on the box
//   --target           the commit to deploy (normally the head of main)
//   --owner            the only person whose merges approve (default osovlanski)
//   --min-age-minutes  cooling-off after the newest merge (default 15)
//   --cache            remember merged pull requests here. GitHub allows 60 anonymous reads an hour, so a long
//                      range is read over several runs. A merged pull request's merger and branch do not change
//   --require-rules    also refuse while main has no ruleset with RULES below (11.3.1 item 2)
//   --now              the time to judge at (default: the clock); for tests
//   DEPLOY_GATE_API    the API base URL (default https://api.github.com); for tests
//
// Approved means all of:
//   - the target is on main and strictly newer than the deployed commit (a rollback is never automatic);
//   - every first-parent commit after the deployed one up to the target is the merge commit of a pull
//     request into main that GitHub reports as merged by the owner, or by the merge-lane workflow when
//     merge-lane.mjs agrees that it needed no click, from a branch that is not `os/*` (the Autopilot's
//     publication branches);
//   - the newest merge is at least the cooling-off old;
//   - the newest run of each required check (`check`, `readiness`) on the exact target SHA succeeded.
//     One that has not even started an hour after the merge is refused, so that a human hears of it.
//
// Exit 0 approved. 3 refused (a human decides). 4 wait (try again later: cooling-off, CI still running).
// 2 usage error, or git or the API could not answer: never read as approved.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import console from "node:console";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { laneOfMerge, PUBLICATION_PREFIX } from "./merge-lane.mjs";
import { GitError } from "./pr-card.mjs";

export const REQUIRED_CHECKS = ["check", "readiness"];
/** Who the merge-lane workflow merges as. No person and no token of itay's has this name. */
export const LANE_LOGIN = "github-actions[bot]";
/** What the ruleset on main must hold: pull requests only, no force push, and `check` before a merge. */
export const RULES = ["pull_request", "non_fast_forward", "required_status_checks"];
const MISSING_AFTER_MINUTES = 60;

// Codes in the order a reader meets them. `wait` codes clear by themselves; the rest need a human.
export const WAIT_CODES = new Set(["cooling-off", "ci-pending"]);

class UsageError extends Error {}
class AnswerError extends Error {}

function git(repo, args) {
  try {
    return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (err) {
    throw new AnswerError(`git ${args.join(" ")}: ${(err.stderr || err.message || "").toString().trim().split("\n")[0]}`);
  }
}
function isAncestor(repo, a, b) {
  try {
    execFileSync("git", ["-C", repo, "merge-base", "--is-ancestor", a, b], { stdio: "ignore" });
    return true;
  } catch (err) {
    if (err.status === 1) return false;
    throw new AnswerError(`git merge-base --is-ancestor ${a} ${b} failed`);
  }
}

async function getJson(base, route) {
  let res;
  try {
    // Anonymous on purpose: the repository is public, and the box holds no GitHub credential for this.
    res = await globalThis.fetch(base + route, { headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, redirect: "error" });
  } catch (err) {
    throw new AnswerError(`GET ${route}: ${err.message}`);
  }
  if (!res.ok) throw new AnswerError(`GET ${route}: HTTP ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new AnswerError(`GET ${route}: the answer is not JSON`);
  }
}

/** The newest run of each required check: "success", "failure" (any other conclusion), "pending" or "missing". */
export function requiredChecks(checkRuns, required = REQUIRED_CHECKS) {
  const out = {};
  for (const name of required) {
    const newest = checkRuns.filter((r) => r.name === name).sort((a, b) => b.id - a.id)[0];
    if (!newest) out[name] = "missing";
    else if (newest.status !== "completed") out[name] = "pending";
    else out[name] = newest.conclusion === "success" ? "success" : "failure";
  }
  return out;
}

/** The pull requests an earlier run already read as merged, by merge commit. A line that does not read is read again. */
function readCache(file) {
  const known = new Map();
  let lines = [];
  try {
    lines = readFileSync(file, "utf8").split("\n");
  } catch {
    // no cache yet
  }
  for (const line of lines) {
    try {
      const pr = JSON.parse(line);
      known.set(pr.merge_commit_sha, pr);
    } catch {
      // a torn or empty line
    }
  }
  return known;
}

/** The pull request that `sha` merged into main, or null. Kept in `cache` once GitHub says that it is merged. */
async function pullRequestOf(sha, { github, api, cache, known }) {
  if (known.has(sha)) return known.get(sha);
  const linked = await getJson(api, `/repos/${github}/commits/${sha}/pulls`);
  const candidate = Array.isArray(linked) ? linked.find((p) => p.merge_commit_sha === sha && p.base?.ref === "main") : null;
  if (!candidate) return null;
  const { number, merged, merge_commit_sha, merged_at, merged_by, head, base } = await getJson(api, `/repos/${github}/pulls/${candidate.number}`);
  const pr = { number, merged, merge_commit_sha, merged_at, merged_by: { login: merged_by?.login ?? null }, head: { ref: head?.ref ?? null }, base: { ref: base?.ref ?? null } };
  if (cache && merged === true && merge_commit_sha === sha && pr.merged_by.login) {
    try {
      appendFileSync(cache, JSON.stringify(pr) + "\n");
    } catch {
      // only slower next time
    }
  }
  return pr;
}

export async function evaluate({ repo, github, main, deployed, target, owner, minAgeMinutes, now, api, cache, requireRules }) {
  const reasons = [];
  const reason = (code, detail) => reasons.push({ code, detail });
  const targetSha = git(repo, ["rev-parse", "--verify", `${target}^{commit}`]);
  const deployedSha = git(repo, ["rev-parse", "--verify", `${deployed}^{commit}`]);
  const mainSha = git(repo, ["rev-parse", "--verify", `${main}^{commit}`]);
  const result = { verdict: "refused", reasons, deployed: deployedSha, target: targetSha, main: mainSha, merges: [], ci: {} };

  // Gate 2. These stop at once: nothing past them is meaningful, and they cost no API call.
  if (!isAncestor(repo, targetSha, mainSha)) {
    reason("not-on-main", `${targetSha.slice(0, 7)} is not on ${main}`);
    return result;
  }
  if (targetSha === deployedSha || !isAncestor(repo, deployedSha, targetSha)) {
    reason("not-newer", `${targetSha.slice(0, 7)} is not newer than the deployed ${deployedSha.slice(0, 7)}; a rollback is never automatic`);
    return result;
  }

  if (requireRules) {
    const listed = await getJson(api, `/repos/${github}/rules/branches/main?per_page=100`);
    const rules = Array.isArray(listed) ? listed : [];
    const lacks = RULES.filter((type) => !rules.some((r) => r.type === type
      && (type !== "required_status_checks" || r.parameters?.required_status_checks?.some((c) => c.context === "check"))));
    if (lacks.length) reason("unprotected", `the ruleset of main lacks: ${lacks.map((t) => (t === "required_status_checks" ? `${t} (check)` : t)).join(", ")}`);
  }

  // Gate 3: every first-parent step from the deployed commit to the target.
  const known = cache ? readCache(cache) : new Map();
  const steps = git(repo, ["rev-list", "--first-parent", "--reverse", `${deployedSha}..${targetSha}`]).split("\n").filter(Boolean);
  let newestMergedAt = null;
  let age = null; // minutes since the newest merge
  for (const sha of steps) {
    const entry = { sha, pr: null, mergedBy: null, head: null };
    result.merges.push(entry);
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", sha]).split(" ").length - 1;
    if (parents < 2) {
      reason("not-a-merge", `${sha.slice(0, 7)} was pushed to main without a pull request`);
      continue;
    }
    const pr = await pullRequestOf(sha, { github, api, cache, known });
    if (!pr) {
      reason("no-pr", `GitHub links ${sha.slice(0, 7)} to no pull request merged into main`);
      continue;
    }
    entry.pr = pr.number;
    entry.mergedBy = pr.merged_by?.login ?? null;
    entry.head = pr.head?.ref ?? null;
    if (pr.merged !== true || pr.merge_commit_sha !== sha || pr.base?.ref !== "main") {
      reason("pr-not-merged", `#${pr.number} is not reported as merged into main at ${sha.slice(0, 7)}`);
      continue;
    }
    if (entry.mergedBy === LANE_LOGIN) {
      // Merged without a click. The workflow judged it on GitHub; here the box judges it again from git alone.
      const click = laneOfMerge(repo, sha, entry.head ?? "");
      if (click.length) reason("lane", `#${pr.number} was merged without a click, but needed one: ${click.map((c) => `${c.name} (${c.detail})`).join("; ")}`);
    } else if (entry.mergedBy !== owner) reason("merged-by", `#${pr.number} was merged by ${entry.mergedBy ?? "nobody"}, not ${owner}`);
    if (typeof entry.head === "string" && entry.head.startsWith(PUBLICATION_PREFIX)) {
      reason("publication-branch", `#${pr.number} comes from ${entry.head}: Autopilot work is deployed by hand`);
    }
    if (sha === targetSha) newestMergedAt = pr.merged_at ?? null;
  }
  if (newestMergedAt) {
    age = (now - Date.parse(newestMergedAt)) / 60_000;
    if (!(age >= minAgeMinutes)) reason("cooling-off", `the newest merge is ${Math.max(0, Math.floor(age))} min old; waiting for ${minAgeMinutes}`);
  }

  // Gate 4: CI on the exact target SHA.
  const listed = await getJson(api, `/repos/${github}/commits/${targetSha}/check-runs?per_page=100`);
  result.ci = requiredChecks(Array.isArray(listed?.check_runs) ? listed.check_runs : []);
  const failed = Object.entries(result.ci).filter(([, v]) => v === "failure").map(([k]) => k);
  const never = Object.entries(result.ci).filter(([, v]) => v === "missing" && age >= MISSING_AFTER_MINUTES).map(([k]) => k);
  const open = Object.entries(result.ci).filter(([k, v]) => (v === "pending" || v === "missing") && !never.includes(k)).map(([k]) => k);
  if (failed.length) reason("ci-failed", `required checks failed on ${targetSha.slice(0, 7)}: ${failed.join(", ")}`);
  if (never.length) reason("ci-missing", `no run of ${never.join(", ")} on ${targetSha.slice(0, 7)}, ${Math.floor(age)} min after the merge`);
  if (open.length) reason("ci-pending", `required checks not finished on ${targetSha.slice(0, 7)}: ${open.join(", ")}`);

  result.verdict = reasons.length === 0 ? "approved" : reasons.every((r) => WAIT_CODES.has(r.code)) ? "wait" : "refused";
  return result;
}

function parseArgs(argv) {
  const o = { repo: ".", main: "origin/main", owner: "osovlanski", minAgeMinutes: 15, format: "text" };
  const flags = { "--repo": "repo", "--github": "github", "--main": "main", "--deployed": "deployed", "--target": "target", "--owner": "owner", "--min-age-minutes": "minAgeMinutes", "--now": "now", "--format": "format", "--cache": "cache" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--require-rules") {
      o.requireRules = true;
      continue;
    }
    const key = flags[argv[i]];
    if (!key) throw new UsageError(`unknown argument ${argv[i]}`);
    const value = argv[++i];
    if (value === undefined) throw new UsageError(`${argv[i - 1]} needs a value`);
    o[key] = value;
  }
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(o.github ?? "")) throw new UsageError("--github OWNER/REPO is required");
  if (!o.deployed || !o.target) throw new UsageError("--deployed and --target are required");
  if (!["text", "json"].includes(o.format)) throw new UsageError("--format is text or json");
  o.minAgeMinutes = Number(o.minAgeMinutes);
  if (!Number.isFinite(o.minAgeMinutes) || o.minAgeMinutes < 0) throw new UsageError("--min-age-minutes must be a number of minutes");
  o.now = o.now === undefined ? Date.now() : Date.parse(o.now);
  if (!Number.isFinite(o.now)) throw new UsageError("--now must be an ISO time");
  o.api = (process.env.DEPLOY_GATE_API || "https://api.github.com").replace(/\/+$/, "");
  return o;
}

function text(r) {
  const lines = [`range: ${r.deployed.slice(0, 7)} .. ${r.target.slice(0, 7)} (${r.merges.length} step${r.merges.length === 1 ? "" : "s"})`];
  for (const m of r.merges) lines.push(`  ${m.sha.slice(0, 7)} ${m.pr ? `#${m.pr} by ${m.mergedBy ?? "nobody"} from ${m.head}` : "(no pull request)"}`);
  if (Object.keys(r.ci).length) lines.push(`ci: ${Object.entries(r.ci).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  for (const x of r.reasons) lines.push(`${WAIT_CODES.has(x.code) ? "WAIT" : "REFUSE"}  ${x.code}: ${x.detail}`);
  lines.push(`verdict: ${r.verdict}`);
  return lines.join("\n") + "\n";
}

export async function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (err) {
    console.error(`deploy-gate: ${err.message}`);
    return 2;
  }
  try {
    const r = await evaluate(o);
    process.stdout.write(o.format === "json" ? JSON.stringify(r, null, 2) + "\n" : text(r));
    return r.verdict === "approved" ? 0 : r.verdict === "wait" ? 4 : 3;
  } catch (err) {
    if (err instanceof AnswerError || err instanceof GitError) {
      console.error(`deploy-gate: could not decide, so nothing is approved: ${err.message}`);
      return 2;
    }
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => { console.error(err); process.exitCode = 2; });
}
