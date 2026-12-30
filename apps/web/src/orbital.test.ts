import { describe, it, expect } from "vitest";
import {
  actualLifecycle,
  actualStatusLine,
  contextPercent,
  describeState,
  fieldPulse,
  nextStep,
  modelIdentityView,
  observedModel,
  probeFreshness,
  ringOf,
  resourceNextStep,
  waitKindLabel,
  verificationCheckView,
  verificationFromEvent,
  verificationVerdict,
  isMoving,
  pulseGroup,
} from "./orbital.js";
import type { TaskEvent, VerificationCheckView } from "./api.js";
import type { VerificationCheckResult } from "@agent-plane/core";

describe("operator presentation boundaries", () => {
  it("keeps scheduler, human, and limit waits distinct", () => {
    expect(
      new Set(
        ["WAITING_RESOURCE", "WAITING_INPUT", "LIMIT_PAUSED"].map(
          (s) => describeState(s).label,
        ),
      ).size,
    ).toBe(3);
    expect(describeState("WAITING_INPUT", "approval_pending").label).toBe(
      "Approval required",
    );
    expect(describeState("WAITING_INPUT", "verification_failed").label).toBe(
      "Verification decision",
    );
    expect(describeState("FUTURE_STATE").label).toBe("FUTURE_STATE");
  });

  it("describes WAITING_RESOURCE and LIMIT_PAUSED as real K1/K2 scheduler behaviour", () => {
    // The Orbital branch predated K1/K2 and called these 'unavailable in this API'.
    expect(describeState("WAITING_RESOURCE").reason).toMatch(/K1\/K2/);
    expect(describeState("WAITING_RESOURCE").reason).not.toMatch(/unavailable/i);
    expect(describeState("LIMIT_PAUSED").reason).toMatch(/K2 checkpoints/);
    expect(describeState("WAITING_INPUT", "intervention_required").label).toBe(
      "Intervention required",
    );
  });

  it("labels a durable wait by kind", () => {
    expect(waitKindLabel({ kind: "time" })).toBe("Time wait · K1");
    expect(waitKindLabel({ kind: "quota" })).toBe("Quota wait · K2");
    expect(waitKindLabel({ kind: "dependency" })).toBe("Dependency wait · K4");
    expect(waitKindLabel({ kind: "resource" })).toBe("Resource wait · K4b");
  });

  it("buckets idle-probe attempt age into freshness", () => {
    expect(probeFreshness(0)).toBe("live");
    expect(probeFreshness(10 * 60_000)).toBe("recent");
    expect(probeFreshness(60 * 60_000)).toBe("stale");
  });

  it("does not resolve model identity across runs or from usage", () => {
    const events = [
      {
        run_id: "a",
        type: "run.started",
        payload: { model: "reported-model" },
      },
      {
        run_id: "b",
        type: "usage.updated",
        payload: { model: "accounting-model" },
      },
    ].map((e) => ({
      ...e,
      seq: 1,
      ts: "2026-09-05T00:00:00Z",
      phase: null,
      summary: "",
      assistant_id: "test",
    })) satisfies TaskEvent[];
    expect(observedModel(events, "a")).toBe("reported-model");
    expect(observedModel(events, "b")).toBe("Unknown");
    expect(observedModel(events, undefined)).toBe("Unknown");
  });

  it("requires fresh occupancy and effective capacity for a percentage", () => {
    const base = {
      occupancyTokens: 800,
      effectiveWindowTokens: 1000,
      occupancySource: "provider-reported" as const,
      freshness: "live" as const,
    };
    expect(contextPercent(base)).toBe(80);
    expect(contextPercent({ ...base, freshness: "stale" })).toBeUndefined();
    expect(
      contextPercent({
        ...base,
        effectiveWindowTokens: undefined,
        advertisedMaxTokens: 1000,
      }),
    ).toBeUndefined();
    expect(
      contextPercent({ ...base, occupancySource: "unavailable" }),
    ).toBeUndefined();
    expect(contextPercent({ ...base, occupancyTokens: NaN })).toBeUndefined();
  });
});

