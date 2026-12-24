// Deploy pipeline slice 2: scripts/deploy-gate.mjs decides whether the merge into `main` approves a deploy
// (docs/autopilot/deploy-pipeline-design.md section 11.3 and gates 2 to 4 of 11.4). Driven as a process
// against real throwaway git repositories and a local HTTP server that answers like the public GitHub API.
import { execFile, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const script = path.join(repoRoot, "scripts/deploy-gate.mjs");
const root = mkdtempSync(path.join(tmpdir(), "deploy-gate-"));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};
const NOW = "2026-12-23T12:00:00Z";
const OLD = "2026-12-23T11:00:00Z";

// ---- the fake GitHub API -------------------------------------------------------------------------
interface Pr { number: number; merge_commit_sha: string; merged: boolean; merged_by: { login: string } | null; merged_at: string | null; head: { ref: string }; base: { ref: string } }
interface Run { id: number; name: string; status: string; conclusion: string | null }
let pulls: Map<string, Pr[]>;
let prs: Map<number, Pr>;
let runs: Map<string, Run[]>;
let requests: string[];
let failWith: number | null;
let budget: number;
let rules: object[];
let server: Server;
let api = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (budget-- <= 0) return send(403, { message: "rate limit" });
    if (failWith) return send(failWith, { message: "nope" });
    if (req.headers.authorization) return send(400, { message: "the gate must stay anonymous" });
    const url = new URL(req.url ?? "/", "http://x");
    let m = /^\/repos\/o\/r\/commits\/([0-9a-f]{40})\/pulls$/.exec(url.pathname);
    if (m) return send(200, pulls.get(m[1]!) ?? []);
    m = /^\/repos\/o\/r\/pulls\/(\d+)$/.exec(url.pathname);
    if (m) { const pr = prs.get(Number(m[1])); return pr ? send(200, pr) : send(404, { message: "Not Found" }); }
    m = /^\/repos\/o\/r\/commits\/([0-9a-f]{40})\/check-runs$/.exec(url.pathname);
    if (m) { const list = runs.get(m[1]!) ?? []; return send(200, { total_count: list.length, check_runs: list }); }
    if (url.pathname === "/repos/o/r/rules/branches/main") return send(200, rules);
    send(404, { message: "Not Found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  pulls = new Map(); prs = new Map(); runs = new Map(); requests = []; failWith = null; budget = Infinity; rules = [];
});

// ---- throwaway repositories ----------------------------------------------------------------------
let n = 0;
let prNumber = 100;
function repo() {
  const dir = path.join(root, `r${n++}`);
  mkdirSync(dir);
  const g = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "a.txt"), "0\n");
  g("add", "-A"); g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD");
  /** A pull request merged into main with a merge commit, recorded in the fake API. */
  const merge = (o: { head?: string; by?: string | null; at?: string | null; merged?: boolean; listed?: boolean } = {}) => {
    const head = o.head ?? `claude/x-${n}-${prNumber}`;
    g("checkout", "-q", "-b", head);
    writeFileSync(path.join(dir, "a.txt"), `${prNumber}\n`);
    g("commit", "-q", "-am", `work ${prNumber}`);
    g("checkout", "-q", "main");
    g("merge", "-q", "--no-ff", "-m", `Merge pull request #${prNumber}`, head);
    const sha = g("rev-parse", "HEAD");
    const pr: Pr = {
      number: prNumber++, merge_commit_sha: sha, merged: o.merged ?? true,
      merged_by: o.by === null ? null : { login: o.by ?? "osovlanski" }, merged_at: o.at === undefined ? OLD : o.at,
      head: { ref: head }, base: { ref: "main" },
    };
    if (o.listed !== false) pulls.set(sha, [pr]);
    prs.set(pr.number, pr);
    return sha;
  };
  /** A commit pushed straight to main. */
  const direct = () => {
    writeFileSync(path.join(dir, "a.txt"), `direct ${n}\n`);
    g("commit", "-q", "-am", "direct");
    return g("rev-parse", "HEAD");
  };
  return { dir, g, base, merge, direct };
}
const green = (sha: string, extra: Run[] = []) =>
  runs.set(sha, [{ id: 1, name: "check", status: "completed", conclusion: "success" }, { id: 2, name: "readiness", status: "completed", conclusion: "success" }, ...extra]);

