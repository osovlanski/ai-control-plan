import { describe, expect, it } from "vitest";
import type { TaskDetail, TaskEvent } from "./api.js";
import { checksTile, compactNumber, missionTiles, timeSpent, usageTotals } from "./mission-tiles.js";

const at = (s: number) => new Date(Date.UTC(2026, 8, 6, 12, 0, s)).toISOString();
const event = (seq: number, s: number, type: string, payload: Record<string, unknown> = {}, run_id = "r1") =>
  ({ run_id, seq, ts: at(s), type, summary: "", payload }) as unknown as TaskEvent;
const run = (over: Partial<TaskDetail["runs"][number]> = {}) =>
  ({ id: "r1", assistant_id: "personal-claude", state: "COMPLETED", usage: null, started_at: at(0), ended_at: at(20), ...over });
const detail = (over: Record<string, unknown> = {}) => ({
  runs: [run()], repo_path: "/work/cockpit", verification: null,
  envelope: { constraints: [], artifacts: { changedFiles: [], testResults: [] } }, ...over,
}) as unknown as TaskDetail;
const tiles = (d: TaskDetail, events: TaskEvent[] = [], chosen: string | null = null) =>
  Object.fromEntries(missionTiles({ detail: d, events, verification: null, chosen }).map(t => [t.name, t]));

describe("where the time went", () => {
  it("gives a tool the time until the next event and adds up to the run", () => {
    const spent = timeSpent([
      event(1, 2, "tool.started", { tool: "Read" }), event(2, 5, "tool.completed"),
      event(3, 6, "tool.started", { tool: "Bash" }), event(4, 16, "tool.completed"),
    ], [run()]);
    expect(spent.map(s => [s.kind, s.ms])).toEqual([["Running commands", 10_000], ["Thinking and writing", 7_000], ["Reading", 3_000]]);
    expect(spent.reduce((all, s) => all + s.share, 0)).toBeCloseTo(1);
  });
  it("does not count past the end of a run, another run's events, or an open run", () => {
    expect(timeSpent([event(1, 90, "tool.started", { tool: "Bash" }), event(1, 3, "tool.started", { tool: "Bash" }, "r9")], [run()]))
      .toEqual([{ kind: "Thinking and writing", ms: 20_000, share: 1 }]);
    expect(timeSpent([], [run({ ended_at: null })])).toEqual([]);
  });
});

describe("the tiles", () => {
  it("a finished question: nothing changed, nothing checked, and no invented numbers", () => {
    const t = tiles(detail());
    expect(Object.keys(t)).toEqual(["Time", "Changes", "Checks", "Usage", "Agent", "Setup"]);
    expect(t.Time).toMatchObject({ big: "20 seconds", sub: "Mostly thinking and writing" });
    expect(t.Changes).toMatchObject({ big: "None", sub: "No files changed" });
    expect(t.Checks!.big).toBe("None");
    expect(t.Usage!.big).toBe("Not reported");
    expect(t.Agent!.big).toBe("Claude");
    expect(t.Setup!.big).toBe("cockpit");
  });
  it("a mission no agent has run has no time, changes or checks", () => {
    const t = tiles(detail({ runs: [], repo_path: null }), [], "personal-codex");
    expect(Object.keys(t)).toEqual(["Usage", "Agent", "Setup"]);
    expect(t.Agent).toMatchObject({ big: "Codex", sub: "Will run this" });
    expect(t.Setup!.big).toBe("No repository");
  });
  it("names the changed files, adds up the runs, and says who took over", () => {
    const t = tiles(detail({
      runs: [run({ id: "r0", state: "FAILED", usage: { inputTokens: 16_000, outputTokens: 400 } }),
        run({ assistant_id: "personal-codex", started_at: at(21), ended_at: at(30), usage: { inputTokens: 2_000, outputTokens: 0, costUsd: 0.0421 } })],
      envelope: { constraints: [], artifacts: { changedFiles: ["src/a.ts", "src/b.ts"], testResults: [] } },
    }));
    expect(t.Changes).toMatchObject({ big: "2 files", sub: "a.ts and 1 more" });
    expect(t.Usage).toMatchObject({ big: "18.4k", sub: "Tokens, about $0.042" });
    expect(t.Agent).toMatchObject({ big: "Codex", sub: "Codex took over." });
  });
  it("tells zero from not reported", () => {
    expect(usageTotals([{ usage: { inputTokens: 0 } }])).toEqual({ input: 0, output: null, costUsd: null });
    expect([999, 1_000, 250_400, 1_250_000].map(compactNumber)).toEqual(["999", "1.0k", "250k", "1.3M"]);
  });
});

describe("the Checks tile", () => {
  const check = (status: string) => ({ name: status, required: true, passed: status === "passed", summary: "", status });
  const read = (passed: boolean, ...s: string[]) => checksTile({ passed, checks: s.map(check) } as never, null);
  it("keeps passed, failed, blocked and nothing to check apart", () => {
    expect(read(true, "passed", "passed", "skipped")).toEqual({ big: "2 of 2", sub: "Passed, 1 skipped", tone: "good" });
    expect(read(false, "passed", "failed")).toEqual({ big: "1 failed", sub: "1 of 2 passed", tone: "bad" });
    expect(read(false, "blocked")).toEqual({ big: "Blocked", sub: "1 check could not run", tone: "wait" });
    expect(read(true, "skipped")).toEqual({ big: "None", sub: "There was nothing to check" });
    expect(checksTile(null, undefined).sub).toBe("Agentic OS ran none");
  });
  it("shows only the current session's queue state until its turn starts or it settles", () => {
    const summary = { sessionId: "r1", runState: "claimed", passed: null, checks: {} } as never;
    const events = [event(3, 0, "phase", { note: "checks_waiting" }), event(4, 1, "phase", { note: "checks_running" }, "r2")];
    expect(checksTile(null, summary, events).big).toBe("Waiting for a turn");
    events.push(event(5, 2, "phase", { note: "checks_running" }));
    expect(checksTile(null, summary, events.reverse()).big).toBe("Checking");
    expect(checksTile({ passed: false, checks: [{ name: "test", required: true, passed: false, status: "blocked",
      summary: "The package install timed out" }] }, summary, events).sub).toBe("The package install timed out");
  });

  it("falls back to the plane's summary when no event carries the checks", () => {
    const summary = (over: object) => ({ sessionId: "es_1", verificationRunId: "vr_1", runState: "completed", passed: false,
      checks: { passed: 0, failed: 0, skipped: 0, blocked: 2 }, ...over }) as never;
    expect(checksTile(null, summary({}))).toMatchObject({ big: "Blocked", sub: "2 checks could not run" });
    expect(checksTile(null, summary({ runState: "claimed", passed: null })).big).toBe("Checking");
    expect(checksTile(null, summary({ runState: "interrupted", passed: null })).big).toBe("No result");
  });
});
