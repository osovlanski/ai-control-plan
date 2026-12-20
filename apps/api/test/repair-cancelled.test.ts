import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { repairCancelled } from "../src/repair-cancelled.js";

function fixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE tasks(id, state);
    CREATE TABLE runs(id, task_id, session_state, execution_request_id, lease_token, lease_expires_at);
    CREATE TABLE execution_results(session_id, terminal_state, outcome);
    CREATE TABLE execution_attempts(session_id, state);
    CREATE TABLE approvals(id, session_id, provider_request_id, state, decision, settled_reason, updated_at);
    CREATE TABLE events(run_id, seq, ts, type, summary, payload, UNIQUE(run_id,seq));
    INSERT INTO tasks VALUES ('t','CANCELLED');
    INSERT INTO runs VALUES ('s','t','CANCELLED','req',NULL,NULL);
    INSERT INTO execution_results VALUES ('s','CANCELLED','cancelled');
    INSERT INTO approvals VALUES ('a','s','one','pending',NULL,NULL,NULL), ('b','s','two','pending',NULL,NULL,NULL);
    INSERT INTO events(run_id,seq) VALUES ('s',6);
  `);
  return db;
}

test("dry run, scoped audited expiry, and repeat", () => {
  const db = fixture();
  try {
    expect(repairCancelled(db, ["t"], false)).toHaveLength(2);
    expect(db.prepare("SELECT state FROM approvals").pluck().get()).toBe("pending");
    expect(repairCancelled(db, ["t"], true)).toHaveLength(2);
    expect(repairCancelled(db, ["t"], true)).toEqual([]);
    expect(db.prepare("SELECT seq FROM events WHERE type='approval.settled' ORDER BY seq").pluck().all()).toEqual([7,8]);
    expect(db.prepare("SELECT count(*) FROM approvals WHERE state='expired' AND decision IS NULL AND settled_reason='cancelled_with_task'").pluck().get()).toBe(2);
  } finally { db.close(); }
});

test.each([
  "DELETE FROM execution_results", "UPDATE execution_results SET outcome='completed'",
  "UPDATE tasks SET state='ACTIVE'", "UPDATE runs SET session_state='RUNNING'",
  "UPDATE runs SET lease_token='live', lease_expires_at='2999-01-01'",
  "UPDATE approvals SET decision='approved' WHERE id='b'",
  "INSERT INTO execution_attempts VALUES ('s','ambiguous')",
  "CREATE TRIGGER refuse BEFORE INSERT ON events WHEN NEW.seq=8 BEGIN SELECT RAISE(ABORT,'audit failed'); END",
])("refuses inconsistent ownership or audit failure atomically: %s", sql => {
  const db = fixture();
  try {
    db.exec(sql);
    expect(() => repairCancelled(db, ["t"], true)).toThrow();
    expect(db.prepare("SELECT count(*) FROM approvals WHERE state='pending'").pluck().get()).toBe(2);
    expect(db.prepare("SELECT count(*) FROM events").pluck().get()).toBe(1);
  } finally { db.close(); }
});
