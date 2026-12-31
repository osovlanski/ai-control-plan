/**
 * Which version of Agentic OS runs here, when it was installed, and what the automatic update does next (API 2.80).
 *
 * Read only, and it asks nothing outside this machine. The version comes from the plane's own checkout. The rest is
 * what `setup/aos-deploy` leaves behind: its record of deploys, its copy of main, and the small files of its unattended
 * run. That tool decides; this only says what it decided. `installed-version.test.ts` drives the real one, so a change
 * to its files breaks a test and not the page. No path, log line or error of it leaves this module.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { InstalledVersion, VersionChange, VersionUpdates } from "@agent-plane/core";

const CHECKOUT = fileURLToPath(new URL("../../../../", import.meta.url));
const SHA = /^[0-9a-f]{40}$/;
const MAIN = "refs/remotes/origin/main";
/** aos-deploy's own numbers: MIN_AGE_MIN and HOURS there, and its timer runs every ten minutes. */
const COOLING_MS = 15 * 60_000, OPENS = 8, CLOSES = 22, LATE_MS = 30 * 60_000;
/** From the switch to the verdict takes a few minutes. A mark that is older was left by a run that stopped halfway. */
const SWITCH_MS = 15 * 60_000;
/** One failed look is ordinary, three in a row are not. */
const BLOCKED = 3;
const SHOWN = 10;

export interface InstalledVersionDeps {
  /** The plane's workspace home; the deploy records are under it. */
  planeDir: string;
  now: () => Date;
  /** Tests: other places than this checkout and the deploy tool's defaults. */
  checkout?: string;
  cache?: string;
  freeze?: string;
}

