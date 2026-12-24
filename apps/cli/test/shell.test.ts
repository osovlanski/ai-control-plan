import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import { connect } from "../src/client.js";
import { runInbox } from "../src/inbox.js";
import { runShell } from "../src/shell.js";
import { droppingProxy } from "./dropping-proxy.js";
import { bootComposedPlane } from "./composed-plane.js";
import { bootPlane, TWO_FAKES, type Plane } from "./helpers.js";
import { WAIT_LIMIT_MS } from "../../../vitest.shared.js";

const MISSION = "Mission [number, i inbox, r refresh, q quit]";
const CONFIRM = "Start this composition? [y start, n keep it created, a <assistant> re-route]";
const APPROVAL = "Approve [y], deny [n], or detach [d, default]?";

function openShell(plane: Plane, args: string[] = [], fetchImpl: typeof fetch = fetch) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  let output = "";
  const tty = Object.assign(new Writable({
    write(chunk, _encoding, callback) { output += chunk.toString(); callback(); },
  }), { isTTY: true, columns: 100 });
  // readline only needs the input raw-mode seam and the output width/TTY flag.
  const errors: string[] = [];
  const requests: Array<{ method?: string; path: string; body?: unknown }> = [];
  const promise = runShell(args, {
    input: input as unknown as NodeJS.ReadStream,
    output: tty as unknown as NodeJS.WriteStream,
    out: text => { output += `${text}\n`; },
    err: text => errors.push(text),
    connect: (capability, options) => connect(capability, {
      ...options,
      env: { AGENT_PLANE_HOME: plane.home, AOS_API_URL: plane.origin },
      fetchImpl: async (url, init) => {
        const { pathname, search } = new URL(String(url));
        requests.push({
          method: init?.method, path: pathname + search,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return fetchImpl(url, init);
      },
    }),
  });
  const text = () => stripVTControlCharacters(output);
  return {
    input, promise, errors, requests, text,
    write: (line: string) => input.write(`${line}\r`),
    clear: () => { output = ""; },
    see: (value: string) => vi.waitFor(() => expect(text()).toContain(value), { timeout: WAIT_LIMIT_MS }),
    async close() { input.end(); await promise; },
  };
}

it("selects a mission, cancels live follow, returns to the list and exits", async () => {
  const plane = await bootPlane();
  const taskId = plane.built.tasks.create({ goal: "Inspect the parser" }).taskId;
  const shell = openShell(plane, [], async (url, init) => {
    const response = await fetch(url, init);
    if (new URL(String(url)).pathname !== "/api/tasks") return response;
    const tasks = await response.json() as Record<string, unknown>[];
    return Response.json(tasks.map(task => ({ ...task, stage: { value: "needs-you", rule: "awaiting-approval" } })));
  });
  const { see, input, promise, errors } = shell;
  try {
    await see("Mission [number, i inbox, r refresh, q quit]");
    await see(taskId);
    await see("Agentic OS v");
    await see("Mission shell");
    input.write("i\r");
    await see("Session input is disabled.");
    await see("Inbox [number, b back, r refresh, q quit]");
    shell.clear();
    input.write("1\r");
    await see("No Harness sessions recorded");
    await see("Mission [w watch, r refresh, b back, q quit]");
    input.write("w\r");
    await see("-- state");
    shell.clear();
    input.write("\u0003");
    await see("Mission [w watch, r refresh, b back, q quit]");
    input.write("b\r");
    await see("Inbox [number, b back, r refresh, q quit]");
    input.write("b\r");
    await see("Mission [number, i inbox, r refresh, q quit]");
    input.write("q\r");
    await expect(promise).resolves.toBe(0);
    expect(errors).toEqual([]);
    expect(shell.requests).toContainEqual({ method: "GET", path: `/api/tasks/${taskId}/events/stream`, body: undefined });
    expect(shell.requests.every(request => request.method === "GET")).toBe(true);
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
  } finally {
    await shell.close();
    await plane.close();
  }
});

it("keeps the attention list and reports a failed delivery read as incomplete", async () => {
  const plane = await bootPlane(`${TWO_FAKES}sessionInput:\n  enabled: true\n`);
  const task = plane.built.tasks.create({ goal: "Check the attachment" });
  const out: string[] = [];
  try {
    const code = await runInbox(["--json"], {
      out: text => out.push(text),
      err: text => { throw new Error(text); },
      connect: (capability, options) => connect(capability, {
        ...options,
        env: { AGENT_PLANE_HOME: plane.home, AOS_API_URL: plane.origin },
        fetchImpl: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api/inputs/unresolved") return Response.json({ error: "temporary failure" }, { status: 503 });
          const response = await fetch(url, init);
          if (path !== "/api/tasks") return response;
          const tasks = await response.json() as Record<string, unknown>[];
          return Response.json(tasks.map(row => ({ ...row, stage: { value: "needs-you", rule: "awaiting-approval" } })));
        },
      }),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out.join(""))).toMatchObject({
      attention: [{ id: task.taskId }], delivery: { status: "unavailable", reason: expect.stringContaining("503") },
    });
  } finally {
    await plane.close();
  }
});

