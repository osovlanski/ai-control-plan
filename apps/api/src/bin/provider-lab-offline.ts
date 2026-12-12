// pnpm --filter @agent-plane/api exec node --import tsx src/bin/provider-lab-offline.ts [--state-dir DIR]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { fakeOperatorRecords } from "../../../../packages/core/test/fixtures/operator-records.js";
import { holdMicros, runOfflineLab } from "../provider-lab/offline.js";

const { values } = parseArgs({ options: { "state-dir": { type: "string" } } });
const dir = values["state-dir"];
if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
const db = new Database(dir ? join(dir, "operator-offline.sqlite") : ":memory:");
try {
  const { target, trial, verified, advertised, blocked, denied } = fakeOperatorRecords();
  // Keep a denial in the same batch without suppressing the permitted account.
  const other = { ...target, accountGroup: "group-b" };
  const { trialId, taskKind, suiteVersion, fixtureId, requestedEffort } = trial;
  const scope = { target, taskKind, suiteVersion, fixtureId, requestedEffort };
  const asOf = verified.observedAt;
  const results = runOfflineLab(db, [
    { ...scope, trialId },
    { ...scope, trialId: "denied", target: other },
    { ...scope, trialId: "advertised", target: advertised.target },
    { ...scope, trialId: "blocked", target: blocked.target },
    { ...scope, trialId: "effort", requestedEffort: "high" },
  ], [verified, advertised, blocked, { ...denied, target: other }], {
    approved: true, scope, expiresAtMs: Date.parse(verified.expiresAt),
    dailyRequests: 1, dailySpendMicros: holdMicros,
  }, Date.parse(asOf));
  console.log(JSON.stringify({ mode: "offline", asOf, results }, null, 2));
} finally {
  db.close();
}
