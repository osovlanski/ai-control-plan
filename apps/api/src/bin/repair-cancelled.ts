// Explicit offline repair only. No boot hook, migrations, provider or task restart.
import Database from "better-sqlite3";
import { loadConfig } from "../config.js";
import { acquirePlaneLock, waitForPre060Planes } from "../plane-lock.js";
import { repairCancelled } from "../repair-cancelled.js";

const args = process.argv.slice(2);
const apply = args[0] === "--apply";
if (apply) args.shift();
if (!args.length || args.some(id => !/^AG-[a-zA-Z0-9_-]+$/.test(id))) {
  throw new Error("Usage: node --import tsx src/bin/repair-cancelled.ts [--apply] AG-... [AG-...]");
}
const config = loadConfig(process.env, { checkOnly: true });
const lock = apply ? acquirePlaneLock(config.dir) : undefined;
try {
  const db = new Database(config.dbPath, { fileMustExist: true, readonly: !apply });
  try {
    if (apply) await waitForPre060Planes(db);
    const rows = repairCancelled(db, args, apply);
    console.log(JSON.stringify({ workspace: config.workspace, apply, count: rows.length,
      approvals: rows.map(({ taskId, sessionId, approvalId }) => ({ taskId, sessionId, approvalId })) }));
  } finally { db.close(); }
} finally { lock?.release(); }
