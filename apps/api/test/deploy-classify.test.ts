// Deploy pipeline phase 0: scripts/deploy-classify.mjs labels a commit range `auto` or names the
// human classes (docs/autopilot/deploy-pipeline-design.md section 6.3). Driven as a process against
// real throwaway git repositories, the way the deploy-readiness workflow and the box call it.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { openDb } from "../src/db/index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const script = path.join(repoRoot, "scripts/deploy-classify.mjs");
const { KEPT_TABLES, classify: classifyPaths, whyNotAdditive } = await import(script) as {
  KEPT_TABLES: string[];
  classify: (paths: string[], versions: { apiBefore: string; apiAfter: string }) => { class: string };
  whyNotAdditive: (sql: string) => string | null;
};
const root = mkdtempSync(path.join(tmpdir(), "deploy-classify-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
};

let n = 0;
function repo(api = "2.40") {
  const dir = path.join(root, `r${n++}`);
  mkdirSync(dir);
  const g = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  const commit = (files: Record<string, string>, msg = "c") => {
    for (const [f, t] of Object.entries(files)) write(f, t);
    g("add", "-A");
    g("commit", "-q", "--allow-empty", "-m", msg);
    return g("rev-parse", "HEAD");
  };
  commit({ "packages/core/src/contracts.ts": contracts(api), "apps/api/src/a.ts": "a\n", "apps/api/src/db/migrations/001_x.sql": "-- 1\n" }, "base");
  return { dir, g, commit };
}
function contracts(version: string) {
  return `export const CONTROL_PLANE_API_VERSION = "${version}";\n`;
}

interface Result { class: string; classes: { name: string; paths: string[] }[]; base: { ref: string; sha: string; source: string }; head: { sha: string }; changed: number; apiBefore: string | null; apiAfter: string | null }
function run(dir: string, args: string[] = []) {
  const r = spawnSync(process.execPath, [script, "--repo", dir, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function classify(dir: string, args: string[] = []) {
  const r = run(dir, ["--format", "json", ...args]);
  expect(r.err).toBe("");
  return { code: r.code, result: JSON.parse(r.out) as Result };
}
const names = (r: Result) => r.classes.map((c) => c.name);

describe("deploy-classify: classes (section 6.3)", () => {
  it("an ordinary source change is auto, exit 0", () => {
    const r = repo();
    r.commit({ "apps/api/src/a.ts": "b\n", "apps/web/src/x.tsx": "x\n", "docs/y.md": "y\n" });
    const { code, result } = classify(r.dir);
    expect(code).toBe(0);
    expect(result.class).toBe("auto");
    expect(result.classes).toEqual([]);
    expect(result.changed).toBe(3);
  });

  it("a migration is human (migration), exit 3", () => {
    const r = repo();
    r.commit({ "apps/api/src/db/migrations/002_y.sql": "-- 2\n" });
    const { code, result } = classify(r.dir);
    expect(code).toBe(3);
    expect(result.class).toBe("human");
    expect(result.classes).toEqual([expect.objectContaining({ name: "migration", paths: ["apps/api/src/db/migrations/002_y.sql"] })]);
  });

  it("a migration with a name that git would quote, and a pnpm hook file, are human too", () => {
    const r = repo();
    r.commit({ "apps/api/src/db/migrations/099_שלום.sql": "-- 2\n" });
    expect(names(classify(r.dir).result)).toEqual(["migration"]);
    r.commit({ ".pnpmfile.cjs": "x\n" });
    expect(names(classify(r.dir).result)).toEqual(["deps"]);
  });

  it("a renamed migration lists both sides, so it cannot slip through as a rename", () => {
    const r = repo();
    renameSync(path.join(r.dir, "apps/api/src/db/migrations/001_x.sql"), path.join(r.dir, "apps/api/src/old.sql"));
    r.commit({});
    const { result } = classify(r.dir);
    expect(names(result)).toEqual(["migration"]);
    expect(result.classes[0]!.paths).toEqual(["apps/api/src/db/migrations/001_x.sql"]);
  });

  it.each([
    ["pnpm-lock.yaml"], ["pnpm-workspace.yaml"], ["package.json"], ["apps/web/package.json"],
    ["patches/foo@1.0.0.patch"], [".npmrc"], ["apps/api/.npmrc"],
  ])("%s is human (deps)", (file) => {
    const r = repo();
    r.commit({ [file]: "x\n" });
    expect(names(classify(r.dir).result)).toEqual(["deps"]);
  });

  it("setup/ is human (host); the guard scripts are human (guard)", () => {
    const r = repo();
    r.commit({ "setup/aos-deploy": "#!/bin/sh\n" });
    expect(names(classify(r.dir).result)).toEqual(["host"]);
    r.commit({ "scripts/verify-deploy.sh": "x\n", "scripts/deploy-classify.mjs": "x\n", "scripts/deploy-gate.mjs": "x\n", "scripts/pr-card.mjs": "x\n", "scripts/merge-lane.mjs": "x\n" });
    const { result } = classify(r.dir);
    expect(names(result)).toEqual(["guard"]);
    expect(result.classes[0]!.paths).toEqual(["scripts/deploy-classify.mjs", "scripts/deploy-gate.mjs", "scripts/merge-lane.mjs", "scripts/pr-card.mjs", "scripts/verify-deploy.sh"]);
  });

  it.each([
    [".github/workflows/ci.yml"], [".github/workflows/deploy-readiness.yml"], [".github/actions/x/action.yml"],
    ["scripts/deploy-readiness.sh"], ["scripts/merge-lane-run.mjs"],
  ])("%s is human (ci): a merge that edits its own judge cannot pass it", (file) => {
    const r = repo();
    r.commit({ [file]: "x\n" });
    expect(names(classify(r.dir).result)).toEqual(["ci"]);
  });

  it("an API minor bump is auto; a major bump is human (contract-major)", () => {
    const r = repo("2.40");
    r.commit({ "packages/core/src/contracts.ts": contracts("2.41") });
    const minor = classify(r.dir).result;
    expect(minor.class).toBe("auto");
    expect([minor.apiBefore, minor.apiAfter]).toEqual(["2.40", "2.41"]);
    r.commit({ "packages/core/src/contracts.ts": contracts("3.0") });
    expect(names(classify(r.dir).result)).toEqual(["contract-major"]);
  });

  it("an unreadable API version is never guessed auto", () => {
    const r = repo();
    r.commit({ "packages/core/src/contracts.ts": "export const OTHER = 1;\n" });
    const { result } = classify(r.dir);
    expect(names(result)).toEqual(["contract-major"]);
    expect(result.apiAfter).toBeNull();
  });

  it("several classes are all named, in table order", () => {
    const r = repo();
    r.commit({ "setup/x": "x\n", "pnpm-lock.yaml": "x\n", "apps/api/src/db/migrations/002_y.sql": "x\n", ".github/workflows/ci.yml": "x\n" });
    expect(names(classify(r.dir).result)).toEqual(["migration", "deps", "host", "ci"]);
  });
});

describe("deploy-classify: which base", () => {
  it("defaults to the parent commit while there is no deploy/* tag", () => {
    const r = repo();
    const parent = r.commit({ "apps/api/src/db/migrations/002_y.sql": "x\n" });
    const head = r.commit({ "apps/api/src/a.ts": "c\n" });
    const { result } = classify(r.dir);
    expect(result.base).toEqual({ ref: `${head}^`, sha: parent, source: "parent" });
    expect(result.class).toBe("auto");
  });

  it("uses the newest deploy/* tag that is an ancestor, so the whole undeployed range counts", () => {
    const r = repo();
    const deployed = r.commit({ "apps/api/src/a.ts": "1\n" });
    r.g("tag", "-a", "deploy/20261216-1", "-m", "d", deployed);
    r.commit({ "apps/api/src/db/migrations/002_y.sql": "x\n" });
    r.commit({ "apps/api/src/a.ts": "3\n" });
    // A newer tag on a side branch is not an ancestor of HEAD and must be skipped.
    r.g("checkout", "-q", "-b", "side", deployed);
    const side = r.commit({ "apps/api/src/side.ts": "s\n" });
    r.g("tag", "-a", "deploy/20261216-2", "-m", "d", side);
    r.g("checkout", "-q", "main");
    const { code, result } = classify(r.dir);
    expect(result.base).toEqual({ ref: "deploy/20261216-1", sha: deployed, source: "deploy-tag" });
    expect(names(result)).toEqual(["migration"]);
    expect(code).toBe(3);
  });

  it("--base and --head override; equal commits are auto with nothing changed", () => {
    const r = repo();
    const a = r.commit({ "setup/x": "x\n" });
    const b = r.commit({ "apps/api/src/a.ts": "z\n" });
    expect(names(classify(r.dir, ["--base", `${a}^`, "--head", a]).result)).toEqual(["host"]);
    const same = classify(r.dir, ["--base", b, "--head", b]).result;
    expect([same.class, same.changed]).toEqual(["auto", 0]);
  });
});

describe("deploy-classify: output and errors", () => {
  it("markdown names the classes and their paths for the job summary", () => {
    const r = repo();
    r.commit({ "setup/aos-deploy": "x\n" });
    const out = run(r.dir, ["--format", "markdown"]);
    expect(out.code).toBe(3);
    expect(out.out).toContain("### Deploy class");
    expect(out.out).toContain("**human**: `host`");
    expect(out.out).toContain("`setup/aos-deploy`");
    r.commit({ "apps/api/src/a.ts": "q\n" });
    expect(run(r.dir, ["--format", "markdown"]).out).toContain("**auto**");
  });

  it("text is the default format", () => {
    const r = repo();
    r.commit({ "apps/api/src/a.ts": "q\n" });
    const out = run(r.dir);
    expect(out.code).toBe(0);
    expect(out.out).toMatch(/^range: [0-9a-f]{7} \(parent\) \.\. [0-9a-f]{7}\nchanged: 1\napi: 2\.40 -> 2\.40\nclass: auto\n$/);
  });

  it("an unknown ref, a missing repo, a bad argument or format exits 2", () => {
    const r = repo();
    expect(run(r.dir, ["--base", "no-such-ref"]).code).toBe(2);
    expect(run(path.join(root, "missing")).code).toBe(2);
    expect(run(r.dir, ["--frobnicate"]).code).toBe(2);
    expect(run(r.dir, ["--format", "xml"]).code).toBe(2);
    expect(run(r.dir, ["--base"]).code).toBe(2);
    // The root commit has no parent to default to.
    const single = repo();
    const out = run(single.dir);
    expect(out.code).toBe(2);
    expect(out.err).toContain("git could not answer");
  });
});

describe("deploy-classify: a migration that only adds tables", () => {
  const T = "CREATE TABLE a (id TEXT PRIMARY KEY, t TEXT REFERENCES tasks(id), CHECK (id <> ';') -- ; ALTER\n) STRICT;";
  it.each([
    ["a table with an index and a guard trigger", `/* DROP */ ${T} CREATE UNIQUE INDEX i ON a(t) WHERE t IS NOT NULL;
      CREATE TRIGGER g BEFORE UPDATE OF t ON a WHEN OLD.t <> 'x' BEGIN SELECT CASE WHEN 1 THEN RAISE(ABORT, 'no; never') END; END;`],
    ["two tables that point at each other", `${T} CREATE TABLE b (a TEXT REFERENCES a(id), PRIMARY KEY (a)) WITHOUT ROWID, STRICT;`],
  ])("%s: yes", (_n, sql) => expect(whyNotAdditive(sql)).toBeNull());

  it.each([
    ["ALTER", `${T} ALTER TABLE tasks ADD COLUMN x TEXT;`],
    ["DROP", "DROP TABLE tasks;"],
    ["rows", `${T} INSERT INTO a SELECT id, id FROM tasks;`],
    ["PRAGMA", `PRAGMA foreign_keys = OFF; ${T}`],
    ["an index on an old table", `${T} CREATE INDEX i ON tasks(goal);`],
    ["a trigger on an old table", `${T} CREATE TRIGGER g AFTER INSERT ON tasks BEGIN SELECT 1; END;`],
    ["a trigger that writes", `${T} CREATE TRIGGER g AFTER INSERT ON a BEGIN SELECT 1; DELETE FROM tasks; END;`],
    ["a trigger that writes first", `${T} CREATE TRIGGER g AFTER INSERT ON a BEGIN UPDATE tasks SET goal = ''; END;`],
    ["work hidden behind a trigger", `${T} CREATE TRIGGER g AFTER INSERT ON a BEGIN SELECT 1; END; DROP TABLE tasks;`],
    ["IF NOT EXISTS", "CREATE TABLE IF NOT EXISTS tasks (id TEXT);"],
    ["AS SELECT", "CREATE TABLE a AS SELECT * FROM tasks;"],
    ["a view", "CREATE VIEW v AS SELECT 1;"],
    ["a virtual table", "CREATE VIRTUAL TABLE v USING fts5(x);"],
    ["a temporary table", "CREATE TEMP TABLE a (id TEXT);"],
    ["another schema", "CREATE TABLE main.a (id TEXT);"],
    ["a name that hides json_each()", "CREATE TABLE json_each (id TEXT);"],
    ["a name that hides a pragma", "CREATE TABLE pragma_table_info (id TEXT);"],
    ["a quoted name", 'CREATE TABLE "tasks" (id TEXT);'],
    ["a parent whose rows are deleted", "CREATE TABLE a (s TEXT REFERENCES schedules(schedule_id));"],
    ["a quoted parent", 'CREATE TABLE a (s TEXT REFERENCES "schedules"(schedule_id));'],
    ["an open comment", `${T} /* DROP TABLE tasks;`],
    ["an open string", `${T} DROP TABLE 'tasks;`],
    ["no last semicolon", "CREATE TABLE a (id TEXT)"],
    ["a NUL", `${T}\0DROP TABLE tasks;`],
    ["nothing", "-- later\n"],
  ])("%s: no", (_n, sql) => expect(whyNotAdditive(sql)).toEqual(expect.any(String)));

  it("the range is auto and names the migration; one that does more takes the whole range with it", () => {
    const r = repo();
    const base = r.commit({ "apps/api/src/a.ts": "1\n" });
    r.commit({ "apps/api/src/db/migrations/002_y.sql": `${T}\n` });
    const yes = classify(r.dir, ["--base", base]);
    expect(yes.code).toBe(0);
    expect(yes.result.class).toBe("auto");
    expect(run(r.dir, ["--base", base]).out).toContain("\nadds tables: 002_y.sql\n");
    // An index in a later migration, on the table that this range made.
    r.commit({ "apps/api/src/db/migrations/003_z.sql": "CREATE INDEX i ON a(t);\n" });
    expect(classify(r.dir, ["--base", base]).result.class).toBe("auto");
    expect(names(classify(r.dir).result)).toEqual(["migration"]); // on its own, `a` is an old table
    r.commit({ "apps/api/src/db/migrations/004_w.sql": "ALTER TABLE tasks ADD COLUMN x;\n" });
    const no = classify(r.dir, ["--base", base]).result;
    expect(names(no)).toEqual(["migration"]);
    expect(no.classes[0]!.paths).toHaveLength(3);
    expect(run(r.dir, ["--base", base]).out).not.toContain("adds tables");
  });

  it("an edit of an old migration, one that sorts before it, or another file there: no", () => {
    for (const file of ["001_x.sql", "000_early.sql", "002_y.txt", "sub/002_y.sql"]) {
      const r = repo();
      r.commit({ [`apps/api/src/db/migrations/${file}`]: `${T}\n` });
      expect(names(classify(r.dir).result), file).toEqual(["migration"]);
    }
  });

  it("the merge lane still sees every migration as a click", () => {
    expect(classifyPaths(["apps/api/src/db/migrations/002_y.sql"], { apiBefore: "2.1", apiAfter: "2.1" }).class).toBe("human");
  });

  it("KEPT_TABLES: the plane never deletes their rows, itself or through a cascade", () => {
    const api = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    const src = path.join(api, "src");
    const code = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(path.join(src, f), "utf8")).join("\n");
    const db = openDb(":memory:");
    for (const table of KEPT_TABLES) {
      expect(db.prepare(`PRAGMA table_info(${table})`).all(), table).not.toEqual([]);
      expect(code).not.toMatch(new RegExp(`(DELETE\\s+FROM|REPLACE\\s+INTO)\\s+["'\`]?${table}\\b`, "i"));
      const cascades = (db.prepare(`PRAGMA foreign_key_list(${table})`).all() as { on_delete: string }[]).filter((f) => f.on_delete === "CASCADE");
      expect(cascades, table).toEqual([]);
    }
    db.close();
  });
});
