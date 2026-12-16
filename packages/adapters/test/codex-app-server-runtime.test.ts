import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantId, NormalizedEvent, RunSpec } from "@agent-plane/core";
const mock = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mock.spawn }));
import { CodexAdapter } from "../src/codex.js";

const run: RunSpec = { taskId: "AG-test" as never, prompt: "prompt", workdir: "/tmp", permissionPolicy: { mode: "read-only" }, env: { redactionRules: [], maxRuntimeMs: 2000 } };
let child: EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>; exitCode: number | null; signalCode: string | null };
let requests: Array<{ id: number; method: string; params: Record<string, unknown> }>;
let turnResponse = true;
let threadResponse = true;
let threadFields: Record<string, unknown>;
const notify = (method: string, params: Record<string, unknown>) => child.stdout.write(JSON.stringify({ method, params: { threadId: "thread", ...params } }) + "\n");
beforeEach(() => {
  requests = []; turnResponse = true; threadResponse = true;
  threadFields = {};
  child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => { child.signalCode = "SIGTERM"; return true; }), exitCode: null, signalCode: null });
  child.stdin.on("data", chunk => {
    const request = JSON.parse(String(chunk)); requests.push(request);
    if (!request.id || (request.method === "turn/start" && !turnResponse) || (request.method === "thread/start" && !threadResponse)) return;
    const result = request.method === "initialize" ? {} : request.method === "turn/start" ? { turn: { id: "turn" } } : request.method === "turn/steer" ? { turnId: "turn" } : { thread: { id: "thread", status: { type: "active", activeFlags: [] } }, ...threadFields };
    queueMicrotask(() => child.stdout.write(JSON.stringify({ id: request.id, result }) + "\n"));
  });
  mock.spawn.mockReset().mockReturnValue(child);
});
afterEach(() => { child.stdout.end(); });
const agent = () => new CodexAdapter("codex" as AssistantId, { appServerInput: true, codex: { codexPathOverride: "/pinned/codex" } });
async function started(owner: CodexAdapter, resume = false) {
  const handle = resume ? await owner.resume("thread" as never, run) : await owner.start(run);
  const events: NormalizedEvent[] = [];
  const pump = (async () => { for await (const event of owner.events(handle)) events.push(event); })();
  await vi.waitFor(() => expect(requests.some(r => r.method === "turn/start")).toBe(true));
  return { handle, events, pump };
}

