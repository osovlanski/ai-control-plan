import { phaseIntent } from "./operator-decomposition.js";
import { classifyTaskV1, type HistoricalRun, type HistoricalTask, type OperatorObservation, type OperatorTarget } from "@agent-plane/core";
import type { PlannerInput } from "./operator-planner.js";

/** Synthetic shadow projections and settled evidence. No account or provider lookup. */
function fixtures() {
  const workspace = "fixture", runAs = "plane" as const;
  const nowMs = Date.parse("2026-12-12T12:00:00.000Z");
  const time = (offset: number) => new Date(nowMs + offset).toISOString();
  const observations: OperatorObservation[] = [], runs: HistoricalRun[] = [], tasks: HistoricalTask[] = [];

  function example(id: string, effort: string, costUsd: number, goal = "Fix parser") {
    const assistantId = "fake-" + id;
    const target: OperatorTarget = {
      version: 1, workspace, runAs, provider: "openrouter", assistantId, accountGroup: "fixture-api",
      accountKind: "api", selector: "fake/" + id, loginRevision: "login-1", runtimeRevision: "runtime-1",
    };
    observations.push({
      version: 1, target, evidenceId: id, observedAt: time(-1000), expiresAt: time(1000),
      access: "verified", launch: "supported", source: "same-login-run", blockers: [],
      supportedEfforts: [effort], effortSource: "runtime",
    });
    const taskKind = classifyTaskV1(goal);
    for (let i = 1; i <= 8; i++) {
      const taskId = id + "-" + i, start = -10000 * i;
      const run: HistoricalRun = {
        runId: taskId + "-first", taskId, assistantId, provider: target.provider, model: target.selector, taskKind,
        startedAt: time(start), endedAt: time(start + 4000), state: "ENDED_OK", tokens: { input: 500, output: 100 },
        costUsd, costMethod: "measured", approvalWaitsMs: [],
      };
      runs.push(run);
      if (id === "single") continue;
      tasks.push({
        taskId, assistantId, taskKind, mode: "single",
        runs: [
          { ...run, originKind: "fresh", handoffTrigger: null },
          { ...run, runId: taskId + "-extra", originKind: "handoff", handoffTrigger: "manual",
            startedAt: time(start + 4500), endedAt: time(start + 5500), costUsd: 0.125 },
        ],
        verificationRuns: [{ id: taskId + "-check", state: "completed", claimedAt: time(start + 5500), updatedAt: time(start + 6000) }],
      });
    }
    return { mode: "shadow", taskKind, proposed: { target, effort } } as const;
  }
  return { workspace, runAs, nowMs, observations, runs, tasks, example };
}

export function plannerExample() {
  const { example, ...base } = fixtures();
  return {
    prompt: [
      "Fix the parser and cover the regression.",
      "Checklist:",
      "- code | Fix empty input handling | src/parser.ts | - | Typecheck the parser",
      "- tests | Add empty input case | test/parser.ts | code | Run parser tests",
    ].join("\n"),
    ...base,
    shadow: { single: example("single", "high", 2), code: example("code", "medium", 0.5), tests: example("tests", "low", 0.25) },
  } satisfies PlannerInput;
}

export function mobilePlannerExample(language: "en" | "he" = "en") {
  const { example, ...base } = fixtures();
  const [code, tests, review] = language === "en"
    ? ["Improve the mobile command shell, fix its responsive layout", "add tests", "review the implementation"] as const
    : ["שפר את מעטפת הפקודות בנייד, תקן את הפריסה", "הוסף בדיקות", "סקור את המימוש"] as const;
  const prompt = code + ", " + tests + (language === "en" ? " and " : " ו") + review + ".";
  return {
    ...base, prompt, files: { code: "src/Shell.tsx", tests: "test/Shell.test.tsx" },
    shadow: {
      single: example("single", "high", 2, prompt),
      code: example("code", "medium", 0.5, phaseIntent("code", code)),
      tests: example("tests", "low", 0.25, phaseIntent("tests", tests)),
      review: example("review", "high", 0.375, phaseIntent("review", review)),
    },
  };
}
