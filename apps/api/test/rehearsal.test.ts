import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { jcs } from "@agent-plane/core";
import { afterEach, expect, it, vi } from "vitest";
import { rehearseNext, type RehearsalOptions } from "../src/provider-lab/rehearsal.js";
import { labSchedule } from "../src/provider-lab/resumable-schedule.js";
import { scheduleFixture } from "./fixtures/lab-schedule.js";

const day = 86400000;
let db: Database.Database;
afterEach(()=>db.close());

function setup() {
  db = new Database(":memory:");
  const plan = scheduleFixture();
  const pin = () => createHash("sha256").update(jcs(plan)).digest("hex");
  const simulate = vi.fn<RehearsalOptions["simulator"]["simulate"]>(()=>({outcome:"answered",elapsedMs:10}));
  const options: RehearsalOptions = {
    mode:"synthetic",
    grant:{approved:true, mode:"synthetic", validFromMs:0, expiresAtMs:4*day, scheduleHash:pin(),
      budget:{requests:72,dailyRequests:36,microUsd:144,quotaUnits:216,maxMicroUsdPerClaim:2,maxQuotaUnitsPerClaim:3}},
    simulator:{targetHash:plan.targetHash,manifestHash:plan.manifestHash,simulate},
  };
  return {plan,pin,simulate,options,run:(now = 0)=>rehearseNext(db,plan,now,options)};
}

it("denies absent, live, expired or mismatched scope before touching SQLite",()=>{
  const {plan,options,run,simulate} = setup();
  expect(rehearseNext(db,plan,0).status).toBe("blocked");
  expect(rehearseNext(db,plan,0,{...options,mode:"live" as never}).status).toBe("blocked");
  expect(run(options.grant.expiresAtMs).status).toBe("blocked");
  expect(run(-1).status).toBe("blocked");
  options.simulator.targetHash = "d".repeat(64);
  expect(run().status).toBe("blocked");
  options.simulator.targetHash = plan.targetHash;
  plan.pool = "other";
  expect(run().status).toBe("blocked");
  expect(db.prepare("SELECT * FROM sqlite_master").all()).toEqual([]);
  expect(simulate).not.toHaveBeenCalled();
});

it.each([{microUsd:47},{quotaUnits:71},{dailyRequests:0},{requests:23},{microUsd:NaN}])(
  "requires worst-case funding of a full first window %o", limits=>{
    const {options,run,simulate} = setup();
    Object.assign(options.grant.budget, limits);
    expect(run().status).toBe("budget");
    expect(simulate).not.toHaveBeenCalled();
  });

it("shares daily limits across campaigns and refuses a changed policy or unbounded worker",()=>{
  const {options,run,plan,pin,simulate} = setup();
  options.grant.budget.dailyRequests = 1;
  const other = labSchedule(db,plan);
  expect(run()).toMatchObject({status:"settled",slotId:"slot-0-0",evidenceKind:"synthetic"});
  expect(()=>other.reserve(12000)).toThrow("policy changed");
  plan.campaign = "replacement";
  options.grant.scheduleHash = pin();
  expect(run(12000).status).toBe("wait");
  expect(run(day).status).toBe("settled");
  options.grant.budget.microUsd++;
  expect(()=>run(day+12000)).toThrow("policy changed");
  expect(simulate).toHaveBeenCalledTimes(2);
});

it("requires a full deadline and charges a timed-out attempt without immediate replay",()=>{
  const {options,run,simulate} = setup();
  options.grant.expiresAtMs = 120000;
  expect(run().status).toBe("wait");
  options.grant.expiresAtMs = day;
  simulate.mockReturnValueOnce({elapsedMs:120001,outcome:"answered"});
  expect(run()).toMatchObject({outcome:"timeout",finished:120000});
  expect(run(120000)).toMatchObject({slotId:"slot-0-1"});
});

it("commits before simulation, preserves model failures, halts on a harness failure",()=>{
  const {plan,run,simulate} = setup();
  const state = labSchedule(db,plan);
  let pending = false;
  simulate.mockImplementationOnce(()=>{
    pending = !db.inTransaction && state.history()[0]?.outcome === null;
    return {outcome:"model-failed",elapsedMs:1};
  }).mockImplementationOnce(()=>{throw new Error("sensitive simulator details")});
  expect(run()).toMatchObject({outcome:"model-failed"});
  expect(pending).toBe(true);
  expect(run(12000)).toMatchObject({outcome:"harness-fault"});
  expect(run(24000).status).toBe("halted");
  expect(simulate).toHaveBeenCalledTimes(2);
});

it("preserves retry-after and stops on three throttles",()=>{
  const {run,simulate} = setup();
  simulate.mockReturnValue({outcome:"429",elapsedMs:1,retryAfterMs:20000});
  run();
  expect(run(12000).status).toBe("wait");
  run(21000);
  run(42000);
  expect(run(63000).status).toBe("halted");
  expect(simulate).toHaveBeenCalledTimes(3);
});

