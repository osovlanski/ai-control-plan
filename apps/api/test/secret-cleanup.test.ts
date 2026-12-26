/**
 * Cleaning secrets out of rows saved before the redaction rules knew their format. Everything here
 * is synthetic and runs on databases in a temporary folder; the command is driven as a real process.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, test } from "vitest";
import { DEFAULT_REDACTION_RULES } from "@agent-plane/core";
import { openDb } from "../src/db/index.js";
import { applyCleanup, cleanText, COLUMNS, previewCleanup } from "../src/modules/secret-cleanup.js";
import { acquirePlaneLock } from "../src/plane-lock.js";

const SECRET = "FAKE-old-row-value-not-real";
const AT = "2026-12-01T00:00:00.000Z";
const apiDir = resolve(import.meta.dirname, "..");
let dir: string, dbPath: string;

const files = () => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
const holding = () => files().filter((f) => readFileSync(f).includes(SECRET)).map((f) => f.slice(dir.length + 1));
const options = () => ({ dbPath, dir, localDir: join(dir, "backups"), keepDays: 7 });
const command = (...args: string[]) => {
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/bin/clean-secrets.ts", ...args], { cwd: apiDir, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
/** Every row of every table, archives unpacked: what a reader of the database can see. */
function dump(path = dbPath): string {
  const db = new Database(path, { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
    return JSON.stringify(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]), (_k, v: unknown) =>
      v && typeof v === "object" && (v as { type?: string }).type === "Buffer" ? gunzipSync(Buffer.from((v as unknown as { data: number[] }).data)).toString("utf8") : v);
  } finally { db.close(); }
}

