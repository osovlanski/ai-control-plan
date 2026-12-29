/** The recheck notice in `GET /api/models` (API 2.69): what it reads from stored runs and lists, and that it changes nothing. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SIZE_TABLE_CHECKS, type SizeTableRecheck } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type AssistantConfig, type ResolvedConfig } from "../src/config.js";
import { DEFAULT_ACCOUNTS } from "../src/modules/accounts.js";
import { openDb, type Db } from "../src/db/index.js";
import { buildServer, type BuiltServer } from "../src/server.js";

const ON = SIZE_TABLE_CHECKS["claude-code"]!.on;
const at = (days: number) => new Date(Date.parse(`${ON}T12:00:00Z`) + days * 86_400_000);
let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer; let clock: Date; let runs = 0;

async function boot(assistants: Record<string, AssistantConfig>) {
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = assistants;
  db = openDb(config.dbPath);
  built = buildServer({ config, db, now: () => clock });
  built.registry.init(); await built.registry.syncAll();
  db.prepare("INSERT INTO tasks (id, goal, envelope, created_at, updated_at) VALUES ('t', 'g', '{}', ?, ?)").run(ON, ON);
}
const FAKE_CLAUDE: AssistantConfig = { provider: "fake", options: { harness: "claude-code", models: [{ id: "opus" }, { id: "sonnet" }] } };
function run(assistant: string, requested: string | null, served: string | null, when: Date, outcome?: "refused" | "worked" | "failed") {
  const id = `r${++runs}`;
  db.prepare("INSERT INTO runs(id, task_id, assistant_id, state, started_at, model_requested, model_resolved) VALUES (?, 't', ?, 'COMPLETED', ?, ?, ?)").run(id, assistant, when.toISOString(), requested, served);
  const event = (seq: number, type: string, payload: object) =>
    db.prepare("INSERT INTO events(run_id, seq, ts, type, payload) VALUES (?, ?, ?, ?, ?)").run(id, seq, when.toISOString(), type, JSON.stringify(payload));
  if (outcome === "refused") event(1, "error", { code: "model_not_in_accessible_catalog" });
  if (outcome) event(2, "run.ended", { ok: outcome === "worked" });
}
async function tables(): Promise<SizeTableRecheck[]> {
  const res = await built.app.inject({ method: "GET", url: "/api/models", headers: { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret}` } });
  expect(res.statusCode).toBe(200);
  return (res.json() as { sizeTables: SizeTableRecheck[] }).sizeTables;
}
const row = (all: SizeTableRecheck[], harness: string, size: string) => all.find((t) => t.harness === harness)!.rows.find((r) => r.size === size)!;

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "size-recheck-")); clock = at(2); });
afterEach(async () => {
  await built.orchestrator.shutdown(); await built.app.close(); db.close();
  rmSync(home, { recursive: true, force: true });
});

it("reads what the latest run of each row was served, and not a run from before the check or of a model a person picked", async () => {
  await boot({ c: FAKE_CLAUDE });
  run("c", "sonnet", "claude-sonnet-5-5", at(-3));
  run("c", "claude-opus-5-5", "claude-opus-5-5", at(1));
  expect(row(await tables(), "claude-code", "small")).toMatchObject({ selector: "sonnet", recheck: [], unknown: ["served-model", "newer-version"] });
  expect(row(await tables(), "claude-code", "normal")).toMatchObject({ selector: null, recheck: [], unknown: ["served-model", "newer-version", "still-offered"] });

  run("c", "sonnet", "claude-sonnet-5-7", at(1));
  run("c", "opus", "claude-opus-5-6", at(0));
  run("c", null, "claude-opus-5-7", at(1)); // named no model: the default
  const before = db.prepare("SELECT total_changes() AS n").get();
  const all = await tables();
  expect(row(all, "claude-code", "small").recheck).toEqual([{ reason: "served-model-changed", model: "claude-sonnet-5-7" }]);
  for (const size of ["normal", "hard"]) expect(row(all, "claude-code", size).recheck).toEqual([{ reason: "served-model-changed", model: "claude-opus-5-7" }]);
  expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);

  run("c", "sonnet", "claude-sonnet-5-6", at(1.5)); // it moved back
  run("c", "sonnet", null, at(1.6)); // and a run that says nothing hides nothing
  expect(row(await tables(), "claude-code", "small").recheck.map((r) => r.reason)).toEqual(["newer-version-offered"]);
});

it("marks a fixed Codex id that the account refused or that left the list", async () => {
  await boot({ x: { provider: "fake", options: { harness: "codex", models: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.3-sol" }] } } });
  run("x", "gpt-6.2-sol", null, at(1), "refused");
  const all = await tables();
  expect(all.map((t) => t.harness)).toEqual(["codex"]);
  expect(row(all, "codex", "small").recheck).toEqual([{ reason: "model-gone" }]);
  expect(row(all, "codex", "normal").recheck).toEqual([{ reason: "newer-version-offered", model: "gpt-6.3-sol" }, { reason: "model-gone" }]);

  run("x", "gpt-6.2-sol", null, at(1.2), "failed"); // failed for another reason: it proves nothing
  expect(row(await tables(), "codex", "hard").recheck.map((r) => r.reason)).toContain("model-gone");
  run("x", "gpt-6.2-sol", null, at(1.4), "worked"); // Codex never says what it served
  for (const size of ["normal", "hard"]) {
    expect(row(await tables(), "codex", size)).toMatchObject({ recheck: [{ reason: "newer-version-offered" }], unknown: ["served-model"] });
  }
  run("x", "gpt-6.2-sol", null, at(1.6), "refused");
  expect(row(await tables(), "codex", "hard").recheck.map((r) => r.reason)).toContain("model-gone");
});

it("takes the operator's record of the account's list while it is fresh", async () => {
  await boot({ x: { provider: "openai", accountKind: "subscription", options: { models: [{ id: "gpt-6-luna" }, { id: "gpt-6.2-sol" }] },
    accountCatalog: { account: "own", accountKind: "subscription", runAs: "plane", observedAt: at(0).toISOString(), expiresAt: at(3).toISOString(), models: ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.4-sol"] } } });
  config.accounts = { ...DEFAULT_ACCOUNTS, groups: { own: { provider: "openai", limit: 1, members: [{ assistant: "x", runAs: "plane" }] } } };
  const normal = row(await tables(), "codex", "normal");
  config.assistants.x!.accountCatalog!.models = [];
  for (const r of (await tables())[0]!.rows) expect(r.recheck).toEqual([{ reason: "model-gone" }]); // the account offers nothing
  clock = at(4);
  const later = row(await tables(), "codex", "normal");
  expect([normal.recheck, later.recheck, later.unknown]).toEqual([[{ reason: "newer-version-offered", model: "gpt-6.4-sol" }], [], ["served-model", "newer-version"]]);
});

it("marks an old check, and leaves out a table no enabled assistant uses", async () => {
  await boot({ c: FAKE_CLAUDE, other: { provider: "fake", options: { harness: "cursor" } } });
  clock = at(61);
  const all = await tables();
  expect(all.map((t) => [t.harness, t.checkedOn])).toEqual([["claude-code", ON]]);
  for (const r of all[0]!.rows) expect(r.recheck).toEqual([{ reason: "check-too-old" }]);
  db.prepare("UPDATE assistants SET operator_state = 'disabled' WHERE id = 'c'").run();
  expect(await tables()).toEqual([]);
});
