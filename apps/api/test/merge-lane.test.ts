// The two merge lanes (docs/autopilot/deploy-pipeline-design.md section 13): scripts/merge-lane.mjs says which pull
// requests wait for a click, scripts/merge-lane-run.mjs merges the others, and scripts/deploy-gate.mjs judges such a
// merge again on the box. Driven as processes against real throwaway repositories and a local GitHub that really merges.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const script = (name: string) => path.join(repoRoot, "scripts", name);
const { contentOf } = (await import(script("pr-card.mjs"))) as { contentOf: (repo: string, base: string, head: string) => { content: string } };
const lane = (await import(script("merge-lane.mjs"))) as { WEB_APPROVAL: RegExp; WEB_SIGN_IN: RegExp; clickReasons: (repo: string, from: string, to: string) => { name: string }[] };
const { clickReasons } = lane;
const root = mkdtempSync(path.join(tmpdir(), "merge-lane-"));
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("FAKE")]);
const TOKEN = "FAKE-token-not-real";
const BOT = "github-actions[bot]";
const LONG_AGO = "2026-12-20T10:00:00Z";

interface Pr { number: number; draft: boolean; user: { login: string }; head: { ref: string; sha: string; repo: { full_name: string } | null }; base: { ref: string }; merged: boolean; merge_commit_sha: string | null; merged_by: { login: string } | null; merged_at: string | null }
interface Check { id: number; name: string; status: string; conclusion: string | null; app: { slug: string }; check_suite: { id: number } }
interface Run { id: number; head_sha: string; head_branch?: string; event: string; status: string; conclusion: string | null; check_suite_id?: number; created_at?: string; pull_requests?: { number: number; base: { ref: string } }[] }

