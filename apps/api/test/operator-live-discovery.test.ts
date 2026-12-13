import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { discoverLocalModels } from "../src/modules/operator-live-discovery.js";
import { runDiscoveryLab } from "../src/provider-lab/discovery-offline.js";
import { syntheticFixture } from "../src/provider-lab/offline.js";

const scope = {
  version: 1, workspace: "fixture", provider: "openai", assistantId: "fake-codex", accountGroup: "group-a",
  accountKind: "subscription", runAs: "plane", loginRevision: "login-1", runtimeRevision: "0.177.3",
};
const now = Date.parse("2026-12-12T16:30:00.000Z");
const secret = "FAKE-private-not-real";
const model = { slug: "gpt-6.3-astra", visibility: "list", base_instructions: secret,
  supported_reasoning_levels: [{ effort: "ultra", description: secret }, { effort: "low" }] };
const cache = { fetched_at: "2026-12-12T16:22:21.123456789Z", models: [model] };
let dir: string;
function put(name: string, data: unknown) { writeFileSync(join(dir, name), JSON.stringify(data)); }
function inventory(previous: unknown[] = []) { put("operator-inventory.json", { scope, previous }); }
function scan() { return discoverLocalModels(dir, dir, now); }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "live-discovery-"));
  inventory();
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

it("emits only scoped advertisements and keeps both cache and CLI-only evidence out of the lab", () => {
  put("models_cache.json", { ...cache, models: [model, model, { visibility: "hide", slug: secret }] });
  const result = scan();
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(result.report.added).toHaveLength(1);
  const row = result.report.added[0]!;
  expect(row.observations[0]).toMatchObject({ observedAt: "2026-12-12T16:22:21.123Z", access: "unknown",
    launch: "unknown", effortSource: "advertised", supportedEfforts: ["low", "ultra"] });
  const db = new Database(":memory:");
  try {
    const policy = { approved: true, scope: { target: row.target, ...syntheticFixture, requestedEffort: null },
      expiresAtMs: now + 1000, dailyRequests: 1, dailySpendMicros: 1000 };
    const cli = { ...row.observations[0], source: "same-login-run", access: "verified", evidenceId: "cli" };
    for (const observations of [[], [cli]]) {
      const report = runDiscoveryLab(db, { ...result.batch, observations }, policy, now);
      expect(report.results[0]).toMatchObject({ reason: "unknown", reservedMicros: 0 });
    }
  } finally { db.close(); }
  inventory([row.target, { ...scope, selector: "gpt-6.2-sol" }]);
  expect(scan().report.unchanged).toEqual([row]);
  expect(scan().report.removed.map(t => t.selector)).toEqual(["gpt-6.2-sol"]);
});

it("reads the Claude manifest without looking for a Codex home", () => {
  put("operator-inventory.json", { scope: { ...scope, provider: "anthropic", assistantId: "fake-claude" },
    previous: [], observedAt: cache.fetched_at, selectors: ["sonnet", "opus", "opus"] });
  const output = discoverLocalModels(dir, undefined, now);
  expect(output.report.added.map(row => row.target.selector)).toEqual(["opus", "sonnet"]);
  expect(output.report.added.every(row => row.evidence === "unknown")).toBe(true);
  expect(scan).toThrow();
});

it.each(["2026-12-11T16:30:00Z", "2026-12-13T00:00:00Z", "2026-02-30T00:00:00Z", null])(
  "rejects stale, future or malformed timestamps (%s)", fetched_at => {
    put("models_cache.json", { ...cache, fetched_at });
    expect(scan).toThrow();
  });

it("refuses cross-account prior targets and incomplete or ambiguous listings", () => {
  put("models_cache.json", cache);
  inventory([{ ...scope, selector: model.slug, accountGroup: "other" }]);
  expect(scan).toThrow(/scope/);
  inventory();
  for (const models of [[], [{ ...model, visibility: "other" }], [model, { ...model, supported_reasoning_levels: [] }]]) {
    put("models_cache.json", { ...cache, models });
    expect(scan).toThrow();
  }
});

it("rejects missing or linked cache files without leaking paths or content", () => {
  expect(scan).toThrow();
  put("auth.json", { secret });
  symlinkSync(join(dir, "auth.json"), join(dir, "models_cache.json"));
  expect(scan).toThrow("Missing, unsafe or unreadable models_cache.json");
});