describe("missions on Orbit", () => {
  it("groups bodies onto rings by state, never by time", () => {
    expect(ringOf("RUNNING")).toBe(0);
    expect(ringOf("WAITING_RESOURCE")).toBe(1);
    expect(ringOf("WAITING_INPUT")).toBe(1);
    expect(ringOf("COMPLETED")).toBe(2);
    expect(ringOf("SOMETHING_NEW")).toBe(0);
  });

  it("moves only work in progress: a held, unknown or finished mission stays where it is", () => {
    for (const state of ["RUNNING", "ROUTING", "HANDING_OFF"]) expect(isMoving(state), state).toBe(true);
    for (const state of ["AWAITING_APPROVAL", "WAITING_INPUT", "LIMIT_PAUSED", "WAITING_RESOURCE", "RUNTIME_UNKNOWN", "CREATED", "COMPLETED", "FAILED", "CANCELLED", "SOMETHING_NEW"])
      expect(isMoving(state), state).toBe(false);
  });

  it("counts each state in one group, the one its filter chip shows", () => {
    expect(["RUNNING", "AWAITING_APPROVAL", "LIMIT_PAUSED", "WAITING_RESOURCE", "CREATED", "RUNTIME_UNKNOWN", "COMPLETED", "FAILED", "CANCELLED"].map(pulseGroup))
      .toEqual(["running", "attention", "attention", "waiting", "ready", "unknown", "done", "failed", "cancelled"]);
  });

  it("summarises the workload the way the filter chips show it", () => {
    expect(
      fieldPulse([
        { state: "RUNNING" },
        { state: "ROUTING" },
        { state: "WAITING_INPUT" },
        { state: "LIMIT_PAUSED" },
        { state: "WAITING_RESOURCE" },
        { state: "COMPLETED" },
        { state: "CANCELLED" },
      ]),
    ).toEqual({ running: 2, attention: 2, waiting: 1, ready: 0, unknown: 0, done: 1, failed: 0, cancelled: 1, total: 7 });
  });

  it("derives 'what happens next' only from persisted K1-K3 truth", () => {
    const wait = { kind: "time" as const, notBefore: "2026-09-06T13:00:00.000Z" };
    expect(nextStep({ state: "WAITING_RESOURCE", wait })).toMatch(/Scheduler wakes it at .* and dispatches once/);
    expect(nextStep({ state: "WAITING_RESOURCE", wait: { ...wait, kind: "quota" } })).toBe("It waits for a usage limit to reset. It should continue any minute.");
    expect(nextStep({ state: "WAITING_RESOURCE", wait, schedulerEnabled: false })).toMatch(/disabled/);
    // K4b: a resource wait reports the pool, not a wake time it does not control.
    const resourceWait = { resource: "gpu", units: 1, capacity: 2, claimedUnits: 2, availableUnits: 0, queuePosition: 1, queueLength: 3, blockedBy: "capacity", waitKind: "resource" } as const;
    expect(nextStep({ state: "WAITING_RESOURCE", wait: { ...wait, kind: "resource" }, resourceWait })).toMatch(/0 of 2 free/);
    expect(nextStep({ state: "WAITING_RESOURCE", wait: { ...wait, kind: "resource" } })).toMatch(/not available/);
    expect(resourceNextStep({ ...resourceWait, blockedBy: "queue", queuePosition: 2 })).toMatch(/2 of 3 in the pool queue/);
    expect(resourceNextStep({ ...resourceWait, blockedBy: "unsatisfiable" })).toMatch(/above the pool capacity/);
    expect(resourceNextStep({ ...resourceWait, blockedBy: "undeclared", capacity: undefined })).toMatch(/not declared/);
    expect(resourceNextStep({ ...resourceWait, blockedBy: "eligible", availableUnits: 2 })).toMatch(/claims the slot/);
    // K4b fairness: the requirement is carried independently of the wait kind, so
    // a pool prerequisite is reported even when the task waits on something else.
    expect(nextStep({ state: "WAITING_RESOURCE", wait: { ...wait, kind: "dependency" },
      resourceWait: { ...resourceWait, blockedBy: "condition", queuePosition: 0, waitKind: "dependency" } }))
      .toBe("Waiting for dependency; the resource requirement remains gpu/1 and is re-evaluated after the dependency clears.");
    expect(nextStep({ state: "WAITING_RESOURCE", wait: { ...wait, kind: "quota" },
      resourceWait: { ...resourceWait, blockedBy: "condition", queuePosition: 0, waitKind: "quota" } }))
      .toBe("Quota retry must clear first; then the task must reacquire gpu/1 before routing.");
    // Not due yet is never "eligible", whatever the pool has free.
    expect(resourceNextStep({ ...resourceWait, blockedBy: "condition", queuePosition: 0, availableUnits: 2, waitKind: "time" }))
      .toMatch(/Not due yet; the resource requirement remains gpu\/1/);
    // Ready for the pool, but the wake still re-checks the wait's own kind.
    expect(resourceNextStep({ ...resourceWait, waitKind: "quota" })).toMatch(/Quota evidence is revalidated at that same wake/);
    // A FAILED dependency never "clears": the next wake applies the policy, and
    // the operator needs to read the action, not a wait that will never end.
    const depFailed = { ...resourceWait, waitKind: "dependency", blockedBy: "condition", queuePosition: 0 } as const;
    expect(resourceNextStep({ ...depFailed, dependencyFailure: { failed: ["AG-1"], policy: "cancel" } }))
      .toBe("Dependency failed; the next wake cancels this task. The resource requirement is not competing for a slot.");
    expect(resourceNextStep({ ...depFailed, dependencyFailure: { failed: ["AG-1"], policy: "wait-input" } }))
      .toBe("Dependency failed; the next wake moves this task to operator input. The resource requirement is not competing for a slot.");
    // wake-anyway under a not-yet-due re-check is not the failure wording: the
    // requirement is competing, so the ordinary "condition" message applies.
    expect(resourceNextStep({ ...depFailed, waitKind: "time", dependencyFailure: { failed: ["AG-1"], policy: "wake-anyway" } }))
      .toMatch(/Not due yet; the resource requirement remains gpu\/1/);
    // wake-anyway continues, so the requirement IS competing for the slot.
    expect(resourceNextStep({ ...resourceWait, waitKind: "dependency", dependencyFailure: { failed: ["AG-1"], policy: "wake-anyway" } }))
      .toMatch(/failed dependency policy allows continuation, so the resource requirement is competing for the slot/);
    expect(nextStep({ state: "WAITING_INPUT" })).toMatch(/will not wake it/);
    expect(nextStep({ state: "RUNNING", assistant: "fake-a" })).toMatch(/fake-a/);
    expect(nextStep({ state: "MYSTERY" })).toMatch(/Unknown state/);
  });
});