/** A repository on "GitHub": a bare origin, a clone that writes to it, and what the API knows. */
class Hub {
  static count = 0;
  readonly dir = path.join(root, `h${Hub.count++}`);
  readonly origin = path.join(this.dir, "origin");
  readonly work = path.join(this.dir, "work");
  readonly prs: Pr[] = [];
  readonly checks = new Map<string, Check[]>();
  readonly runs: Record<string, Run[]> = { "ci.yml": [], "deploy-readiness.yml": [] };
  /** The CI runs of pull requests, and what happened to each of them (GitHub's issue events). */
  readonly prRuns: Run[] = [];
  readonly events = new Map<number, { event: string; created_at: string }[]>();
  readonly started: string[] = [];
  readonly refuse = new Set<number>();
  base: string;
  constructor() {
    for (const d of [this.origin, this.work]) mkdirSync(d, { recursive: true });
    this.g(this.origin, "init", "-q", "--bare", "-b", "main");
    this.g(this.work, "init", "-q", "-b", "main");
    this.g(this.work, "remote", "add", "origin", this.origin);
    this.write({ "docs/a.txt": "0\n", "packages/core/src/contracts.ts": 'export const CONTROL_PLANE_API_VERSION = "2.45";\n', "apps/api/src/modules/run-estimate.ts": "one\n", "apps/api/src/server.ts": "const repoAllowed = 1;\nif (repoPath && !repoAllowed(repoPath)) {\n", "apps/api/test/auth.test.ts": 'expect(version).toBe("2.45");\nexpect(status).toBe(401);\n', "apps/api/test/usage.test.ts": "it(1)\n" });
    this.g(this.work, "add", "-A"); this.g(this.work, "commit", "-q", "-m", "base");
    this.g(this.work, "push", "-q", "origin", "main");
    this.base = this.main();
    this.mainIs("success");
  }
  g(cwd: string, ...args: string[]) { return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", ...args], { env: GIT_ENV, encoding: "utf8" }).trim(); }
  main() { return this.g(this.origin, "rev-parse", "main"); }
  write(files: Record<string, string | Buffer>) {
    for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(this.work, f)), { recursive: true }); writeFileSync(path.join(this.work, f), t); }
  }
  /** Both workflows on main's head: ended with a conclusion, still running (null), or never started. */
  mainIs(state: string | null | "never", event = "push") {
    const sha = this.main();
    for (const list of Object.values(this.runs)) list.splice(0, list.length, ...(state === "never" ? [] : [{ id: 1, head_sha: sha, event, status: state ? "completed" : "in_progress", conclusion: state }]));
  }
  /** A pull request that is ready to merge by itself, unless `o` says otherwise. */
  open(files: Record<string, string>, o: { branch?: string; card?: "none" | "stale"; draft?: boolean; user?: string; repo?: string; check?: string | null; app?: string; ranInto?: string } = {}) {
    const number = this.prs.length + 1;
    const ref = o.branch ?? `claude/x-${number}`;
    const { g, work } = { g: (...a: string[]) => this.g(this.work, ...a), work: this.work };
    g("fetch", "-q", "origin"); g("checkout", "-q", "-b", ref, "origin/main");
    this.write(files);
    g("add", "-A"); g("commit", "-q", "-m", `work ${number}`);
    if (o.card !== "none") {
      const content = o.card === "stale" ? "0".repeat(64) : contentOf(work, "origin/main", "HEAD").content;
      const text = { changed: "הוספנו משהו קטן למסך.", feel: "המסך ברור יותר לכולם.", risk: "המסך עלול להיראות אחרת." };
      this.write({ [`docs/pr-cards/x-${number}.json`]: JSON.stringify({ ...text, content, png: createHash("sha256").update(PNG).digest("hex") }), [`docs/pr-cards/x-${number}.png`]: PNG });
      g("add", "-A"); g("commit", "-q", "-m", "card");
    }
    const sha = g("rev-parse", "HEAD");
    g("push", "-q", "origin", `HEAD:refs/pull/${number}/head`);
    if (o.check !== undefined && o.check === null) this.checks.set(sha, []);
    else this.checks.set(sha, [{ id: 1, name: "check", status: "completed", conclusion: o.check ?? "success", app: { slug: o.app ?? "github-actions" }, check_suite: { id: number } }]);
    this.prRuns.push({ id: number, head_sha: sha, head_branch: ref, event: "pull_request", status: "completed", conclusion: "success", check_suite_id: number, created_at: "2026-12-20T11:00:00Z", pull_requests: [{ number, base: { ref: o.ranInto ?? "main" } }] });
    const pr: Pr = { number, draft: o.draft ?? false, user: { login: o.user ?? "osovlanski" }, head: { ref, sha, repo: { full_name: o.repo ?? "o/r" } }, base: { ref: "main" }, merged: false, merge_commit_sha: null, merged_by: null, merged_at: null };
    this.prs.push(pr);
    return pr;
  }
  merge(pr: Pr, by: string) {
    const g = (...a: string[]) => this.g(this.work, ...a);
    g("fetch", "-q", "origin"); g("checkout", "-q", "--detach", "origin/main");
    g("merge", "-q", "--no-ff", "-m", `Merge pull request #${pr.number} from o/${pr.head.ref}`, pr.head.sha);
    g("push", "-q", "origin", "HEAD:main");
    Object.assign(pr, { merged: true, merge_commit_sha: g("rev-parse", "HEAD"), merged_by: { login: by }, merged_at: LONG_AGO });
    this.checks.set(pr.merge_commit_sha!, ["check", "readiness"].map((name, id) => ({ id, name, status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 0 } })));
    return pr.merge_commit_sha!;
  }
  /** Makes this the repository that the local GitHub answers for. */
  private answer() { hubs.set("now", this); }
  /** One run of the workflow, from a fresh checkout of main. */
  async lane(args: string[] = []) {
    const checkout = path.join(this.dir, `checkout-${Math.random().toString(36).slice(2)}`);
    execFileSync("git", ["clone", "-q", this.origin, checkout], { env: GIT_ENV });
    this.answer();
    return node(script("merge-lane-run.mjs"), args, checkout, { GITHUB_TOKEN: TOKEN, GITHUB_REPOSITORY: "o/r", GITHUB_API_URL: api, GITHUB_STEP_SUMMARY: "" });
  }
  async gate(target: string) {
    this.answer();
    const r = await node(script("deploy-gate.mjs"), ["--repo", this.origin, "--github", "o/r", "--main", "main", "--deployed", this.base, "--target", target], this.dir, { DEPLOY_GATE_API: api });
    return r;
  }
  merged() { return this.prs.filter((p) => p.merged).map((p) => p.number); }
}

