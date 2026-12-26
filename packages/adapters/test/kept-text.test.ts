/** What a command printed and what a file's diff said reach the chat: bounded, cut only between lines, and never for a read. */
import { describe, expect, it } from "vitest";
import { redactText, type AssistantId, type NormalizedEvent, type RunSpec } from "@agent-plane/core";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAdapter } from "../src/index.js";
import { KEPT_TEXT, keptOutput, keptText, resultText } from "../src/kept-text.js";

describe("keptText", () => {
  it("leaves a short text alone", () => expect(keptText("a\nb\n", "end")).toBe("a\nb\n"));
  it("keeps whole lines from the asked end", () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
    expect(keptText(text, "end", 20)).toBe("…\nline 8\nline 9");
    expect(keptText(text, "start", 20)).toBe("line 0\nline 1\n…");
  });
  it("never keeps a secret's value without its name, so redaction still sees it", () => {
    const secret = "FAKE-token-not-real-".repeat(20);
    for (let max = 20; max < 700; max += 7) {
      const kept = redactText(keptText(`start\nAPI_TOKEN=${secret}\nlast line`, "end", max));
      expect(kept).not.toContain("not-real");
    }
    expect(redactText(keptText(`API_TOKEN=${secret}`, "end", 60))).not.toContain("not-real");
  });
  it("keeps the start and the end of a long output, and says how many lines are missing", () => {
    const lines = Array.from({ length: 2_000 }, (_, i) => `line ${i}`);
    const kept = keptOutput(lines.join("\n")).split("\n");
    const cut = kept.findIndex((l) => l.startsWith("… "));
    expect(kept[0]).toBe("line 0");
    expect(kept.at(-1)).toBe("line 1999");
    expect(kept[cut]).toBe(`… ${2_000 - (kept.length - 1)} lines left out …`);
    expect(kept.join("\n").length).toBeLessThan(6_100);
    expect(keptOutput("a\nb\n")).toBe("a\nb\n");
  });
  it("keeps the start and the end when one line is longer than its share", () => {
    expect(keptOutput(`first\n${"x".repeat(9_000)}\nlast`)).toMatch(/^first\n…? ?.*last$/s);
    const secret = "FAKE-token-not-real-".repeat(500);
    expect(redactText(keptOutput(`API_TOKEN=${secret}`))).not.toContain("not-real");
    expect(redactText(keptOutput(`first\nAPI_TOKEN=${secret}\nlast`))).not.toContain("not-real");
  });
  it("reads text blocks only", () => {
    expect(resultText([{ type: "text", text: "a" }, { type: "image", source: {} }, { type: "text", text: "b" }])).toBe("a\nb");
    expect(resultText(undefined)).toBe("");
  });
});

describe("Claude tool results", () => {
  async function results(name: string, result: Record<string, unknown>) {
    const fn = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s", model: "fake", tools: [] };
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name, input: { file_path: "a.ts", command: "ls" } }] } };
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", ...result }] } };
      yield { type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 };
    }) as unknown as typeof query;
    const adapter = new ClaudeAdapter("c" as AssistantId, fn);
    const spec: RunSpec = { taskId: "AG-1" as never, prompt: "p", workdir: "/tmp", permissionPolicy: { mode: "auto-approve" }, env: { redactionRules: [], maxRuntimeMs: 10_000 } };
    const events: NormalizedEvent[] = [];
    for await (const e of adapter.events(await adapter.start(spec))) events.push(e);
    return events.filter((e) => e.type === "tool.completed" || e.type === "tool.failed" || e.type === "file.changed");
  }
  it("keeps what a command printed, bounded", async () => {
    expect((await results("Bash", { content: "ok\n" }))[0]!.payload).toEqual({ toolUseId: "t1", output: "ok\n" });
    const [long] = await results("Bash", { content: [{ type: "text", text: "x\n".repeat(KEPT_TEXT) }] });
    expect((long!.payload!.output as string).length).toBeLessThan(KEPT_TEXT + 2_100);
  });
  it("keeps the output of a command that failed, and the reason any other call failed", async () => {
    const [bash] = await results("Bash", { content: "Exit code 1", is_error: true });
    expect(bash).toMatchObject({ type: "tool.failed", payload: { output: "Exit code 1" } });
    const [edit, ...rest] = await results("Edit", { content: "String to replace not found", is_error: true });
    expect(edit).toMatchObject({ type: "tool.failed", payload: { error: "String to replace not found" } });
    expect(rest).toEqual([]);
  });
  it("never keeps what a read returned, and still reports a saved edit", async () => {
    expect((await results("Read", { content: "file words" }))[0]!.payload).toEqual({ toolUseId: "t1" });
    expect((await results("Edit", { content: "The file was updated" })).map((e) => [e.type, e.payload])).toEqual([
      ["tool.completed", { toolUseId: "t1" }], ["file.changed", expect.objectContaining({ path: "a.ts" })]]);
  });
});
