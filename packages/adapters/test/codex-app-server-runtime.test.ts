import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accumulateInRun, type AssistantId, type NormalizedEvent, type RunSpec } from "@agent-plane/core";
import { WAIT_LIMIT_MS } from "../../../vitest.shared.js";
const mock = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mock.spawn }));
import { reviewedAgentForAsset } from "@agent-plane/core";
import { LEAVE_UNCOMMITTED, profileSettingsFor } from "../src/codex-profile-runtime.js";
import { CodexAdapter } from "../src/codex.js";

const run: RunSpec = { taskId: "AG-test" as never, prompt: "prompt", workdir: "/tmp", permissionPolicy: { mode: "read-only" }, env: { redactionRules: [], maxRuntimeMs: 2000 } };
let child: EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>; exitCode: number | null; signalCode: string | null };
let requests: Array<{ id: number; method: string; params: Record<string, unknown> }>;
let turnResponse = true;
let threadResponse = true;
let inventory: unknown[] = [];
let threadFields: Record<string, unknown>;
// What the launched process reads from its prelude, as `config/read` gives it back.
let instructions: string | undefined;
const notify = (method: string, params: Record<string, unknown>) => child.stdout.write(JSON.stringify({ method, params: { threadId: "thread", ...params } }) + "\n");
beforeEach(() => {
  requests = []; turnResponse = true; threadResponse = true;
  threadFields = {}; inventory = []; instructions = undefined;
  child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => { child.signalCode = "SIGTERM"; return true; }), exitCode: null, signalCode: null });
  child.stdin.on("data", chunk => {
    if (!String(chunk).startsWith("{")) {
      const line = Buffer.from(String(chunk), "base64").toString().split("\n").find(l => l.startsWith("developer_instructions="));
      instructions = line && JSON.parse(line.slice("developer_instructions=".length)) as string;
      return;
    }
    const request = JSON.parse(String(chunk)); requests.push(request);
    if (!request.id || (request.method === "turn/start" && !turnResponse) || (request.method === "thread/start" && !threadResponse)) return;
    const result = request.method === "config/read" ? {config:{developer_instructions:instructions}} : request.method === "mcpServerStatus/list" ? {data:inventory} : request.method === "initialize" ? {} : request.method === "turn/start" ? { turn: { id: "turn" } } : request.method === "turn/steer" ? { turnId: "turn" } : { thread: { id: "thread", status: { type: "active", activeFlags: [] } }, ...threadFields };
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
  await vi.waitFor(() => expect(requests.some(r => r.method === "turn/start")).toBe(true), { timeout: WAIT_LIMIT_MS });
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
    notify("item/completed", { turnId: "turn", item: { type: "fileChange", status: "completed", changes: [{ path: "a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-1\n+2\n" }] } });
    notify("item/completed", { turnId: "turn", item: { type: "agentMessage", text: "done" } });
    notify("thread/tokenUsage/updated", { turnId: "turn", tokenUsage: { last: { inputTokens: 2, outputTokens: 3, cachedInputTokens: 1 } } });
    notify("turn/completed", { turn: { id: "turn", status: "completed" } });
    await pump;
    expect(events.map(e => e.type)).toEqual(["run.started", "tool.started", "tool.completed", "file.changed", "message", "usage.updated", "run.ended"]);
    expect(events.find(e => e.type === "file.changed")?.payload).toEqual({ path: "a.ts", kind: "update", ok: true, diff: "@@ -1 +1 @@\n-1\n+2\n" });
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

  it("cannot complete successfully after cancellation has sent an interrupt", async () => {
    const owner = agent();
    const { handle, events, pump } = await started(owner);
    // Interrupt acknowledgment is queued in a microtask. Completion can arrive first.
    const cancelling = owner.cancel(handle);
    expect(requests.at(-1)?.method).toBe("turn/interrupt");
    notify("turn/completed", { turn: { id: "turn", status: "completed" } });
    await cancelling;
    await pump;
    expect(events.filter(e => e.type === "run.ended")).toMatchObject([
      { summary: "Run cancelled", payload: { ok: false } },
    ]);
    expect(child.kill).toHaveBeenCalledTimes(1);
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
      await vi.waitFor(() => expect(requests.some(r => r.method === "thread/start")).toBe(true), { timeout: WAIT_LIMIT_MS });
      rateLimits({ primary: w(99) }); // the thread is not started yet
      const threadStart = requests.find(r => r.method === "thread/start")!;
      child.stdout.write(JSON.stringify({ id: threadStart.id, result: { thread: { id: "thread" } } }) + "\n");
      await vi.waitFor(() => expect(requests.some(r => r.method === "turn/start")).toBe(true), { timeout: WAIT_LIMIT_MS });
      rateLimits({ primary: w(10), rateLimitReachedType: "FAKE-reached-not-real" });
      await owner.cancel(handle); await pump;
      expect(events.map(e => e.type)).toEqual(["run.started", "usage.updated", "error", "run.ended"]);
      expect(JSON.stringify(events)).not.toContain("FAKE-reached-not-real");
    });
  });
});