function node(file: string, args: string[], cwd: string, env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [file, ...args], { cwd, env: { ...GIT_ENV, ...env }, encoding: "utf8" }, (error, out, err) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, out: out + err }));
  });
}

const hubs = new Map<"now", Hub>();
let server: Server;
let api = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const hub = hubs.get("now")!;
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      const send = (code: number, data?: unknown) => { res.writeHead(code); res.end(data === undefined ? "" : JSON.stringify(data)); };
      const url = new URL(req.url ?? "/", "http://x");
      const p = url.pathname.replace("/repos/o/r", "");
      if (req.method !== "GET" && req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, {});
      let m = /^\/actions\/workflows\/([a-z.-]+)\/runs$/.exec(p);
      if (m) return send(200, { workflow_runs: (url.searchParams.get("event") === "pull_request" ? hub.prRuns : hub.runs[m[1]!]!).filter((r) => r.head_sha === url.searchParams.get("head_sha")) });
      m = /^\/actions\/workflows\/([a-z.-]+)\/dispatches$/.exec(p);
      if (m) { hub.started.push(`${m[1]} on ${(JSON.parse(body) as { ref: string }).ref}`); return send(204); }
      m = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(p);
      if (m) return send(200, { check_runs: hub.checks.get(m[1]!) ?? [] });
      m = /^\/commits\/([0-9a-f]{40})\/pulls$/.exec(p);
      if (m) return send(200, hub.prs.filter((x) => x.merge_commit_sha === m![1]));
      m = /^\/commits\/([0-9a-f]{40})$/.exec(p);
      if (m) return send(200, { commit: { committer: { date: mainDate } } });
      const paged = <T,>(list: T[]) => { const n = Number(url.searchParams.get("page")); return list.slice((n - 1) * 100, n * 100); };
      if (p === "/pulls") return send(200, paged(hub.prs.filter((x) => url.searchParams.get("state") === "all" ? url.searchParams.get("head") === `o:${x.head.ref}` : !x.merged && x.base.ref === "main")));
      m = /^\/issues\/(\d+)\/events$/.exec(p);
      if (m) return send(200, paged(hub.events.get(Number(m[1])) ?? []));
      m = /^\/pulls\/(\d+)\/merge$/.exec(p);
      if (m && req.method === "PUT") {
        const pr = hub.prs[Number(m[1]) - 1]!;
        const asked = JSON.parse(body) as { sha: string; merge_method: string };
        if (hub.refuse.has(pr.number)) return send(405, { message: "Pull Request is not mergeable" });
        if (asked.sha !== pr.head.sha || asked.merge_method !== "merge") return send(409, { message: "Head branch was modified" });
        return send(200, { merged: true, sha: hub.merge(pr, BOT) });
      }
      m = /^\/pulls\/(\d+)$/.exec(p);
      if (m) return send(200, hub.prs[Number(m[1]) - 1]);
      send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
let mainDate = LONG_AGO;
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});

