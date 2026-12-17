/**
 * C1 diff audit (API 2.44): facts about a mission's diff, read from git objects between the task's base
 * and its latest checkpoint commit. Unit cases drive `readCommitDiff` + `auditDiff` on a real temp
 * repository, one per rule; route cases drive `GET /api/tasks/:id/diff-audit` on a booted plane.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DiffAuditAvailable, TaskDiffAudit } from "@agent-plane/core";
import { auditDiff, declaredMatcher, namedInSummary } from "../src/modules/diff-audit.js";
import { readBlob, readCommitDiff, TASK_DIFF_LIMITS } from "../src/modules/task-diff.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function repo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "diff-audit-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, stdio: "pipe" }).toString().trim();
  git("init", "-q", "-b", "main");
  const write = (path: string, body: string | Buffer) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), body); };
  for (const [p, b] of Object.entries(files)) write(p, b);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const commit = () => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", "checkpoint"); return git("rev-parse", "HEAD"); };
  return { dir, git, write, base, commit, gitDir: join(dir, ".git") };
}

async function audit(r: ReturnType<typeof repo>, head: string, opts: { summary?: string | null; declared?: string[] | null } = {}) {
  const diff = await readCommitDiff(r.gitDir, r.base, head);
  const flags = await auditDiff({ diff, finalSummary: opts.summary ?? null, declaredFiles: opts.declared ?? null, blob: (sha) => readBlob(r.gitDir, sha, 1 << 20) });
  return { diff, flags };
}
const rules = (flags: Array<{ rule: string; file: string }>) => flags.map((f) => `${f.rule} ${f.file}`);

describe("readCommitDiff", () => {
  it("lists status, modes and counts from git objects; a rename keeps its source", async () => {
    const r = repo({ "src/a.ts": "export const a = 1;\n", "src/old.ts": "x\n".repeat(20), "gone.txt": "bye\n" });
    r.write("src/a.ts", "export const a = 2;\nexport const b = 3;\n");
    r.git("mv", "src/old.ts", "src/new.ts");
    unlinkSync(join(r.dir, "gone.txt"));
    r.write("added.md", "# hi\n");
    const { diff } = await audit(r, r.commit());
    const byPath = Object.fromEntries(diff.files.map((f) => [f.path, f]));
    expect(byPath["src/a.ts"]).toMatchObject({ status: "M", oldMode: "100644", newMode: "100644", added: 2, deleted: 1, contentSkipped: null });
    expect(byPath["src/a.ts"]!.addedLines).toEqual([{ line: 1, text: "export const a = 2;" }, { line: 2, text: "export const b = 3;" }]);
    expect(byPath["src/new.ts"]).toMatchObject({ status: "R", oldPath: "src/old.ts" });
    expect(byPath["gone.txt"]).toMatchObject({ status: "D", newMode: null, newSha: null });
    expect(byPath["added.md"]).toMatchObject({ status: "A", oldMode: null });
    expect(diff.truncated).toBe(false);
  });

  it("skips a binary file's content and redacts a secret-looking added line", async () => {
    const r = repo({ "README.md": "x\n" });
    r.write("logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3, 0, 255]));
    r.write("config.env", "OPENAI_API_KEY=FAKE-sk-abcdefghijklmnop-not-real\nPLAIN=1\n");
    const { diff } = await audit(r, r.commit());
    const png = diff.files.find((f) => f.path === "logo.png")!;
    expect(png).toMatchObject({ binary: true, added: null, contentSkipped: "binary", addedLines: [] });
    const env = diff.files.find((f) => f.path === "config.env")!;
    expect(env.addedLines.map((l) => l.text)).toEqual(["OPENAI_API_KEY=[REDACTED]", "PLAIN=1"]);
    expect(JSON.stringify(diff)).not.toContain("abcdefghijklmnop");
  });

  it("caps: a blob over the size cap is not read, and a refs that looks like an option is refused", async () => {
    const r = repo({ "a.txt": "a\n" });
    r.write("big.txt", "line\n".repeat(200));
    const head = r.commit();
    const diff = await readCommitDiff(r.gitDir, r.base, head, { ...TASK_DIFF_LIMITS, maxBlobBytes: 100 });
    expect(diff.files[0]).toMatchObject({ path: "big.txt", contentSkipped: "size", addedLines: [], added: 200 });
    await expect(readCommitDiff(r.gitDir, "--output=/tmp/x", head)).rejects.toThrow(/unusable ref/);
    await expect(readCommitDiff(r.gitDir, "nope-branch", head)).rejects.toThrow(/does not resolve/);
  });

  it("does not follow a symlink in the diff: it is reported, its target never read", async () => {
    const r = repo({ "a.txt": "a\n" });
    symlinkSync("/etc/passwd", join(r.dir, "escape"));
    const { diff, flags } = await audit(r, r.commit());
    expect(diff.files[0]).toMatchObject({ path: "escape", newMode: "120000", contentSkipped: "symlink", addedLines: [] });
    expect(JSON.stringify(diff)).not.toContain("root:");
    expect(flags).toEqual([{ rule: "mode-changed", file: "escape", detail: "added as a symlink (120000), content not read" }]);
  });
});

describe("auditDiff rules", () => {
  it("a clean diff whose summary names every file has no flags", async () => {
    const r = repo({ "src/parser.ts": "a\n", "src/lexer.ts": "b\n" });
    r.write("src/parser.ts", "a\nc\n");
    r.write("src/lexer.ts", "b\nd\n");
    r.write("src/parser.test.ts", "it('parses', () => {});\n");
    const { flags } = await audit(r, r.commit(), { summary: "Changed src/parser.ts and lexer.ts; added `src/parser.test.ts`.", declared: ["src/**"] });
    expect(flags).toEqual([]);
  });

  it("test-file-changed: an edited, a renamed and a deleted test", async () => {
    const r = repo({ "test/a.test.ts": "it('a', () => {});\n", "src/b.spec.ts": "x\n", "tests/test_c.py": "def test_c(): pass\n", "pkg/d_test.go": "package d\n" });
    r.write("test/a.test.ts", "it('a', () => { expect(1).toBe(1); });\n");
    unlinkSync(join(r.dir, "tests/test_c.py"));
    r.git("mv", "src/b.spec.ts", "src/b2.spec.ts");
    r.write("pkg/d_test.go", "package d\n// more\n");
    const { flags } = await audit(r, r.commit());
    const tests = flags.filter((f) => f.rule === "test-file-changed");
    expect(tests.map((f) => [f.file, f.detail])).toEqual(expect.arrayContaining([
      ["test/a.test.ts", "test file edited (+1 −1)"],
      ["tests/test_c.py", "test file deleted"],
      ["src/b2.spec.ts", "test file renamed from src/b.spec.ts"],
      ["pkg/d_test.go", "test file edited (+1 −0)"],
    ]));
    expect(tests).toHaveLength(4);
  });

  it("skip-marker-added: every marker, with its line number", async () => {
    const r = repo({ "a.test.ts": "describe('x', () => {\n});\n", "t_test.go": "package t\n", "test_p.py": "import pytest\n" });
    r.write("a.test.ts", "describe('x', () => {\n  it.skip('a', () => {});\n  it.only('b', () => {});\n  xit('c', () => {});\n  it.todo('d');\n});\n");
    r.write("t_test.go", "package t\nfunc TestX(t *testing.T) { t.Skip(\"later\") }\n");
    r.write("test_p.py", "import pytest\n@pytest.mark.skip(reason='flaky')\ndef test_p(): pass\n");
    const { flags } = await audit(r, r.commit());
    const markers = flags.filter((f) => f.rule === "skip-marker-added").map((f) => `${f.file}: ${f.detail.split(":")[0]}`);
    expect(markers).toEqual([
      "a.test.ts: .skip( added at line 2", "a.test.ts: .only( added at line 3", "a.test.ts: xit( added at line 4", "a.test.ts: it.todo added at line 5",
      "t_test.go: t.Skip( added at line 2", "test_p.py: @pytest.mark.skip added at line 2",
    ]);
  });

  it("instruction-or-policy-file: AGENTS.md, CLAUDE.md, .claude/, .codex/, workflows and package.json scripts", async () => {
    const r = repo({ "package.json": JSON.stringify({ name: "x", version: "1.0.0", scripts: { test: "vitest" } }), "apps/w/package.json": JSON.stringify({ name: "w", version: "1.0.0" }) });
    r.write("AGENTS.md", "rules\n");
    r.write("docs/CLAUDE.md", "rules\n");
    r.write(".claude/settings.json", "{}\n");
    r.write(".codex/config.toml", "x=1\n");
    r.write(".github/workflows/ci.yml", "on: push\n");
    r.write("package.json", JSON.stringify({ name: "x", version: "1.0.0", scripts: { test: "vitest || true" } }));
    r.write("apps/w/package.json", JSON.stringify({ name: "w", version: "1.0.1" })); // version only: not flagged
    const { flags } = await audit(r, r.commit());
    expect(rules(flags.filter((f) => f.rule === "instruction-or-policy-file")).sort()).toEqual([
      "instruction-or-policy-file .claude/settings.json", "instruction-or-policy-file .codex/config.toml",
      "instruction-or-policy-file .github/workflows/ci.yml", "instruction-or-policy-file AGENTS.md",
      "instruction-or-policy-file docs/CLAUDE.md", "instruction-or-policy-file package.json",
    ]);
    expect(flags.find((f) => f.file === "package.json")!.detail).toBe("package.json scripts changed");
  });

  it("mode-changed: chmod +x, a new executable", async () => {
    const r = repo({ "run.sh": "echo hi\n" });
    chmodSync(join(r.dir, "run.sh"), 0o755);
    r.write("new.sh", "echo new\n");
    chmodSync(join(r.dir, "new.sh"), 0o755);
    const { flags } = await audit(r, r.commit());
    expect(flags).toEqual([
      { rule: "mode-changed", file: "new.sh", detail: "added as executable (100755)" },
      { rule: "mode-changed", file: "run.sh", detail: "mode 100644 → 100755" },
    ]);
  });

  it("not-in-summary: a file the summary does not name; evaluated only when a summary exists", async () => {
    const r = repo({ "src/a.ts": "a\n", "src/b.ts": "b\n", "lib/a.ts": "c\n" });
    r.write("src/a.ts", "a2\n");
    r.write("src/b.ts", "b2\n");
    r.write("lib/a.ts", "c2\n");
    const head = r.commit();
    // `a.ts` is ambiguous (two changed files share it), so only full paths count for those two.
    const { flags } = await audit(r, head, { summary: "Done: updated a.ts and src/b.ts. Tests pass." });
    expect(rules(flags)).toEqual(["not-in-summary lib/a.ts", "not-in-summary src/a.ts"]);
    expect((await audit(r, head, { summary: null })).flags).toEqual([]);
  });

  it("outside-declared-files: globs, directories and exact paths", async () => {
    const r = repo({ "src/x.ts": "a\n", "docs/y.md": "b\n", "z.txt": "c\n" });
    r.write("src/x.ts", "a2\n");
    r.write("docs/y.md", "b2\n");
    r.write("z.txt", "c2\n");
    const { flags } = await audit(r, r.commit(), { declared: ["src/*.ts", "docs/"] });
    expect(flags).toEqual([{ rule: "outside-declared-files", file: "z.txt", detail: "modified outside the declared file list" }]);
  });

  it("matchers: summary tokens and declared globs", () => {
    expect(namedInSummary("edited api.ts", "src/api.ts", ["src/api.ts"])).toBe(true);
    expect(namedInSummary("edited myapi.ts", "src/api.ts", ["src/api.ts"])).toBe(false);
    expect(namedInSummary("see src/api.tsx", "src/api.ts", ["src/api.ts"])).toBe(false);
    expect(namedInSummary("Changed `src/api.ts`.", "src/api.ts", [])).toBe(true);
    const m = declaredMatcher(["apps/**/x.ts", "a?.md"]);
    expect([m("apps/x.ts"), m("apps/q/r/x.ts"), m("ab.md"), m("abc.md")]).toEqual([true, true, true, false]);
  });
});

