/** A4: where the approval-wait allowance comes from and how it reaches the request. */
import { describe, expect, it } from "vitest";
import { APPROVAL_WAIT_DEFAULT_MS, approvalWaitMsFor } from "../src/config.js";
import { AGENT_SCOPE_MAX_MS, buildExecutionRequest, effectiveApprovalWaitMs } from "../src/modules/harness/control-plane-bridge.js";

const base = { taskId: "AG-1", assistantId: "a1", attempt: 1, prompt: "p", workdir: "/tmp", approvalMode: "prompt-on-escalation" as const, maxRuntimeMs: 1_800_000, routingDecisionRef: "rd" };

describe("approval-wait allowance", () => {
  it("defaults to two hours and reads policy.approvalWaitMs", () => {
    expect(approvalWaitMsFor({ policy: { approvalMode: "auto-approve" } })).toBe(APPROVAL_WAIT_DEFAULT_MS);
    expect(approvalWaitMsFor({ policy: { approvalMode: "auto-approve", approvalWaitMs: 60_000 } })).toBe(60_000);
  });

  it("rides the request on both the policy timeout and the run spec", () => {
    const r = buildExecutionRequest({ ...base, approvalWaitMs: 7_200_000 });
    expect(r.policy.timeout).toEqual({ hardMs: 1_800_000, approvalWaitMs: 7_200_000 });
    expect(r.runSpec.env.approvalWaitMs).toBe(7_200_000);
  });

  it("0 or absent leaves the request as before", () => {
    for (const r of [buildExecutionRequest(base), buildExecutionRequest({ ...base, approvalWaitMs: 0 })]) {
      expect(r.policy.timeout).toEqual({ hardMs: 1_800_000 });
      expect("approvalWaitMs" in r.runSpec.env).toBe(false);
    }
  });

  it("gives the checks their own time only where the plane runs them", () => {
    expect(buildExecutionRequest({ ...base, verificationMs: 60_000 }).policy.timeout).toEqual({ hardMs: 1_800_000, verificationMs: 60_000 });
    expect(buildExecutionRequest({ ...base, verificationMs: 60_000, runAs: "agent" }).policy.timeout).toEqual({ hardMs: 1_800_000 });
  });

  it("on the agent lane it is cut so running time plus allowance fits the wrapper's scope bound", () => {
    expect(effectiveApprovalWaitMs({ approvalWaitMs: 4 * 3_600_000, maxRuntimeMs: 1_800_000, runAs: "agent" })).toBe(AGENT_SCOPE_MAX_MS - 1_800_000);
    expect(effectiveApprovalWaitMs({ approvalWaitMs: 4 * 3_600_000, maxRuntimeMs: AGENT_SCOPE_MAX_MS, runAs: "agent" })).toBe(0);
    expect(effectiveApprovalWaitMs({ approvalWaitMs: 4 * 3_600_000, maxRuntimeMs: 1_800_000 })).toBe(4 * 3_600_000);
  });
});