it("handles operator commands and refuses escapes without creating a task", async () => {
  const plane = await bootPlane();
  const shell = openShell(plane);
  try {
    await shell.see(MISSION);
    shell.write("/help");
    await shell.see("/missions              list recent missions");
    shell.write("/status");
    await shell.see("Plane DEGRADED · workspace personal");
    await shell.see("the scheduler is enabled but not armed");
    shell.write("/inbox");
    await shell.see("Missions needing attention");
    await shell.see("Inbox [number, b back, r refresh, q quit]");
    shell.clear();
    shell.write("/missions");
    await shell.see(MISSION);
    shell.write("/unknown");
    await shell.see("Unknown command /unknown. Type /help for commands.");
    for (const prefix of ["!", "$"]) {
      shell.clear();
      shell.write(`${prefix} echo harmless`);
      await shell.see("The shell does not run shell commands.");
    }
    shell.write("Review the fixture");
    await shell.see("No repository is set for new requests.");
    shell.write("/quit");
    await expect(shell.promise).resolves.toBe(0);
    expect(shell.errors).toEqual([]);
    expect(plane.built.tasks.list()).toEqual([]);
    expect(shell.requests.every(request => request.method === "GET")).toBe(true);
  } finally {
    await shell.close();
    await plane.close();
  }
});

it("leaves the task created when the operator declines after an unavailable estimate", async () => {
  const { plane, repo, close } = await bootComposedPlane();
  const shell = openShell(plane, [], (url, init) =>
    new URL(String(url)).pathname.endsWith("/estimate")
      ? Promise.resolve(Response.json({ error: "temporary failure" }, { status: 503 }))
      : fetch(url, init));
  try {
    await shell.see(MISSION);
    shell.write(`/repo ${repo}`);
    await shell.see(`Repository for new requests: ${repo}`);
    // Type ahead during preview. This y cannot confirm a digest the operator has yet to see.
    shell.write("Review the fixture\ry");
    await shell.see("Estimate: unavailable");
    await shell.see(CONFIRM);
    const { id } = plane.built.tasks.list()[0]!;
    expect(plane.built.tasks.get(id)).toMatchObject({ state: "CREATED", repo_path: repo });
    expect(shell.text()).toMatch(/Route: fake.*\n[\s\S]*Digest: sha256:[a-f0-9]{64}\nEstimate: unavailable.*503/);
    shell.write("n");
    await shell.see(`Task ${id} · CREATED. Start declined.`);
    shell.write("/quit");
    await expect(shell.promise).resolves.toBe(0);
    expect(shell.errors).toEqual([]);
    expect(shell.requests.filter(request => request.method === "POST").map(request => request.path)).toEqual([
      "/api/tasks", `/api/tasks/${id}/route`, `/api/tasks/${id}/compose`,
    ]);
    expect(plane.db.prepare("SELECT COUNT(*) AS count FROM runs").get()).toEqual({ count: 0 });
  } finally {
    await shell.close();
    await close();
  }
});

