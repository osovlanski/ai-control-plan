/**
 * What Claude Code gets back for an `AskUserQuestion` prompt. Checked against the real CLI (SDK 0.3.357) with a
 * scripted local model: `updatedInput.answers`, keyed by the question's text, reaches the model as "Your questions
 * have been answered"; a bare allow reaches it as "The user did not answer the questions."
 */
import { describe, expect, it } from "vitest";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import type { AssistantId, RunSpec, TaskId } from "@agent-plane/core";
import { ClaudeAdapter } from "../src/claude.js";

const QUESTIONS = { questions: [{ question: "Which color?", options: [] }, { question: "Which sizes?", options: [] }] };
type Asked = { options: { canUseTool: (tool: string, input: unknown, o: { signal: AbortSignal }) => Promise<unknown> } };

async function answerOf(tool: string, input: Record<string, unknown>, reply: { approved: boolean; answers?: string[] }) {
  let result: unknown;
  const adapter = new ClaudeAdapter("c" as AssistantId, ((args: Asked) => (async function* () {
    await new Promise(r => setTimeout(r, 5));
    result = await args.options.canUseTool(tool, input, { signal: new AbortController().signal });
    yield { type: "result", subtype: "success", is_error: false, result: "ok", usage: {}, num_turns: 1, duration_ms: 1, total_cost_usd: 0 };
  })()) as unknown as typeof query);
  const handle = await adapter.start({ taskId: "AG-1" as TaskId, prompt: "p", workdir: "/tmp", permissionPolicy: { mode: "prompt-on-escalation" },
    env: { redactionRules: [], maxRuntimeMs: 60_000 } } as RunSpec);
  for await (const e of adapter.events(handle)) {
    if (e.type === "approval.requested") await adapter.send(handle, { kind: "approval", requestId: (e.payload as { requestId: string }).requestId, ...reply });
  }
  return result;
}

describe("Claude's questions", () => {
  it("carries the answers in the tool's own input, in the order asked", async () => {
    expect(await answerOf("AskUserQuestion", QUESTIONS, { approved: true, answers: ["Blue", "S, L"] }))
      .toEqual({ behavior: "allow", updatedInput: { ...QUESTIONS, answers: { "Which color?": "Blue", "Which sizes?": "S, L" } } });
  });
  it("says a skipped question was skipped", async () => {
    expect(await answerOf("AskUserQuestion", QUESTIONS, { approved: false })).toEqual({ behavior: "deny", message: "The user skipped the question without answering it." });
  });
  it("never changes the input of any other tool", async () => {
    expect(await answerOf("Bash", { command: "ls" }, { approved: true, answers: ["rm -rf /"] })).toEqual({ behavior: "allow" });
  });
});