const text = (file: string): string | null => { try { return readFileSync(file, "utf8"); } catch { return null; } };
const record = (line: string | null): Record<string, unknown> | null => {
  try { const v: unknown = JSON.parse(line ?? ""); return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
};
/** "20261231T084100Z", as the deploy tool stamps its runs. */
function stamp(value: unknown): string | null {
  const m = typeof value === "string" ? /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(value) : null;
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z` : null;
}

function git(dir: string, ...args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, ...args], {
      timeout: 10_000, maxBuffer: 4 << 20,
      env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    }, (err, stdout) => resolve(err ? null : stdout));
  });
}

/** Merges on the main line, newest first. GitHub puts the pull request's title in the body of its merge commit. */
async function merges(dir: string, ...range: string[]): Promise<VersionChange[] | null> {
  const out = await git(dir, "log", "--first-parent", "--format=%s%x1f%b%x1e", ...range);
  if (out === null) return null;
  return out.split("\x1e").map((c) => c.trim()).filter(Boolean).map((c) => {
    const [subject = "", body = ""] = c.split("\x1f");
    const merge = /^Merge pull request #(\d+)\b/.exec(subject), squash = /^(.*) \(#(\d+)\)$/.exec(subject);
    const title = merge ? body.split("\n").find((l) => l.trim())?.trim() || subject : squash?.[1] ?? subject;
    return { pullRequest: Number(merge?.[1] ?? squash?.[2]) || null, title: title.slice(0, 200) };
  });
}

type Running = Pick<InstalledVersion, "number" | "commit" | "newest">;
interface Ahead { count: number; changes: VersionChange[] }

export class InstalledVersionReader {
  private readonly checkout: string;
  private readonly deployments: string;
  private readonly cache: string;
  private readonly freeze: string;
  /** A release directory never changes, so what runs is read once. */
  private running: Promise<Running> | undefined;
  private ahead: { key: string; found: Ahead | null } | undefined;

  constructor(private readonly d: InstalledVersionDeps) {
    this.checkout = d.checkout ?? CHECKOUT;
    this.deployments = join(d.planeDir, "deployments");
    this.cache = d.cache ?? join(homedir(), ".cache", "aos-deploy");
    this.freeze = d.freeze ?? join(homedir(), ".config", "aos", "deploy-freeze");
  }

  async view(): Promise<InstalledVersion> {
    const running = await (this.running ??= this.read());
    const deploys = (text(join(this.deployments, "index.jsonl")) ?? "").split("\n").map(record).filter((r): r is Record<string, unknown> => r !== null && r.verdict !== "REFUSED");
    const recorded = running.commit ? stamp(deploys.filter((r) => r.verdict === "PASS" && r.target === running.commit).at(-1)?.at) : null;
    const built = recorded || !running.commit ? null : this.builtAt(running.commit);
    return { ...running, installedAt: recorded ?? built, timeFrom: recorded ? "record" : built ? "build" : null, updates: await this.updates(running, deploys.at(-1)) };
  }

  private async read(): Promise<Running> {
    const commit = (await git(this.checkout, "rev-parse", "HEAD"))?.trim() ?? "";
    if (!SHA.test(commit)) return { number: null, commit: null, newest: null };
    const [shallow, count, newest] = await Promise.all([
      git(this.checkout, "rev-parse", "--is-shallow-repository"),
      git(this.checkout, "rev-list", "--count", "--first-parent", commit),
      merges(this.checkout, "-1", commit),
    ]);
    return { commit, number: shallow?.trim() === "false" ? Number(count) || null : null, newest: newest?.[0] ?? null };
  }

  /** A deploy that was made by hand is not in the record. Its build says when it was made. */
  private builtAt(commit: string): string | null {
    const build = record(text(join(this.checkout, "apps/web/dist/build.json")));
    const at = typeof build?.builtAt === "string" ? Date.parse(build.builtAt) : Number.NaN;
    return build?.commit === commit && !Number.isNaN(at) ? new Date(at).toISOString() : null;
  }

  private async updates({ commit, number }: Running, last: Record<string, unknown> | undefined): Promise<VersionUpdates | null> {
    const mirror = join(this.cache, "main.git");
    if (!commit || !existsSync(mirror)) return null;
    const main = (await git(mirror, "rev-parse", "-q", "--verify", `${MAIN}^{commit}`))?.trim();
    if (!main) return null;
    const now = this.d.now();
    const ahead = await this.between(mirror, commit, main);
    const checkedAt = this.checkedAt(mirror);
    const paused = existsSync(this.freeze);
    const base = {
      checkedAt, late: this.late(checkedAt, now), number: number && ahead ? number + ahead.count : null,
      changes: ahead?.changes ?? [], more: ahead ? ahead.count - ahead.changes.length : 0,
      notBefore: null, reasons: [] as string[], failedAt: null, wentBack: false, paused,
    };

    const switching = this.switching(now);
    if (switching) return switching === "now" ? { ...base, state: "installing" } : { ...base, state: "needs-you", reasons: ["interrupted"] };
    if (last && ["FAIL", "ROLLED_BACK", "ROLLBACK_FAILED"].includes(String(last.verdict)) && (paused || last.target === main) && last.target !== commit) {
      return { ...base, state: "failed", failedAt: stamp(last.at), wentBack: last.verdict !== "FAIL" };
    }
    if (paused) return { ...base, state: "off" };
    if (main === commit) return { ...base, state: "current" };
    const refused = this.refused(commit);
    if (refused) return { ...base, state: "needs-you", reasons: refused };
    return { ...base, state: "coming", notBefore: this.notBefore(main, now) };
  }

  /** The mark of a switch, from its start to its verdict. The time inside it is when that run began to build. */
  private switching(now: Date): "now" | "stuck" | null {
    try { return now.getTime() - statSync(join(this.deployments, "in-progress.json")).mtimeMs < SWITCH_MS ? "now" : "stuck"; } catch { return null; }
  }

  private async between(mirror: string, commit: string, main: string): Promise<Ahead | null> {
    const key = `${commit} ${main}`;
    if (this.ahead?.key !== key) {
      const known = await git(mirror, "merge-base", "--is-ancestor", commit, main) !== null;
      const [count, changes] = known ? await Promise.all([git(mirror, "rev-list", "--count", "--first-parent", `${commit}..${main}`), merges(mirror, `-${SHOWN}`, `${commit}..${main}`)]) : [null, null];
      this.ahead = { key, found: count !== null && changes ? { count: Number(count), changes } : null };
    }
    return this.ahead.found;
  }

  /** Every look at main rewrites FETCH_HEAD. An empty one is a look that failed. */
  private checkedAt(mirror: string): string | null {
    try { const s = statSync(join(mirror, "FETCH_HEAD")); return s.size ? s.mtime.toISOString() : null; } catch { return null; }
  }

  private late(checkedAt: string | null, now: Date): boolean {
    if (Number(text(join(this.cache, "blocked"))) >= BLOCKED || !checkedAt) return true;
    // At night nothing looks, and the first look of the day has its own half hour.
    const at = now.getHours() * 60 + now.getMinutes();
    return at >= OPENS * 60 + 30 && at < CLOSES * 60 && now.getTime() - Date.parse(checkedAt) > LATE_MS;
  }

  /**
   * Why the unattended run left this to itay: "<running sha> class, disk,  deps:  host:". It stays after the reason is
   * gone, so it counts only for the release that still runs and while the run does not simply wait.
   */
  private refused(commit: string): string[] | null {
    const key = text(join(this.cache, "refused"));
    if (!key?.startsWith(commit) || existsSync(join(this.cache, "waiting"))) return null;
    const rest = key.slice(commit.length);
    const classes = [...rest.matchAll(/ {2}([a-z-]+):/g)].map((m) => m[1]!);
    const kinds = [...rest.matchAll(/ ([a-z][a-z A-Z]*?),/g)].map((m) => m[1]!).filter((k) => k !== "class" || !classes.length);
    const reasons = [...classes, ...kinds];
    return reasons.length ? reasons : null;
  }

  /** The earliest it can go live: its announcement and the cooling-off, inside the hours of the timer. */
  private notBefore(main: string, now: Date): string | null {
    const [sha, seconds] = (text(join(this.cache, "announced")) ?? "").trim().split(" ");
    const cooled = sha === main && Number(seconds) ? new Date(Number(seconds) * 1000 + COOLING_MS) : null;
    const from = cooled && cooled > now ? cooled : now;
    if (from.getHours() >= OPENS && from.getHours() < CLOSES) return cooled?.toISOString() ?? null;
    const morning = new Date(from);
    if (from.getHours() >= CLOSES) morning.setDate(morning.getDate() + 1);
    morning.setHours(OPENS, 0, 0, 0);
    return morning.toISOString();
  }
}