interface Gate { verdict: "approved" | "refused" | "wait"; reasons: { code: string; detail: string }[]; merges: { sha: string; pr: number | null; mergedBy: string | null; head: string | null }[]; ci: Record<string, string> }
function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { env: { ...process.env, DEPLOY_GATE_API: api, ...env }, encoding: "utf8" }, (error, out, err) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, out, err });
    });
  });
}
async function gate(dir: string, deployed: string, target: string, more: string[] = []) {
  const r = await run(["--repo", dir, "--github", "o/r", "--main", "main", "--deployed", deployed, "--target", target, "--now", NOW, "--format", "json", ...more]);
  expect(r.err).toBe("");
  return { code: r.code, result: JSON.parse(r.out) as Gate };
}
const codes = (g: Gate) => g.reasons.map((x) => x.code);

describe("deploy-gate: the merge as the approval (11.3)", () => {
  it("one merge by the owner, old enough, CI green on the exact SHA: approved, exit 0", async () => {
    const r = repo();
    const t = r.merge();
    green(t);
    const { code, result } = await gate(r.dir, r.base, t);
    expect(code).toBe(0);
    expect(result.verdict).toBe("approved");
    expect(result.reasons).toEqual([]);
    expect(result.merges).toEqual([expect.objectContaining({ sha: t, mergedBy: "osovlanski" })]);
    expect(result.ci).toEqual({ check: "success", readiness: "success" });
  });

  it("every merge in the range is checked, not only the newest", async () => {
    const r = repo();
    r.merge({ by: "someone-else" });
    const t = r.merge();
    green(t);
    const { code, result } = await gate(r.dir, r.base, t);
    expect(code).toBe(3);
    expect(codes(result)).toEqual(["merged-by"]);
    expect(result.merges).toHaveLength(2);
  });

  it("an Autopilot publication branch (os/*) never deploys by itself", async () => {
    const r = repo();
    const t = r.merge({ head: "os/item-7" });
    green(t);
    const { code, result } = await gate(r.dir, r.base, t);
    expect(code).toBe(3);
    expect(codes(result)).toEqual(["publication-branch"]);
  });

  it("a commit pushed straight to main is refused (not a merge)", async () => {
    const r = repo();
    r.merge();
    const t = r.direct();
    green(t);
    const { result } = await gate(r.dir, r.base, t);
    expect(codes(result)).toContain("not-a-merge");
  });

  it("a merge commit GitHub links to no pull request is refused", async () => {
    const r = repo();
    const t = r.merge({ listed: false });
    green(t);
    expect(codes((await gate(r.dir, r.base, t)).result)).toEqual(["no-pr"]);
  });

  it("a pull request GitHub does not report as merged, or merged by nobody, is refused", async () => {
    const r = repo();
    const a = r.merge({ merged: false });
    const t = r.merge({ by: null });
    green(t);
    const { result } = await gate(r.dir, r.base, t);
    expect(codes(result)).toEqual(["pr-not-merged", "merged-by"]);
    expect(result.merges[0]!.sha).toBe(a);
  });

  it("--owner names who may approve", async () => {
    const r = repo();
    const t = r.merge({ by: "someone-else" });
    green(t);
    expect((await gate(r.dir, r.base, t, ["--owner", "someone-else"])).code).toBe(0);
  });
});

describe("deploy-gate: range and timing (11.4 gates 2 and 3)", () => {
  it("a target that is not on main is refused", async () => {
    const r = repo();
    r.g("checkout", "-q", "-b", "side");
    const side = r.direct();
    r.g("checkout", "-q", "main");
    green(side);
    expect(codes((await gate(r.dir, r.base, side)).result)).toContain("not-on-main");
  });

  it("a target that is not newer than the deployed commit is refused, so a rollback is never automatic", async () => {
    const r = repo();
    const a = r.merge();
    green(r.base);
    const same = await gate(r.dir, a, a);
    expect(codes(same.result)).toEqual(["not-newer"]);
    expect(codes((await gate(r.dir, a, r.base)).result)).toEqual(["not-newer"]);
  });

  it("a merge younger than the cooling-off waits (exit 4), and --min-age-minutes sets it", async () => {
    const r = repo();
    const t = r.merge({ at: "2026-12-23T11:50:00Z" });
    green(t);
    const young = await gate(r.dir, r.base, t);
    expect(young.code).toBe(4);
    expect(young.result.verdict).toBe("wait");
    expect(codes(young.result)).toEqual(["cooling-off"]);
    expect((await gate(r.dir, r.base, t, ["--min-age-minutes", "5"])).code).toBe(0);
  });

  it("a refusal wins over a wait", async () => {
    const r = repo();
    const t = r.merge({ head: "os/item-1", at: "2026-12-23T11:59:00Z" });
    runs.set(t, [{ id: 1, name: "check", status: "in_progress", conclusion: null }]);
    const { code, result } = await gate(r.dir, r.base, t);
    expect(code).toBe(3);
    expect(codes(result)).toEqual(["publication-branch", "cooling-off", "ci-pending"]);
  });
});

