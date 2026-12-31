/**
 * The pull requests that wait for itay's click on GitHub (API 2.78). Read only: it lists, it never merges.
 *
 * Every few minutes, for the whole plane and not for each open page, it lists the open pull requests into `main` that
 * are no draft and whose checks passed. For this repository the merge rule itself says which of them wait and why
 * (`scripts/merge-lane.mjs`, run by `scripts/waiting-pr.mjs`): the plane fetches their commits into a clone of its own
 * and never holds a second version of the rule. Cockpit has no such rule, so there every ready pull request waits.
 *
 * The rule is the one of the release that runs here. A pull request's code is never run: its commits are data.
 * Everything GitHub answers is text. A repository that could not be read keeps its last good answer and its time.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GitHubError, readGitHubTokenFile } from "./publications.js";

export const WAITING_READ_MS = 5 * 60_000;
export const WAITING_REPOS: readonly WatchedRepo[] = [
  { github: "osovlanski/ai-control-plan", rule: true },
  { github: "osovlanski/cockpit", rule: false },
];
const SCRIPT = fileURLToPath(new URL("../../../../scripts/waiting-pr.mjs", import.meta.url));
const MAX_PAGES = 5, PAGE = 100, TIMEOUT_MS = 20_000, GIT_TIMEOUT_MS = 300_000;
const SHA = /^[0-9a-f]{40}$/;

export interface WatchedRepo { github: string; rule: boolean }
export interface WaitingReason { name: string; detail: string }
export interface WaitingPullRequest {
  repo: string;
  number: number;
  title: string;
  url: string;
  head: string;
  createdAt: string;
  /** Why the merge rule leaves it to itay. Empty for a repository without the rule. */
  reasons: WaitingReason[];
  /** The three Hebrew sentences of its card, or null when it has none that fits. */
  card: { changed: string; feel: string; risk: string } | null;
  /** The first lines of the description, for one without a card. */
  summary: string;
  hasPicture: boolean;
  /** Put off until then (API 2.79). Absent when it is not. */
  laterUntil?: string;
}
export interface WaitingPullRequests {
  /** False: no token file is configured, so nothing is known and nothing should be said. */
  configured: boolean;
  /** For each repository, when it was last read in full; null before the first good read. */
  repos: Array<{ repo: string; readAt: string | null; failing: boolean }>;
  waiting: WaitingPullRequest[];
}

interface Judged { reasons: WaitingReason[]; card: WaitingPullRequest["card"]; picture: Buffer | null }
interface Listed { number: number; title: string; body: string; head: string; branch: string; createdAt: string }
interface Kept { readAt: string | null; failing: boolean; waiting: WaitingPullRequest[]; pictures: Map<number, { head: string; png: Buffer }> }

