import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isOperatorTrial } from "@agent-plane/core";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { fakeOperatorRecords } from "../../../packages/core/test/fixtures/operator-records.js";
import { holdMicros, runOfflineLab, syntheticFixture } from "../src/provider-lab/offline.js";

const { target, verified, denied } = fakeOperatorRecords();
const now = Date.parse(verified.observedAt);
const scope = { ...syntheticFixture, target, requestedEffort: null };
const policy = { scope, approved: true, expiresAtMs: Date.parse(verified.expiresAt),
  dailyRequests: 2, dailySpendMicros: 2 * holdMicros };
const first = { ...scope, trialId: "one" };
const second = { ...scope, trialId: "two" };
const dirs: string[] = [];
const databases: Database.Database[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "lab-offline-"));
  dirs.push(dir);
  return dir;
}
function open(file = ":memory:") {
  const db = new Database(file);
  databases.push(db);
  return db;
}
afterEach(() => {
  databases.splice(0).forEach(db => db.close());
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

it("runs only the permitted fixture across concurrent CLI processes and a restart", async () => {
  const dir = temp();
  const drive = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import", "tsx", "src/bin/provider-lab-offline.ts", "--state-dir", dir,
    ], { cwd: join(import.meta.dirname, "..") });
    const { mode, results } = JSON.parse(stdout) as { mode: string; results: ReturnType<typeof runOfflineLab> };
    expect(mode).toBe("offline");
    expect(results.every(r => isOperatorTrial(r.trial))).toBe(true);
    expect(results.slice(1).map(r => [r.reason, r.trial.outcome, r.reservedMicros])).toEqual([
      ["denied", "denied", 0], ["unknown", "skipped", 0], ["blocked", "skipped", 0],
      ["effort-unverified", "skipped", 0],
    ]);
    return results[0]!;
  };
  const pair = await Promise.all([drive(), drive()]);
  expect(pair.map(r => r.reason).sort()).toEqual(["already-claimed", "passed"]);
  expect(pair.reduce((n, r) => n + r.reservedMicros, 0)).toBe(holdMicros);
  expect(await drive()).toMatchObject({ reason: "already-claimed", reservedMicros: 0 });
}, 15000);

it("rejects malformed batches and missing limits before making any reservation", () => {
  const db = open();
  expect(() => runOfflineLab(db, [first], [verified, { ...denied, source: "catalog" }], policy, now)).toThrow();
  expect(() => runOfflineLab(db, [first, { ...second, trialId: "" }], [verified], policy, now)).toThrow();
  for (const cap of [NaN, -1, 1.5, Infinity]) {
    expect(() => runOfflineLab(db, [first], [verified], { ...policy, dailySpendMicros: cap }, now)).toThrow();
  }
  expect(runOfflineLab(db, [first], [verified], policy, now)[0]?.reason).toBe("passed");
});

it("rechecks denials, freshness, permission, lane, data and explicit effort before claiming", () => {
  const db = open();
  const run = (records: unknown[], overrides = {}) =>
    runOfflineLab(db, [first], records, { ...policy, ...overrides }, now)[0]?.reason;
  expect(run([verified, denied])).toBe("denied");
  expect(run([{ ...verified, observedAt: new Date(now + 1).toISOString() }])).toBe("unknown");
  expect(run([verified], { approved: false })).toBe("not-approved");
  expect(run([verified], { expiresAtMs: now })).toBe("not-approved");
  for (const change of [{ runAs: "plane" }, { loginRevision: "other" }, { accountGroup: "other" }]) {
    expect(run([verified], { scope: { ...scope, target: { ...target, ...change } } })).toBe("not-approved");
  }
  const other = { ...first, fixtureId: "other" };
  expect(runOfflineLab(db, [other], [verified], { ...policy, scope: other }, now)[0]?.reason).toBe("not-approved");
  const high = { ...first, requestedEffort: "high" };
  const evidence = [{ ...verified, supportedEfforts: ["high"], effortSource: "runtime" }];
  expect(runOfflineLab(db, [high], evidence, policy, now)[0]?.reason).toBe("not-approved");
  expect(runOfflineLab(db, [high], evidence, { ...policy, scope: high }, now)[0]).toMatchObject({
    reason: "passed", trial: { requestedEffort: "high", reportedEffort: null, costUsd: null, quotaUsedPercent: null },
  });
});

it("retains an interrupted claim and its request and spend holds after reopening", () => {
  const file = join(temp(), "ledger.sqlite");
  const db = open(file);
  runOfflineLab(db, [], [verified], policy, now);
  db.exec("CREATE TRIGGER crash BEFORE UPDATE ON offline_claims BEGIN SELECT RAISE(ABORT, 'interrupt'); END");
  expect(() => runOfflineLab(db, [first], [verified], policy, now)).toThrow("interrupt");
  db.close();
  const reopened = open(file);
  reopened.exec("DROP TRIGGER crash");
  const retry = (limits: Partial<typeof policy>) =>
    runOfflineLab(reopened, [first, second], [verified], { ...policy, ...limits }, now).map(r => r.reason);
  expect(retry({ dailyRequests: 1 })).toEqual(["already-claimed", "request-budget"]);
  expect(retry({ dailySpendMicros: 2 * holdMicros - 1 })).toEqual(["already-claimed", "spend-budget"]);
  expect(retry({})).toEqual(["already-claimed", "passed"]);
});

it("counts a 429 once and defers the account through restart until the next UTC day", () => {
  const file = join(temp(), "ledger.sqlite");
  const db = open(file);
  const limited = runOfflineLab(db, [first, second], [verified], policy, now, { status: 429 });
  expect(limited[0]).toMatchObject({ reason: "rate-limited", reservedMicros: holdMicros,
    trial: { outcome: "failed", verification: "unknown", costUsd: null } });
  expect(limited[1]?.reason).toBe("account-deferred");
  db.close();
  const reopened = open(file);
  expect(runOfflineLab(reopened, [second], [verified], policy, now)[0]?.reason).toBe("account-deferred");
  expect(runOfflineLab(reopened, [second], [verified], policy, Date.parse("2026-12-13T00:00:00Z"))[0]?.reason)
    .toBe("passed");
});

it("distinguishes failed verification from timeout and charges both", () => {
  const db = open();
  const bad = runOfflineLab(db, [first], [verified], policy, now, { status: 200, answer: 7 });
  const timeout = runOfflineLab(db, [second], [verified], policy, now, { status: "timeout" });
  expect(bad[0]).toMatchObject({ trial: { outcome: "failed", verification: "failed" }, reservedMicros: holdMicros });
  expect(timeout[0]).toMatchObject({ trial: { outcome: "timed-out", verification: "unknown" }, reservedMicros: holdMicros });
});
