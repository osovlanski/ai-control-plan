// pnpm --filter @agent-plane/api exec node --import tsx src/bin/operator-discovery-lab.ts [--state-dir DIR]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import fixture from "../../test/fixtures/operator-model-discovery.json" with { type: "json" };
import { runDiscoveryLab } from "../provider-lab/discovery-offline.js";
import { holdMicros, type OfflinePolicy } from "../provider-lab/offline.js";

// Fixed synthetic approval, independent of the inventory and discovery verdicts.
const policy: OfflinePolicy = {
  approved: true, expiresAtMs: Date.parse("2026-12-12T14:00:00.000Z"),
  dailyRequests: 1, dailySpendMicros: holdMicros,
  scope: {
    target: {
      version: 1, workspace: "fixture", provider: "openai", assistantId: "fake-codex", accountGroup: "codex-a",
      accountKind: "subscription", runAs: "plane", selector: "gpt-6.2-sol",
      loginRevision: "fixture-login-1", runtimeRevision: "fixture-runtime-1",
    },
    taskKind: "coding", suiteVersion: "suite-1", fixtureId: "fixture-1", requestedEffort: null,
  },
};

const { values } = parseArgs({ options: { "state-dir": { type: "string" } } });
const dir = values["state-dir"];
if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
const db = new Database(dir ? join(dir, "operator-offline.sqlite") : ":memory:");
try {
  const report = runDiscoveryLab(db, fixture, policy, Date.parse("2026-12-12T13:00:00.000Z"));
  console.log(JSON.stringify(report, null, 2));
} finally {
  db.close();
}
