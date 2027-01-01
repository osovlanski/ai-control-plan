import { describe, expect, it } from "vitest";
import type { TaskEvent, TaskVerificationSummary, VerificationView } from "../api.js";
import { askedQuestions, approvalAsk, agentName, answeringEvents, answeringRun, chatTurn, checksLabel, runDuration, runModel, stepLabel, takeover } from "./chat-turn.js";

let seq = 0;
const ev = (type: string, payload: Record<string, unknown> | null = null, summary = type): TaskEvent =>
  ({ run_id: "r1", seq: ++seq, ts: "2026-12-23T18:48:57.000Z", type, phase: null, summary, payload, assistant_id: "personal-claude" });

describe("a mission as a chat turn", () => {
  const thought = ev("message", { text: "Let me think", kind: "reasoning" }), note = ev("message", { text: "Reading first" });
  const read = ev("tool.started", { tool: "Read" }), readDone = ev("tool.completed"), answer = ev("message", { text: "1 + 1 = 2." }), ended = ev("run.ended");
  const events = [thought, note, read, readDone, answer, ended];
  it("takes the last message as the answer once finished, and keeps the rest as steps or run log", () => {
    const t = chatTurn(events, true);
    expect(t.reply?.text).toBe("1 + 1 = 2.");
    expect(t.steps).toEqual([thought, note, read]);
    expect(t.plumbing).toEqual([readDone, ended]);
  });
  it("has no answer while running, and never offers thinking as one", () => {
    expect(chatTurn(events, false).reply).toBeUndefined();
    expect(chatTurn([thought], true).reply).toBeUndefined();
  });
  it("a direct answer has no steps", () => expect(chatTurn([answer, ended], true).steps).toEqual([]));
  it("names a tool it does not know plainly", () => {
    expect(stepLabel(ev("tool.started", { tool: "mcp__x__y" }))).toBe("Used a tool");
  });
});

describe("the line under an answer", () => {
  const run = (assistant_id: string, state: string, from: number, to: number | null) => ({ assistant_id, state,
    started_at: new Date(from * 1000).toISOString(), ended_at: to === null ? null : new Date(to * 1000).toISOString() });
  it("names agents plainly and leaves an unknown id as it is", () => {
    expect(["personal-claude", "work-codex", "bedrock-lab", null].map(agentName)).toEqual(["Claude", "Codex", "bedrock-lab", "Agent"]);
  });
  it("reads the run's length in words, and says nothing for an open run", () => {
    expect(runDuration(run("a", "ENDED_OK", 0, 9))).toBe("9 seconds");
    expect(runDuration(run("a", "ENDED_OK", 0, 108))).toBe("1 min 48 s");
    expect(runDuration(run("a", "ENDED_OK", 0, 7500))).toBe("2 h 5 min");
    expect(runDuration(run("a", "ACTIVE", 0, null))).toBe("");
  });
  it("says when one agent took over from another, but not for side-by-side runs or a finished one", () => {
    expect(takeover([run("personal-claude", "ENDED_ERROR", 0, 5), run("personal-codex", "ENDED_OK", 6, 9)]))
      .toBe("Claude stopped before finishing, so Codex took over.");
    expect(takeover([run("a-claude", "ENDED_ERROR", 0, 5), run("b-claude", "ENDED_OK", 6, 9)])).toBe("a-claude stopped before finishing, so b-claude took over.");
    expect(takeover([run("personal-claude", "ENDED_ERROR", 0, 8), run("personal-codex", "ENDED_OK", 1, 9)])).toBeNull();
    expect(takeover([run("personal-claude", "ENDED_OK", 0, 5), run("personal-codex", "ENDED_OK", 6, 9)])).toBeNull();
    expect(takeover([run("personal-claude", "COMPLETED", 0, 5), run("personal-codex", "COMPLETED", 6, 9)])).toBeNull();
    expect(takeover([run("personal-claude", "ENDED_OK", 0, 5)])).toBeNull();
  });
});

describe("checks in a few words", () => {
  const view = (passed: boolean, ...statuses: Array<"passed" | "failed" | "skipped" | "blocked">): VerificationView =>
    ({ passed, checks: statuses.map((status, i) => ({ name: `c${i}`, passed: status === "passed" || status === "skipped", required: true, summary: "", status })) });
  const summary = (passed: boolean | null, checks: Partial<TaskVerificationSummary["checks"]>, runState = "completed") =>
    ({ passed, runState, checks: { passed: 0, failed: 0, skipped: 0, blocked: 0, ...checks } }) as TaskVerificationSummary;
  it("does not claim a pass when every check was skipped", () => {
    expect(checksLabel(view(true, "skipped", "skipped"), null)).toBe("nothing to check");
    expect(checksLabel(null, summary(true, { skipped: 2 }))).toBe("nothing to check");
  });
  it("keeps the plane's verdict otherwise", () => {
    expect(checksLabel(view(true, "passed", "skipped"), null)).toBe("checks passed");
    expect(checksLabel(view(false, "failed"), null)).toBe("checks failed");
    expect(checksLabel(view(false, "blocked"), null)).toBe("checks blocked");
    expect(checksLabel(null, summary(false, { blocked: 1 }))).toBe("checks blocked");
    expect(checksLabel(null, summary(null, {}, "running"))).toBe("checks in progress");
    expect(checksLabel(null, null)).toBeNull();
  });
});

