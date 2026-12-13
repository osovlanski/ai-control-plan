import { AttemptStore } from "../src/modules/attempts.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { comparePlaneRun } from "../src/modules/operator-plane-shadow.js";
import { planeFixture } from "./fixtures/operator-plane-shadow.js";

let dir: string;
let file: string;
let data: ReturnType<typeof planeFixture>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plane-shadow-"));
  file = join(dir, "fixture.db");
  data = planeFixture(file);
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

function change(sql: string) {
  const db = new Database(file);
  try { db.exec(sql); } finally { db.close(); }
}

function compare() {
  return comparePlaneRun(file, data.scope, data.evidence, data.approvals, data.nowMs);
}

it("keeps the recorded execution and compares a different qualified choice without changing the snapshot", () => {
  const before = readFileSync(file);
  const report = compare();
  expect(report.recorded).toMatchObject({ assistant: "fake-claude", requested: "opus", resolved: "fake-opus", effort: null });
  expect(report.proposed).toMatchObject({ assistant: "fake-codex", effort: "high" });
  expect(report.futureCandidates[0]?.family).toBe("claude-fable");
  expect(JSON.stringify(report)).not.toMatch(/Implement|FAKE-rule|login-1|group-a/);
  expect(readFileSync(file).equals(before)).toBe(true);
});

it("reports missing inputs and never manufactures an approval from a proposal", () => {
  const report = comparePlaneRun(file, data.scope);
  expect(report.proposed).toBeNull();
  expect(report.blockers).toEqual(["no evidence", "no owner approvals"]);
  data.approvals = [];
  expect(compare().proposed).toBeNull();
});

it.each([{ workspace: "other" }, { run: "other" }, { task: "other" }, { lane: "agent" as const }])(
  "rejects a scope mismatch %j", override => {
    expect(() => comparePlaneRun(file, { ...data.scope, ...override })).toThrow();
  });

it("never borrows another route for the same task", () => {
  change("UPDATE execution_attempts SET routing_decision_id = NULL");
  expect(compare()).toMatchObject({ proposed: null, blockers: ["no bound routing decision"] });
});

it("retains recorded assistant and selector exclusions without printing their details", () => {
  change(`UPDATE routing_decisions SET explanation = json_set(explanation,
    '$.candidates[1].passedFilters',json('false'),'$.candidates[1].filterFailures',json('["FAKE-reason-not-real"]'),
    '$.candidates[0].excludedModels.opus','FAKE-model-not-real')`);
  const report = compare();
  expect(report.proposed).toBeNull();
  expect(JSON.stringify(report)).not.toMatch(/FAKE-/);
});

it("honors the current disable overlay and the original task override", () => {
  change("UPDATE assistants SET operator_state='disabled' WHERE id='fake-codex'");
  expect(compare().proposed?.assistant).toBe("fake-claude");
  change("UPDATE tasks SET intent_json=json_set(intent_json,'$.overrides.assistantId','fake-codex')");
  expect(compare().proposed).toBeNull();
});

it("does not accept different evidence scope, duplicate approvals or a missing database", () => {
  expect(() => comparePlaneRun(join(dir, "missing.db"), data.scope)).toThrow();
  data.evidence.scope = { ...data.scope, run: "another" };
  expect(compare).toThrow();
  data.evidence.scope = data.scope;
  data.approvals.push(data.approvals[0]!);
  expect(compare).toThrow();
});

it("rejects unknown budget and unreported explicit effort", () => {
  data.evidence.remainingUsd = null;
  expect(compare().proposed).toBeNull();
  data.evidence.remainingUsd = "uncapped";
  data.evidence.trials[1]!.reportedEffort = null;
  expect(compare().proposed?.assistant).toBe("fake-claude");
});

it.each([
  ["2030-01-01", "before-migration-058"],
  ["2020-01-01", "missing-attempt"],
  ["invalid", "unknown-attempt-era"],
])("diagnoses unlinked history against the local 058 timestamp %s without inventing a join", (date, binding) => {
  change(`UPDATE execution_attempts SET session_id = NULL;
    UPDATE schema_migrations SET applied_at = '${date}' WHERE name = '058_execution_attempts.sql'`);
  expect(compare()).toMatchObject({ recorded: { decision: null, binding }, proposed: null });
});

it("distinguishes unlinked decisions from inconsistent bindings", () => {
  expect(compare().recorded.binding).toBe("bound");
  change("UPDATE execution_attempts SET routing_decision_id = 99999");
  expect(compare()).toMatchObject({ recorded: { binding: "decision-mismatch" }, proposed: null });
  change("UPDATE execution_attempts SET routing_decision_id = NULL");
  expect(compare().recorded.binding).toBe("missing-decision");
});

it("links only the exact direct reference and never overwrites a reserved decision", () => {
  const db = new Database(file);
  try {
    const store = new AttemptStore(db);
    const task = data.scope.task;
    const { attempt } = store.reserveStart({ taskId: task, kind: "direct", path: "legacy",
      runAs: "plane", assistantId: "fake-claude", settleReason: "test" });
    const id = attempt.attempt_id;
    const link = (ref: string) => store.bindDirectRoute(id, task, "fake-claude", ref);
    const current = () => db.prepare("SELECT routing_decision_id FROM execution_attempts WHERE attempt_id=?")
      .pluck().get(id);
    db.exec(`INSERT INTO tasks(id,goal,envelope,created_at,updated_at) VALUES('other','test','{}','t','t');
      INSERT INTO routing_decisions(task_id,chosen_assistant_id,explanation,at)
      VALUES ('other','fake-claude','{}','t')`);
    const add = db.prepare("INSERT INTO routing_decisions(task_id,chosen_assistant_id,explanation,at) VALUES(?,?,'{}','t')");
    add.run(task, "fake-codex");
    add.run(task, "fake-claude");
    for (const ref of ["2", "3", "1.0", "01", "1e0", "99", ""]) {
      link(ref);
      expect(current()).toBeNull();
    }
    link("1");
    link("4");
    expect(current()).toBe(1);
  } finally { db.close(); }
});