function shared() {
  const ctx = setup();
  ctx.options.grant.account = {
    accountHash:"c".repeat(64),requests:72,dailyRequests:36,microUsd:144,quotaUnits:216,
  };
  function target(name: string) {
    ctx.plan.campaign = ctx.plan.pool = "target-" + name;
    ctx.plan.targetHash = ctx.options.simulator.targetHash = name.repeat(64);
    ctx.options.grant.scheduleHash = ctx.pin();
  }
  target("a");
  return {...ctx, target};
}

it.each([{requests:24},{microUsd:48},{quotaUnits:72}])("shares account holds across target pools %o", cap=>{
  const {options,run,target,simulate} = shared();
  Object.assign(options.grant.account!,cap);
  expect(run().status).toBe("settled");
  target("b");
  // Only 23 claims left. The second pool needs 24 to open a window.
  expect(run(12000).status).toBe("budget");
  expect(simulate).toHaveBeenCalledTimes(1);
  expect(db.prepare("SELECT count(*) AS n FROM lab_account_hold_v1").get()).toEqual({n:1});
});

it("preserves account cooldowns, daily limits and binding across workers",()=>{
  const {options,run,simulate,target} = shared();
  options.grant.account!.dailyRequests = 2;
  simulate.mockReturnValueOnce({outcome:"429",elapsedMs:1,retryAfterMs:50000});
  run();
  target("b");
  expect(run(50000).status).toBe("wait");
  expect(run(50001).status).toBe("settled");
  target("a");
  expect(run(80000).status).toBe("wait");
  expect(run(day).status).toBe("settled");
  options.grant.account!.requests++;
  expect(()=>run(day+12000)).toThrow("Account cap changed");
  delete options.grant.account;
  expect(()=>run(day+12000)).toThrow("Account binding changed");
});

it("recovers after a 429 triplet with increasing delays, then stops permanently",()=>{
  const {run,simulate} = shared();
  simulate.mockReturnValue({outcome:"429",elapsedMs:1});
  let now = 0;
  for (const delay of [300000,600000,1200000,0]) {
    for (const offset of [0,12000,24000]) expect(run(now+offset).status).toBe("settled");
    now += 24001 + delay;
    if (delay) expect(run(now-1).status).toBe("wait");
  }
  expect(run(now+day).status).toBe("halted");
  expect(simulate).toHaveBeenCalledTimes(12);
});

it("retains account backoff episodes after reopening the SQLite database", () => {
  const { run, simulate } = shared();
  const dir = mkdtempSync(join(tmpdir(), "lab-account-restart-"));
  const file = join(dir, "shared.sqlite");
  db.close();
  db = new Database(file);
  try {
    simulate.mockReturnValue({ outcome: "429", elapsedMs: 1 });
    for (const now of [0, 12000, 24000]) expect(run(now).status).toBe("settled");
    db.close();
    db = new Database(file);

    const firstResume = 24001 + 300000;
    expect(run(firstResume - 1).status).toBe("wait");
    for (const offset of [0, 12000, 24000]) expect(run(firstResume + offset).status).toBe("settled");
    db.close();
    db = new Database(file);

    const secondResume = firstResume + 24001 + 600000;
    expect(run(secondResume - 1).status).toBe("wait");
    expect(run(secondResume).status).toBe("settled");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses longer retry-after across account targets when the third throttle arrives",()=>{
  const {run,target,simulate} = shared();
  simulate.mockReturnValue({outcome:"429",elapsedMs:1});
  run();
  target("b");
  run(12000);
  simulate.mockReturnValueOnce({outcome:"429",elapsedMs:1,retryAfterMs:640000});
  run(24000);
  target("a");
  expect(run(664000).status).toBe("wait");
  expect(run(664001).status).toBe("settled");
});

it("commits the last account hold before invoking a simulator on another connection",()=>{
  const {plan,options,target,run,simulate} = shared();
  db.close();
  const dir = mkdtempSync(join(tmpdir(),"lab-account-"));
  const file = join(dir,"shared.sqlite");
  db = new Database(file);
  const peer = new Database(file);
  try {
    options.grant.account!.requests = 25;
    target("b");
    const peerPlan = structuredClone(plan);
    const peerOptions = {...options,grant:structuredClone(options.grant),simulator:{...options.simulator}};
    expect(rehearseNext(peer,peerPlan,0,peerOptions).status).toBe("settled");
    target("a");
    for(let i=1;i<=23;i++) expect(run(i*12000).status).toBe("settled");
    let concurrent: string | undefined;
    simulate.mockImplementationOnce(()=>{
      concurrent = rehearseNext(peer,peerPlan,24*12000,peerOptions).status;
      return {elapsedMs:1,outcome:"answered"};
    });
    expect(run(24*12000).status).toBe("settled");
    expect(concurrent).toBe("in-flight");
    expect(rehearseNext(peer,peerPlan,25*12000,peerOptions).status).toBe("budget");
    expect(simulate).toHaveBeenCalledTimes(25);
  } finally {
    peer.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