export type ReadFetch = (url: string, init: { method: "GET"; redirect: "error"; headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;
export interface WaitingDeps {
  tokenFile: string;
  /** Where the plane keeps its own clones. */
  dir: string;
  now: () => Date;
  log?: (message: string) => void;
  fetch?: ReadFetch;
  /** Tests: another remote than github.com, and other repositories. */
  remote?: (repo: string) => string;
  repos?: readonly WatchedRepo[];
}

/** One GET, answered in full or a `GitHubError`. A redirect is refused, so the token goes nowhere else. */
export async function readGitHub(path: string, token: string, fetchImpl: ReadFetch = fetch): Promise<unknown> {
  let res: Awaited<ReturnType<ReadFetch>>;
  try {
    res = await fetchImpl(`https://api.github.com${path}`, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", authorization: `Bearer ${token}` },
    });
  } catch { throw new GitHubError("transient", undefined, "GitHub did not answer"); }
  if (res.status !== 200) throw new GitHubError(res.status === 401 || res.status === 403 || res.status === 404 ? "auth" : "transient", res.status, `GitHub answered HTTP ${res.status}`);
  return res.json();
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A pull request of the repository's own branch that is ready for review, or null. A fork's never merges here. */
function listed(raw: unknown, repo: string): Listed | null {
  if (!isRecord(raw) || !isRecord(raw.head)) throw new GitHubError("unknown", 200, "GET pulls: unreadable pull request");
  const { number, title, body, draft, created_at: createdAt } = raw;
  const { sha, ref, repo: from } = raw.head;
  if (!Number.isSafeInteger(number) || typeof title !== "string" || typeof sha !== "string" || !SHA.test(sha) || typeof ref !== "string" || typeof createdAt !== "string") {
    throw new GitHubError("unknown", 200, "GET pulls: unreadable pull request");
  }
  if (draft !== false || !isRecord(from) || from.full_name !== repo) return null;
  return { number: number as number, title: title.slice(0, 300), body: typeof body === "string" ? body : "", head: sha, branch: ref, createdAt };
}

/** The newest run of each check workflow on this commit. */
export function newestRuns(answer: unknown, head: string): Array<Record<string, unknown>> {
  if (!isRecord(answer) || !Array.isArray(answer.workflow_runs)) throw new GitHubError("unknown", 200, "GET actions/runs: unreadable answer");
  const newest = new Map<unknown, Record<string, unknown>>();
  for (const run of answer.workflow_runs) {
    if (!isRecord(run) || run.head_sha !== head) continue;
    const before = newest.get(run.workflow_id);
    if (!before || Number(run.id) > Number(before.id)) newest.set(run.workflow_id, run);
  }
  return [...newest.values()];
}
export const runPassed = (r: Record<string, unknown>): boolean => r.status === "completed" && ["success", "skipped", "neutral"].includes(String(r.conclusion));
/** Whether every check workflow passed on this commit. None at all is not passed. */
export function checksPassed(answer: unknown, head: string): boolean {
  const runs = newestRuns(answer, head);
  return runs.some((r) => r.conclusion === "success") && runs.every(runPassed);
}

/** The first lines a person wrote: no comments, pictures or headings of the description's own form. */
export function firstLines(body: string): string {
  const lines = body.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && !/^(?:!\[|\[!\[|<|#|[-=*_]{3,}$|_.*_$|```|\|)/.test(l)).map((l) => l.replace(/\*\*|`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
  const text = lines.slice(0, 3).join(" ");
  return text.length > 300 ? `${text.slice(0, 299).trimEnd()}…` : text;
}

/** No git configuration of the user or the machine, so nothing there sends the token elsewhere or changes the rule's answer. */
const BARE_ENV = { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

function run(cmd: string, args: string[], env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: GIT_TIMEOUT_MS, maxBuffer: 4 << 20, env: { ...BARE_ENV, ...env } },
      // Only the command's name: what git says can carry an address.
      (err, stdout) => err ? reject(new Error(`${args.includes("fetch") ? "git fetch" : args[0] === SCRIPT ? "the merge rule" : "git"} failed`)) : resolve(stdout));
  });
}

export class WaitingPullRequestsReader {
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private readonly kept = new Map<string, Kept>();
  /** What the rule said, by the commits it was asked about: neither changes without a new one. */
  private readonly judged = new Map<string, Judged>();
  private readonly repos: readonly WatchedRepo[];

  constructor(private readonly d: WaitingDeps) {
    this.repos = d.repos ?? WAITING_REPOS;
    for (const { github } of this.repos) this.kept.set(github, { readAt: null, failing: false, waiting: [], pictures: new Map() });
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, WAITING_READ_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  view(): WaitingPullRequests {
    return {
      configured: true,
      repos: [...this.kept].map(([repo, k]) => ({ repo, readAt: k.readAt, failing: k.failing })),
      waiting: [...this.kept.values()].flatMap((k) => k.waiting).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.number - b.number),
    };
  }

  /** The card's picture at the commit that is shown now, or null. */
  picture(name: string, number: number, head: string): Buffer | null {
    const found = [...this.kept].find(([repo]) => repo.split("/")[1] === name)?.[1].pictures.get(number);
    return found?.head === head ? found.png : null;
  }

  /** One read of every repository. Never throws, and one that fails does not hold the other. */
  tick(): Promise<void> {
    this.inFlight ??= (async () => {
      const used = new Set<string>();
      for (const repo of this.repos) {
        const kept = this.kept.get(repo.github)!;
        try {
          const { waiting, pictures } = await this.read(repo, used);
          this.kept.set(repo.github, { readAt: this.d.now().toISOString(), failing: false, waiting, pictures });
        } catch (err) {
          if (!kept.failing) this.d.log?.(`waiting pull requests: ${repo.github} could not be read (${err instanceof Error ? err.message : "error"})`);
          this.kept.set(repo.github, { ...kept, failing: true });
          for (const key of this.judged.keys()) if (key.startsWith(`${repo.github} `)) used.add(key);
        }
      }
      for (const key of this.judged.keys()) if (!used.has(key)) this.judged.delete(key);
    })().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async read({ github, rule }: WatchedRepo, used: Set<string>): Promise<Pick<Kept, "waiting" | "pictures">> {
    const token = readGitHubTokenFile(this.d.tokenFile);
    const ready: Listed[] = [];
    for (let page = 1; ; page++) {
      const list = await readGitHub(`/repos/${github}/pulls?state=open&base=main&sort=created&direction=asc&per_page=${PAGE}&page=${page}`, token, this.d.fetch);
      if (!Array.isArray(list)) throw new GitHubError("unknown", 200, "GET pulls: unreadable answer");
      ready.push(...list.flatMap((raw) => listed(raw, github) ?? []));
      if (list.length < PAGE) break;
      if (page === MAX_PAGES) throw new GitHubError("unknown", undefined, `GET pulls: more than ${MAX_PAGES * PAGE} open pull requests`);
    }
    const passed: Listed[] = [];
    for (const pr of ready) {
      if (checksPassed(await readGitHub(`/repos/${github}/actions/runs?head_sha=${pr.head}&event=pull_request&per_page=${PAGE}`, token, this.d.fetch), pr.head)) passed.push(pr);
    }
    const judge = rule && passed.length ? await this.judge(github, passed, token) : null;
    const waiting: WaitingPullRequest[] = [], pictures: Kept["pictures"] = new Map();
    for (const pr of passed) {
      const found = judge ? await judge(pr, used) : { reasons: [], card: null, picture: null };
      if (!found || (rule && !found.reasons.length)) continue; // the ordinary lane: it merges by itself
      if (found.picture) pictures.set(pr.number, { head: pr.head, png: found.picture });
      waiting.push({
        repo: github, number: pr.number, title: pr.title, url: `https://github.com/${github}/pull/${pr.number}`, head: pr.head, createdAt: pr.createdAt,
        reasons: found.reasons, card: found.card, summary: firstLines(pr.body), hasPicture: !!found.picture,
      });
    }
    return { waiting, pictures };
  }

  /** Brings the commits into the plane's own clone, once for all of them, and answers with the rule's own words. */
  private async judge(github: string, prs: Listed[], token: string): Promise<(pr: Listed, used: Set<string>) => Promise<Judged | null>> {
    const dir = join(this.d.dir, `${github.split("/")[1]}.git`);
    if (!existsSync(join(dir, "HEAD"))) await run("git", ["init", "-q", "--bare", dir], {});
    const remote = this.d.remote?.(github) ?? `https://github.com/${github}.git`;
    // The token goes in the environment of this one command: never in its arguments, the clone's config or a log.
    await run("git", ["-C", dir, "fetch", "-q", "--no-tags", "--no-write-fetch-head", remote, "+refs/heads/main:refs/heads/main", ...prs.map((p) => `+refs/pull/${p.number}/head:refs/pull/${p.number}/head`)], {
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    });
    const main = (await run("git", ["-C", dir, "rev-parse", "refs/heads/main"], {})).trim();
    return async (pr, used) => {
      const key = `${github} ${main} ${pr.head} ${pr.branch}`;
      used.add(key);
      const before = this.judged.get(key);
      if (before) return before;
      let answer: { reasons: WaitingReason[]; card: Judged["card"]; picture: string | null };
      try {
        answer = JSON.parse(await run(process.execPath, [SCRIPT, dir, main, pr.head, pr.branch], {})) as typeof answer;
      } catch {
        // It moved since it was listed: the next read sees the new commit.
        if (!await run("git", ["-C", dir, "cat-file", "-e", `${pr.head}^{commit}`], {}).then(() => true, () => false)) return null;
        // One odd branch must not hold the others. The lane cannot judge it either, so it does not merge by itself.
        return { reasons: [{ name: "unknown", detail: "the merge rule could not judge it" }], card: null, picture: null };
      }
      const judged: Judged = { reasons: answer.reasons, card: answer.card, picture: answer.picture ? Buffer.from(answer.picture, "base64") : null };
      this.judged.set(key, judged);
      return judged;
    };
  }
}
