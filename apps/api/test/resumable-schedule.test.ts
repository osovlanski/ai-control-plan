import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { labSchedule, type LabSchedule } from "../src/provider-lab/resumable-schedule.js";
import { scheduleFixture } from "./fixtures/lab-schedule.js";

const day = 86400000, hour = day/24;
function reserve(s:ReturnType<typeof labSchedule>, now:number) {
  const result = s.reserve(now);
  if (result.status !== "reserved") throw new Error(result.status);
  return result.reservation;
}
function run(plan:LabSchedule = scheduleFixture()) {
  return labSchedule(new Database(":memory:"), plan);
}

it("survives restart and competing workers without reissuing an unknown reservation",()=>{
  const dir = mkdtempSync(join(tmpdir(),"lab-schedule-"));
  const path = join(dir,"scratch.db");
  const a = new Database(path), b = new Database(path);
  try {
    const x = labSchedule(a,scheduleFixture()), y = labSchedule(b,scheduleFixture());
    const first = reserve(x,0);
    a.close();
    expect(y.reserve(12000).status).toBe("in-flight");
    expect(reserve(y,first.deadlineMs).slotId).toBe("slot-0-1");
    expect(y.history()[0]?.outcome).toBe("unknown");
    expect(()=>y.finish(first.claim,120001,"answered")).toThrow();
    expect(()=>labSchedule(b,{...scheduleFixture(),targetHash:"c".repeat(64)})).toThrow();
    expect(()=>labSchedule(b,{...scheduleFixture("G"),campaign:"coding"})).toThrow("Incompatible");
    expect(()=>b.transaction(()=>y.reserve(200000))()).toThrow();
  } finally {
    if(a.open) a.close();
    b.close();
    rmSync(dir,{recursive:true});
  }
});

it("honors cooldown, paces starts and halts on three consecutive rate errors",()=>{
  const s = run();
  s.finish(reserve(s,0).claim,1000,"429",30000);
  expect(s.reserve(30000).status).toBe("wait");
  s.finish(reserve(s,31000).claim,31500,"503");
  expect(s.reserve(42999).status).toBe("wait");
  s.finish(reserve(s,43000).claim,44000,"429");
  expect(s.reserve(day).status).toBe("halted");
  expect(s.history()).toHaveLength(3);
});

it("charges every retry after primary and refuses an underfunded third window",()=>{
  const s = run();
  for(let i=0;i<24;i++){
    const t = i * 12000;
    const claim = reserve(s,t);
    expect(claim.pass).toBe(1);
    s.finish(claim.claim,t,i%2 ? "model-failed":"timeout");
  }
  expect(s.reserve(500000).status).toBe("wait");
  for(let i=0;i<12;i++){
    const t = 600000+i*12000;
    const claim = reserve(s,t);
    expect(claim).toMatchObject({pass:2,slotId:"slot-0-"+(i*2)});
    s.finish(claim.claim,t,"provider-error");
  }
  expect(s.history()).toHaveLength(36);
  expect(s.reserve(day).status).toBe("wait");
  for(let i=0;i<24;i++){
    const t = day+hour+i*12000;
    s.finish(reserve(s,t).claim,t,"answered");
  }
  expect(s.reserve(2*day+2*hour).status).toBe("budget");
  expect(s.coverage(2*day)[0]).toMatchObject({scheduled:24,attempted:24,retries:12,distinct:24});
});

it("can complete three independent windows and enforces daily and overall pool caps",()=>{
  const db = new Database(":memory:");
  const s = labSchedule(db,scheduleFixture());
  const other = labSchedule(db,{...scheduleFixture(),campaign:"other"});
  for(let w=0;w<3;w++){
    for(let i=0;i<24;i++){
      const t = w*(day+hour)+i*12000;
      s.finish(reserve(s,t).claim,t,"answered");
    }
  }
  expect(s.reserve(4*day).status).toBe("complete");
  expect(other.reserve(4*day).status).toBe("budget");
  expect(s.history()).toHaveLength(72);
  db.close();
});

it("limits primary and retry attempts per UTC day and tracks abandoned windows",()=>{
  const s = run();
  for(let i=0;i<36;i++){
    const now = i*60000 + (i>=24 ? 300000 : 0);
    s.finish(reserve(s,now).claim,now,"provider-error");
  }
  expect(s.reserve(4000000).status).toBe("wait");
  expect(s.reserve(3*day).status).toBe("abandoned");
  const t = run();
  t.finish(reserve(t,0).claim,1,"answered");
  expect(t.coverage(day)[0]).toMatchObject({status:"incomplete",unattempted:23});
  expect(t.coverage(3*day)[0]?.status).toBe("abandoned");
});

it("resumes without reseeding, invalid schedules and harness failures stop work",()=>{
  const s = run();
  s.finish(reserve(s,0).claim,1,"answered");
  for(let i=1;i<24;i++){
    const t = day + i*12000;
    s.finish(reserve(s,t).claim,t,"answered");
  }
  expect(s.coverage(day+hour)[0]?.status).toBe("resumed");
  const bad = scheduleFixture();
  bad.windows[0]![1]!.family = "family-0";
  expect(()=>run(bad)).toThrow("Unbalanced");
  const broken = run();
  broken.finish(reserve(broken,0).claim,1,"harness-fault");
  expect(broken.reserve(day).status).toBe("halted");
});

it.each(["S","G","A-native","A-common"] as const)("preserves coding %s slot IDs and counts", track=>{
  const plan = scheduleFixture(track);
  const s = run(plan);
  plan.windows.flat().forEach((slot,i)=>{
    const claim = reserve(s,i);
    expect(claim.slotId).toBe(slot.slotId);
    s.finish(claim.claim,i,"answered");
  });
  expect(s.reserve(500).status).toBe("complete");
});