/** One mission that ended and one that waits, each with the same old secrets in it. */
function seed() {
  const db = openDb(dbPath);
  db.prepare("INSERT INTO assistants (id, provider, manifest, manifest_updated_at) VALUES ('fake', 'fake', '{}', ?)").run(AT);
  for (const [id, state] of [["AG-ended", "COMPLETED"], ["AG-waiting", "WAITING_INPUT"]] as const) {
    db.prepare("INSERT INTO tasks (id, goal, state, envelope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, `Deploy with password=${SECRET} please`, state, JSON.stringify({ goal: "Deploy", constraints: [`github_token: "${SECRET}"`], attempt: 3 }), AT, AT);
    db.prepare("INSERT INTO runs (id, task_id, assistant_id, state, started_at) VALUES (?, ?, 'fake', 'COMPLETED', ?)").run(`${id}-run`, id, AT);
    const event = db.prepare("INSERT INTO events (run_id, seq, ts, type, summary, payload, raw) VALUES (?, ?, ?, 'message', ?, ?, ?)");
    event.run(`${id}-run`, 1, AT, "read a file", JSON.stringify({ text: `line one\nAPI_TOKEN=${SECRET}\nline three`, count: 2 }), null);
    event.run(`${id}-run`, 2, AT, "nothing to hide", JSON.stringify({ text: "plain" }), null);
    db.prepare("INSERT INTO task_decisions (task_id, text, made_by, at) VALUES (?, ?, 'user', ?)").run(id, `use postgres://app:${SECRET}@db/main`, AT);
  }
  const archived = [{ run_id: "AG-ended-run", seq: 1, ts: AT, type: "message", summary: null, payload: JSON.stringify({ env: { password: SECRET } }), raw: `password: ${SECRET}` }];
  db.prepare("INSERT INTO event_archives (task_id, event_count, first_event_at, last_event_at, data, archived_at) VALUES ('AG-ended', 1, ?, ?, ?, ?)").run(AT, AT, gzipSync(JSON.stringify(archived)), AT);
  // Not a column the cleanup changes: a cooldown is state the plane runs from.
  db.prepare("INSERT INTO cooldowns (assistant_id, reason, until, created_at) VALUES ('fake', ?, ?, ?)").run(`password=${SECRET}`, AT, AT);
  db.close();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aos-clean-"));
  dbPath = join(dir, "agent-plane.db");
  seed();
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const FOUND = {
  cleaned: { "event_archives.data": 1, "events.payload": 1, "task_decisions.text": 1, "tasks.envelope": 1, "tasks.goal": 1 },
  inUse: { "events.payload": 1, "task_decisions.text": 1, "tasks.envelope": 1, "tasks.goal": 1 },
  left: { "cooldowns.reason": 1 },
  why: {
    "cooldowns.reason (secret assignment inside a line, named token)": 1,
    "event_archives.data[].payload.env.password (the name of the field)": 1,
    "event_archives.data[].raw (named token)": 1,
    "events.payload.text (environment secret assignment, secret assignment inside a line)": 2,
    "task_decisions.text (password in a URL)": 2,
    "tasks.envelope.constraints[] (quoted named secret)": 2,
    "tasks.goal (secret assignment inside a line, named token)": 2,
  },
};

test("the dry run counts, changes nothing and prints no secret", () => {
  const before = readFileSync(dbPath), rows = dump();
  const r = command("--db", dbPath);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual({ mode: "dry run, nothing changed", ...FOUND, copiesWithOldValues: [] });
  expect(r.out).not.toContain(SECRET);
  expect(r.out).not.toContain("AG-");
  expect(readFileSync(dbPath).equals(before)).toBe(true);
  expect(dump()).toBe(rows);
});

test("the dry run works while the plane runs", () => {
  const lock = acquirePlaneLock(dir), plane = openDb(dbPath);
  try { expect(previewCleanup(dbPath)).toEqual(FOUND); } finally { plane.close(); lock.release(); }
});

test("the real run hides the values of ended missions, keeps the rest, and leaves none in the file", async () => {
  const { backup, ...report } = await applyCleanup(options());
  expect(report).toEqual(FOUND);

  const db = new Database(dbPath, { readonly: true });
  const task = (id: string) => db.prepare("SELECT goal, envelope FROM tasks WHERE id = ?").get(id) as { goal: string; envelope: string };
  expect(task("AG-ended").goal).toBe("Deploy with password=[REDACTED] please");
  expect(JSON.parse(task("AG-ended").envelope)).toEqual({ goal: "Deploy", constraints: ['github_token: "[REDACTED]"'], attempt: 3 });
  expect(task("AG-waiting").goal).toContain(SECRET);
  const payloads = db.prepare("SELECT payload FROM events WHERE run_id = 'AG-ended-run' ORDER BY seq").pluck().all() as string[];
  expect(payloads.map((p) => JSON.parse(p) as unknown)).toEqual([{ text: "line one\nAPI_TOKEN=[REDACTED]\nline three", count: 2 }, { text: "plain" }]);
  const [old] = JSON.parse(gunzipSync(db.prepare("SELECT data FROM event_archives").pluck().get() as Buffer).toString("utf8")) as Array<{ payload: string; raw: string; seq: number }>;
  expect(old).toMatchObject({ seq: 1, payload: JSON.stringify({ env: { password: "[REDACTED]" } }), raw: "password: [REDACTED]" });
  db.close();

  // The backup is the way back, so it still holds the values, and the command says so.
  expect(dump(backup)).toContain("AG-ended");
  expect(dump(backup)).toContain(`Deploy with password=${SECRET} please`);
  expect(statSync(backup).mode & 0o777).toBe(0o600);
  // Copies that people and older tools left beside the database count too.
  const byHand = `${dbPath}.pre-upgrade-1`;
  writeFileSync(byHand, "");
  writeFileSync(`${byHand}-wal`, "");
  const again = command("--db", dbPath);
  expect(JSON.parse(again.out)).toEqual({ mode: "dry run, nothing changed", ...FOUND, cleaned: {}, why: expect.any(Object) as object, copiesWithOldValues: [backup, byHand] });
});

test("no old value stays in free pages or the write-ahead log", async () => {
  // Only an ended mission here, and a deleted row whose text would sit in a free page.
  const db = openDb(dbPath);
  db.exec("DELETE FROM cooldowns; UPDATE tasks SET state = 'COMPLETED'");
  db.close();
  expect(holding()).toContain("agent-plane.db");
  const { backup } = await applyCleanup(options());
  expect(holding()).toEqual([backup.slice(dir.length + 1)]);
  rmSync(backup);
  const second = await applyCleanup({ ...options(), now: () => new Date(Date.now() + 5_000) });
  expect(second).toMatchObject({ cleaned: {}, inUse: {}, left: {}, why: {} });
});

test("it refuses while a plane runs, and changes nothing when one row can't be changed", async () => {
  const rows = dump();
  const lock = acquirePlaneLock(dir);
  await expect(applyCleanup(options())).rejects.toThrow(/Another plane is running/);
  lock.release();

  const db = openDb(dbPath);
  db.exec("CREATE TRIGGER keep BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'kept'); END");
  db.close();
  await expect(applyCleanup(options())).rejects.toThrow("kept");
  expect(dump()).toBe(rows);
});

test("a process that holds the database refuses it, and a broken archive is not quoted", async () => {
  const child = spawnSync(process.execPath, ["-e", `
    const { spawnSync } = require("node:child_process");
    require("node:fs").openSync(process.argv[1], "r");
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/bin/clean-secrets.ts", "--apply", "--db", process.argv[1]], { encoding: "utf8" });
    process.stdout.write(r.status + " " + r.stderr);`, dbPath], { cwd: apiDir, encoding: "utf8" });
  expect(child.stdout).toMatch(/^1 process\(es\) \d+ hold .* open: stop the plane first/);

  const db = openDb(dbPath);
  db.prepare("UPDATE event_archives SET data = ?").run(gzipSync(`password=${SECRET}`));
  db.close();
  const r = command("--db", dbPath);
  expect(r.code).toBe(1);
  expect(r.err).toBe("an event archive can't be read: nothing was changed\n");
});

test("a mistyped option or a missing file never becomes a run", () => {
  for (const args of [["--aply"], ["--db"], ["--db", "--apply"], ["--apply", "extra"]]) expect(command(...args)).toMatchObject({ code: 1, out: "" });
  const missing = join(dir, "none.db");
  expect(command("--db", missing).code).toBe(1);
  expect(command("--apply", "--db", missing).err).toContain("does not exist");
  writeFileSync(join(dir, "not-a-database.db"), "text");
  expect(command("--db", join(dir, "not-a-database.db")).code).toBe(1);
});

test("every column the cleanup changes exists, and no trigger forbids changing its table", () => {
  const db = openDb(dbPath);
  try {
    for (const [table, { columns }] of Object.entries(COLUMNS)) {
      const present = (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name);
      expect(present, table).toEqual(expect.arrayContaining(columns));
      const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").pluck().all(table) as string[];
      expect(triggers.filter((sql) => /BEFORE UPDATE\s+ON/i.test(sql)), table).toEqual([]);
    }
  } finally { db.close(); }
});

test("text that needs no change stays byte for byte, and cleaning twice equals once", () => {
  for (const text of ['{ "a" : 1.0,\n "b": "plain" }', "{ not json", "", '"quoted"', "[]"]) expect(cleanText(text)).toBe(text);
  const once = cleanText(JSON.stringify({ log: `password=${SECRET}`, nested: [{ token: SECRET }] }));
  expect(once).not.toContain(SECRET);
  expect(cleanText(once)).toBe(once);
});

test("the redaction rules that a saved request carries are not secrets", () => {
  // Every request saves the rules it ran with, and "Bearer token" is the name of one.
  const request = JSON.stringify({ runSpec: { env: { redactionRules: DEFAULT_REDACTION_RULES }, workdir: "/tmp/x" } });
  expect(cleanText(request)).toBe(request);
  const leaked = JSON.stringify({ runSpec: { env: { redactionRules: DEFAULT_REDACTION_RULES }, note: `password=${SECRET}` } });
  expect(cleanText(leaked)).toBe(leaked.replace(SECRET, "[REDACTED]"));
});

test("a place never prints a key that is itself data", () => {
  const places: string[] = [];
  cleanText(JSON.stringify({ [SECRET]: { "/home/me/x": `password=${SECRET}` } }), "t.c", (p) => places.push(p));
  expect(places).toEqual(["t.c.*.* (secret assignment inside a line, named token)"]);
});
