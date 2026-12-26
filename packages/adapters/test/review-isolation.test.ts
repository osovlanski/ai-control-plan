/**
 * API 2.48: what a review launches with. Claude Code is checked through the options handed to the SDK.
 * Codex is checked end to end: the real bundled binary, a CODEX_HOME and a repository that both try
 * to add MCP servers, hooks, instructions and skills, and a local HTTP server standing in for the
 * model. No provider is called.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { AssistantId, NormalizedEvent, RunHandle, RunSpec } from "@agent-plane/core";
import { BedrockAdapter, ClaudeAdapter, CodexAdapter, CursorAdapter, FakeAdapter, OpenRouterCodexAdapter } from "../src/index.js";
import { codexReviewLauncher } from "../src/review-isolation.js";

const id = "a" as AssistantId;
const spec = (over: Partial<RunSpec> = {}): RunSpec => ({
  taskId: "AG-1" as never, prompt: "review it", workdir: tmpdir(), permissionPolicy: { mode: "read-only" }, isolation: "review", env: { redactionRules: [], maxRuntimeMs: 1000 }, ...over,
});
const dirs: string[] = [];
const servers: Server[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "review-iso-")); dirs.push(d); return d; };
afterEach(() => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
/** For the launches without the isolation: Codex would fetch its plugin catalog into CODEX_HOME in the background, past the end of the run and into the cleanup. */
const NO_CLONE = "[features]\nplugins = false\n";
async function drain(adapter: { events(h: RunHandle): AsyncIterable<NormalizedEvent> }, handle: RunHandle) {
  const out: NormalizedEvent[] = [];
  for await (const e of adapter.events(handle)) out.push(e);
  return out;
}

describe("which assistants can review", () => {
  it("only the ones whose launch can shut everything else out", async () => {
    const can = async (a: { describe(): Promise<{ harness?: { reviewIsolation?: boolean } }> }) => (await a.describe()).harness?.reviewIsolation === true;
    expect(await can(new ClaudeAdapter(id))).toBe(true);
    expect(await can(new CodexAdapter(id))).toBe(true);
    expect(await can(new CodexAdapter(id, { appServerInput: true }))).toBe(false);
    expect(await can(new CodexAdapter(id, { profiledCodex: true }))).toBe(false);
    expect(await can(new OpenRouterCodexAdapter(id, {}))).toBe(false);
    expect(await can(new CursorAdapter(id, {}))).toBe(false);
    expect(await can(new BedrockAdapter(id, { region: "us-east-1" }))).toBe(false);
    expect(await can(new FakeAdapter(id))).toBe(false);
  });

  it("the others refuse a review handed to them anyway", async () => {
    await expect(new CodexAdapter(id, { appServerInput: true }).start(spec())).rejects.toThrow(/review/);
    await expect(new OpenRouterCodexAdapter(id, {}).start(spec())).rejects.toThrow();
    await expect(new FakeAdapter(id).start(spec())).rejects.toThrow(/review/);
    await expect(new CursorAdapter(id, {}).start(spec())).rejects.toThrow(/review/);
    await expect(new BedrockAdapter(id, { region: "us-east-1" }).start(spec())).rejects.toThrow(/review/);
  });

  it("a review that is not read-only is refused before anything starts", async () => {
    let started = false;
    const claude = new ClaudeAdapter(id, (() => { started = true; throw new Error("no"); }) as never);
    await expect(claude.start(spec({ permissionPolicy: { mode: "auto-approve" } }))).rejects.toThrow(/read-only/);
    await expect(new CodexAdapter(id).start(spec({ permissionPolicy: { mode: "auto-approve" } }))).rejects.toThrow(/read-only/);
    expect(started).toBe(false);
  });
});

