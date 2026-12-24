/**
 * Model split slice 2b (API 2.46): POST /api/operator/preview scores each part with K13 in shadow.
 * A ranked part carries a proposal, a near tie reports no clear winner, and the router's own hard
 * filters still decide which assistants can be proposed. Nothing is written.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AA_NORMALIZATION_VERSION, type ModelRecommendation } from "@agent-plane/core";
import { credentialPath, readCredential } from "../src/auth/credential-file.js";
import { loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import type { CatalogObservation, CatalogSource } from "../src/modules/model-catalog.js";
import { operatorPreview } from "../src/modules/operator-preview.js";
import { buildServer, type BuiltServer } from "../src/server.js";

let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer | undefined;
const clock = new Date("2030-01-01T00:00:00Z");
const now = () => clock;
const OBSERVED = "2029-12-31T00:00:00.000Z";

function benchmarks(rows: Array<{ modelId: string; score: number }>, dimension: "coding" | "general" = "general"): CatalogSource {
  return {
    name: "test-benchmark",
    collect: async () => ({
      observations: rows.map((row): CatalogObservation => {
        const provenance = {
          source: "external:artificial-analysis" as const, tier: "external-benchmark" as const, observedAt: OBSERVED,
          benchmark: { release: "intelligence-index-4.3", category: dimension }, normalizationVersion: AA_NORMALIZATION_VERSION, attribution: "test",
        };
        return {
          modelId: row.modelId, provider: "fake", provenance,
          benchmarks: [{ dimension, normalized: row.score, raw: { metric: `test-${dimension}-index`, value: row.score * 100, unit: "index-0-100" },
            sourceModelId: row.modelId, normalizationVersion: AA_NORMALIZATION_VERSION, provenance, freshness: "fresh" as const }],
        };
      }),
    }),
  };
}

async function boot(assistants: ResolvedConfig["assistants"], sources: CatalogSource[]) {
  home = mkdtempSync(join(tmpdir(), "preview-models-"));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = assistants;
  config.models.selection.baseConfigAttestedAt = new Date(clock.getTime() - 86_400_000).toISOString();
  db = openDb(config.dbPath);
  built = buildServer({ config, db, now, modelCatalogSources: sources });
  built.registry.init();
  await built.registry.syncAll();
  await built.modelCatalog.refresh();
  await built.app.ready();
}
afterEach(async () => { await built?.app.close(); built = undefined; db?.close(); if (home) rmSync(home, { recursive: true, force: true }); });

const preview = async (goal: string) => {
  const auth = { authorization: `Bearer ${readCredential(credentialPath(config.dir)).secrets.at(-1)!.secret}` };
  const r = await built!.app.inject({ method: "POST", url: "/api/operator/preview", headers: auth, payload: { goal } });
  return { status: r.statusCode, body: r.json() as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
const GOAL = "Implement the quota helper, add regression tests, review the diff";

describe("operator preview model proposals (2.46)", () => {
  it("proposes the one model that has evidence for every part, dates the evidence and writes nothing", async () => {
    await boot({ "fake-a": { provider: "fake" } }, [benchmarks([{ modelId: "fake-1", score: 0.8 }])]);
    const before = [count("tasks"), count("runs"), count("routing_decisions")];
    const r = await preview(GOAL);
    expect(r.status).toBe(200);
    expect(r.body.phases.map((p: { id: string; modelStatus: string; proposal: unknown }) => [p.id, p.modelStatus, p.proposal])).toEqual([
      ["code", "ranked", { assistantId: "fake-a", model: "fake-1", effort: "high" }],
      ["tests", "ranked", { assistantId: "fake-a", model: "fake-1", effort: "medium" }],
      ["review", "ranked", { assistantId: "fake-a", model: "fake-1", effort: "medium" }],
    ]);
    expect(r.body.evidenceAsOf).toBe(OBSERVED);
    expect([count("tasks"), count("runs"), count("routing_decisions")]).toEqual(before);
  });

  it("never proposes an assistant the router's hard filters exclude", async () => {
    await boot({ "fake-a": { provider: "fake" }, "fake-b": { provider: "fake" } }, [benchmarks([{ modelId: "fake-1", score: 0.8 }])]);
    db.prepare("UPDATE assistants SET operator_state = 'disabled' WHERE id = 'fake-a'").run();
    const r = await preview(GOAL);
    expect(r.body.phases.map((p: { proposal: { assistantId: string } | null }) => p.proposal?.assistantId)).toEqual(["fake-b", "fake-b", "fake-b"]);
  });

  it("reports no clear winner, with no proposal, when two candidates tie", async () => {
    await boot({ "fake-a": { provider: "fake" }, "fake-b": { provider: "fake" } }, [benchmarks([{ modelId: "fake-1", score: 0.8 }])]);
    const r = await preview(GOAL);
    expect(r.body.phases.map((p: { modelStatus: string; proposal: unknown }) => [p.modelStatus, p.proposal])).toEqual([
      ["no-clear-winner", null], ["no-clear-winner", null], ["no-clear-winner", null],
    ]);
    expect(r.body.evidenceAsOf).toBeNull();
  });

  it("uses a coding score for code and tests only; review waits for a general one", async () => {
    await boot({ "fake-a": { provider: "fake" } }, [benchmarks([{ modelId: "fake-1", score: 0.8 }], "coding")]);
    const r = await preview(GOAL);
    expect(r.body.phases.map((p: { id: string; modelStatus: string }) => [p.id, p.modelStatus])).toEqual([["code", "ranked"], ["tests", "ranked"], ["review", "no-evidence"]]);
  });

  it("answers no evidence when nothing scores", async () => {
    await boot({ "fake-a": { provider: "fake" } }, []);
    const r = await preview(GOAL);
    expect(r.body.phases.every((p: { modelStatus: string; proposal: unknown }) => p.modelStatus === "no-evidence" && p.proposal === null)).toBe(true);
  });
});

describe("operatorPreview with a recommender", () => {
  const rec = (totals: Array<[string, number]>): ModelRecommendation => ({
    classification: { weights: { coding: 1, speed: 0, cost: 0 } },
    candidates: totals.map(([label, total]) => ({ label, assistantId: label.split("/")[0], selector: label.split("/")[1], eligible: true, total, evidenceCoverage: 1, dimensions: [{ dimension: "coding", score: total }], filterFailures: [], advisories: [] })),
  }) as unknown as ModelRecommendation;

  it("keeps a withheld part withheld and never asks the recommender about it", () => {
    const asked: string[] = [];
    const out = operatorPreview("Implement the quota helper and review it", clock.getTime(), (intent) => { asked.push(intent.goal); return rec([["claude/opus", 0.9]]); });
    expect(out.single).toMatchObject({ modelStatus: "withheld-classification", proposal: null });
    expect(asked.some(g => g === "Implement the quota helper and review it")).toBe(false);
  });

  it("ranks a clear lead and holds back a near tie", () => {
    const clear = operatorPreview("Implement the quota helper", clock.getTime(), () => rec([["claude/opus", 0.86], ["claude/sonnet", 0.79]]));
    expect(clear.single).toMatchObject({ modelStatus: "ranked", proposal: { assistantId: "claude", model: "opus" } });
    const close = operatorPreview("Implement the quota helper", clock.getTime(), () => rec([["claude/opus", 0.786], ["claude/sonnet", 0.784]]));
    expect(close.single).toMatchObject({ modelStatus: "no-clear-winner", proposal: null });
    const none = operatorPreview("Implement the quota helper", clock.getTime(), () => undefined);
    expect(none.single).toMatchObject({ modelStatus: "no-evidence", proposal: null });
  });

  it("needs quality evidence for code, tests and review, not for docs", () => {
    const fast = { classification: { weights: { coding: 0.5, speed: 0.25, cost: 0.25 } }, candidates: [{ label: "claude/haiku", assistantId: "claude", selector: "haiku", eligible: true, total: 0.8, evidenceCoverage: 0.5,
      dimensions: [{ dimension: "coding" }, { dimension: "speed", score: 0.9 }, { dimension: "cost", score: 0.7 }] }] } as unknown as ModelRecommendation;
    const out = operatorPreview("Implement the quota helper, add tests, review the implementation and write a short release note", clock.getTime(), () => fast);
    expect(out.phases.map(p => [p.id, p.modelStatus])).toEqual([["code", "no-evidence"], ["tests", "no-evidence"], ["review", "no-evidence"], ["docs", "ranked"]]);
  });
});