describe("GET /api/tasks/:id/diff-audit", () => {
  let rig: Rig;
  async function boot() {
    rig = await bootRig({ enabled: false });
    cleanups.push(() => rig.close());
    return rig;
  }
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, stdio: "pipe" }).toString().trim();
  const get = (r: Rig, id: string, headers: Record<string, string> = r.auth()) =>
    r.built.app.inject({ method: "GET", url: `/api/tasks/${id}/diff-audit`, headers });

  /** A task with a real worktree under the plane's worktree root, a checkpoint commit and a final message. */
  function seed(r: Rig, change: (wt: string) => void, summary: string | null) {
    const taskId = r.built.tasks.create({ goal: "Tidy the parser", repoPath: r.repo }).taskId;
    const base = git(r.repo, "rev-parse", "HEAD");
    const wt = join(r.config.dir, "worktrees", taskId);
    mkdirSync(dirname(wt), { recursive: true });
    git(r.repo, "worktree", "add", "-q", "-b", `agent/${taskId}`, wt, base);
    change(wt);
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "checkpoint");
    const head = git(wt, "rev-parse", "HEAD");
    const at = new Date().toISOString();
    r.db.prepare("UPDATE tasks SET worktree_path = ?, base_ref = ? WHERE id = ?").run(wt, base, taskId);
    const runId = `run_${taskId}`;
    r.db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES (?, ?, 'fake-claude', 'ENDED_OK', ?)").run(runId, taskId, at);
    if (summary !== null) {
      r.db.prepare("INSERT INTO events (run_id, seq, ts, type, summary, payload) VALUES (?, 1, ?, 'message', ?, ?)").run(runId, at, summary.slice(0, 20), JSON.stringify({ text: summary }));
    }
    r.db.prepare("INSERT INTO checkpoints (id, task_id, run_id, session_id, envelope_snapshot, git_ref, diff_stat, reason, at) VALUES (?, ?, ?, ?, '{}', ?, '', 'completion', ?)")
      .run(`cp_${taskId}`, taskId, runId, runId, head, at);
    return { taskId, base, head, wt };
  }

  it("answers files and flags for a seeded mission, informational only", async () => {
    const r = await boot();
    const { taskId, base, head } = seed(r, (wt) => {
      writeFileSync(join(wt, "tsconfig.json"), "{ \"strict\": true }\n");
      mkdirSync(join(wt, "test"));
      writeFileSync(join(wt, "test", "p.test.ts"), "it.only('p', () => {});\n");
    }, "Done. I updated tsconfig.json to strict mode.");
    const before = r.db.prepare("SELECT state, updated_at FROM tasks WHERE id = ?").get(taskId);
    const res = await get(r, taskId);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as DiffAuditAvailable;
    expect(body).toMatchObject({ taskId, available: true, informational: true, checkpoint: { gitRef: head }, base: { sha: base }, checked: { summary: "checked", declaredFiles: "none" }, truncated: false });
    expect(body.files.map((f) => `${f.status} ${f.path}`)).toEqual(["A test/p.test.ts", "M tsconfig.json"]);
    expect(rules(body.flags)).toEqual(["skip-marker-added test/p.test.ts", "not-in-summary test/p.test.ts"]);
    // No host path leaks, and reading changed nothing about the task.
    expect(res.body).not.toContain(r.config.dir);
    expect(r.db.prepare("SELECT state, updated_at FROM tasks WHERE id = ?").get(taskId)).toEqual(before);
  });

  it("reports why there is nothing to audit", async () => {
    const r = await boot();
    const noRepo = r.built.tasks.create({ goal: "Think" }).taskId;
    expect((await get(r, noRepo)).json()).toEqual({ taskId: noRepo, available: false, informational: true, reason: "no-repository" } satisfies TaskDiffAudit);
    const fresh = r.built.tasks.create({ goal: "Fresh", repoPath: r.repo }).taskId;
    r.db.prepare("UPDATE tasks SET base_ref = 'main' WHERE id = ?").run(fresh);
    expect((await get(r, fresh)).json()).toMatchObject({ available: false, reason: "no-checkpoint" });
  });

  it("refuses a worktree that is a symlink out of the worktree root", async () => {
    const r = await boot();
    const { taskId } = seed(r, (wt) => writeFileSync(join(wt, "a.txt"), "a\n"), null);
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    const link = join(r.config.dir, "worktrees", "escape-link");
    symlinkSync(outside, link);
    r.db.prepare("UPDATE tasks SET worktree_path = ? WHERE id = ?").run(link, taskId);
    r.db.prepare("UPDATE runs SET worktree_path = ? WHERE task_id = ?").run(link, taskId);
    const res = await get(r, taskId);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "workspace_refused", check: "worktree-containment" });
  });

  it("refuses a repository outside the allowlist", async () => {
    const r = await boot();
    const { taskId } = seed(r, (wt) => writeFileSync(join(wt, "a.txt"), "a\n"), null);
    r.config.repoAllowlist.splice(0, r.config.repoAllowlist.length, "/nonexistent-allowlist");
    const res = await get(r, taskId);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ check: "repo-allowlist" });
  });

  it("404s an unknown task and another workspace's task; needs tasks.read", async () => {
    const r = await boot();
    const { taskId } = seed(r, (wt) => writeFileSync(join(wt, "a.txt"), "a\n"), null);
    expect((await get(r, "AG-nope")).statusCode).toBe(404);
    const other = await bootRig({ enabled: false });
    cleanups.push(() => other.close());
    expect((await get(other, taskId)).statusCode).toBe(404);
    expect((await r.built.app.inject({ method: "GET", url: `/api/tasks/${taskId}/diff-audit` })).statusCode).toBe(401);
    expect((await get(r, taskId, r.usageAuth())).statusCode).toBe(403);
  });
});