describe("the model and effort of a run", () => {
  const identity = { requestedSelector: "opus", resolvedModelId: null as string | null, resolvedSource: "unknown", servingProvider: "anthropic" };
  it("names what the agent reported, in everyday words", () => {
    expect(runModel({ ...identity, resolvedModelId: "claude-opus-5-6", reportedEffort: "high" }, "Unknown")).toEqual(["Opus 5.6", "high effort"]);
    expect(runModel({ ...identity, resolvedModelId: "claude-haiku-4-5-20251001" }, "Unknown")).toEqual(["Haiku 4.5"]);
    expect(runModel(identity, "gpt-x")).toEqual(["gpt-x"]);
  });
  it("says nothing before the agent reports: a requested model is a plan, not a fact", () => {
    expect(runModel(identity, "Unknown")).toEqual([]);
    expect(runModel(undefined, "Unknown")).toEqual([]);
  });
});

describe("what an approval asks for", () => {
  const ask = (tool: string, input: Record<string, unknown>, summary = "Allow it?") =>
    approvalAsk({ summary, payload: { requestId: "apr_1", tool, input } }, "personal-claude");
  it("names the agent and shows the exact command, never an ID", () => {
    expect(ask("shell", { command: "rm -rf ./dist", description: "Clean the build" }))
      .toEqual({ title: "Claude wants to run this command", subject: "rm -rf ./dist", note: "Clean the build" });
  });
  it("names the file for an edit", () => {
    expect(ask("Write", { file_path: "/repo/a.ts", content: "x" }).subject).toBe("/repo/a.ts");
    expect(ask("fileChange", { itemId: "item_9", reason: "Needs write access" }))
      .toEqual({ title: "Claude wants to change files", subject: null, note: "Needs write access" });
  });
  it("shows what any other tool was sent, and survives a missing event", () => {
    expect(ask("WebFetch", { url: "https://example.com", callId: "c1" }, "Allow WebFetch?"))
      .toEqual({ title: "Claude wants to open this web page", subject: "https://example.com", note: null });
    expect(ask("mcp__mail__send_message", { to: ["a@example.com", "b@example.com"], body: { text: "Hi", html: false }, threadId: "t1" }))
      .toEqual({ title: "Claude wants to use send message in mail", subject: "to: a@example.com, b@example.com\nbody:\n  text: Hi\n  html: false", note: null });
    expect(ask("ExitPlanMode", { plan: "1. Read\n2. Write" })).toMatchObject({ title: "Claude wrote a plan and wants to start", subject: null, plan: "1. Read\n2. Write" });
    expect(approvalAsk(undefined, null)).toEqual({ title: "Agent is asking for your approval", subject: null, note: null });
  });
  it("reads a question as a question, and anything else as an approval", () => {
    const event = (tool: string, input: unknown) => ({ summary: "Allow?", payload: { requestId: "apr_1", tool, input } });
    const questions = [{ question: "Which one?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "first" }, { label: "B" }] }];
    expect(askedQuestions(event("AskUserQuestion", { questions }))).toEqual([{ question: "Which one?", multiSelect: false,
      options: [{ label: "A", description: "first", preview: "" }, { label: "B", description: "", preview: "" }] }]);
    expect(askedQuestions(event("Bash", { questions }))).toBeNull();
    for (const broken of [{}, { questions: [] }, { questions: [null] }, { questions: "x" }]) expect(askedQuestions(event("AskUserQuestion", broken))).toBeNull();
    expect(askedQuestions(undefined)).toBeNull();
  });
});

describe("the run that answers for a mission", () => {
  const run = (id: string, outcome?: "winner" | "rejected" | null) => ({ id, outcome });
  const said = (run_id: string) => ({ run_id }) as TaskEvent;

  it("is the latest run, until one of two results is kept", () => {
    const two = [run("first", null), run("second", null)];
    expect(answeringRun(two)?.id).toBe("second");
    expect(answeringEvents([said("first"), said("second")], two)).toHaveLength(2);
    // A plane before 2.88 does not say.
    expect(answeringRun([run("first"), run("second")])?.id).toBe("second");
    expect(answeringRun([])).toBeUndefined();
  });

  it("is the kept run, also when the other one started later", () => {
    const decided = [run("first", "winner"), run("second", "rejected")];
    expect(answeringRun(decided)?.id).toBe("first");
    expect(answeringEvents([said("first"), said("second")], decided)).toEqual([said("first")]);
  });
});
