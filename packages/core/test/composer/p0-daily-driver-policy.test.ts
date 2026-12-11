/**
 * P0 daily-driver blocker (2026-12-11): characterization of stage 5 under the live workspace
 * policy shape (workspace prompt-on-escalation, risk map high -> prompt-on-escalation, neither
 * ambient nor partial permitted). Synthetic inputs only; no provider, no plane.
 *
 * Codex fails twice over (its harness refuses prompt-on-escalation, and its profile is partial),
 * for a normal-risk general prompt and a high-risk coding goal alike. Claude Code composes an
 * isolated full profile for both. If either half changes, the routing and readiness analysis in
 * docs/autopilot/p0-daily-driver-readiness.md has to be redone.
 */
import { describe, expect, it } from "vitest";
import { intentStage } from "../../src/composer/intent.js";
import { policyStage } from "../../src/composer/policy.js";
import { finalizeStage } from "../../src/composer/explain.js";
import { HARNESS_APPROVAL_MODES_BY_KIND } from "../../src/runtime-kinds.js";
import { createTextGuard, type ComposerInputs, type HarnessModelChoice } from "../../src/index.js";
import { baseInputs, deps, projection } from "./helpers.js";

const guard = createTextGuard([]);
const digest = `sha256:${"ab".repeat(32)}`;
const live = (goal: string, storedKind: "general" | "coding"): Partial<ComposerInputs> => ({
  config: { ...baseInputs().config, policy: { riskPermission: { high: "prompt-on-escalation" }, permitAmbient: false, permitPartial: false } },
  workspacePolicy: { ...baseInputs().workspacePolicy, approvalMode: "prompt-on-escalation" },
  task: { id: "AG-synthetic", goal, constraints: [], storedKind },
});
const base = projection().chosen as HarnessModelChoice;
const codex: HarnessModelChoice = { ...base, assistantId: "personal-codex", harness: "codex", acceptedApprovalModes: HARNESS_APPROVAL_MODES_BY_KIND.codex };
const claude: HarnessModelChoice = { ...base, assistantId: "personal-claude", harness: "claude-code", acceptedApprovalModes: HARNESS_APPROVAL_MODES_BY_KIND["claude-code"] };
const planned = (harness: "codex" | "claude-code", fidelity: "full" | "partial") =>
  ({ status: "planned" as const, harness, fidelity, profileDigest: digest, visible: [] });

const cases = [
  ["1+1 (general, normal risk)", "What is 1+1?", "general", "normal"],
  ["shell mission (coding, high risk)", "Implement the shell. Do not modify production.", "coding", "high"],
] as const;

describe("P0 daily driver: stage 5 under the live policy shape", () => {
  it.each(cases)("%s: Codex fails policy_unenforceable, and its partial profile is refused too", (_n, goal, kind, risk) => {
    const inputs = baseInputs(live(goal, kind));
    const intent = intentStage(inputs).computed;
    expect(intent.risk).toBe(risk);
    const r = policyStage(inputs, intent, intent, codex, deps, planned("codex", "partial"));
    expect(r.failure).toBe("policy_unenforceable");
    const s = finalizeStage(r.stage, guard);
    expect(s.filters.map((f) => f.filter)).toEqual(["harness_refuses", "partial_not_permitted", "isolation_unavailable"]);
    expect(s.why).toContain("isolation unavailable: the profile is partial and partial is not permitted; the workspace does not permit ambient");
  });

  it.each(cases)("%s: Claude Code composes an isolated full profile", (_n, goal, kind) => {
    const inputs = baseInputs(live(goal, kind));
    const intent = intentStage(inputs).computed;
    const r = policyStage(inputs, intent, intent, claude, deps, planned("claude-code", "full"));
    expect(r.failure).toBeUndefined();
    expect(r.policy!.permission).toBe("prompt-on-escalation");
    expect(r.provisioning).toEqual({ requested: "isolated", achieved: "full", profile_digest: digest });
  });

  it("Codex with permitPartial alone still fails: the approval mode is the first blocker", () => {
    const over = live("What is 1+1?", "general");
    const inputs = baseInputs({ ...over, config: { ...over.config!, policy: { ...over.config!.policy, permitPartial: true } } });
    const intent = intentStage(inputs).computed;
    expect(policyStage(inputs, intent, intent, codex, deps, planned("codex", "partial")).failure).toBe("policy_unenforceable");
  });
});