describe("execution evidence", () => {
  it("counts an approval-paused session as attention and an unstarted draft as ready", () => {
    const tasks = [
      { id: "approval", state: "RUNNING", execution: { awaitingApproval: true, assistants: [] } },
      { id: "draft", state: "CREATED" },
    ];
    expect(fieldPulse(tasks)).toEqual({ running: 0, attention: 1, waiting: 0, ready: 1, unknown: 0, done: 0, failed: 0, cancelled: 0, total: 2 });
    // Both are held: neither is on the ring of work in motion.
    expect(["AWAITING_APPROVAL", "CREATED"].map(ringOf)).toEqual([1, 1]);
    expect(nextStep({ state: "LIMIT_PAUSED" })).not.toMatch(/budget exhausted/i);
  });
});

describe("ACTUAL lifecycle truthfulness (P1-2)", () => {
  it("maps canonical / effective task state to a lifecycle bucket", () => {
    expect(actualLifecycle("RUNNING")).toBe("running");
    expect(actualLifecycle("CREATED")).toBe("routed");
    expect(actualLifecycle("ROUTING")).toBe("routed");
    expect(actualLifecycle("WAITING_RESOURCE")).toBe("held-resource");
    expect(actualLifecycle("LIMIT_PAUSED")).toBe("held-resource");
    expect(actualLifecycle("WAITING_INPUT")).toBe("held-input");
    expect(actualLifecycle("AWAITING_APPROVAL")).toBe("held-input");
    expect(actualLifecycle("COMPLETED")).toBe("completed");
    expect(actualLifecycle("FAILED")).toBe("failed");
    expect(actualLifecycle("CANCELLED")).toBe("cancelled");
    expect(actualLifecycle("RUNTIME_UNKNOWN")).toBe("unknown");
  });

  it("never implies future execution for a terminal task", () => {
    for (const lc of ["completed", "failed", "cancelled"] as const) {
      expect(actualStatusLine(lc)).not.toMatch(/will execute/);
    }
    expect(actualStatusLine("cancelled")).toBe("Cancelled · will not execute");
    expect(actualStatusLine("completed")).toBe("Completed");
    expect(actualStatusLine("failed")).toBe("Failed");
  });

  it("states a truthful held / awaiting phrase for every non-terminal state", () => {
    expect(actualStatusLine("running")).toBe("Executing");
    expect(actualStatusLine("routed")).toBe("Routed · awaiting execution");
    expect(actualStatusLine("held-resource")).toBe("Paused · waiting for resource");
    expect(actualStatusLine("held-input")).toBe("Held · waiting on a person");
  });
});

