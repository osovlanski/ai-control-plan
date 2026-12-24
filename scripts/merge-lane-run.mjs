#!/usr/bin/env node
// merge-lane-run: merges at most one ordinary pull request (docs/autopilot/deploy-pipeline-design.md, 13). Run by
// .github/workflows/merge-lane.yml from a checkout of main. A pull request's own code is never run here: its
// commits are fetched and read as data by the scripts of main.
//
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=OWNER/REPO node scripts/merge-lane-run.mjs [--dry-run]
//
// One at a time: main itself has to be green before the next one goes in. So every merge is tested on its own,
// and a red main stops the lane until a person has fixed it.
// Exit 0 merged, or nothing to merge now (a red main too: its own runs already say so), 2 GitHub or git could not
// answer.
import { appendFileSync } from "node:fs";
import process from "node:process";
import console from "node:console";
import { requiredChecks } from "./deploy-gate.mjs";
import { laneOf } from "./merge-lane.mjs";
import { git, GitError } from "./pr-card.mjs";

const OWNER = "osovlanski";
const WORKFLOWS = ["ci.yml", "deploy-readiness.yml"]; // what aos-deploy needs on every commit of main
const START_GRACE_MINUTES = 5; // a push run needs a moment to appear

const repository = process.env.GITHUB_REPOSITORY ?? "";
const api = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
const dryRun = process.argv.includes("--dry-run");

function say(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
}

