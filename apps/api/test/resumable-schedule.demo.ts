import Database from "better-sqlite3";
import { labSchedule } from "../src/provider-lab/resumable-schedule.js";
import { scheduleFixture } from "./fixtures/lab-schedule.js";

const db = new Database(":memory:");
try {
  const plan = scheduleFixture();
  const start = labSchedule(db, plan);
  const first = start.reserve(0);
  if (first.status !== "reserved") throw new Error(first.status);
  start.finish(first.reservation.claim, 1000, "429", 30000);
  const resumed = labSchedule(db, plan);
  console.log(JSON.stringify({ synthetic:true, duringCooldown:resumed.reserve(12000),
    next:resumed.reserve(31000), coverage:resumed.coverage(31000) }, null, 2));
} finally {
  db.close();
}
