/**
 * P1-5 follow-up: the Claude adapter hands `RunSpec.effort` to the CLI as `--effort <level>` (the
 * Agent SDK's `effort` option), refuses a value off the Claude Code ladder, and without one
 * launches exactly as before.
 */
import { describe, expect, it } from "vitest";
import type { AssistantId, RunSpec } from "@agent-plane/core";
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

async function initPayload(effort: unknown, resume?: string) {
  const fn = (async function* () {
    yield { type: "system", subtype: "init", session_id: "session", model: "fake", tools: [], effort };
    yield { type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 };
  }) as unknown as typeof query;
  const adapter = new ClaudeAdapter("c" as AssistantId, fn);
  const spec = { ...SPEC, effort: "max" };
  const handle = resume ? await adapter.resume(resume as never, spec) : await adapter.start(spec);
  const events = [];
  for await (const event of adapter.events(handle)) events.push(event);
  expect(events[0]?.type).toBe("run.started");
  return events[0]?.payload;
}

describe("Claude adapter effort", () => {
  it.each([undefined, "session"])("labels the CLI's next-request setting separately from launch and provider reports (resume %s)", async resume => {
    const payload = await initPayload("low", resume);
    expect(payload).toMatchObject({ clientReasoningEffort: { value: "low", source: "claude-code.system/init", scope: "next-request" } });
    expect(payload).not.toHaveProperty("effort");
  });

  it.each([undefined, null, 1, "HIGH", "FAKE-private-not-real"])("does not infer evidence from the launch option when init has %j", async effort => {
    const payload = await initPayload(effort);
    expect(payload).not.toHaveProperty("clientReasoningEffort");
    expect(payload).not.toHaveProperty("effort");
  });

  it("ignores effort from a different session on resume", async () => {
    expect(await initPayload("high", "other")).not.toHaveProperty("clientReasoningEffort");
  });

  it("no effort: the launch options carry none (argv unchanged)", async () => {
    const { fn, seen } = capture();
    await new ClaudeAdapter("c" as AssistantId, fn).start(SPEC);
    expect(seen[0]).not.toHaveProperty("effort");
  });

  it.each(["low", "medium", "high", "xhigh", "max"])("passes %s as the SDK effort option", async (effort) => {
    const { fn, seen } = capture();
    await new ClaudeAdapter("c" as AssistantId, fn).start({ ...SPEC, effort });
    expect(seen[0]!.effort).toBe(effort);
  });

  it("on resume too", async () => {
    const { fn, seen } = capture();
    await new ClaudeAdapter("c" as AssistantId, fn).resume("ref" as never, { ...SPEC, effort: "low" });
    expect(seen[0]).toMatchObject({ effort: "low", resume: "ref" });
  });

  it.each(["minimal", "HIGH", "ultra", "", "high; rm -rf"])("refuses %j before any process exists", async (effort) => {
    const { fn, seen } = capture();
    await expect(new ClaudeAdapter("c" as AssistantId, fn).start({ ...SPEC, effort })).rejects.toThrow(/not a Claude Code effort/);
    expect(seen).toHaveLength(0);
  });
});
