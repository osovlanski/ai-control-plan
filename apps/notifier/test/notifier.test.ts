import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { pollOnce, type PollDeps } from "../src/notifier.js";
import { planeReader, readNotifierSecret } from "../src/plane.js";
import { emptyState, readState, writeState, type NotifierState } from "../src/state.js";
import { credentialFile, fakePlane, FakeSink, tempDir } from "./helpers.js";

const GOAL = "FAKE secret goal text that must never leave the plane";

describe("pollOnce against a fake plane", () => {
  let plane: Awaited<ReturnType<typeof fakePlane>>;
  let dir: string;
  let sink: FakeSink;
  let state: NotifierState;
  const logs: string[] = [];

  beforeEach(async () => {
    plane = await fakePlane();
    dir = tempDir();
    sink = new FakeSink("fake");
    state = emptyState();
    logs.length = 0;
  });
  afterEach(() => plane.close());

  const deps = (over: Partial<PollDeps> = {}): PollDeps => {
    const cred = credentialFile(dir);
    return {
      plane: planeReader(plane.origin, () => readNotifierSecret(cred).secret),
      sinks: [sink],
      state,
      notify: { needsYou: true, morningReport: true },
      now: () => new Date("2026-12-08T08:00:00.000Z"),
      log: (l) => logs.push(l),
      ...over,
    };
  };

  it("announces a task awaiting approval exactly once, with no task text", async () => {
    plane.state.tasks = [
      { id: "t_need", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } },
      { id: "t_work", goal: GOAL, stage: { value: "working", rule: "live-run" } },
    ];
    const first = await pollOnce(deps({ webBaseUrl: "https://web.example.invalid" }));
    const second = await pollOnce(deps({ webBaseUrl: "https://web.example.invalid" }));
    expect(first.sent).toEqual([{ key: "task:t_need", sink: "fake" }]);
    expect(second.sent).toEqual([]);
    expect(sink.messages).toHaveLength(1);
    const m = sink.messages[0]!;
    expect(m.title).toBe("aos: task t_need needs you");
    expect(m.body).toBe("Task t_need needs you: an approval is waiting.");
    expect(m.link).toBe("https://web.example.invalid/#/missions/t_need");
    expect(m.priority).toBe("high");
    expect(JSON.stringify(sink.messages)).not.toContain("FAKE secret goal");
    expect(logs.join("\n")).not.toContain("FAKE secret goal");
    expect(plane.state.requests.every((r) => r.auth === "Bearer FAKE-notifier-read-secret-not-real")).toBe(true);
  });

  it("announces again when the rule changes or the task returns to needs-you", async () => {
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } }];
    await pollOnce(deps());
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "waiting-input" } }];
    await pollOnce(deps());
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "working", rule: "live-run" } }];
    const cleared = await pollOnce(deps());
    expect(cleared.changed).toBe(true);
    expect(state.sent["task:t1"]).toBeUndefined();
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } }];
    await pollOnce(deps());
    expect(sink.messages.map((m) => m.body)).toEqual([
      "Task t1 needs you: an approval is waiting.",
      "Task t1 needs you: it is waiting for your input.",
      "Task t1 needs you: an approval is waiting.",
    ]);
  });

  it("de-duplicates across a restart through the state file", async () => {
    const path = join(dir, "state", "state.json");
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "limit-paused" } }];
    const r = await pollOnce(deps());
    if (r.changed) writeState(path, state);
    state = readState(path);
    await pollOnce(deps());
    expect(sink.messages).toHaveLength(1);
  });

  it("retries only the sink that failed", async () => {
    const other = new FakeSink("other");
    other.failNext = 1;
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } }];
    const first = await pollOnce(deps({ sinks: [sink, other] }));
    expect(first.failed.map((f) => f.sink)).toEqual(["other"]);
    const second = await pollOnce(deps({ sinks: [sink, other] }));
    expect(second.sent).toEqual([{ key: "task:t1", sink: "other" }]);
    expect(sink.messages).toHaveLength(1);
    expect(other.messages).toHaveLength(1);
  });

  it("records nothing when every sink fails, so the next poll retries", async () => {
    sink.failNext = 1;
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } }];
    const first = await pollOnce(deps());
    expect(first.changed).toBe(false);
    expect(state.sent).toEqual({});
    await pollOnce(deps());
    expect(sink.messages).toHaveLength(1);
  });

  it("announces a morning report once per closed window, and not while it is open", async () => {
    plane.state.report = { window: { id: "w1", opensAt: "2026-12-08T00:00:00Z", closesAt: "2026-12-08T06:00:00Z", closed: false }, outcomes: {}, attempts: [], unresolvedEffects: [], autopilot: { status: "running", stopReason: null } };
    await pollOnce(deps());
    expect(sink.messages).toHaveLength(0);
    plane.state.report = {
      window: { id: "w1", opensAt: "2026-12-08T00:00:00Z", closesAt: "2026-12-08T06:00:00Z", closed: true },
      outcomes: { published: 1, failed: 1 },
      attempts: [{ taskId: "t_a", reason: GOAL }, { taskId: "t_b", reason: GOAL }],
      unresolvedEffects: [{ kind: "publication_waiting", detail: GOAL }],
      autopilot: { status: "idle", stopReason: null },
    };
    await pollOnce(deps());
    await pollOnce(deps());
    expect(sink.messages).toHaveLength(1);
    expect(sink.messages[0]!.body).toBe([
      "Autopilot window w1 closed.",
      "Attempts: 2 (published 1, failed 1).",
      "Unresolved effects: 1.",
      "Autopilot: idle.",
      "Read it with: aos autopilot report",
    ].join("\n"));
    expect(sink.messages[0]!.priority).toBe("high");
    expect(JSON.stringify(sink.messages)).not.toContain("FAKE secret goal");
  });

  it("honours notify switches", async () => {
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } }];
    await pollOnce(deps({ notify: { needsYou: false, morningReport: true } }));
    expect(sink.messages).toHaveLength(0);
    expect(plane.state.requests.map((r) => r.path)).toEqual(["/api/autopilot/report"]);
  });

  it("fails the poll, without sending, when the plane refuses the credential", async () => {
    const cred = credentialFile(tempDir(), ["tasks.read"], "FAKE-wrong-secret-not-real");
    plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } }];
    await expect(pollOnce(deps({ plane: planeReader(plane.origin, () => readNotifierSecret(cred).secret) }))).rejects.toThrow("GET /api/tasks: HTTP 401");
    expect(sink.messages).toHaveLength(0);
  });

  it("neutralises odd characters in IDs from the plane", async () => {
    plane.state.tasks = [{ id: "t1\nInjected: header", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } }];
    await pollOnce(deps());
    expect(sink.messages[0]!.title).toBe("aos: task t1?Injected:?header needs you");
  });
});
