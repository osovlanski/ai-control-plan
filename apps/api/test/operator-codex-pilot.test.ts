import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { fakeOperatorRecords } from "../../../packages/core/test/fixtures/operator-records.js";
import { runCodexPilot, type PilotGrant, type PilotTransport } from "../src/provider-lab/codex-pilot.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function setup() {
  const { advertised, verified } = fakeOperatorRecords();
  const dir = mkdtempSync(join(tmpdir(), "paired-"));
  cleanup.push(() => rmSync(dir, { recursive: true }));
  const open = () => {
    const db = new Database(join(dir, "holds.db"));
    cleanup.push(() => db.close());
    return db;
  };
  const db = open();
  const base = { ...advertised.target, selector: "gpt-6.2-sol" };
  const grant: PilotGrant = { targets: [base, advertised.target], suiteVersion: "codex-low-v1",
    approved: true, effort: "low", expiresAtMs: Date.parse(verified.expiresAt), dailyRequests: 6,
    maxQuotaBpsPerRequest: 10, dailyQuotaBps: 60, maxUsd: 0, minimumPairs: 3, minimumPassRate: 1, maxP95Ms: 1000 };
  const batch = { asOf: verified.observedAt, previous: [],
    fixtures: [{ provider: "openai", advertisements: grant.targets.map(target => ({ ...advertised, target })) }],
    observations: grant.targets.map(target => ({ ...verified, target, supportedEfforts: ["low"], effortSource: "runtime" })) };
  const probe = { scope: base, cacheRevision: base.runtimeRevision, quotaRemainingBps: 60,
    enforcedQuotaBpsPerRequest: 10, reportsEffort: true, batch };
  const calls: string[] = [];
  const transport: PilotTransport = { inspect: () => probe, async run(req) {
    calls.push(req.model);
    return { status: "ok", answer: req.prompt.includes("slice") ? "3" : req.prompt.includes("filter") ? "[2,4]" : "2",
      resolvedModel: req.model, reportedEffort: "low" };
  } };
  const run = (connection = db) => runCodexPilot(connection, () => grant, transport, () => Date.parse(verified.observedAt));
  return { run, calls, db, open, grant, probe, transport };
}

it("reserves both arms before sending, alternates order and refuses concurrent and repeated claims", async () => {
  const s = setup();
  const first = s.run();
  expect(s.calls).toHaveLength(1);
  expect(s.open().prepare("SELECT requests, quota FROM codex_pilot_holds").get()).toEqual({ requests: 6, quota: 60 });
  expect((await s.run(s.open())).blockers).toEqual(["already-reserved"]);
  expect((await first).comparison).toMatchObject({ pairs: 3, comparable: true, baseline: { measuredUsd: null } });
  expect(s.calls).toEqual([0,1,1,0,0,1].map(i => s.grant.targets[i]!.selector));
  expect((await s.run(s.open())).blockers).toEqual(["already-reserved"]);
  for (const t of s.grant.targets) t.loginRevision = "rotated";
  expect((await s.run()).blockers).toEqual(["daily-cap"]);
});

it.each(["runtime", "login", "effort", "quota", "unknown", "expired", "lane", "cap", "approval", "limit"])(
  "stops before reserving for %s", async issue => {
    const s = setup();
    if (issue === "runtime") s.probe.cacheRevision = "0.177.4";
    if (issue === "login") s.probe.scope = { ...s.probe.scope, loginRevision: "other" };
    if (issue === "effort") s.probe.reportsEffort = false;
    if (issue === "quota") s.probe.quotaRemainingBps = 59;
    if (issue === "unknown") s.probe.batch.observations.pop();
    if (issue === "expired") s.grant.expiresAtMs = 1;
    if (issue === "lane") s.grant.targets[1].runAs = "agent";
    if (issue === "cap") s.grant.maxUsd = 1;
    if (issue === "approval") s.grant.approved = false;
    if (issue === "limit") s.grant.dailyRequests = 5;
    expect((await s.run()).blockers.length).toBeGreaterThan(0);
    expect(s.calls).toEqual([]);
    expect(s.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
  });

it("rechecks the grant after the first invocation", async () => {
  const s = setup();
  const run = s.run();
  s.grant.approved = false;
  expect((await run).blockers).toEqual(["policy-changed"]);
  expect(s.calls).toHaveLength(1);
});

it.each(["timeout", "denied", "rate-limited", "unconfirmed-execution", "transport-error"] as const)(
  "retains the hold on %s without retry or transcript output", async status => {
    const s = setup();
    s.transport.run = async req => {
      if (status === "transport-error") throw new Error("FAKE-private-not-real");
      if (status === "unconfirmed-execution") return { status: "ok", answer: "FAKE-private-not-real",
        resolvedModel: req.model, reportedEffort: null };
      return { status };
    };
    expect(await s.run()).toEqual({ blockers: [status], comparison: null, trials: [] });
    expect((await s.run(s.open())).blockers).toEqual(["already-reserved"]);
  });
