import { describe, expect, it } from "vitest";
import type { SessionSummary, TaskDetail } from "../api.js";
import { executionRead, overviewGroup } from "./execution.js";

describe("selected mission execution", () => {
  it("lights every running competitor, excluding ended and approval-paused runs", () => {
    const detail = { state: "RUNNING", runs: [
      { id: "claude-run", assistant_id: "claude", state: "RUNNING", ended_at: null },
      { id: "codex-run", assistant_id: "codex", state: "RUNNING", ended_at: null },
      { id: "cursor-run", assistant_id: "cursor", state: "AWAITING_APPROVAL", ended_at: null },
      { assistant_id: "old", state: "COMPLETED", ended_at: "2026-09-06" },
    ] } as TaskDetail;
    const sessions = detail.runs.filter(r => !r.ended_at).map(r => ({ sessionId: r.id })) as SessionSummary[];
    expect(executionRead(detail, sessions)).toEqual({ verified: true, awaitingApproval: true, assistants: ["claude", "codex"] });
    expect(executionRead({ ...detail, state: "CANCELLED" }, sessions)).toEqual({ verified: true, awaitingApproval: false, assistants: [] });
  });
});

describe("overview group", () => {
  it("puts decisions and blocks first, work in flight second, everything else last", () => {
    const g = (state: string) => overviewGroup({ state });
    expect(["WAITING_INPUT", "LIMIT_PAUSED", "AWAITING_APPROVAL"].map(g)).toEqual(["needs-you", "needs-you", "needs-you"]);
    expect(["RUNNING", "ROUTING", "HANDING_OFF"].map(g)).toEqual(["running", "running", "running"]);
    expect(["CREATED", "WAITING_RESOURCE", "RUNTIME_UNKNOWN", "COMPLETED", "FAILED"].map(g)).toEqual(["other", "other", "other", "other", "other"]);
  });
  it("reads the effective state: a RUNNING task whose only run awaits approval needs you", () => {
    expect(overviewGroup({ state: "RUNNING", execution: { verified: true, awaitingApproval: true, assistants: [] } })).toBe("needs-you");
  });
});
