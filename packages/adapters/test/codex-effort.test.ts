/**
 * API 2.64: the Codex SDK path launches at `RunSpec.effort`. The real bundled binary runs against a local
 * HTTP server standing in for the model, so what is checked is the request it really sends. No provider is called.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SIZE_TABLES, type AssistantId, type NormalizedEvent, type RunSpec } from "@agent-plane/core";
import { ClaudeAdapter, CodexAdapter, OpenRouterCodexAdapter } from "../src/index.js";

const id = "cx" as AssistantId;
let root: string | undefined;
let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections(); server?.close(); server = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); root = undefined;
});

const spec = (over: Partial<RunSpec> = {}): RunSpec =>
  ({ taskId: "AG-1" as never, prompt: "p", workdir: root ?? tmpdir(), permissionPolicy: { mode: "read-only" }, env: { redactionRules: [], maxRuntimeMs: 1000 }, ...over });

/** An adapter over the real binary, with the operator's own Codex settings in place, and the model requests it sends. */
async function standIn(): Promise<{ adapter: CodexAdapter; bodies: string[] }> {
  root = mkdtempSync(join(tmpdir(), "codex-effort-"));
  const home = join(root, "home");
  mkdirSync(home);
  // Keep this offline. Plugin catalog writes can race cleanup, and analytics can add a shutdown
  // wait to each CLI process (the resume test runs two). Leave the real transport retries intact.
  writeFileSync(join(home, "config.toml"), `model = "gpt-6-astra"
model_reasoning_effort = "medium"
[analytics]
enabled = false
[features]
plugins = false
`);
  execFileSync("git", ["-C", root, "init", "-q"]);
  const bodies: string[] = [];
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method !== "POST" || !req.url!.endsWith("/responses")) { res.writeHead(404).end("{}"); return; }
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type: string, body: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
      send("response.created", { response: { id: "r" } });
      send("response.output_item.done", { output_index: 0, item: { type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text: "done" }] } });
      send("response.completed", { response: { id: "r", usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } });
      res.end();
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { bodies, adapter: new CodexAdapter(id, { codex: {
    apiKey: "FAKE-openai-key-not-real", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    env: { PATH: process.env.PATH!, HOME: root, CODEX_HOME: home, NO_PROXY: "127.0.0.1" },
  } }) };
}

/** Runs one turn and returns the model request. */
async function sent(over: Partial<RunSpec>): Promise<{ model: string; reasoning?: { effort?: string } }> {
  const { adapter, bodies } = await standIn();
  const handle = await adapter.start(spec(over));
  const events = [];
  for await (const e of adapter.events(handle)) events.push(e);
  expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: "run.ended", payload: { ok: true } });
  return JSON.parse(bodies.at(-1)!);
}

describe("Codex adapter effort", () => {
  it("asks for the model and the level of a table row, over the operator's own settings", async () => {
    const { model, effort } = SIZE_TABLES.codex!.hard;
    const body = await sent({ model: { id: model! }, effort });
    expect({ model: body.model, effort: body.reasoning?.effort }).toEqual({ model, effort });
  });

  it("changes nothing without one", async () => {
    const body = await sent({ model: { id: "default" } });
    expect({ model: body.model, effort: body.reasoning?.effort }).toEqual({ model: "gpt-6-astra", effort: "medium" });
  });

  it("a resumed thread reports its running total, and a reconnect on the way does not end the run", async () => {
    // The stand-in speaks no WebSocket, so Codex first reports lost connections and then falls back to HTTP.
    const codex = await standIn();
    const run = async (start: () => ReturnType<CodexAdapter["start"]>) => {
      const handle = await start();
      const events: NormalizedEvent[] = [];
      for await (const e of codex.adapter.events(handle)) events.push(e);
      return { ref: handle.providerSessionRef!, events, usage: events.find((e) => e.type === "usage.updated")?.payload };
    };
    const first = await run(() => codex.adapter.start(spec()));
    expect(first.events.some((e) => e.type === "error" && /Reconnecting/.test(e.summary ?? ""))).toBe(true);
    expect(first.events.filter((e) => e.type === "run.ended").map((e) => e.payload)).toEqual([{ ok: true }]);
    expect(first.usage).toMatchObject({ scope: "run", inputTokens: 100, threadTotal: { inputTokens: 100 } });
    const second = await run(() => codex.adapter.resume(first.ref, spec()));
    expect(second.usage).toMatchObject({ scope: "run", inputTokens: 100, outputTokens: 10, threadTotal: { inputTokens: 200, outputTokens: 20 } });
  });

  it("refuses a level that is not on the Codex ladder", async () => {
    await expect(new CodexAdapter(id).start(spec({ effort: "turbo" })))
      .rejects.toThrow(/not a Codex effort/);
  });

  it("only the SDK path over the owner's own Codex says it takes a level with the model", async () => {
    const takes = async (a: { describe(): Promise<{ harness?: { modelEffort?: boolean } }> }) => (await a.describe()).harness?.modelEffort === true;
    expect(await takes(new CodexAdapter(id))).toBe(true);
    expect(await takes(new CodexAdapter(id, { appServerInput: true }))).toBe(false);
    expect(await takes(new CodexAdapter(id, { profiledCodex: true }))).toBe(false);
    expect(await takes(new OpenRouterCodexAdapter(id, {}))).toBe(false);
    expect(await takes(new ClaudeAdapter(id))).toBe(false);
  });
});