describe("merge-lane: which pull requests wait for a click", () => {
  let h: Hub;
  beforeAll(() => { h = new Hub(); });
  const reasonsOf = async (h: Hub, pr: Pr) => {
    const r = await node(script("merge-lane.mjs"), ["--repo", h.work, "--head", pr.head.sha, "--branch", pr.head.ref], h.dir, {});
    return { code: r.code, names: [...r.out.matchAll(/^ {2}([a-z-]+):/gm)].map((m) => m[1]) };
  };

  it("an ordinary change with a card that fits needs none", async () => {
    const h = new Hub();
    const pr = h.open({
      "apps/api/src/modules/run-estimate.ts": "one\ntwo\n", "apps/web/src/x.tsx": "// says approved\n", "docs/y.md": "approval\n",
      "apps/api/test/auth.test.ts": 'expect(version).toBe("2.46");\nexpect(status).toBe(401);\n', "apps/api/test/usage.test.ts": "it(1)\nit(2) // approve\n", "apps/web/e2e/remote-auth.spec.ts": "x\n",
    });
    expect(await reasonsOf(h, pr)).toEqual({ code: 0, names: [] });
  });

  it.each([
    ["apps/api/src/db/migrations/090_x.sql", "migration"], ["apps/api/src/db/index.ts", "database"],
    ["pnpm-lock.yaml", "deps"], ["setup/aos-hold", "host"], ["apps/api/src/config.ts", "settings"], [".env.example", "settings"],
    ["scripts/merge-lane.mjs", "scripts"], ["scripts/pr-card-make.mjs", "scripts"], ["scripts/test-native-codex.mjs", "scripts"], ["apps/notifier/scripts/install.sh", "scripts"],
    [".pnpmfile.cjs", "deps"], ["docs/.gitattributes", "ci"], ["some-new-tool.rc", "ci"], ["apps/web/diy.config.ts", "ci"],
    ["apps/api/src/server.ts", "unlisted"], ["apps/api/src/plane.ts", "unlisted"], ["apps/api/src/modules/orchestrator.ts", "unlisted"], ["apps/api/src/repo/git.ts", "unlisted"],
    ["packages/adapters/src/claude.ts", "unlisted"], ["apps/mcp/src/service.ts", "unlisted"], ["apps/mcp/src/config.ts", "unlisted"], ["apps/gateway-poc/src/gateway.ts", "unlisted"],
    ["apps/api/src/modules/tasks.ts", "unlisted"], ["apps/api/src/modules/checkpoint.ts", "unlisted"], ["apps/api/src/modules/sibling-base.ts", "unlisted"], ["packages/core/src/decision.ts", "unlisted"],
    ["packages/core/src/session-input-opt-in.ts", "unlisted"], ["packages/core/src/public-mission-reads.ts", "unlisted"], ["apps/api/src/modules/model-catalog.ts", "unlisted"],
    // Nobody named these: what is not known to be harmless waits.
    ["apps/api/src/modules/brand-new.ts", "unlisted"], ["apps/api/src/modules/x/run-estimate.ts", "unlisted"], ["apps/api/src/modules/x.json", "unlisted"], ["apps/new/src/x.ts", "unlisted"], ["packages/new/src/x.ts", "unlisted"], ["new/x.txt", "unlisted"], ["contracts/x.json", "unlisted"], ["apps/web/public/sw.js", "unlisted"], ["apps/web/index.html", "unlisted"],
    ["apps/api/test/workspace-isolation.test.ts", "tests"], ["apps/api/test/helpers/x.ts", "tests"], ["apps/mcp/test/service.test.ts", "tests"],
    [".github/workflows/merge-lane.yml", "ci"], ["apps/api/vitest.config.ts", "ci"], ["eslint.config.mjs", "ci"], ["tsconfig.base.json", "ci"],
    ["AGENTS.md", "agent-instructions"], ["docs/PROJECT_MEMORY.md", "agent-instructions"], [".claude/settings.json", "agent-instructions"],
    ["docs/progress/backlog.yaml", "autopilot"],
    ["apps/api/src/auth/index.ts", "sign-in"], ["apps/mcp/src/oauth/store.ts", "sign-in"], ["apps/web/src/auth/remote.ts", "sign-in"],
    ["packages/adapters/src/codex-permissions.ts", "permissions"], ["apps/api/src/modules/harness/approval-service.ts", "approvals"],
    ["apps/api/src/modules/admission-routes.ts", "admission"],
  ])("%s waits (%s)", (file, name) => {
    h.write({ [file]: "x\n" });
    h.g(h.work, "add", "-A"); h.g(h.work, "commit", "-q", "-m", file);
    expect(clickReasons(h.work, "HEAD^", "HEAD").map((r) => r.name)).toContain(name);
  });

  it("a line about one of the four areas counts in a shared file, added or removed", async () => {
    const h = new Hub();
    const file = "apps/api/src/modules/run-estimate.ts";
    const added = h.open({ [file]: "one\napp.get(x, { config: { auth: null } })\n" });
    expect(await reasonsOf(h, added)).toEqual({ code: 3, names: ["sign-in"] });
    h.merge(added, "osovlanski");
    h.g(h.work, "fetch", "-q", "origin");
    expect(await reasonsOf(h, h.open({ [file]: "one\n" }))).toEqual({ code: 3, names: ["sign-in"] });
    expect((await reasonsOf(h, h.open({ [file]: "one\napp.get(x, { config: { auth: null } })\nawait admission.enter()\nif (approved) go()\n" }))).names).toEqual(["admission", "approvals"]);
    expect((await reasonsOf(h, h.open({ "apps/web/src/x.tsx": "await api.approveTaskPlan(id)\n" }))).names).toEqual(["approvals"]);
  });

  it("one-line edits that turn a guard off wait (the cases of the review of #639)", async () => {
    const h = new Hub();
    expect((await reasonsOf(h, h.open({ "apps/api/src/server.ts": "const repoAllowed = 1;\nif (false) {\n" }))).code).toBe(3);
    expect((await reasonsOf(h, h.open({ "apps/api/src/plane.ts": 'app.listen({ host: "0.0.0.0" })\n' }))).code).toBe(3);
    expect((await reasonsOf(h, h.open({ "packages/adapters/src/claude.ts": "return undefined;\n" }))).code).toBe(3);
    // The same words in a file that is known to hold no guard.
    for (const line of ["if (repoAllowed(p)) go()", 'listen("::")', "execFile(cmd)", "reply.code(403)", 'import { x } from "../../test/helpers/x.js"']) {
      expect((await reasonsOf(h, h.open({ "apps/api/src/modules/run-estimate.ts": `one\n${line}\n` }))).code, line).toBe(3);
    }
  });

  it("a web file that shows or sends an approval waits whole", async () => {
    const h = new Hub();
    const files = {
      "apps/web/src/api.ts": 'approve: (id: string, requestId: string, approved: boolean) =>\n  req(`/api/tasks/${id}/input`, {\n    body: JSON.stringify({ kind: "approval", requestId,\n      approved }),\n',
      "apps/web/src/shell-view/ShellView.tsx": 'type Confirm = { kind: "deny" };\nconst x = 1;\n<button onClick={() => run(command)}>\n',
      "apps/web/src/shell/MissionShell.tsx": "await api.approve(task.id, requestId, approved);\nconst list = pending.map(a => {\n",
      "apps/web/src/Plain.tsx": "const x = 1;\n",
    };
    h.merge(h.open(files), "osovlanski");
    h.g(h.work, "fetch", "-q", "origin");
    const edit = (file: keyof typeof files, from: string, to: string) => { expect(files[file]).toContain(from); return h.open({ [file]: files[file].replace(from, to) }); };
    // The three edits of the third review of #639, and one that takes the last trace of an approval out of a file.
    for (const pr of [
      edit("apps/web/src/api.ts", "      approved }", "      approved: true }"),
      edit("apps/web/src/shell-view/ShellView.tsx", "run(command)", 'run({ kind: "approve" })'),
      edit("apps/web/src/shell/MissionShell.tsx", "a => {", "a => { void respond(a.id, true);"),
      edit("apps/web/src/shell-view/ShellView.tsx", 'type Confirm = { kind: "deny" };\n', ""),
      edit("apps/web/src/shell-view/ShellView.tsx", "const x = 1", "const x = 2"),
      h.open({ "apps/web/src/New.tsx": "fetch(`/api/tasks/${id}/input`, x)\n" }),
    ]) expect(await reasonsOf(h, pr)).toEqual({ code: 3, names: ["approvals"] });
    expect(await reasonsOf(h, edit("apps/web/src/Plain.tsx", "1", "2"))).toEqual({ code: 0, names: [] });
  });

  it("a web file that takes part in sign-in waits whole", async () => {
    const h = new Hub();
    const page = "const signOut = async () => {\n  await publicApi.logout(session);\n};\nconst touch = (event: Event) => {\n  if (!event.isTrusted) return;\n};\n";
    const main = "root.render(<AuthGate>\n  <App />\n</AuthGate>);\n";
    h.merge(h.open({ "apps/web/src/public/PublicApp.tsx": page, "apps/web/src/main.tsx": main }), "osovlanski");
    for (const files of [
      { "apps/web/src/public/PublicApp.tsx": page.replace("  await publicApi.logout(session);\n", "") },
      { "apps/web/src/public/PublicApp.tsx": page.replace("  if (!event.isTrusted) return;\n", "") },
      { "apps/web/src/main.tsx": main.replace("<App />", "<Other />") },
      { "apps/web/src/main.tsx": "root.render(<App />);\n" },
    ] as Record<string, string>[]) expect(await reasonsOf(h, h.open(files))).toEqual({ code: 3, names: ["sign-in"] });
  });

  it("the real web files that send an answer or sign in are found by what they contain", () => {
    const src = path.join(repoRoot, "apps/web/src");
    const { WEB_APPROVAL, WEB_SIGN_IN } = lane;
    for (const f of ["api.ts", "TaskDetail.tsx", "TaskPlan.tsx", "task-reconcile.ts", "shell/MissionShell.tsx", "shell/chat-turn.ts", "shell/PriceProposals.tsx", "shell-view/ShellView.tsx", "shell-view/commands.ts", "shell-view/reads.ts"]) {
      expect(readFileSync(path.join(src, f), "utf8"), f).toMatch(WEB_APPROVAL);
    }
    for (const f of ["main.tsx", "api.ts", "api-origin.ts", "public/api.ts", "public/PublicApp.tsx", "shell/UserMenu.tsx", "shell/Settings.tsx"]) {
      expect(readFileSync(path.join(src, f), "utf8"), f).toMatch(WEB_SIGN_IN);
    }
  });

  it("production code with a test's name is still production code", async () => {
    const h = new Hub();
    for (const file of ["apps/api/src/test/x.ts", "apps/api/src/modules/x.test.ts"]) {
      expect((await reasonsOf(h, h.open({ [file]: "bypass permission\n" }))).names, file).toContain("unlisted");
    }
  });

  it("a test that is removed or switched off waits, and so does any other edit of a guard's test", async () => {
    const h = new Hub();
    const without = (file: string) => {
      const pr = h.open({ "docs/a.txt": `${file}\n` });
      h.g(h.work, "rm", "-q", file); h.g(h.work, "commit", "-q", "-m", "remove");
      return { ...pr, head: { ...pr.head, sha: h.g(h.work, "rev-parse", "HEAD") } };
    };
    for (const file of ["apps/api/test/auth.test.ts", "apps/api/test/usage.test.ts"]) expect((await reasonsOf(h, without(file))).names, file).toContain("tests");
    expect((await reasonsOf(h, h.open({ "apps/api/test/usage.test.ts": "it.skip(1)\n" }))).names).toEqual(["tests"]);
    expect((await reasonsOf(h, h.open({ "apps/api/test/auth.test.ts": 'expect(version).toBe("2.46");\nexpect(status).toBe(200);\n' }))).names).toEqual(["tests"]);
  });

  it("a .gitattributes in the same change cannot hide the lines", async () => {
    const h = new Hub();
    const pr = h.open({ ".gitattributes": "*.ts binary\n", "apps/api/src/modules/run-estimate.ts": "one\nbypassPermissions\n" });
    expect((await reasonsOf(h, pr)).names).toEqual(["ci", "permissions"]);
  });

  it("an Autopilot branch, and a missing or outdated card, wait", async () => {
    const h = new Hub();
    expect((await reasonsOf(h, h.open({ "docs/a.txt": "1\n" }, { branch: "os/item-1" }))).names).toEqual(["autopilot"]);
    expect((await reasonsOf(h, h.open({ "docs/a.txt": "2\n" }, { card: "none" }))).names).toEqual(["card"]);
    expect((await reasonsOf(h, h.open({ "docs/a.txt": "3\n" }, { card: "stale" }))).names).toEqual(["card"]);
  });
});