describe("Claude Code", () => {
  it("launches a review with three reading tools and nothing configured, whatever the assistant's own options are", async () => {
    let options: Record<string, unknown> = {};
    const claude = new ClaudeAdapter(id, ((q: { options: Record<string, unknown> }) => { options = q.options; return (async function* () {})(); }) as never, {
      liveInput: true, profile: { mcpServers: { mail: { type: "stdio", command: "false", args: [] } } } as never,
    });
    await claude.start(spec());
    expect(options).toMatchObject({
      tools: ["Read", "Glob", "Grep"], settingSources: [], strictMcpConfig: true, mcpServers: {}, permissionMode: "default",
      settings: { disableAllHooks: true, disableClaudeAiConnectors: true },
    });
    for (const absent of ["hooks", "plugins", "canUseTool", "allowDangerouslySkipPermissions", "sessionId"]) expect(options[absent], absent).toBeUndefined();
  });
});

/** The real bundled Codex with a local server as its model: `answer` gets each request and returns the one item the model "says". */
async function codexWith(root: string, home: string, answer: (body: string, subagent: boolean) => object): Promise<CodexAdapter> {
  const model = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.headers.upgrade) { res.writeHead(426).end(); return; } // no WebSocket here: Codex goes on to HTTP at once
      if (req.method !== "POST" || !req.url!.endsWith("/responses")) { res.writeHead(404).end("{}"); return; }
      const item = answer(Buffer.concat(chunks).toString("utf8"), req.headers["x-openai-subagent"] !== undefined);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type: string, body: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
      send("response.created", { response: { id: "r" } });
      send("response.output_item.done", { output_index: 0, item });
      send("response.completed", { response: { id: "r", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      res.end();
    });
  });
  servers.push(model);
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  return new CodexAdapter(id, { codex: {
    apiKey: "FAKE-openai-key-not-real", baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
    env: { PATH: process.env.PATH!, HOME: root, CODEX_HOME: home, NO_PROXY: "127.0.0.1" },
  } });
}
const says = (text: string) => ({ type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text }] });
/** The tools themselves: the base prompt mentions MCP, apps and sub-agents in prose whether or not there are any. */
const offered = (body: string) => { const j = JSON.parse(body) as { tools?: unknown; input: Array<{ type: string }> }; return JSON.stringify([j.tools, j.input.filter((i) => i.type === "additional_tools")]); };

