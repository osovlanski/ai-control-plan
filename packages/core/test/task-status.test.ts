/** Task status v1 (docs/contracts/task-status-v1.md): every stage rule is worded, and the examples hold. */
import { describe, expect, it } from "vitest";
import {
  assistantLabel,
  deriveStage,
  deriveStatus,
  TASK_STAGE_RULES,
  TASK_STATUS_VERBS,
  type AssistantId,
  type PauseKind,
  type TaskStageRule,
  type TaskStatusFacts,
  type TaskState,
} from "../src/index.js";

const RULE_STAGE: Record<TaskStageRule, TaskStatusFacts["stage"]["value"]> = {
  terminal: "done", "waiting-input": "needs-you", "limit-paused": "needs-you", "awaiting-approval": "needs-you",
  "verification-running": "verifying", "live-run": "working", "run-starting": "working", "wait-condition": "queued",
  "run-ended-unsettled": "verifying", "no-run": "queued",
};
const f = (taskState: TaskState, rule: TaskStageRule, extra: Partial<TaskStatusFacts> = {}): TaskStatusFacts =>
  ({ taskState, stage: { value: RULE_STAGE[rule], rule }, ...extra });
const A = (id: string) => id as AssistantId;
const T0 = "2026-12-17T12:00:00.000Z";
const RESET = "2026-12-17T14:05:00.000Z";