describe("merge-lane-run: merges one ordinary pull request", () => {
  it("merges the oldest one that qualifies, starts the checks on main, and the box accepts it", async () => {
    const h = new Hub();
    h.open({ "setup/x": "1\n" });
    const pr = h.open({ "docs/a.txt": "1\n" });
    h.open({ "docs/b.txt": "1\n" });
    const r = await h.lane();
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining("#1 does not merge by itself: it waits for a click: host, unlisted.") });
    expect(h.merged()).toEqual([pr.number]);
    expect(h.started).toEqual(["ci.yml on main", "deploy-readiness.yml on main"]);
    expect(await h.gate(h.main())).toMatchObject({ code: 0, out: expect.stringContaining(`by ${BOT}`) });
  });

  it("waits while main is being checked, and goes on when it is green", async () => {
    const h = new Hub();
    h.open({ "docs/a.txt": "1\n" }); h.open({ "docs/b.txt": "1\n" });
    await h.lane();
    h.mainIs(null, "workflow_dispatch");
    expect((await h.lane()).out).toContain("main is still being checked");
    expect(h.merged()).toEqual([1]);
    h.mainIs("success", "workflow_dispatch");
    await h.lane();
    expect(h.merged()).toEqual([1, 2]);
  });

  it("a red main stops it", async () => {
    const h = new Hub();
    h.open({ "docs/a.txt": "1\n" });
    h.mainIs("failure");
    expect(await h.lane()).toMatchObject({ code: 0, out: expect.stringContaining("main is red: ci.yml ended failure") });
    expect(h.merged()).toEqual([]);
  });

  it("starts checks on main that never ran, but gives a fresh push time first", async () => {
    const h = new Hub();
    h.open({ "docs/a.txt": "1\n" });
    h.mainIs("never");
    mainDate = new Date().toISOString();
    try {
      await h.lane();
      expect(h.started).toEqual([]);
    } finally { mainDate = LONG_AGO; }
    await h.lane();
    expect(h.started).toEqual(["ci.yml on main", "deploy-readiness.yml on main"]);
    expect(h.merged()).toEqual([]);
  });

  it.each([
    ["a draft", { draft: true }], ["a fork", { repo: "stranger/r" }], ["another author", { user: "stranger" }],
    ["a red check", { check: "failure" }], ["no check", { check: null }], ["a check from another app", { app: "stranger" }],
    ["a check that ran for another base", { ranInto: "claude/other" }],
    ["no card", { card: "none" as const }], ["an Autopilot branch", { branch: "os/item-1" }],
  ])("%s does not merge", async (_name, o) => {
    const h = new Hub();
    h.open({ "docs/a.txt": "1\n" }, o);
    expect(await h.lane()).toMatchObject({ code: 0, out: expect.stringContaining("Nothing to merge.") });
    expect(h.merged()).toEqual([]);
  });

  it("one that GitHub cannot merge does not hold the next", async () => {
    const h = new Hub();
    h.open({ "docs/a.txt": "1\n" }); h.open({ "docs/b.txt": "1\n" });
    h.refuse.add(1);
    expect((await h.lane()).out).toContain("#1 could not merge: HTTP 405 Pull Request is not mergeable");
    expect(h.merged()).toEqual([2]);
  });

  it("after a change of base CI has to run again", async () => {
    const h = new Hub();
    h.open({ "docs/a.txt": "1\n" });
    h.events.set(1, [{ event: "base_ref_changed", created_at: "2026-12-20T12:00:00Z" }]);
    expect((await h.lane()).out).toContain("its base changed after CI ran");
    h.events.set(1, [{ event: "base_ref_changed", created_at: "2026-12-20T10:00:00Z" }]);
    await h.lane();
    expect(h.merged()).toEqual([1]);
  });

  it("a commit that also had a pull request into another base does not merge", async () => {
    const h = new Hub();
    const pr = h.open({ "docs/a.txt": "1\n" });
    h.prs.push({ ...pr, number: 2, base: { ref: "claude/other" } });
    expect((await h.lane()).out).toContain("its branch also had #2 into claude/other");
    h.prs.pop();
    h.prRuns[0]!.head_branch = "claude/second-branch";
    expect((await h.lane()).out).toContain("Nothing to merge.");
    h.prRuns[0]!.head_branch = pr.head.ref;
    await h.lane();
    expect(h.merged()).toEqual([1]);
  });

  it("a hundred pull requests of strangers do not hide ours", async () => {
    const h = new Hub();
    const pr = h.open({ "docs/a.txt": "1\n" });
    for (let i = 0; i < 100; i++) h.prs.unshift({ ...pr, user: { login: "stranger" } });
    pr.number = h.prs.length; h.prRuns[0]!.pull_requests![0]!.number = pr.number;
    h.g(h.work, "push", "-q", "origin", `${pr.head.sha}:refs/pull/${pr.number}/head`);
    await h.lane();
    expect(h.merged()).toEqual([pr.number]);
  });

  it("a branch that moved after it was listed is left for the next run", async () => {
    const h = new Hub();
    const pr = h.open({ "docs/a.txt": "1\n" });
    h.g(h.work, "commit", "-q", "--allow-empty", "-m", "later"); h.g(h.work, "push", "-q", "origin", `HEAD:refs/pull/${pr.number}/head`);
    expect((await h.lane()).out).toContain("it changed just now");
    expect(h.merged()).toEqual([]);
  });

  it("--dry-run changes nothing", async () => {
    const h = new Hub();
    h.open({ "docs/a.txt": "1\n" });
    expect((await h.lane(["--dry-run"])).out).toContain("Would merge #1");
    expect([h.merged(), h.started]).toEqual([[], []]);
  });
});

