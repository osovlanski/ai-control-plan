import { isOperatorObservation, jcs, operatorEvidence } from "@agent-plane/core";
import { describe, expect, it } from "vitest";
import { discoverOperatorModels } from "../src/modules/operator-model-discovery.js";
import fixture from "./fixtures/operator-model-discovery.json";

const codex = fixture.observations[0]!;
const now = Date.parse(fixture.asOf);

describe("offline Operator V2 discovery", () => {
  it("diffs the full target inventory and preserves account and lane evidence", () => {
    const report = discoverOperatorModels(fixture);
    expect(report.mode).toBe("offline-dry-run");
    expect(report.asOf).toBe(fixture.asOf);
    expect(report.unsupportedProviders).toEqual(["bedrock"]);
    expect(report.removed.map(target => target.selector)).toEqual(["sonnet"]);
    expect(report.unchanged.map(({ target, evidence }) => [target.selector, target.accountGroup, evidence])).toEqual([
      ["opus", "claude-a", "verified"],
      ["gpt-6.2-sol", "codex-a", "verified"],
    ]);
    const astra = report.added.find(({ target }) => target.selector === "gpt-6.3-astra" && target.runAs === "plane")!;
    const agent = report.added.find(({ target }) => target.selector === "gpt-6.3-astra" && target.runAs === "agent")!;
    const denied = report.added.find(({ target }) => target.accountGroup === "codex-b")!;
    expect(report.added).toHaveLength(3);
    expect(astra.evidence).toBe("unknown");
    expect(astra.observations).toMatchObject([{ source: "cli-cache", supportedEfforts: ["high", "ultra"] }]);
    expect(operatorEvidence(astra.target, astra.observations, now, "high")).toBe("unknown");
    expect(agent.evidence).toBe("blocked");
    expect(agent.observations).toMatchObject([{ blockers: ["approval-mode", "partial-profile", "agent-user"] }]);
    expect(denied.target.selector).toBe("gpt-6.2-sol");
    expect(denied.evidence).toBe("denied");
    expect(denied.observations.map(row => row.source)).toEqual(["cli-cache", "provider-denial"]);
    expect([...report.added, ...report.unchanged].flatMap(row => row.observations).every(isOperatorObservation)).toBe(true);
  });

  it("retains same-login CLI access at low without claiming Plane launch or agent access", () => {
    const cache = discoverOperatorModels(fixture).added.find(row =>
      row.target.selector === "gpt-6.3-astra" && row.target.runAs === "plane")!.observations[0]!;
    // Synthetic evidence of a CLI run outside Plane. Runtime settings do not establish provider-reported effort.
    const cli = {
      ...cache, evidenceId: "codex-cli-only", source: "same-login-run", access: "verified",
      launch: "unknown", supportedEfforts: ["low"], effortSource: "runtime",
    };
    const report = discoverOperatorModels({ ...fixture, observations: [...fixture.observations, cli] });
    const plane = report.added.find(row => row.target.selector === cache.target.selector && row.target.runAs === "plane")!;
    expect(plane.observations).toContainEqual(cli);
    expect(plane.evidence).toBe("unknown");
    expect(operatorEvidence(plane.target, plane.observations, now, "low")).toBe("unknown");
    const agent = report.added.find(row => row.target.selector === cache.target.selector && row.target.runAs === "agent")!;
    expect(agent.evidence).toBe("blocked");
    expect(agent.observations).not.toContainEqual(cli);
  });

  it("deduplicates repeat fixtures and produces a stable snapshot diff", () => {
    const expected = discoverOperatorModels(fixture);
    const repeated = discoverOperatorModels({
      ...fixture,
      previous: [...fixture.previous].reverse(),
      fixtures: [...fixture.fixtures, ...fixture.fixtures].reverse().map(provider => ({
        ...provider, advertisements: [...provider.advertisements].reverse(),
      })),
      observations: [...fixture.observations, ...fixture.observations].reverse(),
    });
    expect(jcs(repeated)).toBe(jcs(expected));
    const prior = [...expected.added, ...expected.unchanged].map(row => row.target);
    expect(discoverOperatorModels({ ...fixture, previous: prior })).toMatchObject({
      added: [], removed: [], unchanged: expect.arrayContaining([...expected.added, ...expected.unchanged]),
    });
    expect(expected.unchanged.find(({ target }) => target.accountGroup === "codex-a")?.observations.map(row => row.evidenceId))
      .toEqual(["codex-a-cache", "codex-a-run"]);
  });

  it("represents a changed login as a new target and drops former access evidence", () => {
    const refreshed = discoverOperatorModels({
      ...fixture,
      fixtures: fixture.fixtures.map(provider => ({
        ...provider,
        advertisements: provider.advertisements.map(row => row.evidenceId === "codex-a-cache"
          ? { ...row, target: { ...row.target, loginRevision: "fixture-login-2" } }
          : row),
      })),
    });
    const row = refreshed.added.find(({ target }) => target.loginRevision === "fixture-login-2");
    expect(row?.evidence).toBe("unknown");
    expect(row?.observations.map(observation => observation.evidenceId)).toEqual(["codex-a-cache"]);
    expect(refreshed.removed).toContainEqual(codex.target);
  });

  it.each([
    { target: { ...codex.target, runAs: "agent" } },
    { target: { ...codex.target, accountKind: "api" } },
    { target: { ...codex.target, runtimeRevision: "fixture-runtime-2" } },
    { observedAt: "2026-12-12T13:00:00.001Z" },
    { expiresAt: fixture.asOf },
  ])("excludes stale or mismatched evidence %#", change => {
    const report = discoverOperatorModels({ ...fixture, observations: [{ ...codex, ...change }] });
    const model = report.unchanged.find(({ target }) => target.accountGroup === "codex-a");
    expect(model?.evidence).toBe("unknown");
    expect(model?.observations.map(row => row.evidenceId)).toEqual(["codex-a-cache"]);
  });

  it("honors a current denial alongside same-login success", () => {
    const denial = { ...fixture.observations[1]!, target: codex.target, evidenceId: "codex-a-denial" };
    const report = discoverOperatorModels({ ...fixture, observations: [...fixture.observations, denial] });
    const model = report.unchanged.find(({ target }) => target.accountGroup === "codex-a");
    expect(model?.evidence).toBe("denied");
    expect(model?.observations.map(row => row.evidenceId)).toEqual(["codex-a-cache", "codex-a-denial", "codex-a-run"]);
  });

  it("removes an expired advertisement even when evidence for its target is present", () => {
    const report = discoverOperatorModels({
      ...fixture, asOf: "2026-12-13T12:00:00.000Z",
      observations: [{ ...codex, expiresAt: "2026-12-14T12:00:00.000Z" }],
    });
    expect(report).toMatchObject({ added: [], unchanged: [], removed: expect.arrayContaining(fixture.previous.slice(0, 3)) });
  });

  it("rejects malformed input, provider misattribution and conflicting evidence IDs", () => {
    expect(() => discoverOperatorModels({ ...fixture, observations: [{ ...codex, token: "FAKE-not-real" }] }))
      .toThrow("Invalid discovery observations");
    expect(() => discoverOperatorModels({ ...fixture, asOf: "2026-12-12T13:00:00Z" }))
      .toThrow("UTC timestamp with milliseconds");
    expect(() => discoverOperatorModels({ ...fixture, fixtures: [{ provider: "anthropic", advertisements: [codex] }] }))
      .toThrow("does not match its provider adapter");
    expect(() => discoverOperatorModels({ ...fixture, fixtures: [{ provider: "openai", advertisements: [codex] }] }))
      .toThrow("does not match its provider adapter");
    expect(() => discoverOperatorModels({
      ...fixture, fixtures: [{ provider: "openai", advertisements: [{ ...codex, source: "cli-cache" }] }],
    })).toThrow("Invalid discovery advertisements");
    expect(() => discoverOperatorModels({
      ...fixture, observations: [...fixture.observations, { ...codex, expiresAt: "2026-12-14T12:00:00.000Z" }],
    })).toThrow("Conflicting discovery observations");
  });
});
