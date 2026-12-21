import { gzipSync } from "node:zlib";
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
    CREATE TABLE event_archives(task_id PRIMARY KEY, data BLOB, event_count INTEGER);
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

test("continue each archived session independently, then include new live events", () => {
  const db = fixture();
  try {
    db.exec(`DELETE FROM events;
      INSERT INTO runs VALUES ('other','t','CANCELLED','req2',NULL,NULL);
      INSERT INTO execution_results VALUES ('other','CANCELLED','cancelled');
      UPDATE approvals SET session_id='other' WHERE id='b'`);
    const archive = gzipSync(JSON.stringify([
      { run_id: "s", seq: 6 }, { run_id: "other", seq: 8 }, { run_id: "s", seq: 2 },
    ]));
    db.prepare("INSERT INTO event_archives VALUES ('t',?,3)").run(archive);
    expect(repairCancelled(db, ["t"], false)).toHaveLength(2);
    repairCancelled(db, ["t"], true);
    expect(db.prepare("SELECT run_id,seq FROM events ORDER BY seq").all()).toEqual([
      { run_id: "s", seq: 7 }, { run_id: "other", seq: 9 },
    ]);
    db.exec("INSERT INTO approvals VALUES ('c','s','three','pending',NULL,NULL,NULL)");
    repairCancelled(db, ["t"], true);
    expect(db.prepare("SELECT MAX(seq) FROM events WHERE run_id='s'").pluck().get()).toBe(8);
    expect(db.prepare("SELECT data FROM event_archives").pluck().get()).toEqual(archive);
  } finally { db.close(); }
});

test.each(["invalid", "[]", '[{"run_id":"s","seq":null}]'])("abort on inconsistent archive %s", data => {
  const db = fixture();
  try {
    db.prepare("INSERT INTO event_archives VALUES ('t',?,1)").run(gzipSync(data));
    for (const apply of [false, true]) expect(() => repairCancelled(db, ["t"], apply)).toThrow();
    expect(db.prepare("SELECT COUNT(*) FROM approvals WHERE state='pending'").pluck().get()).toBe(2);
  } finally { db.close(); }
});

test.each([
  "DELETE FROM events WHERE type='approval.settled' AND seq=7",
  "UPDATE events SET payload='{}' WHERE seq=7",
  "UPDATE events SET payload='broken' WHERE seq=7",
  "UPDATE events SET run_id='wrong' WHERE seq=7",
  "UPDATE events SET payload=replace(payload,'CANCELLED','FAILED') WHERE seq=7",
  "UPDATE approvals SET decision='approved' WHERE id='a'",
  "INSERT INTO events SELECT run_id,9,ts,type,summary,payload FROM events WHERE seq=7",
])("refuses a damaged settlement on preview and retry: %s", sql => {
  const db = fixture();
  try {
    repairCancelled(db, ["t"], true);
    db.exec(sql);
    for (const apply of [false, true]) expect(() => repairCancelled(db, ["t"], apply)).toThrow();
    db.exec("INSERT INTO approvals VALUES ('c','s','three','pending',NULL,NULL,NULL)");
    expect(() => repairCancelled(db, ["t"], true)).toThrow();
    expect(db.prepare("SELECT state FROM approvals WHERE id='c'").pluck().get()).toBe("pending");
  } finally { db.close(); }
});

test("retry verifies archived settlements and rejects a live duplicate", () => {
  const db = fixture();
  try {
    repairCancelled(db, ["t"], true);
    const events = db.prepare("SELECT * FROM events").all();
    db.prepare("INSERT INTO event_archives VALUES ('t',?,3)").run(gzipSync(JSON.stringify(events)));
    db.exec("DELETE FROM events");
    expect(repairCancelled(db, ["t"], true)).toEqual([]);
    db.exec(`INSERT INTO events(run_id,seq,type,payload) VALUES
      ('s',9,'approval.settled','{"requestId":"one","reason":"cancelled_with_task","terminalState":"CANCELLED"}')`);
    expect(() => repairCancelled(db, ["t"], false)).toThrow();
  } finally { db.close(); }
});

test("never append a second settlement for a pending row with an existing event", () => {
  const db = fixture();
  try {
    repairCancelled(db, ["t"], true);
    db.exec("UPDATE approvals SET state='pending', settled_reason=NULL WHERE id='a'");
    expect(() => repairCancelled(db, ["t"], true)).toThrow();
    expect(db.prepare("SELECT COUNT(*) FROM events").pluck().get()).toBe(3);
  } finally { db.close(); }
});

test.each([
  "UPDATE approvals SET settled_reason='ended_with_session'",
  "UPDATE approvals SET settled_reason=NULL",
  "UPDATE events SET seq=77 WHERE seq=7",
])("round 3: reject damaged archived or live evidence on both paths: %s", sql => {
  for (const archive of [false, true]) {
    const db = fixture();
    try {
      db.exec("DELETE FROM approvals WHERE id='b'");
      repairCancelled(db, ["t"], true);
      db.exec(sql);
      if (archive) {
        const events = db.prepare("SELECT * FROM events").all();
        db.prepare("INSERT INTO event_archives VALUES ('t',?,2)").run(gzipSync(JSON.stringify(events)));
        db.exec("DELETE FROM events");
      }
      for (const apply of [false, true]) expect(() => repairCancelled(db, ["t"], apply)).toThrow();
      db.exec("INSERT INTO approvals VALUES ('c','s','new','pending',NULL,NULL,NULL)");
      expect(() => repairCancelled(db, ["t"], true)).toThrow();
      expect(db.prepare("SELECT state FROM approvals WHERE id='c'").pluck().get()).toBe("pending");
    } finally { db.close(); }
  }
});

test("a deadline expiry has no cancellation settlement and an intervening event counts", () => {
  const db = fixture();
  try {
    db.exec("UPDATE approvals SET state='expired' WHERE id='b'");
    repairCancelled(db, ["t"], true);
    db.exec("INSERT INTO events(run_id,seq,type) VALUES ('s',8,'note')");
    db.exec("INSERT INTO approvals VALUES ('c','s','new','pending',NULL,NULL,NULL)");
    repairCancelled(db, ["t"], true);
    expect(repairCancelled(db, ["t"], false)).toEqual([]);
    expect(db.prepare("SELECT MAX(seq) FROM events").pluck().get()).toBe(9);
  } finally { db.close(); }
});