it("confirms a re-route for immediate start and reconnects after the live approval stream drops", async () => {
  const { plane, repo, close } = await bootComposedPlane(["fake", "fake-alt"]);
  const proxy = await droppingProxy(plane.origin);
  const windowStart = "2026-12-13T09:00:00.000Z";
  const shell = openShell({ ...plane, origin: proxy.origin }, ["--repo", "fixture", "--run-as", "agent"], async (url, init) => {
    const response = await fetch(url, init);
    if (!response.ok || !new URL(String(url)).pathname.endsWith("/estimate")) return response;
    return Response.json({ ...await response.json(), recommendation: { action: "run-in-window", startAt: windowStart } });
  });
  const goal = "Review the fixture [FAKE:APPROVAL]";
  try {
    await shell.see(MISSION);
    shell.write(goal);
    await shell.see(CONFIRM);
    const { id } = plane.built.tasks.list()[0]!;
    expect(plane.built.tasks.get(id)).toMatchObject({ state: "CREATED", goal, repo_path: repo, run_as: "agent" });
    const initial = shell.text();
    const first = /^Assistant: (fake(?:-alt)?)$/m.exec(initial)?.[1];
    const firstDigest = /^Digest: (sha256:[a-f0-9]{64})$/m.exec(initial)?.[1];
    expect(first).toBeDefined();
    expect(firstDigest).toBeDefined();
    expect(initial).toContain("  fake: eligible");
    expect(initial).toContain("  fake-alt: eligible");
    expect(initial).toContain("Runtime cap: 30 min per run (time awaiting approval not counted)");
    expect(initial).toContain(`Estimate (ADVISORY, low / typical / high): ${first} · confidence`);
    expect(initial).toContain(`optional scheduled window opens at ${windowStart}. Confirm to request an immediate start.`);
    expect(initial).not.toContain("recommendation:     run-in-window");

    shell.clear();
    shell.write("a missing");
    await shell.see("Re-route to missing failed");
    await shell.see(CONFIRM);
    shell.write("y");
    await shell.see("No reviewed composition to start");
    expect(shell.requests.some(request => request.path.endsWith("/start"))).toBe(false);

    const assistant = first === "fake" ? "fake-alt" : "fake";
    shell.clear();
    shell.write(`a ${assistant}`);
    await shell.see(CONFIRM);
    const digest = /^Digest: (sha256:[a-f0-9]{64})$/m.exec(shell.text())?.[1];
    expect(digest).toBeDefined();
    expect(digest).not.toBe(firstDigest);
    expect(shell.text()).toContain(`Assistant: ${assistant}`);
    expect(shell.text()).toContain(`Estimate (ADVISORY, low / typical / high): ${assistant} · confidence`);
    expect(shell.requests.some(request => request.path.endsWith("/start"))).toBe(false);
    expect(plane.db.prepare("SELECT COUNT(*) AS count FROM runs").get()).toEqual({ count: 0 });

    shell.write("y");
    await shell.see(APPROVAL);
    const requestId = /Approval required · (apr_\w+)/.exec(shell.text())?.[1];
    expect(requestId).toBeDefined();
    expect(plane.db.prepare("SELECT decision FROM approvals").get()).toEqual({ decision: null });
    expect(shell.requests.some(request => request.path.endsWith("/input"))).toBe(false);
    proxy.drop();
    shell.write("y");
    await shell.see(`Task ${id} · COMPLETED\nVerdict: passed`);
    expect(shell.text()).toMatch(/run\.started[\s\S]*approval\.requested[\s\S]*verification\.result[\s\S]*Verdict: passed\nChecks: .+\nRun: es_\S+\nTokens: 1200 in \/ 450 out\nBranch: \S+/);
    expect(proxy.resumes).toHaveLength(1);
    expect(shell.text().match(/ {2}approval\.requested {2}/g)).toHaveLength(1);
    const base = `/api/tasks/${id}`;
    const paths = [`${base}/estimate?assistant=${assistant}`, `${base}/start`, `${base}/events/stream`, `${base}/input`];
    expect(shell.requests.filter(request => paths.includes(request.path))).toEqual([
      { method: "GET", path: `${base}/estimate?assistant=${assistant}`, body: undefined },
      { method: "POST", path: `${base}/start`, body: { assistantId: assistant, idempotencyKey: expect.any(String), confirm: { compositionDigest: digest } } },
      { method: "GET", path: `${base}/events/stream`, body: undefined },
      { method: "POST", path: `${base}/input`, body: { kind: "approval", requestId, approved: true } },
      { method: "GET", path: `${base}/events/stream`, body: undefined },
    ]);
    expect(plane.db.prepare("SELECT decision FROM approvals").get()).toEqual({ decision: "approved" });
    shell.write("/quit");
    await expect(shell.promise).resolves.toBe(0);
    expect(shell.errors).toEqual([]);
  } finally {
    await shell.close();
    await proxy.close();
    await close();
  }
});

it("detaches with Ctrl+C at an approval and returns to a working prompt", async () => {
  const { plane, close } = await bootComposedPlane();
  const shell = openShell(plane, ["--repo", "fixture"]);
  try {
    await shell.see(MISSION);
    shell.clear();
    shell.write("Review the fixture [FAKE:APPROVAL]");
    await shell.see(CONFIRM);
    shell.write("y");
    await shell.see(APPROVAL);
    const { id } = plane.built.tasks.list()[0]!;
    shell.input.write("\u0003");
    await shell.see("Detached with the approval pending.");
    await shell.see(MISSION);
    shell.write("/inbox");
    await shell.see(`1. ${id} · awaiting-approval`);
    expect(plane.built.tasks.get(id)?.state).toBe("RUNNING");
    expect(plane.db.prepare("SELECT decision FROM approvals").get()).toEqual({ decision: null });
    expect(shell.requests.some(request => request.path.endsWith("/input"))).toBe(false);
    shell.write("/quit");
    await expect(shell.promise).resolves.toBe(0);
    expect(shell.errors).toEqual([]);
  } finally {
    await shell.close();
    await close();
  }
});

it("keeps /plan local for Hebrew and English and never submits its argument", async () => {
  const plane = await bootPlane();
  const shell = openShell(plane);
  try {
    await shell.see(MISSION);
    const before = shell.requests.length;
    shell.write("/plan Improve the shell, add tests and review the implementation.");
    await shell.see("review (read-only) after tests");
    await shell.see("model unavailable");
    shell.clear();
    shell.write("/plan שפר את הממשק, הוסף בדיקות וסקור את המימוש");
    await shell.see("tests after code");
    shell.write("/plan");
    await shell.see("Usage: /plan");
    expect(shell.requests).toHaveLength(before);
    expect(shell.errors).toEqual([]);
  } finally {
    await shell.close();
    await plane.close();
  }
});
