import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";

let dir: string;
let db: Db;
let peer: Db;
const owner = { workspace: "personal", actor: "operator", reason: "maintenance" };
const init = { ...owner, operation: "init", action: "initialize", prior: "open", expected: null } as const;
const status = () => readAdmission(db, owner.workspace);
function open() {
  recordAdmission(db, init);
  recordAdmission(db, { ...owner, operation: "start", action: "reopen", expected: status() });
  return status();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "admission-"));
  db = openDb(join(dir, "db"));
  peer = openDb(join(dir, "db"));
});
afterEach(() => {
  peer.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

it("requires explicit held bootstrap and preserves a previously closed workspace", () => {
  expect(status).toThrow(/uninitialized/);
  recordAdmission(db, { ...init, prior: "closed" });
  expect(status()).toMatchObject({ generation: 1, phase: "closed", prior: "closed" });
  expect(() => recordAdmission(db, { ...owner, operation: "start", action: "reopen", expected: status() })).toThrow();
  expect(() => recordAdmission(db, { ...init, operation: "replace" })).toThrow();
  expect(() => readAdmission(peer, "other")).toThrow();
});

it("serializes competing closes, rejects stale retries and binds receipts to exact requests", () => {
  const expected = open();
  const close = { ...owner, expected, action: "close", operation: "hold" } as const;
  const rival = { ...close, operation: "rival" };
  peer.pragma("busy_timeout = 0");
  db.exec("BEGIN IMMEDIATE");
  try {
    expect(() => recordAdmission(peer, rival)).toThrow(/locked/);
  } finally {
    db.exec("ROLLBACK");
  }
  expect(recordAdmission(db, close)).toEqual({ generation: 3, replay: false });
  expect(status().phase).toBe("closing");
  expect(() => recordAdmission(peer, rival)).toThrow(/stale/);
  expect(recordAdmission(peer, close)).toEqual({ generation: 3, replay: true });
  for (const change of [{ actor: "other" }, { reason: "other" }, { action: "seal" as const }, { expected: status() }]) {
    expect(() => recordAdmission(db, { ...close, ...change })).toThrow();
  }
  expect(() => recordAdmission(db, { ...owner, operation: "skip", action: "seal", expected: status() })).toThrow();
  for (const action of ["settle", "seal", "unseal", "reopen"] as const) {
    recordAdmission(peer, { ...owner, operation: action, action, expected: status() });
  }
  expect(status()).toMatchObject({ phase: "open", generation: 7 });
  expect(() => recordAdmission(db, rival)).toThrow(/stale/);
  expect(recordAdmission(db, close)).toEqual({ generation: 3, replay: true });
  expect(status().phase).toBe("open");
  expect(db.prepare("SELECT count(*) AS n FROM admission_audit").get()).toEqual({ n: 7 });
});

it("checks every precondition and rejects invalid metadata", () => {
  const expected = open();
  const close = { ...owner, expected, action: "close", operation: "hold" } as const;
  for (const change of [{ workspace: "other" }, { actor: "" }, { reason: " " }, { operation: "" },
    { expected: { ...expected, epoch: "wrong" } }, { expected: { ...expected, phase: "closed" as const } }]) {
    expect(() => recordAdmission(db, { ...close, ...change })).toThrow();
  }
  expect(status()).toEqual(expected);
});

it("invalidates pre-restore authority after a backup rewind to a reused generation", async () => {
  recordAdmission(db, init);
  const before = status();
  const path = join(dir, "restored.db");
  await db.backup(path);
  const rotate = { ...owner, action: "restore", operation: "rotate", expected: before } as const;
  recordAdmission(db, rotate);
  const stale = status();
  const restored = openDb(path);
  try {
    const read = () => readAdmission(restored, owner.workspace);
    expect(read()).toEqual(before);
    recordAdmission(restored, { ...rotate, operation: "after-restore" });
    expect(read()).toMatchObject({ generation: stale.generation, phase: "closed" });
    expect(read().epoch).not.toBe(stale.epoch);
    expect(() => recordAdmission(restored, { ...owner, operation: "old", action: "reopen",
      expected: stale })).toThrow(/stale/);
  } finally {
    restored.close();
  }
});

it("a restore leaves no phase open and keeps a finished close and a seal", () => {
  const act = (action: "restore" | "reopen" | "close" | "settle" | "seal") =>
    recordAdmission(db, { ...owner, action, operation: `${action}-${status().generation}`, expected: status() });
  recordAdmission(db, init); const phases: string[] = [];
  for (const action of ["restore", "reopen", "restore", "restore", "settle", "seal", "restore"] as const) {
    const before = status(); act(action); phases.push(status().phase);
    if (action === "restore") expect(status().epoch).not.toBe(before.epoch);
  }
  expect(phases).toEqual(["closed", "open", "closing", "closing", "closed", "sealed", "sealed"]);
});

it("rolls back the audit if singleton persistence fails", () => {
  const expected = open();
  db.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON workspace_admission BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  expect(() => recordAdmission(db, { ...owner, expected, operation: "stop", action: "close" })).toThrow(/interrupted/);
  expect(readAdmission(peer, owner.workspace)).toEqual(expected);
  expect(peer.prepare("SELECT count(*) AS n FROM admission_audit").get()).toEqual({ n: 2 });
});

it.each([
  "DELETE FROM admission_audit WHERE generation = 1",
  "DELETE FROM workspace_admission",
  "UPDATE workspace_admission SET snapshot = '{}'",
  "UPDATE admission_audit SET event = '{}' WHERE generation = 2",
])("refuses damaged state on read and replay, %s", sql => {
  open();
  db.exec(sql);
  expect(status).toThrow();
  expect(() => recordAdmission(peer, init)).toThrow();
});

it("recovers the committed pair after a writer exits between audit and snapshot", () => {
  const expected = open();
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { openDb } from "${new URL("../src/db/index.ts", import.meta.url).href}";
    import { readAdmission, recordAdmission } from "${new URL("../src/db/workspace-admission.ts", import.meta.url).href}";
    const db = openDb(process.argv[1]);
    db.function("interrupt_write", () => process.exit(73));
    db.exec("CREATE TEMP TRIGGER crash BEFORE UPDATE ON workspace_admission BEGIN SELECT interrupt_write(); END");
    recordAdmission(db, { workspace: "personal", operation: "hold", actor: "operator",
      reason: "maintenance", action: "close", expected: readAdmission(db, "personal") });
  `, join(dir, "db")], { encoding: "utf8", timeout: 4000 });
  expect(child.status, child.stderr).toBe(73);
  db.close();
  peer.close();
  db = openDb(join(dir, "db"));
  peer = openDb(join(dir, "db"));
  expect(status()).toEqual(expected);
  expect(recordAdmission(peer, { ...owner, operation: "hold", action: "close", expected }))
    .toEqual({ generation: 3, replay: false });
});