async function call(method, route, body) {
  const res = await globalThis.fetch(`${api}/repos/${repository}${route}`, {
    method,
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
    body: body && JSON.stringify(body),
    redirect: "error",
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, data: text ? JSON.parse(text) : null };
}
async function read(route) {
  const res = await call("GET", route);
  if (!res.ok) throw new Error(`GET ${route}: HTTP ${res.status}`);
  return res.data;
}

async function startChecks(workflows) {
  for (const workflow of workflows) {
    if (dryRun) { say(`Would start ${workflow} on main.`); continue; }
    const res = await call("POST", `/actions/workflows/${workflow}/dispatches`, { ref: "main" });
    if (!res.ok) throw new Error(`could not start ${workflow} on main: HTTP ${res.status}`);
    say(`Started ${workflow} on main.`);
  }
}

/** "green", "red" or "busy", by the newest run of each workflow on that exact commit. Starts one that never ran. */
async function stateOfMain(sha) {
  const missing = [];
  let state = "green";
  for (const workflow of WORKFLOWS) {
    const { workflow_runs: runs } = await read(`/actions/workflows/${workflow}/runs?head_sha=${sha}&branch=main&per_page=20`);
    const newest = runs.filter((r) => r.head_sha === sha && r.event !== "pull_request").sort((a, b) => b.id - a.id)[0];
    if (!newest) missing.push(workflow);
    else if (newest.status !== "completed") state = state === "red" ? state : "busy";
    else if (newest.conclusion !== "success") { state = "red"; say(`main is red: ${workflow} ended ${newest.conclusion} on ${sha.slice(0, 7)}. Nothing merges by itself until it is green.`); }
  }
  if (!missing.length || state === "red") return state;
  const age = (Date.now() - Date.parse((await read(`/commits/${sha}`)).commit.committer.date)) / 60_000;
  if (age >= START_GRACE_MINUTES) await startChecks(missing);
  return "busy";
}

/** All of them, oldest first: anyone can open a pull request here, so the first page may hold only strangers'. */
async function openPullRequests() {
  const all = [];
  for (let page = 1; ; page++) {
    const list = await read(`/pulls?state=open&base=main&sort=created&direction=asc&per_page=100&page=${page}`);
    all.push(...list);
    if (list.length < 100) return all;
  }
}

/** Why this pull request does not merge now, or null. */
async function whyNot(pr, main) {
  if (pr.head.repo?.full_name !== repository) return "it comes from a fork";
  if (pr.user?.login !== OWNER) return `${pr.user?.login ?? "nobody"} opened it, not ${OWNER}`;
  if (pr.draft) return "it is a draft";
  // CI ran on this commit merged into its base, with the ci.yml of that result. So the run must be one for this pull
  // request into main: the same commit may have a second pull request into a branch with another ci.yml.
  const { workflow_runs: ran } = await read(`/actions/workflows/ci.yml/runs?head_sha=${pr.head.sha}&event=pull_request&per_page=100`);
  const mine = ran.filter((r) => r.head_sha === pr.head.sha && r.head_branch === pr.head.ref && r.pull_requests?.length && r.pull_requests.every((p) => p.number === pr.number && p.base.ref === "main"));
  const suites = new Set(mine.map((r) => r.check_suite_id));
  const { check_runs: runs } = await read(`/commits/${pr.head.sha}/check-runs?check_name=check&per_page=100`);
  const { check } = requiredChecks(runs.filter((r) => r.app?.slug === "github-actions" && suites.has(r.check_suite?.id)), ["check"]);
  if (check !== "success") return `check is ${check} on ${pr.head.sha.slice(0, 7)}`;
  // Nor may this branch ever have had one into another base: what GitHub lists under a run after that one closed is not
  // documented.
  const [owner] = repository.split("/");
  for (let page = 1; ; page++) {
    const same = await read(`/pulls?state=all&head=${owner}:${encodeURIComponent(pr.head.ref)}&per_page=100&page=${page}`);
    const other = same.find((p) => p.head.ref === pr.head.ref && p.base.ref !== "main");
    if (other) return `its branch also had #${other.number} into ${other.base.ref}`;
    if (same.length < 100) break;
  }
  // GitHub shows a run with the base of now, not of then. After a change of base CI has to run again.
  const newest = mine.sort((a, b) => b.id - a.id)[0];
  for (let page = 1; ; page++) {
    const events = await read(`/issues/${pr.number}/events?per_page=100&page=${page}`);
    if (events.some((e) => e.event === "base_ref_changed" && e.created_at >= newest.created_at)) return "its base changed after CI ran; push a commit to run CI again";
    if (events.length < 100) break;
  }
  git(".", ["fetch", "-q", "--no-tags", "origin", `refs/pull/${pr.number}/head`]);
  if (git(".", ["rev-parse", "FETCH_HEAD"]) !== pr.head.sha) return "it changed just now";
  const click = laneOf(".", main, pr.head.sha, pr.head.ref);
  return click.length ? `it waits for a click: ${click.map((c) => c.name).join(", ")}` : null;
}

async function run() {
  if (!process.env.GITHUB_TOKEN || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repository)) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY are required");
  git(".", ["fetch", "-q", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
  const main = git(".", ["rev-parse", "refs/remotes/origin/main"]);
  const state = await stateOfMain(main);
  if (state === "red") return 0;
  if (state === "busy") { say(`main is still being checked (${main.slice(0, 7)}). The next run looks again.`); return 0; }

  for (const pr of await openPullRequests()) {
    const reason = await whyNot(pr, main).catch((err) => {
      if (!(err instanceof GitError)) throw err;
      return `git could not judge it (${err.message})`; // one odd branch must not hold the others
    });
    if (reason) { say(`#${pr.number} does not merge by itself: ${reason}.`); continue; }
    if (dryRun) { say(`Would merge #${pr.number} at ${pr.head.sha.slice(0, 7)}.`); return 0; }
    // `sha` binds the merge to the commit that was judged: GitHub refuses it if the branch moved.
    const merged = await call("PUT", `/pulls/${pr.number}/merge`, { sha: pr.head.sha, merge_method: "merge" });
    if (!merged.ok) { say(`#${pr.number} could not merge: HTTP ${merged.status} ${merged.data?.message ?? ""}`); continue; }
    say(`Merged #${pr.number} at ${pr.head.sha.slice(0, 7)}.`);
    await startChecks(WORKFLOWS); // a merge with the workflow's own token starts no push run
    return 0;
  }
  say("Nothing to merge.");
  return 0;
}

run().then((code) => { process.exitCode = code; }, (err) => {
  console.error(`merge-lane-run: ${err.message}`);
  process.exitCode = 2;
});
