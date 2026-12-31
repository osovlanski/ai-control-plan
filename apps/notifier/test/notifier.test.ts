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
    expect(m.link).toBe("https://web.example.invalid/#/missions/t_need/approval");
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

  it("says nothing about a mission that was put off, and announces it when it is back", async () => {
    const row = { id: "AG-later", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } };
    plane.state.tasks = [row];
    await pollOnce(deps());
    plane.state.tasks = [{ ...row, place: { laterUntil: "2026-12-09T06:00:00.000Z" } }];
    await pollOnce(deps());
    expect(sink.messages).toHaveLength(1);
    plane.state.tasks = [row];
    await pollOnce(deps());
    expect(sink.messages).toHaveLength(2);
  });

  it("announces a finished mission once when its pull request needs the owner, and once when it is ready", async () => {
    const row = { id: "AG-pr", goal: GOAL, stage: { value: "done", rule: "terminal" } };
    const read = async (follow?: { reason: string }, laterUntil?: string) => { plane.state.tasks = [{ ...row, ...(follow ? { follow } : {}), ...(laterUntil ? { place: { laterUntil } } : {}) }]; await pollOnce(deps()); return sink.messages.length; };
    expect([await read(), await read({ reason: "tries_used" }), await read({ reason: "tries_used" }), await read(), await read({ reason: "ready" }), await read({ reason: "ready" }, "2026-12-09T06:00:00.000Z")]).toEqual([0, 1, 1, 1, 2, 2]);
    expect(sink.messages.map((m) => m.body)).toEqual(["Task AG-pr needs you: its pull request can't go on without you.", "Task AG-pr needs you: all checks of its pull request passed, and it waits for your merge."]);
    expect(sink.messages[1]!.link ?? "").not.toContain("github.com");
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
  it("links only an awaiting-approval message to the approval; other rules link to the mission", async () => {
    plane.state.tasks = [
      { id: "t_a", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } },
      { id: "t_i", goal: GOAL, stage: { value: "needs-you", rule: "waiting-input" } },
      { id: "t_l", goal: GOAL, stage: { value: "needs-you", rule: "limit-paused" } },
    ];
    await pollOnce(deps({ webBaseUrl: "https://web.example.invalid" }));
    const links = Object.fromEntries(sink.messages.map((m) => [m.title, m.link]));
    expect(links).toEqual({
      "aos: task t_a needs you": "https://web.example.invalid/#/missions/t_a/approval",
      "aos: task t_i needs you": "https://web.example.invalid/#/missions/t_i",
      "aos: task t_l needs you": "https://web.example.invalid/#/missions/t_l",
    });
  });

  it("keeps task text, tool names and approval details out of an approval message, and sends no action", async () => {
    plane.state.tasks = [{ id: "t_a", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" }, approval: { tool: "Bash", command: "rm -rf FAKE", requestId: "FAKE-req" } } as never];
    await pollOnce(deps({ webBaseUrl: "https://web.example.invalid" }));
    const m = sink.messages[0]!;
    expect(Object.keys(m).sort()).toEqual(["body", "link", "priority", "tags", "title"]);
    expect(JSON.stringify(m)).not.toMatch(/Bash|rm -rf|FAKE-req|FAKE secret goal|approve|deny/i);
  });

  describe("limit-paused cooldown", () => {
    const MIN = 60_000;
    const paused = () => { plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "limit-paused" } }]; };
    const working = () => { plane.state.tasks = [{ id: "t1", goal: GOAL, stage: { value: "working", rule: "live-run" } }]; };
    let clock = Date.parse("2026-12-16T08:00:00Z");
    const cool = (over: Partial<PollDeps> = {}) => deps({ limitPausedCooldownMs: 60 * MIN, now: () => new Date(clock), ...over });
    beforeEach(() => { clock = Date.parse("2026-12-16T08:00:00Z"); });

    it("holds a return inside the window, and a stay after it, but announces a return after it", async () => {
      paused(); await pollOnce(cool());
      expect(sink.messages).toHaveLength(1);
      // Flaps back in 10 minutes: held.
      working(); clock += 5 * MIN; await pollOnce(cool());
      paused(); clock += 5 * MIN; const held = await pollOnce(cool());
      expect(held.sent).toEqual([]);
      expect(logs.join("\n")).toContain("held task:t1 (limit-paused)");
      // Still paused after the window lapses: not announced (it never left needs-you).
      clock += 70 * MIN; await pollOnce(cool());
      expect(sink.messages).toHaveLength(1);
      // Leaves and returns after the window since the last message: announced again.
      working(); await pollOnce(cool());
      paused(); await pollOnce(cool());
      expect(sink.messages).toHaveLength(2);
    });

    it("is per task and per rule, and does not delay other rules", async () => {
      plane.state.tasks = [
        { id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "limit-paused" } },
        { id: "t2", goal: GOAL, stage: { value: "needs-you", rule: "limit-paused" } },
      ];
      await pollOnce(cool());
      plane.state.tasks = [
        { id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "awaiting-approval" } },
        { id: "t2", goal: GOAL, stage: { value: "working", rule: "live-run" } },
      ];
      clock += MIN; await pollOnce(cool());
      plane.state.tasks = [
        { id: "t1", goal: GOAL, stage: { value: "needs-you", rule: "limit-paused" } },
        { id: "t2", goal: GOAL, stage: { value: "needs-you", rule: "limit-paused" } },
        { id: "t3", goal: GOAL, stage: { value: "needs-you", rule: "limit-paused" } },
      ];
      clock += MIN; await pollOnce(cool());
      // t1 and t2 are held; t3 is new; the approval for t1 went out in between.
      expect(sink.messages.map((m) => m.title + " | " + m.body)).toEqual([
        "aos: task t1 needs you | Task t1 needs you: it is paused at a usage limit.",
        "aos: task t2 needs you | Task t2 needs you: it is paused at a usage limit.",
        "aos: task t1 needs you | Task t1 needs you: an approval is waiting.",
        "aos: task t3 needs you | Task t3 needs you: it is paused at a usage limit.",
      ]);
    });

    it("survives a restart through the state file, and prunes expired records", async () => {
      const path = join(dir, "state", "state.json");
      paused(); await pollOnce(cool());
      writeState(path, state);
      state = readState(path);
      expect(Object.keys(state.limitPausedAt ?? {})).toEqual(["t1"]);
      working(); clock += 5 * MIN; await pollOnce(cool());
      paused(); clock += 5 * MIN; await pollOnce(cool());
      expect(sink.messages).toHaveLength(1);
      working(); clock += 61 * MIN;
      const pruned = await pollOnce(cool());
      expect(pruned.changed).toBe(true);
      expect(state.limitPausedAt).toBeUndefined();
    });

    it("sends every return when the cooldown is off, and an old state file without the field still reads", async () => {
      paused(); await pollOnce(deps());
      working(); await pollOnce(deps());
      paused(); await pollOnce(deps());
      expect(sink.messages).toHaveLength(2);
      expect(state.limitPausedAt).toBeUndefined();
      const path = join(dir, "old.json");
      writeState(path, { version: 1, sent: {} });
      expect(readState(path)).toEqual({ version: 1, sent: {} });
    });

    it("a failed send starts no cooldown", async () => {
      paused(); sink.failNext = 1;
      await pollOnce(cool());
      expect(state.limitPausedAt).toBeUndefined();
      await pollOnce(cool());
      expect(sink.messages).toHaveLength(1);
    });
  });
});