describe("profiled Codex", () => {
  const launcher = { sudo:"/usr/bin/sudo", user:"aos-agent", group:"aos", wrapper:"/agent", executable:"/claude" };
  const owner = (agent = false) => new CodexAdapter("codex" as AssistantId,{profiledCodex:true,...(agent ? {agentLauncher:launcher} : {})});
  const profile = {harness:"codex",fidelity:"full",profileDigest:"digest",secretRefs:[],root:"/profiles/run",
    launch:{harness:"codex",config:{developer_instructions:"DIY"}}} as unknown as RunSpec["profile"];
  const spec: RunSpec = {...run,env:{...run.env,approvalWaitMs:1000},profile,permissionPolicy:{mode:"prompt-on-escalation"}};
  const approved = {approvalPolicy:"on-request",approvalsReviewer:"user",sandbox:{type:"workspaceWrite",networkAccess:false,writableRoots:[]}};
  it("excludes the default codex_apps server at source and preserves escalation settings", () => {
    const settings = profileSettingsFor(spec);
    const lines = Buffer.from(settings.prelude, "base64").toString("utf8").split("\n");
    expect(lines).toContain("features.apps=false");
    expect(lines).toContain('approval_policy="on-request"');
    expect(lines).toContain('sandbox_mode="workspace-write"');
    expect(lines).toContain("sandbox_workspace_write.network_access=false");
    expect(lines).toContain('shell_environment_policy.set.PATH="/opt/aos-tools/bin:/usr/local/bin:/usr/bin:/bin"');
  });
  it("refuses missing and partial profiles before spawning", async () => {
    await expect(owner().start(run)).rejects.toThrow(/full/);
    await expect(owner().start({...spec,profile:{...profile!,fidelity:"partial"}})).rejects.toThrow(/full/);
    expect(mock.spawn).not.toHaveBeenCalled();
  });
  it("requires a configured agent launcher and refuses secrets", async () => {
    const agentRun = {...spec, runAs:{kind:"agent" as const,unit:"unit"}};
    expect((await owner().describe()).harness?.agentUser).toBeFalsy();
    await expect(owner().start(agentRun)).rejects.toThrow(/launcher/);
    await expect(owner(true).start({...agentRun,secretEnv:{KEY:"FAKE-key-not-real"}})).rejects.toThrow(/secret/);
    expect(mock.spawn).not.toHaveBeenCalled();
    const adapter = owner(true);
    expect((await adapter.describe()).harness?.agentUser).toBe(true);
    const handle = await adapter.start(agentRun);
    expect(mock.spawn.mock.calls[0]?.[0]).toBe("/usr/bin/sudo");
    expect(mock.spawn.mock.calls[0]?.[1]).toEqual(["-n","-u","aos-agent","-g","aos","--","/agent","run","unit","3","/tmp","--","/usr/local/lib/aos/codex-profile"]);
    await adapter.cancel(handle);
  });
  it.each([true,false])("requires user decision %s and consumes the correlated request once", async answer => {
    threadFields = approved;
    const adapter = owner();
    const handle = await adapter.start(spec);
    const events: NormalizedEvent[] = [];
    const pump = (async () => { for await (const e of adapter.events(handle)) events.push(e); })();
    await vi.waitFor(()=>expect(requests.some(r=>r.method==="turn/start")).toBe(true), { timeout: WAIT_LIMIT_MS });
    expect(requests.find(r=>r.method==="thread/start")?.params).toMatchObject({sandbox:"workspace-write",approvalPolicy:"on-request",approvalsReviewer:"user"});
    expect(events[0]?.payload).toMatchObject({profileEvidence:{ok:true,profileDigest:"digest"}});
    child.stdout.write(JSON.stringify({method:"item/commandExecution/requestApproval",id:74,
      params:{threadId:"other",turnId:"turn",itemId:"cmd",command:"echo demo"}})+"\n");
    expect(requests.at(-1)).toMatchObject({id:74,error:{code:-32601}});
    child.stdout.write(JSON.stringify({method:"item/commandExecution/requestApproval",id:75,
      params:{threadId:"thread",turnId:"turn",itemId:"cmd",command:"echo demo"}})+"\n");
    await vi.waitFor(()=>expect(events.at(-1)?.type).toBe("approval.requested"), { timeout: WAIT_LIMIT_MS });
    expect(requests.some(r=>r.id===75)).toBe(false);
    const requestId = (events.at(-1)?.payload as {requestId:string}).requestId;
    const input = {kind:"approval" as const,requestId,approved:answer};
    await adapter.send!(handle,input);
    expect(requests.at(-1)).toEqual({id:75,result:{decision:answer?"accept":"decline"}});
    await expect(adapter.send!(handle,input)).rejects.toThrow();
    notify("turn/completed",{turn:{id:"turn",status:"completed"}});
    await pump;
  });
  describe("queued approvals", () => {
    afterEach(() => { vi.useRealTimers(); });

    async function open() {
      threadFields = approved;
      const adapter = owner();
      const handle = await adapter.start(spec);
      const events: NormalizedEvent[] = [];
      const pump = (async () => { for await (const event of adapter.events(handle)) events.push(event); })();
      await vi.waitFor(() => expect(requests.some(r => r.method === "turn/start")).toBe(true), { timeout: WAIT_LIMIT_MS });
      vi.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["Date", "setTimeout", "clearTimeout"] });
      const shown = () => events.filter(e => e.type === "approval.requested").map(e => e.payload as {
        requestId: string; tool: string; input: { itemId: string };
      });
      const answer = (requestId: string, approved: boolean) => adapter.send!(handle, { kind: "approval", requestId, approved });
      return { pump, shown, answer, cancel: () => adapter.cancel(handle) };
    }

    function ask(id: number, extra = {}, file = false) {
      child.stdout.write(JSON.stringify({ id, method: file ? "item/fileChange/requestApproval" : "item/commandExecution/requestApproval",
        params: { threadId: "thread", turnId: "turn", itemId: String(id), ...(file ? {} : { command: "echo demo" }), ...extra } }) + "\n");
    }
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    const replies = () => requests.filter(r => !r.method);
    const decline = (id: number) => ({ id, result: { decision: "decline" } });
    const end = () => notify("turn/completed", { turn: { id: "turn", status: "completed" } });

    it("shows one request at a time in arrival order and never reuses an answer", async () => {
      const { shown, answer, pump } = await open();
      ask(81); ask(82, {}, true); ask(83);
      await flush();
      expect(shown().map(a => a.input.itemId)).toEqual(["81"]);
      expect(replies()).toEqual([]);
      const first = shown()[0]!.requestId;
      await answer(first, true);
      await flush();
      expect(shown().map(a => a.tool)).toEqual(["shell", "fileChange"]);
      await expect(answer(first, true)).rejects.toThrow("approval not pending");
      expect(replies()).toEqual([{ id: 81, result: { decision: "accept" } }]);
      await answer(shown()[1]!.requestId, false);
      await flush();
      expect(shown().map(a => a.input.itemId)).toEqual(["81", "82", "83"]);
      expect(new Set(shown().map(a => a.requestId)).size).toBe(3);
      await answer(shown()[2]!.requestId, true);
      expect(replies()).toEqual([{ id: 81, result: { decision: "accept" } }, decline(82), { id: 83, result: { decision: "accept" } }]);
      end(); await pump;
    });

    it("keeps four waiting and refuses invalid, duplicate and excess frames immediately", async () => {
      const { cancel, pump } = await open();
      ask(81); ask(82); ask(82); ask(90, { turnId: "other" }); ask(91, { additionalPermissions: {} });
      ask(83); ask(84); ask(85); ask(86);
      expect(replies()).toMatchObject([82, 90, 91, 86].map(id => ({ id, error: { code: -32601 } })));
      await cancel(); await pump;
      expect(replies().slice(4)).toEqual([81, 82, 83, 84, 85].map(decline));
    });

    it.each(["cancel", "turn end", "timeout", "answer after expiry"])("declines all unanswered requests on %s", async stop => {
      const { shown, answer, pump, cancel } = await open();
      ask(81); ask(82); ask(83);
      await flush();
      if (stop === "cancel") await cancel();
      else if (stop === "turn end") end();
      else if (stop === "timeout") await vi.advanceTimersByTimeAsync(1000);
      else {
        vi.setSystemTime(Date.now() + 1000); // The deadline passed before the timer callback ran.
        await answer(shown()[0]!.requestId, true);
      }
      await pump;
      expect(replies()).toEqual([81, 82, 83].map(decline));
      expect(shown()).toHaveLength(1);
      await expect(answer(shown()[0]!.requestId, true)).rejects.toThrow();
    });

    it("charges the whole queue once before a later approval wait", async () => {
      const { shown, answer, pump } = await open();
      ask(81); ask(82);
      await vi.advanceTimersByTimeAsync(300);
      await answer(shown()[0]!.requestId, false);
      await vi.advanceTimersByTimeAsync(400);
      expect(shown()).toHaveLength(2);
      await answer(shown()[1]!.requestId, false);
      await vi.advanceTimersByTimeAsync(100);
      ask(83);
      await vi.advanceTimersByTimeAsync(299);
      expect(replies()).toEqual([decline(81), decline(82)]);
      await vi.advanceTimersByTimeAsync(1);
      expect(replies()).toEqual([decline(81), decline(82), decline(83)]);
      await pump;
    });

    it("shares one deadline across arrivals, promotions and late answers", async () => {
      const { shown, answer, pump } = await open();
      ask(81);
      await vi.advanceTimersByTimeAsync(600);
      ask(82); ask(83);
      await answer(shown()[0]!.requestId, true);
      await vi.advanceTimersByTimeAsync(399);
      expect(shown()).toHaveLength(2);
      expect(replies()).toEqual([{ id: 81, result: { decision: "accept" } }]);
      await vi.advanceTimersByTimeAsync(1);
      expect(replies().slice(1)).toEqual([decline(82), decline(83)]);
      await pump;
      await expect(answer(shown()[1]!.requestId, true)).rejects.toThrow();
    });
  });

  it.each(["cancel", "limit"])("reports profiled usage before the harness stops reading on %s", async stop => {
    threadFields = approved;
    const adapter = owner();
    const handle = await adapter.start(spec);
    const events: NormalizedEvent[] = [];
    const pump = (async () => { for await (const e of adapter.events(handle)) events.push(e); })();
    await vi.waitFor(() => expect(requests.some(r => r.method === "turn/start")).toBe(true), { timeout: WAIT_LIMIT_MS });
    const total = { inputTokens: 120, cachedInputTokens: 20, outputTokens: 8 };
    notify("thread/tokenUsage/updated", { turnId: "turn", tokenUsage: { total } });
    if (stop === "limit") {
      notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300 }, rateLimitReachedType: "rate_limit_reached" } });
    } else {
      notify("item/started", { item: { type: "commandExecution", command: "true" } });
    }
    await adapter.cancel(handle);
    await pump;
    expect(events.slice(0, 3).map(e => e.type)).toEqual(["run.started", "usage.updated", stop === "limit" ? "limit.hit" : "tool.started"]);
    expect(events[1]?.payload).toMatchObject({ scope: "run", inputTokens: 100, outputTokens: 8, cachedInputTokens: 20 });
    expect(events.filter(e => e.type === "usage.updated")).toHaveLength(1);
  });

  it("counts the thread's total, not the last request, and without cached reads", async () => {
    threadFields = approved;
    const adapter = owner();
    const handle = await adapter.start(spec);
    const events: NormalizedEvent[] = [];
    const pump = (async () => { for await (const e of adapter.events(handle)) events.push(e); })();
    await vi.waitFor(() => expect(requests.some(r => r.method === "turn/start")).toBe(true), { timeout: WAIT_LIMIT_MS });
    const usage = (inputTokens: number, cachedInputTokens: number, outputTokens: number) =>
      ({ inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 1 });
    notify("thread/tokenUsage/updated", { turnId: "turn", tokenUsage: { total: usage(1000, 0, 50), last: usage(1000, 0, 50) } });
    notify("thread/tokenUsage/updated", { turnId: "turn", tokenUsage: { total: usage(2500, 900, 80), last: usage(1500, 900, 30) } });
    // An unreadable figure keeps the last good one.
    notify("thread/tokenUsage/updated", { turnId: "turn", tokenUsage: { total: null, last: usage(9, 0, 9) } });
    notify("turn/completed", { turn: { id: "turn", status: "completed" } });
    await pump;
    const counted = events.filter(e => e.type === "usage.updated").map(e => e.payload);
    expect(counted).toEqual([expect.objectContaining({ inputTokens: 1000, outputTokens: 50 }), {
      scope: "run", inputTokens: 1600, outputTokens: 80, cachedInputTokens: 900, cacheWriteInputTokens: 0, reasoningOutputTokens: 1,
      threadTotal: { inputTokens: 2500, cachedInputTokens: 900, outputTokens: 80 },
    }]);
    expect(accumulateInRun("cumulative", counted as never)).toEqual({ input: 1600, output: 80 });
  });

  it.each([["prompt-on-escalation", true], ["read-only", false]] as const)("in %s, tells Codex the plane commits: %s", async (mode, told) => {
    threadFields = mode === "read-only" ? { ...approved, approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } } : approved;
    const adapter = owner();
    const handle = await adapter.start({ ...spec, permissionPolicy: { mode } });
    await vi.waitFor(() => expect(requests.some(r => r.method === "turn/start")).toBe(true), { timeout: WAIT_LIMIT_MS });
    expect(instructions).toBe(told ? "DIY\n\n" + LEAVE_UNCOMMITTED : "DIY");
    expect(requests.find(r => r.method === "turn/start")?.params.input).toEqual([{ type: "text", text: "prompt" }]);
    await adapter.cancel(handle);
    const bare = {...profile!, launch: {harness:"codex" as const, config:{}}};
    expect(profileSettingsFor({ ...spec, profile: bare, permissionPolicy: { mode } }).instructions).toBe(told ? LEAVE_UNCOMMITTED : undefined);
  });

  it.each(["exact", "missing", "extra"])("checks the %s installed tool inventory before the first turn", async kind => {
    const id = "installed.diy.server";
    const release = reviewedAgentForAsset(id)!;
    const tools = Object.fromEntries(release.tools.map(t => [t, {}]));
    if (kind === "missing") delete tools[release.tools.at(-1)!];
    if (kind === "extra") tools["diy.unreviewed"] = {};
    inventory = [{name:"installed_diy_server", tools}];
    threadFields = approved;
    const adapter = owner();
    const handle = await adapter.start({...spec, profile: {...profile!, launch: {
      harness:"codex", config:{developer_instructions:"DIY"}, mcpServers: {
        installed_diy_server: {asset:{id,digest:"fixture"}, command:"node", args:["launch",release.packageDigest], envRefs:{}},
      },
    }}});
    const events = (async () => { for await (const event of adapter.events(handle)) {
      if (event.type === "run.ended") break;
    } })();
    if (kind === "exact") {
      await vi.waitFor(() => expect(requests.some(r => r.method === "turn/start")).toBe(true), { timeout: WAIT_LIMIT_MS });
      notify("turn/completed", { turn: { id: "turn", status: "completed" } });
    }
    await events;
    expect(requests.some(r => r.method === "mcpServerStatus/list")).toBe(true);
    expect(requests.some(r => r.method === "turn/start")).toBe(kind === "exact");
  });

  it("allows ahead the reviewed read tools, Career's one unattended save, and nothing of DIY", () => {
    const config = (id: string, packageDigest: string, mode: RunSpec["permissionPolicy"]["mode"] = "prompt-on-escalation") => {
      const settings = profileSettingsFor({...spec, permissionPolicy: {mode}, profile: {...profile!, launch: {
        harness:"codex", config:{developer_instructions:"x"}, mcpServers: {
          ["installed_" + id + "_server"]: {asset:{id:"installed." + id + ".server",digest:"fixture"}, command:"node", args:["launch",packageDigest], envRefs:{}},
        },
      }}});
      return Buffer.from(settings.prelude, "base64").toString().split("\n").filter(line => line.includes("approval_mode"));
    };
    const zuzim = reviewedAgentForAsset("installed.zuzim.server")!;
    expect(config("zuzim", zuzim.packageDigest)).toEqual(["spending_summary", "cash_flow", "portfolio", "market_snapshot", "news", "brief_data"]
      .map(tool => `mcp_servers.installed_zuzim_server.tools."zuzim.${tool}".approval_mode="approve"`));
    expect(config("diy", reviewedAgentForAsset("installed.diy.server")!.packageDigest)).toEqual([]);
    const career = reviewedAgentForAsset("installed.career.server")!;
    const lines = (tools: readonly string[]) => tools.map(tool => `mcp_servers.installed_career_server.tools."${tool}".approval_mode="approve"`);
    for (const mode of ["prompt-on-escalation", "auto-approve"] as const) {
      expect(config("career", career.packageDigest, mode)).toEqual(lines([...career.readTools!, "career.save_scan"]));
    }
    expect(config("career", career.packageDigest, "read-only")).toEqual(lines(career.readTools!));
    for (const id of ["zuzim", "career"]) expect(() => config(id, "sha256:" + "0".repeat(64))).toThrow("reviewed local package");
  });

  it.each(["sandbox","inventory"])("stops before the turn on unexpected %s", async kind => {
    if (kind === "inventory") {
      threadFields = approved;
      inventory = [{name:"ambient",tools:{ambient:{}}}];
    }
    const adapter = owner();
    const handle = await adapter.start(spec);
    const events = [];
    for await (const event of adapter.events(handle)) events.push(event);
    expect(events.at(-1)?.payload).toMatchObject({ok:false});
    expect(requests.some(r=>r.method==="turn/start")).toBe(false);
  });
});
