import type * as ChildProcesses from "node:child_process";
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AssistantId, NormalizedEvent, RunSpec } from "@agent-plane/core";
import { CodexAdapter, codexSdkBinary, verifiedProfile } from "../../src/index.js";
import { CodexAppServerProtocol } from "../../src/codex-app-server-protocol.js";
import { LEAVE_UNCOMMITTED, TOOLS_PATH } from "../../src/codex-profile-runtime.js";
import { bootstrap, edits, gate, runtimeEnv } from "./profile-host.js";
import { input } from "./profile-fixture.js";
import { loopbackModel } from "./loopback-model.js";

// Only replace the root-owned file-login bootstrap. The adapter supplies the
// prelude, pipes, cwd, protocol, decisions and signals. exec preserves its PID.
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof ChildProcesses>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const instructions = "Fix only the arithmetic error and add its regression check.";
const told = instructions + "\n\n" + LEAVE_UNCOMMITTED;
const coding = [...edits, { cmd: "node test.cjs && echo verified && command -v npm && echo $PATH" }];

it.each(["complete", "cancel", "drift"])("native profiled turn: %s", async (mode) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aos-native-")));
  const repo = join(root, "repo");
  const home = join(root, "home");
  const temp = join(root, "tmp");
  const env = runtimeEnv(home, temp);
  const commands = mode === "complete" ? [gate, gate, gate, ...coding] : [gate];
  const adapter = new CodexAdapter("native" as AssistantId, { profiledCodex: true });
  const children: ChildProcess[] = [];
  const spawnSpy = vi.mocked(spawn);
  const rpc = vi.spyOn(CodexAppServerProtocol.prototype, "request");
  let model: Awaited<ReturnType<typeof loopbackModel>> | undefined;
  let provisioned: Awaited<ReturnType<typeof adapter.provision>> | undefined;
  try {
    for (const dir of [repo, home, temp]) mkdirSync(dir, { mode: 0o700 });
    const binary = codexSdkBinary();
    expect(execFileSync(binary, ["--version"], { cwd: repo, env, encoding: "utf8" }).trim()).toBe("codex-cli 0.179.0");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
    git("init", "-q");
    // Only seed the bug. The nonce must survive the native read and edit.
    const source = `// ${randomUUID()}\nmodule.exports = (a, b) => a - b;\n`;
    const read = (name: string) => readFileSync(join(repo, name), "utf8");
    writeFileSync(join(repo, "sum.cjs"), source);
    git("add", "sum.cjs");
    const spec = input(root, instructions, "prompt-on-escalation");
    provisioned = await adapter.provision(await adapter.prepare(spec));
    const profile = verifiedProfile(provisioned, await adapter.verify(provisioned));
    expect(profile.fidelity).toBe("full");
    model = await loopbackModel(commands);
    const url = model.url;
    const actual = await vi.importActual<typeof ChildProcesses>("node:child_process");
    spawnSpy.mockImplementation((file: string, args: readonly string[], options: SpawnOptions) => {
      expect([file, args, options.cwd]).toEqual(["/usr/local/lib/aos/codex-profile", [], repo]);
      const child = actual.spawn("/bin/bash", ["-c", bootstrap, "fixture", binary, url, mode], { ...options, env });
      children.push(child);
      return child;
    });
    const run: RunSpec = {
      taskId: "AG-1" as RunSpec["taskId"], workdir: repo, profile, model: { id: "gpt-5.4" },
      prompt: "Exercise the marker permission, fix sum and run its test.",
      permissionPolicy: { mode: "prompt-on-escalation" },
      env: { redactionRules: [], maxRuntimeMs: 15_000, approvalWaitMs: 5_000 },
    };
    const handle = await adapter.start(run);
    const events: NormalizedEvent[] = [];
    const requests = new Set<string>();
    for await (const event of adapter.events(handle)) {
      events.push(event);
      if (event.type !== "approval.requested") continue;
      const id = String(event.payload?.requestId);
      expect(requests.has(id)).toBe(false);
      requests.add(id);
      expect(event.payload).toMatchObject({ tool: "shell", input: { cwd: repo, command: "/bin/bash -c 'echo approved >> marker'" } });
      expect(requests.size).toBeLessThanOrEqual(3);
      if (requests.size < 3) expect(existsSync(join(repo, "marker"))).toBe(false);
      else expect(read("marker")).toBe("approved\n");
      const decision = { kind: "approval" as const, requestId: id, approved: requests.size === 2 };
      if (mode === "cancel") await adapter.cancel(handle);
      else await adapter.send!(handle, decision);
      await expect(adapter.send!(handle, decision)).rejects.toThrow(/approval not pending/);
    }

    expect(children).toHaveLength(1);
    const child = children[0]!;
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(events.filter(e => e.type === "run.ended")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "run.ended", payload: { ok: mode === "complete" } });
    const methods = rpc.mock.calls.map(([method]) => method);
    const result = async (i: number) => (await rpc.mock.results[i]!.value).result;
    if (mode === "drift") {
      expect(methods).toEqual(["initialize", "thread/start", "config/read"]);
      expect(await result(2)).toMatchObject({ config: { developer_instructions: "drift" } });
      expect(model.count()).toBe(0);
      expect(readdirSync(repo).sort()).toEqual([".git", "sum.cjs"]);
      expect(read("sum.cjs")).toBe(source);
      return;
    }
    expect(events[0]).toMatchObject({ type: "run.started", payload: { profileEvidence: {
      profileDigest: profile.profileDigest, ok: true,
      checks: ["sandbox", "approval_policy", "developer_instructions", "mcp_inventory"].map(name => ({ name, ok: true })),
    } } });
    expect(methods).toEqual([
      "initialize", "thread/start", "config/read", "mcpServerStatus/list", "turn/start",
      ...(mode === "cancel" ? ["turn/interrupt"] : []),
    ]);
    expect(await result(1)).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user",
      sandbox: { type: "workspaceWrite", networkAccess: false, writableRoots: [] } });
    expect(await result(2)).toMatchObject({ config: { developer_instructions: told } });
    const texts = (role: string) => model!.first().input.filter(i => i.role === role).flatMap(i => i.content ?? []).map(c => c.text);
    expect(texts("developer")).toContain(told);
    expect(texts("user").join()).not.toContain(LEAVE_UNCOMMITTED);
    expect(await result(3)).toMatchObject({ data: [], nextCursor: null });
    expect(requests.size).toBe(mode === "complete" ? 3 : 1);
    expect(model.count()).toBe(commands.length + (mode === "complete" ? 1 : 0));
    // The stand-in model reports 5 in and 3 out for each request; the run counts all of them.
    if (mode === "complete") {
      expect(events.filter(e => e.type === "usage.updated" && e.payload?.scope === "run").at(-1)?.payload).toMatchObject({
        inputTokens: 5 * model.count(), outputTokens: 3 * model.count(),
      });
    }
    if (mode === "cancel") {
      expect(events.at(-1)?.summary).toBe("Run cancelled");
      expect(git("diff", "--name-only")).toBe("");
      expect(readdirSync(repo).sort()).toEqual([".git", "sum.cjs"]);
    } else {
      expect(read("marker")).toBe("approved\n");
      const tools = events.filter(e => e.type === "tool.completed" || e.type === "tool.failed");
      expect(tools.map(e => e.type)).toEqual(["tool.failed", "tool.completed", "tool.failed", ...coding.map(() => "tool.completed")]);
      expect(tools[3]?.payload?.output).toContain(source.trim());
      expect(tools[4]?.payload?.output).toContain(read("sum.cjs").trim());
      expect(tools[5]?.payload?.output).toContain(read("test.cjs").trim());
      expect(tools[6]?.payload).toMatchObject({ exitCode: 0, output: expect.stringContaining("verified") });
      // `profile-host.ts` puts this host's own node folder where /opt/aos-tools/bin stands.
      expect(tools[6]?.payload?.output).toContain(TOOLS_PATH.replace("/opt/aos-tools/bin", dirname(process.execPath)));
      expect(git("diff", "--name-only")).toBe("sum.cjs");
      expect(readdirSync(repo).sort()).toEqual([".git", "marker", "sum.cjs", "test.cjs"]);
      expect(read("sum.cjs")).toBe(source.replace("a - b", "a + b"));
      expect(read("test.cjs")).toBe("require('node:assert/strict').equal(require('./sum.cjs')(4, 3), 7);\n");
    }
  } finally {
    spawnSpy.mockRestore();
    rpc.mockRestore();
    try {
      for (const child of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      await model?.close();
      if (provisioned) expect(await adapter.dispose(provisioned)).toEqual({ removed: true });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      expect(existsSync(root)).toBe(false);
    }
  }
});