describe("deriveStatus", () => {
  it("words the prompt's examples", () => {
    expect(deriveStatus(f("RUNNING", "awaiting-approval", { approval: { tool: "Bash", requestedAt: T0 } })))
      .toEqual({ text: "Waiting for your approval: Bash", verb: "waiting-approval", tool: "Bash", object: "Bash", since: T0 });
    expect(deriveStatus(f("LIMIT_PAUSED", "limit-paused", {
      wait: { state: "active", kind: "quota", notBefore: RESET, blockers: [{ kind: "provider-reset", assistantId: A("personal-codex"), retryAt: RESET }] },
      assistantLabels: { "personal-codex": "Codex" },
    }))).toEqual({ text: "Codex at its limit, retrying after the reset", verb: "limit", object: "Codex", until: RESET });
    expect(deriveStatus(f("RUNNING", "live-run", { activity: { kind: "tool-open", tool: "Bash", command: "pnpm test", startedAt: T0 } })))
      .toEqual({ text: "Running tests", verb: "running", object: "tests", tool: "Bash", since: T0 });
    expect(deriveStatus(f("RUNNING", "live-run", { activity: { kind: "tool-failed", tool: "Bash", exitCode: 1, at: T0 } })))
      .toEqual({ text: "Bash failed: exit 1", verb: "failed", tool: "Bash", object: "Bash", since: T0 });
    expect(deriveStatus(f("WAITING_RESOURCE", "wait-condition", { wait: { state: "active", kind: "resource", notBefore: T0 }, queueAhead: 2 })))
      .toEqual({ text: "Queued behind 2 missions", verb: "queued", object: "2 missions" });
    expect(deriveStatus(f("COMPLETED", "terminal"))).toEqual({ text: "Done", verb: "done" });
  });

  it("never puts a clock time or a command in text", () => {
    const limit = deriveStatus(f("LIMIT_PAUSED", "limit-paused", { wait: { state: "active", kind: "quota", notBefore: RESET, blockers: [{ kind: "inferred-backoff", assistantId: A("x"), retryAt: RESET }] } }));
    expect(limit.text).not.toMatch(/\d{1,2}:\d{2}|2026/);
    expect(limit.until).toBe(RESET);
    const run = deriveStatus(f("RUNNING", "live-run", { activity: { kind: "tool-open", tool: "Bash", command: "rm -rf /tmp/FAKE-secret-not-real", startedAt: T0 } }));
    expect(run.text).toBe("Running a Bash command");
    expect(JSON.stringify(run)).not.toContain("FAKE-secret");
    expect(deriveStatus(f("WAITING_RESOURCE", "wait-condition", { wait: { state: "active", kind: "time", notBefore: RESET } })))
      .toEqual({ text: "Scheduled", verb: "scheduled", until: RESET });
  });

  it("picks the earliest blocker and labels unknown assistants by id", () => {
    const s = deriveStatus(f("WAITING_RESOURCE", "wait-condition", { wait: { state: "active", kind: "quota", notBefore: T0, blockers: [
      { kind: "provider-reset", assistantId: A("b"), retryAt: "2026-12-17T16:00:00.000Z" },
      { kind: "provider-reset", assistantId: A("a"), retryAt: RESET },
    ] } }));
    expect(s).toEqual({ text: "a at its limit, retrying after the reset", verb: "limit", object: "a", until: RESET });
    const needs = deriveStatus(f("LIMIT_PAUSED", "limit-paused", { wait: { state: "active", kind: "quota", notBefore: T0, blockers: [{ kind: "intervention-required", assistantId: A("a"), retryAt: RESET }] } }));
    expect(needs.text).toBe("a at its limit, needs you to continue");
    expect(deriveStatus(f("LIMIT_PAUSED", "limit-paused"))).toEqual({ text: "Paused at a usage limit", verb: "limit" });
  });

  it("words open tools by kind", () => {
    const run = (tool: string, command?: string) => deriveStatus(f("RUNNING", "live-run", { activity: { kind: "tool-open", tool, ...(command ? { command } : {}), startedAt: T0 } })).text;
    expect(run("Read")).toBe("Reading files");
    expect(run("Edit")).toBe("Editing files");
    expect(run("WebSearch")).toBe("Searching the web");
    expect(run("Task")).toBe("Running a subagent");
    expect(run("Bash", "pnpm typecheck")).toBe("Running checks");
    expect(run("Bash", "go test ./...")).toBe("Running tests");
    expect(run("Bash", "cat test/foo.ts")).toBe("Running a Bash command");
    expect(run("Bash", "ls build/")).toBe("Running a Bash command");
    expect(run("Bash", "pnpm --filter @agent-plane/api test")).toBe("Running tests");
    expect(run("Bash", "pnpm test")).toBe("Running tests");
    expect(run("Bash", "npm run lint && echo ok")).toBe("Running checks");
    expect(run("mcp__github__get_pr")).toBe("Running mcp__github__get_pr");
    expect(deriveStatus(f("RUNNING", "live-run", { activity: { kind: "tool-done", tool: "Read", at: T0 } }))).toEqual({ text: "Working", verb: "working", since: T0 });
    expect(deriveStatus(f("RUNNING", "live-run"))).toEqual({ text: "Working", verb: "working" });
    expect(deriveStatus(f("RUNNING", "live-run", { activity: { kind: "error", errorKind: "rate_limit", at: T0 } })).text).toBe("Error: rate_limit");
  });

  it("words terminal states, failures included", () => {
    expect(deriveStatus(f("CANCELLED", "terminal")).text).toBe("Cancelled");
    expect(deriveStatus(f("FAILED", "terminal"))).toEqual({ text: "Failed", verb: "failed" });
    expect(deriveStatus(f("FAILED", "terminal", { activity: { kind: "tool-failed", at: T0 } })).text).toBe("A tool failed: error");
    // A completed task never reads a stale failure.
    expect(deriveStatus(f("COMPLETED", "terminal", { activity: { kind: "tool-failed", tool: "Bash", exitCode: 2, at: T0 } })).text).toBe("Done");
  });

  it("words every pause kind and the queued rules", () => {
    const kinds: PauseKind[] = ["limit", "provider_unavailable", "no_candidate", "harness_error", "approval_pending", "verification_failed",
      "comparison_pending", "handoff_requested", "intervention_required", "dependency_failed", "continuation_evidence_missing",
      "continuation_limit_reached", "continuation_no_progress", "successor_immediately_critical", "budget_exhausted", "window_replan", "dependency_unchanged", "unknown"];
    for (const pauseKind of kinds) {
      const s = deriveStatus(f("WAITING_INPUT", "waiting-input", { pauseKind }));
      expect(s.text.length).toBeGreaterThan(0);
      expect(s.verb).toBe(pauseKind === "approval_pending" ? "waiting-approval" : "waiting-input");
    }
    expect(deriveStatus(f("WAITING_INPUT", "waiting-input", { pauseKind: null })).text).toBe("Waiting for you");
    expect(deriveStatus(f("WAITING_RESOURCE", "wait-condition", { wait: { state: "active", kind: "dependency", notBefore: T0, dependsOn: ["AG-1"] } })).text)
      .toBe("Waiting for 1 mission to finish");
    expect(deriveStatus(f("WAITING_RESOURCE", "wait-condition", { wait: { state: "active", kind: "resource", notBefore: T0 }, queueAhead: 0 })).text).toBe("Waiting for a free slot");
    expect(deriveStatus(f("WAITING_RESOURCE", "wait-condition", { wait: { state: "consumed", kind: "time", notBefore: T0 } })).text).toBe("Waiting");
    expect(deriveStatus(f("ROUTING", "no-run")).text).toBe("Choosing an agent");
    expect(deriveStatus(f("HANDING_OFF", "no-run")).text).toBe("Handing off");
    expect(deriveStatus(f("CREATED", "no-run")).text).toBe("Queued");
    expect(deriveStatus(f("RUNNING", "run-starting")).text).toBe("Starting");
    expect(deriveStatus(f("RUNNING", "verification-running")).text).toBe("Checking the work");
    expect(deriveStatus(f("RUNNING", "run-ended-unsettled")).text).toBe("Settling the result");
  });

  it("answers every stage the stage deriver can produce with a known verb", () => {
    const seen = new Set<TaskStageRule>();
    const states: TaskState[] = ["CREATED", "ROUTING", "RUNNING", "WAITING_RESOURCE", "WAITING_INPUT", "LIMIT_PAUSED", "HANDING_OFF", "COMPLETED", "FAILED", "CANCELLED"];
    for (const taskState of states) {
      for (const sessionStates of [[], ["RUNNING"], ["AWAITING_APPROVAL"], ["VERIFYING"], ["COMPLETED"]] as const) {
        for (const waitActive of [false, true]) {
          const stage = deriveStage({ taskState, sessionStates, waitActive });
          seen.add(stage.rule);
          expect(TASK_STATUS_VERBS).toContain(deriveStatus({ taskState, stage }).verb);
        }
      }
    }
    expect([...seen].sort()).toEqual([...TASK_STAGE_RULES].sort());
  });

  it("labels assistants from their provider", () => {
    expect(assistantLabel("openai", "personal-codex")).toBe("Codex");
    expect(assistantLabel("anthropic", "personal-claude")).toBe("Claude");
    expect(assistantLabel("fake", "fake-claude")).toBe("fake-claude");
    expect(assistantLabel(null, "x")).toBe("x");
  });
});
