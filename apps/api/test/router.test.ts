import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AssistantId, CapabilityManifest } from "@agent-plane/core";
import { AGENT_USER_DEFAULTS, loadConfig, type ResolvedConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { CooldownStore } from "../src/modules/cooldown.js";
import { Registry } from "../src/modules/registry.js";
import { route, routeTask, type RouteCandidate, type RouteRequest } from "../src/modules/router.js";
import { TaskStore } from "../src/modules/tasks.js";
import type { AssistantScore } from "../src/modules/telemetry.js";

function manifest(overrides: {
  auth?: "ok" | "missing";
  usedPercent?: number;
  reportsLimits?: boolean;
}): CapabilityManifest {
  return {
    assistantId: "a" as AssistantId,
    provider: "test",
    core: {
      models: [],
      canResume: true,
      canMcp: true,
      supportsMidRunInput: true,
      reportsUsage: true,
      reportsLimits: overrides.reportsLimits ?? true,
      execution: { shell: true, filesystem: true, web: "unknown" },
      auth: { state: overrides.auth ?? "ok" },
      limits:
        overrides.usedPercent !== undefined
          ? [{ window: "5h", usedPercent: overrides.usedPercent, source: "runtime-probe", observedAt: "t" }]
          : undefined,
    },
    providerDetail: {},
    evidence: { source: "runtime-probe", observedAt: "t" },
  };
}

const baseReq = (over: Partial<RouteRequest> = {}): RouteRequest => ({
  taskId: "AG-1",
  profile: "auto",
  needsRepo: false,
  repoPathAllowed: true,
  cooldowns: new Map(),
  ...over,
});

const candidate = (id: string, m: CapabilityManifest | null, enabled = true): RouteCandidate => ({
  id: id as AssistantId,
  enabled,
  manifest: m,
});

describe("router", () => {
  it("a task that runs as the agent user is never routed to an adapter that cannot launch as it (G15 attempt 10)", () => {
    // Live: Claude passed every filter but sat at 80% of its window, so quota headroom picked Codex,
    // which has no agent-user launch, and composition parked the task on isolation_unavailable.
    const agentCapable = { ...manifest({ usedPercent: 80 }), harness: { agentUser: true } } as unknown as CapabilityManifest;
    const candidates = [candidate("claude", agentCapable), candidate("codex", manifest({ usedPercent: 5 }))];
    const plain = route(baseReq(), candidates);
    expect(plain.chosen).toBe("codex"); // without the flag the headroom tie-break still prefers Codex
    const agent = route(baseReq({ needsAgentUser: true }), candidates);
    expect(agent.chosen).toBe("claude");
    expect(agent.candidates.find((c) => c.assistantId === "codex")?.filterFailures).toContain("cannot launch as the agent user");
    // Nothing else can run it: the task waits for the one that can, it does not fall to the one that cannot.
    expect(route(baseReq({ needsAgentUser: true }), [candidate("codex", manifest({}))]).chosen).toBeUndefined();
  });

  it("hard-filters unauthenticated, disabled, and unsynced assistants with reasons", () => {
    const result = route(baseReq(), [
      candidate("claude", manifest({ auth: "missing" })),
      candidate("codex", manifest({}), false),
      candidate("ghost", null),
    ]);
    expect(result.chosen).toBeUndefined();
    expect(result.ruleFired).toBe("no-eligible-candidate");
    const failures = Object.fromEntries(result.candidates.map((c) => [c.assistantId, c.filterFailures]));
    expect(failures.claude).toContain("auth missing");
    expect(failures.codex).toContain("disabled in workspace config");
    expect(failures.ghost?.[0]).toMatch(/no capability manifest/);
  });

  it("filters exhausted quota and repo-disallowed candidates", () => {
    const exhausted = route(baseReq(), [candidate("claude", manifest({ usedPercent: 100 }))]);
    expect(exhausted.candidates[0]!.filterFailures).toContain("quota exhausted");

    const noRepo = route(baseReq({ needsRepo: true, repoPathAllowed: false }), [
      candidate("claude", manifest({})),
    ]);
    expect(noRepo.candidates[0]!.filterFailures).toContain("repository path not in workspace allowlist");
  });

  it("preserve-quota picks the most headroom and explains the tie-break", () => {
    const result = route(baseReq({ profile: "preserve-quota" }), [
      candidate("claude", manifest({ usedPercent: 80 })),
      candidate("codex", manifest({ usedPercent: 20 })),
    ]);
    expect(result.chosen).toBe("codex");
    expect(result.ruleFired).toMatch(/preserve-quota/);
    expect(result.tieBreaker).toBe("over claude");
  });

  it("treats unknown quota as 50% under preserve-quota (honest uncertainty)", () => {
    const result = route(baseReq({ profile: "preserve-quota" }), [
      candidate("claude", manifest({ usedPercent: 80 })),
      candidate("codex", manifest({ reportsLimits: false })),
    ]);
    expect(result.chosen).toBe("codex");
  });

  it("honours a valid user override and records it", () => {
    const result = route(baseReq({ userOverride: "claude" as AssistantId }), [
      candidate("claude", manifest({ usedPercent: 99 })),
      candidate("codex", manifest({ usedPercent: 1 })),
    ]);
    expect(result.chosen).toBe("claude");
    expect(result.ruleFired).toBe("user-override");
    expect(result.userOverride).toBe("claude");
  });

  it("refuses an override that fails hard filters", () => {
    const result = route(baseReq({ userOverride: "claude" as AssistantId }), [
      candidate("claude", manifest({ auth: "missing" })),
      candidate("codex", manifest({})),
    ]);
    expect(result.chosen).toBeUndefined();
    expect(result.tieBreaker).toMatch(/failed hard filters/);
  });

  it("applies cooldowns as hard filters", () => {
    const result = route(
      baseReq({ cooldowns: new Map([["claude", "rate limited until 14:00"]]) }),
      [candidate("claude", manifest({})), candidate("codex", manifest({}))],
    );
    expect(result.chosen).toBe("codex");
    expect(result.candidates.find((c) => c.assistantId === "claude")!.filterFailures[0]).toMatch(/cooldown/);
  });

  it("returns no-eligible-candidate when every candidate is in cooldown", () => {
    const result = route(
      baseReq({ cooldowns: new Map([["claude", "rate limited"], ["codex", "failed twice"]]) }),
      [candidate("claude", manifest({})), candidate("codex", manifest({}))],
    );
    expect(result.chosen).toBeUndefined();
    expect(result.ruleFired).toBe("no-eligible-candidate");
  });

  it("auto follows config (candidate) order and breaks ties on quota headroom", () => {
    const byOrder = route(baseReq({ profile: "auto" }), [
      candidate("claude", manifest({})),
      candidate("codex", manifest({})),
      candidate("ox", manifest({})),
    ]);
    expect(byOrder.chosen).toBe("claude");
    expect(byOrder.ruleFired).toMatch(/config preference order/);

    const byHeadroom = route(baseReq({ profile: "auto" }), [
      candidate("claude", manifest({ usedPercent: 90 })),
      candidate("codex", manifest({ usedPercent: 10 })),
    ]);
    expect(byHeadroom.chosen).toBe("codex");
  });

  it("auto ranks observed quota ahead of unobserved quota", () => {
    const result = route(baseReq(), [
      candidate("codex", manifest({ reportsLimits: false })),
      candidate("claude", manifest({ usedPercent: 55 })),
    ]);
    expect(result.chosen).toBe("claude");
    expect(result.candidates[0]).toMatchObject({ passedFilters: true, quota: undefined });
    expect(result.candidates[1]?.quota?.usedPercent).toBe(55);
  });
});

describe("composer routing policy", () => {
  function routeWithComposer(
    approvalMode: ResolvedConfig["policy"]["approvalMode"],
    policy: Partial<Pick<ResolvedConfig["composer"]["policy"], "permitPartial" | "permitAmbient">> = {},
    profiled = false,
    withRepo = false,
    single = true,
  ) {
    const home = mkdtempSync(join(tmpdir(), "router-composer-"));
    const db = openDb(":memory:");
    try {
      const config = loadConfig({ AGENT_PLANE_HOME: home });
      config.composer.enabled = true;
      config.execution.harnessModes.single = single;
      config.repoAllowlist = [home];
      Object.assign(config.composer.policy, policy);
      config.policy.approvalMode = approvalMode;
      config.assistants = {
        "personal-codex": { provider: "openai", options: { profiledCodex: profiled } },
        "personal-claude": { provider: "anthropic" },
      };
      expect(config.models.costRouting).toBeUndefined();

      const registry = new Registry(db, config);
      registry.init();
      const update = db.prepare("UPDATE assistants SET manifest = ? WHERE id = ?");
      for (const [assistantId, provider, provisioning] of [
        ["personal-codex", "openai", "partial"],
        ["personal-claude", "anthropic", "full"],
      ] as const) {
        const observed = manifest({});
        update.run(JSON.stringify({ ...observed, assistantId, provider, harness: profiled && provider === "openai" ? { provisioning:"full", usageAccounting:"cumulative", approvalRelay:true, provisioningContractVersion:"codex-profile-v1" } : { provisioning } }), assistantId);
      }
      const tasks = new TaskStore(db);
      const task = tasks.create({ goal: "What is 1+1?", ...(withRepo ? { repoPath: home } : {}) });
      const cooldowns = new CooldownStore(db);
      return routeTask({ db, config, registry, tasks, cooldowns }, task.taskId, "intake").explanation;
    } finally {
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("admits the profiled approval relay under strict composer policy", () => {
    expect(routeWithComposer("prompt-on-escalation", {}, true, true).candidates.find(c => c.assistantId === "personal-codex"))
      .toMatchObject({passedFilters:true,filterFailures:[]});
  });

  it.each([[false, true], [true, false]])("requires a bindable profile even with a relay (repo %s, single %s)", (repo, single) => {
    const result = routeWithComposer("prompt-on-escalation", {}, true, repo, single);
    expect(result.candidates.find(c => c.assistantId === "personal-codex")).toMatchObject({
      passedFilters: false,
      filterFailures: ["this assistant or app requires a bindable Harness composition with a repository"],
    });
    expect(result.chosen).toBe("personal-claude");
  });

  it("filters unsupported approval modes without cost routing", () => {
    const result = routeWithComposer("prompt-on-escalation", { permitPartial: true });
    expect(result.candidates.find((c) => c.assistantId === "personal-codex")).toMatchObject({
      passedFilters: false,
      filterFailures: ["runtime cannot enforce prompt-on-escalation approval mode"],
    });
    expect(result.chosen).toBe("personal-claude");
  });

  it("filters a partial profile when neither partial nor ambient is permitted", () => {
    const result = routeWithComposer("auto-approve");
    expect(result.candidates.find((c) => c.assistantId === "personal-codex")).toMatchObject({
      passedFilters: false,
      filterFailures: ["profile is partial and partial is not permitted"],
    });
    expect(result.chosen).toBe("personal-claude");
  });

  it.each(["permitPartial", "permitAmbient"] as const)("keeps a partial profile eligible with %s", (permit) => {
    const result = routeWithComposer("auto-approve", { [permit]: true });
    expect(result.candidates.find((c) => c.assistantId === "personal-codex")).toMatchObject({
      passedFilters: true,
      filterFailures: [],
    });
  });
});

describe("telemetry-fed profiles", () => {
  const score = (over: Partial<AssistantScore>): AssistantScore => ({
    assistantId: "x",
    runs: 5,
    successRate: 1,
    failovers: 0,
    errors: 0,
    ...over,
  });

  it("fastest uses measured median duration once it exists", () => {
    const result = route(
      baseReq({
        profile: "fastest",
        scores: new Map([
          ["claude", score({ medianDurationMs: 90_000 })],
          ["codex", score({ medianDurationMs: 30_000 })],
        ]),
      }),
      [candidate("claude", manifest({})), candidate("codex", manifest({}))],
    );
    expect(result.chosen).toBe("codex");
    expect(result.ruleFired).toMatch(/lowest median run time/);
  });

  it("says so plainly when it has no measurement, instead of implying one", () => {
    const result = route(baseReq({ profile: "fastest" }), [
      candidate("claude", manifest({})),
      candidate("codex", manifest({})),
    ]);
    expect(result.ruleFired).toMatch(/no latency telemetry yet/);
  });

  it("renders sub-second medians honestly rather than as 0s", () => {
    const result = route(
      baseReq({ profile: "fastest", scores: new Map([["claude", score({ medianDurationMs: 4 })]]) }),
      [candidate("claude", manifest({}))],
    );
    expect(result.ruleFired).toContain("4ms");
    expect(result.ruleFired).not.toContain("0s");
  });

  it("best-quality weighs success, tests, and failovers together", () => {
    const result = route(
      baseReq({
        profile: "best-quality",
        scores: new Map([
          // Finishes every run but its work keeps getting handed off elsewhere.
          ["claude", score({ successRate: 1, testPassRate: 1, failovers: 5, runs: 5 })],
          ["codex", score({ successRate: 0.9, testPassRate: 0.95, failovers: 0, runs: 5 })],
        ]),
      }),
      [candidate("claude", manifest({})), candidate("codex", manifest({}))],
    );
    expect(result.chosen).toBe("codex");
  });

  it("lowest-tokens ranks by measured median tokens", () => {
    const result = route(
      baseReq({
        profile: "lowest-tokens",
        scores: new Map([
          ["claude", score({ medianTokens: 9000 })],
          ["codex", score({ medianTokens: 2000 })],
        ]),
      }),
      [candidate("claude", manifest({})), candidate("codex", manifest({}))],
    );
    expect(result.chosen).toBe("codex");
    expect(result.ruleFired).toContain("2000");
  });
});

it("withdraws cached Codex agent eligibility immediately when the owner returns to plane-only", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-lane-"));
  const db = openDb(":memory:");
  try {
    const id = "personal-codex";
    const config = loadConfig({ AGENT_PLANE_HOME: home });
    config.execution.agentUser = AGENT_USER_DEFAULTS;
    const boot = (options: Record<string, unknown>) => {
      config.assistants = { [id]: { provider: "openai", options } };
      const registry = new Registry(db, config, async () => ({
        fingerprint: "same-cli", version: "fixture", models: [], authState: "ok", configHash: "same"
      }));
      registry.init();
      return registry;
    };
    const sdk = boot({});
    await sdk.syncChanged(id);
    const profile = boot({ profiledCodex: true, profiledCodexAgentUser: true });
    expect((await profile.syncChanged(id)).manifest?.harness?.agentUser).toBe(true);
    const plane = boot({ profiledCodex: true });
    expect(plane.manifest(id)?.harness?.agentUser).not.toBe(true);
    expect(plane.get(id)?.manifestParsed?.harness?.agentUser).not.toBe(true);
    const refreshed = await plane.syncChanged(id);
    expect(refreshed.changed).toBe(true);
    expect(refreshed.manifest?.harness).toMatchObject({ provisioning: "full", agentUser: false });
    const m = refreshed.manifest!;
    const candidates = [candidate(id, { ...m, core: { ...m.core, auth: { state: "ok" } } })];
    expect(route(baseReq(), candidates).chosen).toBe(id);
    expect(route(baseReq({ needsAgentUser: true }), candidates).candidates[0]?.filterFailures)
      .toContain("cannot launch as the agent user");
    expect((await plane.syncChanged(id)).changed).toBe(false);
    // Same CLI and lane, but a manifest cached before profiled usage was supported.
    db.prepare("UPDATE assistants SET manifest = json_set(manifest, '$.harness.usageAccounting', 'none') WHERE id = ?").run(id);
    expect(plane.manifest(id)).toBeNull();
    const upgraded = await plane.syncChanged(id);
    expect(upgraded.changed).toBe(true);
    expect(upgraded.manifest?.harness?.usageAccounting).toBe("cumulative");
    expect((await plane.syncChanged(id)).changed).toBe(false);
    expect((await boot({}).syncChanged(id)).manifest?.harness?.provisioning).toBe("partial");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