describe("deploy-gate: CI on the exact SHA (11.4 gate 4)", () => {
  it("a pending or missing required check waits", async () => {
    const r = repo();
    const t = r.merge({ at: "2026-12-23T11:30:00Z" });
    runs.set(t, [{ id: 1, name: "check", status: "completed", conclusion: "success" }, { id: 2, name: "readiness", status: "queued", conclusion: null }]);
    const pending = await gate(r.dir, r.base, t);
    expect(pending.code).toBe(4);
    expect(codes(pending.result)).toEqual(["ci-pending"]);
    runs.set(t, [{ id: 1, name: "check", status: "completed", conclusion: "success" }]);
    const missing = await gate(r.dir, r.base, t);
    expect(missing.code).toBe(4);
    expect(missing.result.ci).toEqual({ check: "success", readiness: "missing" });
  });

  it("a required check that never started is refused an hour after the merge, so that a human hears of it", async () => {
    const r = repo();
    const t = r.merge({ at: "2026-12-23T11:01:00Z" });
    runs.set(t, [{ id: 2, name: "readiness", status: "completed", conclusion: "success" }]);
    expect(codes((await gate(r.dir, r.base, t)).result)).toEqual(["ci-pending"]);
    const late = await gate(r.dir, r.base, t, ["--now", "2026-12-23T12:01:00Z"]);
    expect(late.code).toBe(3);
    expect(codes(late.result)).toEqual(["ci-missing"]);
    runs.set(t, [{ id: 1, name: "check", status: "in_progress", conclusion: null }, { id: 2, name: "readiness", status: "completed", conclusion: "success" }]);
    expect((await gate(r.dir, r.base, t, ["--now", "2026-12-23T14:00:00Z"])).code).toBe(4);
  });

  it("CI runs on every push to main: a paths filter would leave a web or docs merge without its check", () => {
    const ci = readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
    const on = ci.slice(ci.indexOf("\non:"), ci.indexOf("\njobs:"));
    expect(on).toMatch(/push:\n\s+branches: \[main\b/);
    expect(on).not.toMatch(/^\s+paths(-ignore)?:/m);
  });

  it("`check` is green only when every CI job passed, and the test parts add up to the whole suite", () => {
    type Job = { needs?: string[]; if?: string; "continue-on-error"?: unknown; strategy?: { "fail-fast"?: boolean; matrix: { part: number[] } }; steps: { run?: string; if?: string; "continue-on-error"?: unknown }[] };
    const { jobs } = parse(readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, Job> };
    const { check, ...parts } = jobs;
    expect(check!.if).toBe("always()");
    expect([...check!.needs!].sort()).toEqual(Object.keys(parts).sort());
    expect(check!.steps.map((s) => s.run!.trim().split("\n").map((l) => l.trim()))).toEqual([check!.needs!.map((n) => `test "\${{ needs.${n}.result }}" = success`)]);
    for (const job of Object.values(parts)) for (const x of [job, ...job.steps]) expect([x.if, x["continue-on-error"]]).toEqual([undefined, undefined]);

    const api = parts["api-tests"]!;
    expect(api.strategy!.matrix).toEqual({ part: api.strategy!.matrix.part.map((_, i) => i + 1) });
    expect(api.steps.at(-1)!.run).toBe("pnpm --filter @agent-plane/api test --shard=${{ matrix.part }}/${{ strategy.job-total }}");
    const { scripts } = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(parts["other-tests"]!.steps.at(-1)!.run!.replace(" --filter '!@agent-plane/api'", "")).toBe(scripts["test:deterministic"]);
  });

  it("a failed required check refuses; an unrelated red check does not matter", async () => {
    const r = repo();
    const t = r.merge();
    green(t, [{ id: 3, name: "lint-docs", status: "completed", conclusion: "failure" }]);
    expect((await gate(r.dir, r.base, t)).code).toBe(0);
    runs.set(t, [{ id: 1, name: "check", status: "completed", conclusion: "failure" }, { id: 2, name: "readiness", status: "completed", conclusion: "success" }]);
    const red = await gate(r.dir, r.base, t);
    expect(red.code).toBe(3);
    expect(codes(red.result)).toEqual(["ci-failed"]);
  });

  it("the newest run of a check counts: a re-run that passed replaces the failure", async () => {
    const r = repo();
    const t = r.merge();
    green(t, [{ id: 0, name: "check", status: "completed", conclusion: "failure" }]);
    expect((await gate(r.dir, r.base, t)).code).toBe(0);
    green(t, [{ id: 9, name: "check", status: "completed", conclusion: "failure" }]);
    expect((await gate(r.dir, r.base, t)).code).toBe(3);
  });

  it("CI is read for the target only, and every request is an anonymous GET", async () => {
    const r = repo();
    const a = r.merge();
    const t = r.merge();
    green(t);
    expect((await gate(r.dir, r.base, t)).code).toBe(0);
    expect(requests.filter((q) => q.includes("check-runs"))).toEqual([`GET /repos/o/r/commits/${t}/check-runs?per_page=100`]);
    expect(requests.every((q) => q.startsWith("GET "))).toBe(true);
    expect(requests.some((q) => q.includes(a))).toBe(true);
  });
});

describe("deploy-gate: long ranges and the ruleset", () => {
  it("--cache: a range that costs more than an hour of anonymous reads is decided over several runs", async () => {
    const r = repo();
    let t = "";
    for (let i = 0; i < 5; i++) t = r.merge();
    green(t);
    const args = ["--repo", r.dir, "--github", "o/r", "--main", "main", "--deployed", r.base, "--target", t, "--now", NOW, "--cache", path.join(r.dir, "merged.jsonl")];
    budget = 7;
    expect((await run(args)).code).toBe(2);
    budget = 7;
    expect((await run(args)).code).toBe(0);
    requests = [];
    expect((await run(args)).code).toBe(0);
    expect(requests).toEqual([expect.stringContaining("check-runs")]);
  });

  it("--cache: a remembered merge is judged again, and what is not merged is not remembered", async () => {
    const r = repo();
    const a = r.merge({ by: "someone-else" });
    const t = r.merge({ merged: false });
    green(t);
    const cache = ["--cache", path.join(r.dir, "merged.jsonl")];
    for (let i = 0; i < 2; i++) expect(codes((await gate(r.dir, r.base, t, cache)).result)).toEqual(["merged-by", "pr-not-merged"]);
    const kept = readFileSync(cache[1]!, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as Pr).merge_commit_sha);
    expect(kept).toEqual([a]);
  });

  it("--require-rules: main must take pull requests only, no force push, and require `check`", async () => {
    const r = repo();
    const t = r.merge();
    green(t);
    const need = (...contexts: string[]) => ({ type: "required_status_checks", parameters: { required_status_checks: contexts.map((context) => ({ context })) } });
    expect(codes((await gate(r.dir, r.base, t, ["--require-rules"])).result)).toEqual(["unprotected"]);
    rules = [{ type: "pull_request" }, { type: "non_fast_forward" }, need("readiness")];
    expect((await gate(r.dir, r.base, t, ["--require-rules"])).result.reasons[0]!.detail).toMatch(/lacks: required_status_checks \(check\)$/);
    rules = [{ type: "pull_request" }, { type: "non_fast_forward" }, need("check")];
    expect((await gate(r.dir, r.base, t, ["--require-rules"])).code).toBe(0);
  });
});