describe("deploy-gate: a merge without a click is judged again on the box", () => {
  it.each([
    ["one that needed a click", { "apps/api/src/auth/index.ts": "x\n" }, {}, "sign-in"],
    ["one without a card", { "docs/a.txt": "1\n" }, { card: "none" as const }, "card"],
  ])("%s is refused", async (_name, files, o, why) => {
    const h = new Hub();
    const sha = h.merge(h.open(files as Record<string, string>, o), BOT);
    expect(await h.gate(sha)).toMatchObject({ code: 3, out: expect.stringMatching(new RegExp(`REFUSE {2}lane: #1 was merged without a click, but needed one: ${why} `)) });
  });

  it("the same change deploys when the owner merged it", async () => {
    const h = new Hub();
    expect((await h.gate(h.merge(h.open({ "apps/api/src/auth/index.ts": "x\n" }, { card: "none" }), "osovlanski"))).code).toBe(0);
  });

  it("what a merge commit slips in beside its branch counts too", async () => {
    const h = new Hub();
    const pr = h.open({ "docs/a.txt": "1\n" });
    h.merge(pr, BOT);
    h.write({ "apps/api/src/auth/index.ts": "x\n" });
    h.g(h.work, "add", "-A"); h.g(h.work, "commit", "-q", "--amend", "--no-edit"); h.g(h.work, "push", "-q", "-f", "origin", "HEAD:main");
    const sha = h.main();
    h.checks.set(sha, h.checks.get(pr.merge_commit_sha!)!);
    pr.merge_commit_sha = sha;
    expect(await h.gate(sha)).toMatchObject({ code: 3, out: expect.stringContaining("needed one: sign-in") });
  });
});

describe("merge-lane.yml", () => {
  const yml = readFileSync(path.join(repoRoot, ".github/workflows/merge-lane.yml"), "utf8");
  it("runs only main's own code, and every workflow it starts can be started", () => {
    const body = yml.replace(/^\s*#.*$/gm, "");
    expect(body).not.toMatch(/pull_request|github\.event|head_ref|head_branch/);
    expect(body).toMatch(/ref: main\n/);
    for (const f of ["ci.yml", "deploy-readiness.yml"]) expect(readFileSync(path.join(repoRoot, ".github/workflows", f), "utf8")).toMatch(/^ {2}workflow_dispatch:/m);
  });
});