describe("opt-in Codex execution owner", () => {
  it("preserves default SDK behavior and does not launch a process merely to describe it", async () => {
    const defaults = new CodexAdapter("codex" as AssistantId);
    expect(defaults.sessionInput).toBeUndefined();
    expect((await defaults.describe()).providerDetail?.runtime).toBe("@openai/codex-sdk");
    expect((await agent().describe()).core.supportsMidRunInput).toBe(false);
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it("refuses unsupported SDK credentials/config rather than silently changing accounts", () => {
    expect(() => new CodexAdapter("codex" as AssistantId, { appServerInput: true, codex: { env: { CODEX_HOME: "/custom/home" } } })).toThrow("custom SDK options");
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it.each(["thread/start", "thread/resume"])("records only the matching %s client setting without sending an effort", async method => {
    threadFields = { reasoningEffort: "xhigh", effort: "high", model: "FAKE-model-not-real", extra: "FAKE-private-not-real" };
    const { events, pump } = await started(agent(), method === "thread/resume");
    notify("turn/completed", { turn: { id: "turn", status: "completed" } });
    await pump;
    expect(events[0]?.payload).toEqual({
      providerSessionRef: "thread",
      clientReasoningEffort: { value: "xhigh", source: `codex-app-server.${method}`, scope: "thread" },
    });
    expect(events[0]?.raw).toBeUndefined();
    expect(requests.map(r => r.method)).toEqual(["initialize", "initialized", method, "turn/start"]);
    expect(JSON.stringify(requests)).not.toMatch(/effort/i);
  });

  it.each([undefined, null, "HIGH", "FAKE-private-not-real", 3, { value: "high" }])("omits missing or unrecognized client effort %j", async value => {
    threadFields = { reasoningEffort: value, effort: "high" };
    const { events, pump } = await started(agent());
    notify("thread/started", { threadId: "other", reasoningEffort: "high" });
    notify("turn/completed", { turn: { id: "turn", status: "completed" } });
    await pump;
    expect(events.map(e => e.payload)).toEqual([{ providerSessionRef: "thread" }, { ok: true }]);
  });

  it("owns the exact live thread and maps run, tool, output and usage events", async () => {
    const owner = agent(); const { handle, events, pump } = await started(owner);
    expect(mock.spawn).toHaveBeenCalledWith("/pinned/codex", ["app-server", "--listen", "stdio://"], expect.objectContaining({ cwd: "/tmp" }));
    expect(requests.find(r => r.method === "thread/start")?.params).toMatchObject({ cwd: "/tmp", sandbox: "read-only", approvalPolicy: "never" });
    const target = { sessionId: "kernel-session", assistantId: "codex", providerSessionRef: handle.providerSessionRef };
    expect(await owner.sessionInput!.enable(target)).toMatchObject({ available: true });
    await expect(owner.sessionInput!.deliver(target, { messageId: "m", kind: "text", text: "followup" })).rejects.toThrow("transport_ack_only");
    expect(requests.find(r => r.method === "turn/steer")?.params.clientUserMessageId).toBe("m");
    notify("item/started", { turnId: "turn", item: { id: "tool", type: "commandExecution", command: "sleep 1" } });
    notify("item/completed", { turnId: "turn", item: { id: "tool", type: "commandExecution", command: "sleep 1", status: "completed", exitCode: 0 } });
    notify("item/completed", { turnId: "turn", item: { type: "agentMessage", text: "done" } });
    notify("thread/tokenUsage/updated", { turnId: "turn", tokenUsage: { last: { inputTokens: 2, outputTokens: 3, cachedInputTokens: 1 } } });
    notify("turn/completed", { turn: { id: "turn", status: "completed" } });
    await pump;
    expect(events.map(e => e.type)).toEqual(["run.started", "tool.started", "tool.completed", "message", "usage.updated", "run.ended"]);
    expect(events.at(-1)?.payload).toEqual({ ok: true });
    expect(await owner.sessionInput!.probeTarget(target)).toMatchObject({ available: false });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("cancels the same turn and revokes reachability before completion", async () => {
    const owner = agent(); const { handle, events, pump } = await started(owner);
    const target = { sessionId: "kernel", assistantId: "codex", providerSessionRef: handle.providerSessionRef };
    await owner.sessionInput!.enable(target);
    await owner.cancel(handle); await pump;
    expect(requests.find(r => r.method === "turn/interrupt")?.params).toEqual({ threadId: "thread", turnId: "turn" });
    expect(await owner.sessionInput!.probeTarget(target)).toMatchObject({ available: false });
    expect(events.filter(e => e.type === "run.ended")).toHaveLength(1);
    expect(events.at(-1)?.payload).toEqual({ ok: false });
  });

  it("reports disconnect as failure once and preserves unavailable capability", async () => {
    const owner = agent(); const { handle, events, pump } = await started(owner);
    child.emit("exit", 1); await pump;
    expect(events.filter(e => e.type === "run.ended")).toHaveLength(1);
    expect(events.at(-1)?.payload).toEqual({ ok: false });
    expect(await owner.sessionInput!.enable({ sessionId: "kernel", assistantId: "codex", providerSessionRef: handle.providerSessionRef })).toMatchObject({ available: false });
  });

  it("keeps fast launch failures observable even if they happen before event subscription", async () => {
    mock.spawn.mockImplementation(() => { throw new Error("missing binary"); });
    const owner = agent(), handle = await owner.start(run);
    await new Promise(resolve => setImmediate(resolve));
    const events = []; for await (const event of owner.events(handle)) events.push(event);
    expect(events.map(e => e.type)).toEqual(["error", "run.ended"]);
    expect(events.at(-1)?.payload).toEqual({ ok: false });
  });

  it("resumes only the requested thread and fences mismatched identities", async () => {
    threadFields = { reasoningEffort: "high" };
    const owner = agent(), handle = await owner.resume("other-thread" as never, run);
    const events = []; for await (const event of owner.events(handle)) events.push(event);
    expect(requests.find(r => r.method === "thread/resume")?.params.threadId).toBe("other-thread");
    expect(requests.some(r => r.method === "turn/start")).toBe(false);
    expect(events.some(e => e.type === "run.started")).toBe(false);
    expect(events.at(-1)?.payload).toEqual({ ok: false });
  });

  describe("account/rateLimits/updated (pinned 0.154.0 shape)", () => {
    // The notification is account-scoped: no threadId. `notify` adds one, so these write it raw.
    const rateLimits = (snapshot: Record<string, unknown>) => child.stdout.write(JSON.stringify({ method: "account/rateLimits/updated", params: { rateLimits: {
      limitId: "codex", limitName: null, normalModelSlug: null, primary: null, secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: "FAKE-balance-not-real" }, individualLimit: null,
      spendControlReached: null, planType: "plus", rateLimitReachedType: null, ...snapshot,
    } } }) + "\n");
    const w = (usedPercent: number, resetsAt: number | null = null) => ({ usedPercent, windowDurationMins: 300, resetsAt });

    it("declares reportsLimits only for the app-server owner", async () => {
      expect((await agent().describe()).core.reportsLimits).toBe(true);
      expect((await new CodexAdapter("codex" as AssistantId).describe()).core.reportsLimits).toBe(false);
    });

    it("maps windows to usage.updated, limit.approaching and limit.hit, once, never copying account fields", async () => {
      const { events, pump } = await started(agent());
      rateLimits({ primary: w(42, 1797440000), secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: null } });
      rateLimits({ primary: null, secondary: null }); // sparse update with nothing readable: no event
      rateLimits({ primary: w(91) });
      rateLimits({ primary: w(100), rateLimitReachedType: "rate_limit_reached" });
      rateLimits({ primary: w(100), rateLimitReachedType: "workspace_member_usage_limit_reached" });
      notify("turn/completed", { turn: { id: "turn", status: "failed", error: { message: "You've hit your usage limit" } } });
      await pump;
      const limits = events.filter(e => ["usage.updated", "limit.approaching", "limit.hit"].includes(e.type));
      expect(limits.map(e => [e.type, e.payload])).toEqual([
        ["usage.updated", { quota: [
          { window: "codex.primary", usedPercent: 42, resetsAt: new Date(1797440000 * 1000).toISOString() },
          { window: "codex.secondary", usedPercent: 7 },
        ] }],
        ["limit.approaching", { quota: [{ window: "codex.primary", usedPercent: 91 }] }],
        ["limit.hit", { quota: [{ window: "codex.primary", usedPercent: 100 }] }],
      ]);
      expect(limits.at(-1)?.summary).toBe("Codex limit reached (rate_limit_reached)");
      expect(events[0]?.type).toBe("run.started");
      expect(events.map(e => e.type).slice(-2)).toEqual(["error", "run.ended"]);
      expect(events.every(e => e.raw === undefined)).toBe(true);
      expect(JSON.stringify(events)).not.toMatch(/FAKE-balance-not-real|plus/);
    });

    it("ignores an update before the thread starts and an unknown reached type", async () => {
      threadResponse = false; turnResponse = false;
      const owner = agent(), handle = await owner.start(run);
      const events: NormalizedEvent[] = [];
      const pump = (async () => { for await (const event of owner.events(handle)) events.push(event); })();
      await vi.waitFor(() => expect(requests.some(r => r.method === "thread/start")).toBe(true));
      rateLimits({ primary: w(99) }); // the thread is not started yet
      const threadStart = requests.find(r => r.method === "thread/start")!;
      child.stdout.write(JSON.stringify({ id: threadStart.id, result: { thread: { id: "thread" } } }) + "\n");
      await vi.waitFor(() => expect(requests.some(r => r.method === "turn/start")).toBe(true));
      rateLimits({ primary: w(10), rateLimitReachedType: "FAKE-reached-not-real" });
      await owner.cancel(handle); await pump;
      expect(events.map(e => e.type)).toEqual(["run.started", "usage.updated", "error", "run.ended"]);
      expect(JSON.stringify(events)).not.toContain("FAKE-reached-not-real");
    });
  });
});