describe("model identity (K7)", () => {
  it("separates requested from served and renders an unknown provider identity honestly", () => {
    const served = modelIdentityView(
      { requestedSelector: "opus", resolvedModelId: "claude-opus-4-1-20991231", servingProvider: "anthropic" },
      "Unknown",
    );
    expect(served).toMatchObject({ requested: "opus", served: "claude-opus-4-1-20991231", servedKnown: true });

    const unknown = modelIdentityView({ requestedSelector: "gpt-5-codex", resolvedModelId: null, servingProvider: "openai" }, "Unknown");
    expect(unknown.requested).toBe("gpt-5-codex");
    expect(unknown.served).toMatch(/^Unknown — provider did not report model identity$/);
    // Honest unknown, not an error: the Inspector styles it muted on this flag.
    expect(unknown.servedKnown).toBe(false);

    const unrequested = modelIdentityView(undefined, "Unknown");
    expect(unrequested.requested).toBe("Unspecified — no model was requested");
    expect(unrequested.servedKnown).toBe(false);

    // Pre-K7 rows fall back to this run's own start event, never to the request.
    const legacy = modelIdentityView(undefined, "claude-opus-4-1-20991231");
    expect(legacy.served).toBe("claude-opus-4-1-20991231");
    expect(legacy.servedKnown).toBe(true);
  });
});

describe("verification check status (blocked / skipped)", () => {
  const skipped: VerificationCheckResult = {
    checkId: "project:test", name: "pnpm test", kind: "tests", required: false, status: "skipped", passed: false,
    summary: "project verification skipped: the run changed nothing relative to its base (no diff, no new commits)",
  };
  const blocked: VerificationCheckResult = {
    checkId: "project:typecheck", name: "pnpm typecheck", kind: "typecheck", required: true, status: "blocked", passed: false,
    summary: "blocked: pnpm-lock.yaml present but node_modules is missing; run `pnpm install`",
  };
  const failed: VerificationCheckResult = { name: "lint", kind: "lint", required: true, status: "failed", passed: false, summary: "2 errors" };
  const legacyPass: VerificationCheckResult = { name: "build", kind: "command", required: true, passed: true, summary: "ok" };
  const legacyFail: VerificationCheckResult = { name: "build", kind: "command", required: true, passed: false, summary: "exit 1" };

  it("the web check type accepts every core check shape", () => {
    const views: VerificationCheckView[] = [skipped, blocked, failed, legacyPass, legacyFail];
    expect(views).toHaveLength(5);
  });

  it("reads skipped with its reason and blocked with its install summary", () => {
    expect(verificationCheckView(skipped)).toEqual({ label: "skipped", tone: "tone-neutral", required: false, detail: skipped.summary });
    expect(verificationCheckView(blocked)).toEqual({ label: "blocked", tone: "tone-human", required: true, detail: blocked.summary });
    expect(verificationCheckView(failed).label).toBe("failed");
  });

  it("a check with no status keeps the plain passed/failed reading", () => {
    expect(verificationCheckView(legacyPass)).toMatchObject({ label: "passed", tone: "tone-complete" });
    expect(verificationCheckView(legacyFail)).toMatchObject({ label: "failed", tone: "tone-failed" });
  });

  it("the verdict keeps the plane's passed and names blocked only when nothing ran and failed", () => {
    expect(verificationVerdict({ passed: true, checks: [skipped, skipped] })).toEqual({ label: "passed", skipped: 2, blocked: 0 });
    expect(verificationVerdict({ passed: false, checks: [blocked, skipped] })).toEqual({ label: "blocked", skipped: 1, blocked: 1 });
    expect(verificationVerdict({ passed: false, checks: [blocked, failed] })).toEqual({ label: "failed", skipped: 0, blocked: 1 });
    expect(verificationVerdict({ passed: false, checks: [legacyFail] }).label).toBe("failed");
    // Never recomputed: a plane verdict of failed with no readable failing check stays failed.
    expect(verificationVerdict({ passed: false, checks: [] }).label).toBe("failed");
  });

  it("reads a verification.result event and refuses other shapes", () => {
    const event = { type: "verification.result", payload: { passed: false, checks: [blocked, { ...skipped, status: "bogus" }] } };
    const read = verificationFromEvent(event);
    expect(read?.checks[0]).toMatchObject({ status: "blocked", required: true });
    expect(read?.checks[1]?.status).toBeUndefined();
    expect(verificationFromEvent({ type: "run.started", payload: { passed: true, checks: [] } })).toBeNull();
    expect(verificationFromEvent({ type: "verification.result", payload: { passed: "yes", checks: [] } })).toBeNull();
    expect(verificationFromEvent({ type: "verification.result", payload: null })).toBeNull();
  });
});
