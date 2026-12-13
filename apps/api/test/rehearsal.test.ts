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
