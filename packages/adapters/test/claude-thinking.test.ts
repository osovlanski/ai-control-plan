/**
 * Claude thinking summaries reach the chat: the adapter asks the CLI for the summary only
 * (`--thinking-display summarized`, never `--thinking`, so how much the model thinks is unchanged)
 * and forwards each non-empty `thinking` block as a `message` with `kind: "reasoning"`, the same
 * shape the Codex adapters use. The signature and the raw block are never kept.
 */
import { describe, expect, it } from "vitest";
import type { AssistantId, NormalizedEvent, RunSpec } from "@agent-plane/core";
import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAdapter } from "../src/index.js";

const SPEC: RunSpec = {
  taskId: "AG-1" as never, prompt: "p", workdir: "/tmp",
  permissionPolicy: { mode: "auto-approve" }, env: { redactionRules: [], maxRuntimeMs: 10_000 },
};

function capture(): { fn: typeof query; seen: Array<Options | undefined> } {
  const seen: Array<Options | undefined> = [];
  const fn = ((args: { options?: Options }) => {
    seen.push(args.options);
    return (async function* () {})();
  }) as unknown as typeof query;
  return { fn, seen };
}

const SIGNATURE = "FAKE-signature-not-real";

async function run(content: unknown[]): Promise<NormalizedEvent[]> {
  const fn = (async function* () {
    yield { type: "system", subtype: "init", session_id: "s", model: "fake", tools: [] };
    yield { type: "assistant", message: { content } };
    yield { type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 };
  }) as unknown as typeof query;
  const adapter = new ClaudeAdapter("c" as AssistantId, fn);
  const handle = await adapter.start(SPEC);
  const events: NormalizedEvent[] = [];
  for await (const e of adapter.events(handle)) events.push(e);
  return events;
}

describe("Claude thinking summaries", () => {
  it("asks the CLI for the summary display only, and does not set the thinking mode", async () => {
    const { fn, seen } = capture();
    await new ClaudeAdapter("c" as AssistantId, fn).start(SPEC);
    expect(seen[0]!.extraArgs).toEqual({ "thinking-display": "summarized" });
    expect(seen[0]).not.toHaveProperty("thinking");
    expect(seen[0]).not.toHaveProperty("maxThinkingTokens");
  });

  it("thinkingSummaries: false launches without the flag", async () => {
    const { fn, seen } = capture();
    await new ClaudeAdapter("c" as AssistantId, fn, { thinkingSummaries: false }).start(SPEC);
    expect(seen[0]).not.toHaveProperty("extraArgs");
  });

  it("forwards a thinking block as a reasoning message before the reply, without its signature", async () => {
    const events = await run([
      { type: "thinking", thinking: "The user wants 1+2. That is 3.", signature: SIGNATURE },
      { type: "text", text: "3" },
    ]);
    const messages = events.filter(e => e.type === "message");
    expect(messages.map(e => e.payload)).toEqual([
      { text: "The user wants 1+2. That is 3.", kind: "reasoning" },
      { text: "3" },
    ]);
    expect(JSON.stringify(events)).not.toContain(SIGNATURE);
  });

  it.each([
    ["an omitted (empty) thinking block", { type: "thinking", thinking: "", signature: SIGNATURE }],
    ["a whitespace-only thinking block", { type: "thinking", thinking: "  \n", signature: SIGNATURE }],
    ["a redacted thinking block", { type: "redacted_thinking", data: SIGNATURE }],
  ])("drops %s", async (_label, block) => {
    const events = await run([block, { type: "text", text: "ok" }]);
    expect(events.filter(e => e.type === "message").map(e => e.payload)).toEqual([{ text: "ok" }]);
    expect(JSON.stringify(events)).not.toContain(SIGNATURE);
  });
});
