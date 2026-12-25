// setup/aos-deploy with a migration that only adds tables (design section 12.4): tried on a copy of the backup,
// run by the new release at boot, and left in place by a rollback.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { lines, liveBox } from "./helpers/aos-deploy-box.js";

// Each run is a whole deploy: a dozen processes, and a plane that has to be waited for.

const DIR = "apps/api/src/db/migrations";
const NAME = "900_notes.sql";
const FILE = `${DIR}/${NAME}`;
const SQL = "CREATE TABLE notes (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id)) STRICT;\nCREATE INDEX idx_notes_task ON notes(task_id);\n";

async function adopted() {
  const b = await liveBox();
  await b.deploy(["--adopt"]);
  const has = (name: string) => b.db.prepare("SELECT count(*) FROM sqlite_master WHERE name = ?").pluck().get(name) === 1;
  const ran = () => b.db.prepare("SELECT count(*) FROM schema_migrations WHERE name = ?").pluck().get(NAME) === 1;
  const clean = () => !existsSync(path.join(b.plane, "deployments/.rehearsal"));
  return { ...b, has, ran, clean };
}

describe("aos-deploy: a migration that only adds tables", () => {
  it("--from-main: says so in the announcement, tries it on a copy, and deploys it", async () => {
    const b = await adopted();
    const target = b.merge({ [FILE]: SQL });
    expect((await b.deploy(["--from-main"], "")).code).toBe(4);
    expect(b.messages[0]).toContain(`It adds tables to the database (${NAME}), after a backup.`);
    expect(b.has("notes")).toBe(false);
    const { code, out } = await b.deploy(["--from-main"], "", { NOW: "2026-12-23T12:20:00Z" });
    expect(out).toMatch(/migrations: tried on a copy of the backup, 1 to run; tables notes; the \d+ existing rows did not change/);
    expect(out).toContain("migrations (1 new)");
    expect(code).toBe(0);
    expect(await b.served()).toBe(target);
    expect(b.has("notes") && b.ran() && b.clean()).toBe(true);
    // The next ordinary deploy starts from the new schema.
    b.merge();
    expect((await b.deploy(["--run"])).code).toBe(0);
  });

  it("one that fails on the data, or a backup that is not there: FAIL before the switch", async () => {
    const b = await adopted();
    // Fine on an empty database; here the name is taken.
    b.db.exec("CREATE TABLE notes (x)");
    const target = b.merge({ [FILE]: SQL });
    const { code, out } = await b.deploy(["--run"]);
    expect(out).toContain("table notes already exists");
    expect(out).toContain(`FAIL: ${NAME} did not pass on a copy of the database. The running plane was not touched`);
    expect(code).toBe(1);
    expect(b.restarts()).toBe(0);
    expect(b.ran()).toBe(false);
    expect(b.clean()).toBe(true);
    expect(b.index()).toMatchObject([{ verdict: "FAIL", target }]);

    b.db.exec("DROP TABLE notes");
    writeFileSync(path.join(b.state, "on-backup"), `rm ${b.copy}\n`);
    expect((await b.deploy(["--run"])).out).toContain("cannot be copied");
    expect(b.restarts()).toBe(0);
  });

  it("a release whose own code changes old rows while it opens the database is stopped on the copy", async () => {
    const b = await adopted();
    b.openRun("2026-12-23T11:00:00Z");
    const file = "apps/api/src/db/index.ts";
    const code = readFileSync(path.join(b.op, file), "utf8").replace("  migrate(db);\n", "  migrate(db);\n  db.exec(\"UPDATE tasks SET goal = 'x'\");\n");
    b.merge({ [FILE]: SQL, [file]: code });
    const { code: exit, out } = await b.deploy(["--run"]);
    expect(out).toContain("migrations: the migrations change rows of tasks");
    expect(exit).toBe(1);
    expect(b.db.prepare("SELECT goal FROM tasks").pluck().get()).toBe("g");
  });

  it("a rollback keeps the new table; the same migration then deploys with the fix, an edited one does not", async () => {
    const b = await adopted();
    b.merge({ [FILE]: SQL, BROKEN_WEB: "x" });
    const failed = await b.deploy(["--run"], "yes\n", { WAIT: "3" });
    expect(failed.out).toContain(`ROLLED_BACK:`);
    expect(failed.out).toContain(`a table that ${NAME} added stays, unused.`);
    expect(failed.code).toBe(1);
    expect(await b.served()).toBe(b.deployed);
    expect(b.has("notes") && b.ran()).toBe(true);
    expect(existsSync(b.freeze)).toBe(true);
    rmSync(b.freeze);

    b.g(path.join(b.dir, "work"), "rm", "-q", "BROKEN_WEB");
    b.merge({ [FILE]: SQL.replace("STRICT", "").replace("id TEXT PRIMARY KEY", "id TEXT PRIMARY KEY, more TEXT") });
    const edited = await b.deploy(["--run"]);
    expect(edited.out).toContain("notes is in the database in another form: the migration was edited after it ran here");
    expect(edited.code).toBe(1);
    expect(b.restarts()).toBe(2);

    const fixed = b.merge({ [FILE]: SQL });
    const { code, out } = await b.deploy(["--run"]);
    expect(out).toContain("tried on a copy of the backup, 0 to run");
    expect(code).toBe(0);
    expect(await b.served()).toBe(fixed);
  });

  it.each([
    ["an index", SQL.replace(/CREATE INDEX.*/, ""), "idx_notes_task"],
    ["a whole table", SQL, "extras"],
  ])("after a rollback, a fix that takes %s out of the migration is stopped before the switch", async (_n, fixed, gone) => {
    const b = await adopted();
    b.merge({ [FILE]: `${SQL}${gone === "extras" ? "CREATE TABLE extras (id TEXT) STRICT;\n" : ""}`, BROKEN_WEB: "x" });
    expect((await b.deploy(["--run"], "yes\n", { WAIT: "3" })).out).toContain("ROLLED_BACK:");
    rmSync(b.freeze);
    b.g(path.join(b.dir, "work"), "rm", "-q", "BROKEN_WEB");
    b.merge({ [FILE]: fixed });
    const { code, out } = await b.deploy(["--run"]);
    expect(out).toContain(`${gone} is in the database and not in the new release`);
    expect(code).toBe(1);
    expect(b.restarts()).toBe(2);
  });

  it("no room for the copies: FAIL before the switch; copies that a killed run left are removed by any deploy", async () => {
    const b = await adopted();
    const left = path.join(b.plane, "deployments/.rehearsal");
    mkdirSync(left, { recursive: true });
    writeFileSync(path.join(left, "copy.db"), "x");
    b.merge();
    expect((await b.deploy(["--run"])).code).toBe(0);
    expect(b.clean()).toBe(true);

    b.merge({ [FILE]: SQL });
    // The disk fills up during the backup.
    const df = path.join(b.home, "bin/df");
    writeFileSync(path.join(b.state, "on-backup"), `printf '#!/bin/sh\\nprintf "h\\\\nx 1 1 0 1 /\\\\n"\\n' > ${df}; chmod 755 ${df}\n`);
    const { code, out } = await b.deploy(["--run"]);
    expect(out).toContain("migrations: 0 MB free, two copies of the database need");
    expect(code).toBe(1);
    expect(b.restarts()).toBe(1);
    expect(b.clean()).toBe(true);
  });

  it("a migration that touches an existing table still waits for itay", async () => {
    const b = await adopted();
    b.merge({ [FILE]: `${SQL}ALTER TABLE tasks ADD COLUMN note TEXT;\n` });
    const { code, out } = await b.deploy(["--run"]);
    expect(lines(out, "REFUSE")).toEqual([expect.stringMatching(/^class: /)]);
    expect(out).toContain("`alter table tasks add` does more than add a table");
    expect(code).toBe(3);
  });
});