describe("deploy-gate: output and errors", () => {
  it("text is the default format and names each reason", async () => {
    const r = repo();
    const t = r.merge({ head: "os/item-2" });
    green(t);
    const out = await run(["--repo", r.dir, "--github", "o/r", "--main", "main", "--deployed", r.base, "--target", t, "--now", NOW]);
    expect(out.code).toBe(3);
    expect(out.out).toContain("verdict: refused");
    expect(out.out).toContain("publication-branch");
  });

  it("an API error, a bad argument or an unknown commit exits 2 and never approves", async () => {
    const r = repo();
    const t = r.merge();
    green(t);
    failWith = 403;
    const limited = await run(["--repo", r.dir, "--github", "o/r", "--main", "main", "--deployed", r.base, "--target", t, "--now", NOW]);
    expect(limited.code).toBe(2);
    expect(limited.err).toContain("403");
    failWith = null;
    expect((await run(["--repo", r.dir, "--github", "o/r", "--main", "main", "--deployed", r.base, "--target", "f".repeat(40), "--now", NOW])).code).toBe(2);
    expect((await run(["--repo", r.dir, "--github", "nope", "--deployed", r.base, "--target", t])).code).toBe(2);
    expect((await run(["--repo", r.dir, "--github", "o/r", "--main", "main", "--deployed", r.base])).code).toBe(2);
    expect((await run(["--frobnicate"])).code).toBe(2);
  });
});