it("drives the read-only CLI with fresh data and redacts parse failures", () => {
  const run = () => spawnSync(process.execPath, ["--import", "tsx", "src/bin/operator-live-discovery.ts", dir, dir], { encoding: "utf8" });
  const data = { ...cache, fetched_at: new Date().toISOString() };
  put("models_cache.json", data);
  const result = run();
  expect(result.status).toBe(0);
  expect(result.stdout).not.toContain(secret);
  expect(JSON.parse(result.stdout).report.added[0].evidence).toBe("unknown");
  expect(readFileSync(join(dir, "models_cache.json"), "utf8")).toBe(JSON.stringify(data));
  expect(readdirSync(dir).sort()).toEqual(["models_cache.json", "operator-inventory.json"]);
  writeFileSync(join(dir, "models_cache.json"), secret);
  const bad = run();
  expect(bad.status).toBe(1);
  expect(bad.stdout).toBe("");
  expect(bad.stderr).toBe("Missing, unsafe or unreadable models_cache.json\n");
});

it("retains Fable, full model IDs and context variants as distinct unverified targets", () => {
  const claude = { ...scope, provider: "anthropic", assistantId: "fake-claude" };
  const selectors = ["fable", "fable[1m]", "opus[1m]", "sonnet[1m]", "claude-fable-5-2", "claude-opus-5-5[1m]"];
  const manifest = { scope: claude, observedAt: cache.fetched_at, selectors,
    previous: [{ ...claude, selector: "fable[1m]" }] };
  put("operator-inventory.json", manifest);
  const result = discoverLocalModels(dir, undefined, now);
  expect(result.complete).toBe(true);
  expect(result.report.unchanged.map(row => row.target.selector)).toEqual(["fable[1m]"]);
  const rows = [...result.report.unchanged, ...result.report.added];
  expect(rows.map(row => row.target.selector).sort()).toEqual(selectors.sort());
  expect(rows.every(row => row.evidence === "unknown")).toBe(true);

  put("operator-inventory.json", { ...manifest, selectors: ["fable", "opus[2m]", secret] });
  const partial = discoverLocalModels(dir, undefined, now);
  expect(partial).toMatchObject({ complete: false, batch: null, skipped: { unknownSelector: 2 },
    report: { removed: [], added: [{ target: { selector: "fable" } }] } });
  expect(JSON.stringify(partial)).not.toContain(secret);
});

it("binds an optional cache version and reports only supported advertised defaults outside evidence", () => {
  const row = { ...model, default_reasoning_level: "low" };
  put("models_cache.json", { ...cache, client_version: scope.runtimeRevision, models: [row, row] });
  const result = scan();
  expect(result.advertisedDefaults).toEqual([{ target: { ...scope, selector: model.slug }, effort: "low" }]);
  expect(result.report.added[0]?.evidence).toBe("unknown");
  put("models_cache.json", { ...cache, models: [{ ...row, default_reasoning_level: secret }] });
  expect(scan().advertisedDefaults).toEqual([]);
  expect(scan().batch).toEqual(result.batch);
  put("models_cache.json", { ...cache, models: [row, { ...row, default_reasoning_level: "ultra" }] });
  expect(scan).toThrow(/Conflicting/);
  for (const client_version of [null, "0.177.4", secret]) {
    put("models_cache.json", { ...cache, client_version });
    expect(scan).toThrow("Codex cache runtime revision mismatch");
  }
});

it("reports partial discovery without leaking unknown rows, removing entries or feeding a batch", () => {
  inventory([{ ...scope, selector: "gpt-6.2-sol" }]);
  put("models_cache.json", { ...cache, models: [model, { visibility: "list", slug: "gpt-reserve" },
    { visibility: "hide", slug: secret }, { visibility: secret, slug: "gpt-6.2-sol" }] });
  const result = scan();
  expect(result).toMatchObject({ complete: false, batch: null, skipped: { unknownSelector: 1, unknownVisibility: 1 },
    report: { removed: [], added: [{ target: { selector: model.slug } }] } });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(result)).not.toContain("gpt-reserve");
});
