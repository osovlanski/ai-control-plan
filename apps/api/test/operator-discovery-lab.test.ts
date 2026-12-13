import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { discoverOperatorModels } from "../src/modules/operator-model-discovery.js";
import { runDiscoveryLab } from "../src/provider-lab/discovery-offline.js";
import { holdMicros, syntheticFixture, type OfflinePolicy } from "../src/provider-lab/offline.js";
import fixture from "./fixtures/operator-model-discovery.json";

let db: Database.Database;
beforeEach(() => { db = new Database(":memory:"); });
afterEach(() => { db.close(); });

const now = Date.parse(fixture.asOf);
const { added, unchanged } = discoverOperatorModels(fixture);
const target = unchanged.find(row => row.target.accountGroup === "codex-a")!.target;
const policy: OfflinePolicy = {
  approved: true, expiresAtMs: now + 3600000, dailyRequests: 2, dailySpendMicros: 2 * holdMicros,
  scope: { ...syntheticFixture, target, requestedEffort: null },
};
const codex = fixture.observations[0]!;
const trialFor = (report: ReturnType<typeof runDiscoveryLab>, selector = target.selector) =>
  report.results.find(r => r.trial.target.accountGroup === "codex-a" && r.trial.target.runAs === "plane" &&
    r.trial.target.selector === selector)!;

it("runs only the approved sample, keeps the claim across CLI restarts and rejects live mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "discovery-offline-"));
  const drive = (...args: string[]) => promisify(execFile)(process.execPath, [
    "--import", "tsx", "src/bin/operator-discovery-lab.ts", "--state-dir", dir, ...args,
  ], { cwd: join(import.meta.dirname, "..") });
  try {
    await expect(drive("--live")).rejects.toMatchObject({ stderr: expect.stringContaining("Unknown option") });
    const report: ReturnType<typeof runDiscoveryLab> = JSON.parse((await drive()).stdout);
    expect(report.mode).toBe("offline");
    expect(report.removed.map(row => row.selector)).toEqual(["sonnet"]);
    expect(report.unsupportedProviders).toEqual(["bedrock"]);
    expect(report.results.map(r => r.reason).sort()).toEqual(["blocked", "denied", "not-approved", "passed", "unknown"]);
    expect(report.results.filter(r => r.reservedMicros)).toEqual([
      expect.objectContaining({ reservedMicros: holdMicros, trial: expect.objectContaining({ target }) }),
    ]);
    const replay: ReturnType<typeof runDiscoveryLab> = JSON.parse((await drive()).stdout);
    expect(trialFor(replay).reason).toBe("already-claimed");
    expect(replay.results.every(row => row.reservedMicros === 0)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

it("keeps stable daily identity across duplicate ads, diff membership and refreshed evidence", () => {
  const original = trialFor(runDiscoveryLab(db, fixture, policy, now));
  expect(original.reason).toBe("passed");
  const changed = { ...fixture, previous: [], fixtures: [...fixture.fixtures, ...fixture.fixtures],
    observations: [{ ...codex, evidenceId: "refreshed" }] };
  const replay = runDiscoveryLab(db, changed, policy, now + 1);
  expect(replay.results).toHaveLength(5);
  expect(trialFor(replay)).toMatchObject({ reason: "already-claimed", trial: { trialId: original.trial.trialId } });
});

it("never substitutes an approval for missing launch evidence, a denial or a block", () => {
  for (const row of added) {
    const scope = { ...policy.scope, target: row.target };
    const cliOnly = { ...codex, target: row.target, evidenceId: "cli-only", launch: "unknown" };
    const report = runDiscoveryLab(db, { ...fixture, observations: [...fixture.observations, cliOnly] },
      { ...policy, scope }, now);
    expect(report.results.every(result => result.reservedMicros === 0)).toBe(true);
    expect(report.results.map(result => result.reason)).toContain(row.evidence);
  }
});

it("requires independent scope, unexpired approval and runtime evidence for an explicit effort", () => {
  const high = { ...policy, scope: { ...policy.scope, requestedEffort: "high" } };
  for (const override of [
    { approved: false }, { expiresAtMs: now }, { scope: { ...high.scope, fixtureId: "different" } },
    { scope: { ...high.scope, target: { ...target, loginRevision: "changed" } } },
    { scope: policy.scope },
  ]) {
    expect(trialFor(runDiscoveryLab(db, fixture, { ...high, ...override }, now, "high")).reason).toBe("not-approved");
  }
  const adOnly = { ...fixture, observations: [{ ...codex, effortSource: "advertised" }] };
  expect(trialFor(runDiscoveryLab(db, adOnly, high, now, "high")).reason).toBe("effort-unverified");
  expect(trialFor(runDiscoveryLab(db, fixture, high, now, "high")).reason).toBe("passed");
});

it("recomputes discovery at launch, including newly current denials and expired evidence", () => {
  const later = new Date(now + 1).toISOString();
  const denial = { ...fixture.observations[1]!, target, observedAt: later };
  const input = { ...fixture, observations: [codex, denial] };
  expect(trialFor(runDiscoveryLab(db, input, policy, now)).reason).toBe("passed");
  expect(trialFor(runDiscoveryLab(db, input, policy, now + 1)).reason).toBe("denied");
  const expired = { ...fixture, observations: [{ ...codex, expiresAt: later }] };
  expect(trialFor(runDiscoveryLab(db, expired, policy, now + 1)).reason).toBe("unknown");
  expect(() => runDiscoveryLab(db, input, policy, now - 1)).toThrow("predates discovery");
});

it("rejects malformed batches and cross-workspace inventories before reserving", () => {
  const invalid = { ...fixture, observations: [...fixture.observations, { ...codex, extra: true }] };
  expect(() => runDiscoveryLab(db, invalid, policy, now)).toThrow("Invalid discovery observations");
  const foreign = { ...policy, scope: { ...policy.scope, target: { ...target, workspace: "other" } } };
  expect(() => runDiscoveryLab(db, fixture, foreign, now)).toThrow("workspace mismatch");
  const mixed = { ...fixture, previous: [foreign.scope.target] };
  expect(() => runDiscoveryLab(db, mixed, policy, now)).toThrow("workspace mismatch");
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
});

it("reassesses current scopes on refresh without authorizing extra trials",()=>{
  const scope = { target, effort:null, taskKind:syntheticFixture.taskKind,
    suite:syntheticFixture.suiteVersion, resolvedModel:"fake-coder" };
  const disabled = {...policy, approved:false};
  const first = runDiscoveryLab(db,fixture,disabled,now,null,[scope]);
  const candidate = first.reassessments.find(row=>row.status==="review")!;
  expect(candidate).toMatchObject({target,triggers:["new-target"]});
  expect(first.reassessments.filter(row=>row.status==="review")).toHaveLength(1);
  expect(first.results.some(r=>r.reason==="passed")).toBe(false);
  const next = runDiscoveryLab(db,fixture,disabled,now,null,[scope],new Set([candidate.key]));
  expect(next.reassessments.find(r=>r.key===candidate.key)?.status).toBe("duplicate");
  expect(()=>runDiscoveryLab(db,fixture,disabled,now,null,[scope,scope])).toThrow("Incompatible");
});