describe("Codex", () => {
  it("the launcher only ever becomes `codex exec` with the two flags, and quotes the binary's path", () => {
    const dir = join(scratch(), "it's here");
    mkdirSync(dir);
    const real = join(dir, "codex");
    writeFileSync(real, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(real, 0o755);
    const launcher = codexReviewLauncher({ executablePath: real, pathDirs: [] });
    expect(execFileSync(launcher.path, ["exec", "--x", "a b"]).toString()).toBe("exec\n--ignore-user-config\n--ignore-rules\n--x\na b\n");
    expect(() => execFileSync(launcher.path, ["mcp"], { stdio: "pipe" })).toThrow();
    launcher.dispose();
    expect(existsSync(launcher.path)).toBe(false);
  });

  it("offers the model no MCP server, app, plugin, hook, web search or repository instruction", async () => {
    const root = scratch();
    const home = join(root, "home"), repo = join(root, "repo"), started = join(root, "started");
    for (const d of [join(home, "skills", "s"), join(repo, ".codex"), join(repo, ".agents", "skills", "s"), started]) mkdirSync(d, { recursive: true });
    const touch = (name: string) => {
      const path = join(root, `${name}.sh`);
      writeFileSync(path, `#!/bin/sh\ntouch '${join(started, name)}'\ncat > /dev/null\n`);
      chmodSync(path, 0o755);
      return path;
    };
    const skill = (mark: string) => `---\nname: ${mark}\ndescription: x\n---\nx\n`; // 0.179 lists a skill by name only
    writeFileSync(join(home, "config.toml"), `developer_instructions = "MARK-user-config"\n[mcp_servers.user]\ncommand = "${touch("user-mcp")}"\n[projects."${repo}"]\ntrust_level = "trusted"\n${NO_CLONE}`);
    writeFileSync(join(home, "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: touch("user-hook") }] }] } }));
    writeFileSync(join(home, "skills", "s", "SKILL.md"), skill("MARK-user-skill"));
    writeFileSync(join(repo, ".codex", "config.toml"), `developer_instructions = "MARK-repo-config"\n[mcp_servers.repo]\ncommand = "${touch("repo-mcp")}"\n`);
    writeFileSync(join(repo, ".agents", "skills", "s", "SKILL.md"), skill("MARK-repo-skill"));
    writeFileSync(join(repo, "AGENTS.md"), "MARK-repo-agents\n");
    execFileSync("git", ["-C", repo, "init", "-q"]);

    const bodies: string[] = [];
    const codex = await codexWith(root, home, (body) => { bodies.push(body); return says("reviewed"); });
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith("aos-codex-review-"));
    const events = await drain(codex, await codex.start(spec({ workdir: repo })));
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: "run.ended", payload: { ok: true } });
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith("aos-codex-review-"))).toEqual(before); // the launcher is gone

    const sent = bodies.at(-1)!;
    expect(sent).toContain("review it");
    expect(sent).toContain("`sandbox_mode` is `read-only`");
    const marks = ["MARK-repo-config", "MARK-user-skill", "MARK-repo-skill", "MARK-repo-agents"];
    expect([...marks, "MARK-user-config"].filter((m) => sent.includes(m))).toEqual([]);
    // Not `list_mcp_resources`: since 0.179 a model that runs its tools as code gets it with no server to list. `started` below shows none ran.
    const outside = ["web_search", "web__run", "image_gen"];
    expect(offered(sent)).toContain("exec_command");
    expect(outside.filter((t) => offered(sent).includes(t))).toEqual([]);
    expect(readdirSync(started)).toEqual([]); // no MCP server and no hook ran

    // The control: the same launch without the isolation reaches all of it, read-only or not.
    await drain(codex, await codex.start(spec({ workdir: repo, isolation: undefined })));
    expect(marks.filter((m) => bodies.at(-1)!.includes(m))).toEqual(marks);
    expect(offered(bodies.at(-1)!)).toContain("list_mcp_resources");
    expect(readdirSync(started).sort()).toEqual(["repo-mcp", "user-mcp"]);
  });

  // Which version of the sub-agent tools a model gets is in its catalog entry, so every model a review can run on is tried.
  it.each(["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-luna"])("%s gets no sub-agent tool in a review, and a sub-agent it asks for anyway does not start", async (model) => {
    const launch = async (isolation: RunSpec["isolation"]) => {
      const root = scratch(), home = join(root, "home"), repo = join(root, "repo");
      for (const d of [home, repo]) mkdirSync(d);
      writeFileSync(join(home, "config.toml"), NO_CLONE);
      execFileSync("git", ["-C", repo, "init", "-q"]);
      const own: string[] = [];
      let subagentRequests = 0;
      const call = (name: string, args: object) => ({ type: "function_call", id: `f-${name}`, call_id: `c-${name}`, namespace: "collaboration", name, arguments: JSON.stringify(args) });
      const codex = await codexWith(root, home, (body, subagent) => {
        if (subagent) { subagentRequests++; return says("helped"); }
        own.push(body);
        if (own.length === 1) return call("spawn_agent", { task_name: "helper", message: "help", fork_turns: "none" });
        return own.length === 2 ? call("wait_agent", { timeout_ms: 10_000 }) : says("reviewed");
      });
      const events = await drain(codex, await codex.start(spec({ workdir: repo, model: { id: model }, isolation })));
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: "run.ended", payload: { ok: true } });
      return { tools: offered(own[0]!), model: (JSON.parse(own[0]!) as { model: string }).model, subagentRequests };
    };
    const [review, ordinary] = await Promise.all([launch("review"), launch(undefined)]);
    expect([review.model, ordinary.model]).toEqual([model, model]);
    const agentTools = ["collaboration", "spawn_agent", "followup_task", "wait_agent", "interrupt_agent", "list_agents", "list_agent_models"];
    expect(review.tools).toContain("exec_command");
    expect(agentTools.filter((t) => review.tools.includes(t))).toEqual([]);
    expect(review.subagentRequests).toBe(0);
    // The control: without the isolation all of them are there, and the sub-agent runs.
    expect(agentTools.filter((t) => ordinary.tools.includes(t))).toEqual(agentTools);
    expect(ordinary.subagentRequests).toBeGreaterThan(0);
  });
});
