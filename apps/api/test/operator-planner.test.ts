import { describe, expect, it } from "vitest";
import { plannerExample } from "../src/modules/operator-planner-example.js";
import { previewPlan } from "../src/modules/operator-planner.js";

describe("offline Operator planner", () => {
  it("keeps a simple prompt or one item single", () => {
    const input = plannerExample();
    for (const prompt of ["Fix a typo", input.prompt.split("\n").slice(0, 3).join("\n")]) {
      expect(previewPlan({ ...input, prompt })).toMatchObject({ recommendation: "single", reason: "no-split", split: null });
    }
  });

  it("replays without side effects and prices the ordered split including handoff and verification", () => {
    const input = plannerExample(), before = structuredClone(input);
    const result = previewPlan(input);
    expect(result).toEqual(previewPlan(input));
    expect(input).toEqual(before);
    expect(result).toMatchObject({
      mode: "preview", recommendation: "split",
      single: { estimate: { spend: { apiUsd: { typical: 2 } } } },
      children: [
        { id: "code", file: "src/parser.ts", dependsOn: [], proposed: { target: { selector: "fake/code" }, effort: "medium" } },
        { id: "tests", dependsOn: ["code"], verification: "Run parser tests", proposed: { target: { selector: "fake/tests" }, effort: "low" } },
      ],
      split: {
        overhead: {
          planning: { status: "not-applicable" }, handoff: { costUsd: { typical: 0.25 } },
          retry: { status: "observed" }, verification: { durationMs: { typical: 1000 } },
        },
        totals: { spend: { apiUsd: { typical: 1 }, apiEquivalentUsd: null }, durationMs: { criticalPath: { typical: 12000 } } },
      },
    });
  });

  it("rejects invalid or nested DAGs and ambiguous paths before consulting estimates", () => {
    const input = plannerExample();
    const invalid = (from: string, to: string) => () => previewPlan({ ...input, prompt: input.prompt.replace(from, to) });
    expect(invalid("| - |", "| tests |")).toThrow(/cycle/);
    expect(invalid("| - |", "| code |")).toThrow(/cycle/);
    expect(invalid("| - |", "| missing |")).toThrow(/sibling/);
    expect(invalid("- tests", "  - tests")).toThrow(/nesting/);
    expect(invalid("- tests", "- code")).toThrow(/duplicate/);
    expect(invalid("Run parser tests", "")).toThrow(/step/);
    expect(invalid("test/parser.ts", "SRC/parser.ts")).toThrow(/writes/);
    expect(invalid("test/parser.ts", "src/parser.ts/child")).toThrow(/writes/);
    for (const path of ["./src/parser.ts", "src/../a", "/absolute", "C:\\file", "*.ts"]) {
      expect(invalid("test/parser.ts", path)).toThrow(/path/);
    }
    expect(() => previewPlan({ ...input, maxChildren: 1 })).toThrow(/cap/);
    expect(() => previewPlan({ ...input, maxChildren: 101 })).toThrow(/cap/);
  });

  it("checks the entire batch and rejects out-of-scope proposals", () => {
    const input = plannerExample(), observation = input.observations[0]!;
    for (const extra of [{}, { ...observation, target: { ...observation.target, workspace: "elsewhere" } }]) {
      expect(() => previewPlan({ ...input, observations: [...input.observations, extra] })).toThrow(/batch/);
    }
    const code = input.shadow.code;
    const target = { ...code.proposed.target, runAs: "agent" as const };
    const shadow = { ...input.shadow, code: { ...code, proposed: { target, effort: null } } };
    expect(() => previewPlan({ ...input, shadow })).toThrow(/target/);
  });

  it("withholds expired, denied, blocked, unverified-effort and absent choices", () => {
    const input = plannerExample(), row = input.observations[1]!;
    const denied = { ...row, evidenceId: "deny", access: "denied", source: "provider-denial" };
    const blocked = { ...row, evidenceId: "block", launch: "blocked", blockers: ["auth"] };
    const shadow = { ...input.shadow, code: { ...input.shadow.code, proposed: { target: row.target, effort: "high" } } };
    for (const [data, evidence] of [
      [{ ...input, observations: [...input.observations, blocked, denied] }, "denied"],
      [{ ...input, observations: [...input.observations, blocked] }, "blocked"],
      [{ ...input, observations: input.observations.filter(r => r !== row) }, "unknown"],
      [{ ...input, shadow }, "effort-unverified"],
      [{ ...input, shadow: { single: shadow.single } }, "no-candidate"],
    ] as const) {
      const result = previewPlan(data);
      expect(result).toMatchObject({ recommendation: "single", reason: "missing-route", split: null });
      expect(result.children[0]).toMatchObject({ evidence, proposed: null, estimate: null });
    }
  });

  it("offers no route without a verified single baseline and checks each goal against the shadow kind", () => {
    const input = plannerExample(), row = input.observations[0]!;
    for (const nowMs of [Date.parse(row.expiresAt), Date.parse(row.observedAt) - 1]) {
      expect(previewPlan({ ...input, nowMs })).toMatchObject({
        recommendation: "none", reason: "no-baseline-route", single: { proposed: null, evidence: "unknown" },
      });
    }
    const shadow = { ...input.shadow, single: { ...input.shadow.single, proposed: null } };
    expect(previewPlan({ ...input, shadow }).recommendation).toBe("none");
    for (const goal of ["Fix the parser", "Fix empty input"]) {
      expect(() => previewPlan({ ...input, prompt: input.prompt.replace(goal, "Review the parser") })).toThrow(/shadow/);
    }
  });

  it("never combines API spend and subscription equivalents", () => {
    const input = plannerExample();
    for (const step of [input.shadow.code, input.shadow.tests, input.shadow.single]) {
      const { target } = step.proposed;
      target.provider = "anthropic";
      target.accountKind = "subscription";
      for (const r of input.runs) if (r.assistantId === target.assistantId) r.provider = target.provider;
      if (step !== input.shadow.single) expect(previewPlan(input).reason).toBe("mixed-billing");
    }
    expect(previewPlan(input)).toMatchObject({
      recommendation: "split", comparisonMetric: "apiEquivalentUsd", split: { totals: { spend: { apiUsd: null, apiEquivalentUsd: { typical: 1 } } } },
    });
  });

  it("keeps single for weak, missing or incomplete evidence, even with a cheap point estimate", () => {
    const input = plannerExample();
    expect(previewPlan({ ...input, tasks: [] }).split?.totals).toBeNull();
    for (const data of [
      { ...input, runs: [] }, { ...input, tasks: [] }, { ...input, runs: input.runs.slice(1) },
      { ...input, tasks: input.tasks.slice(1) },
      { ...input, runs: input.runs.map((r, i) => i ? r : { ...r, costUsd: null }) },
    ]) {
      expect(previewPlan(data)).toMatchObject({ recommendation: "single", reason: "insufficient-evidence", split: { totals: null } });
    }
  });

  it("charges overhead before comparing and requires strict separation of cost ranges", () => {
    const input = plannerExample();
    for (const task of input.tasks) task.runs[1]!.costUsd = 0.625;
    expect(previewPlan(input)).toMatchObject({ recommendation: "single", reason: "no-clear-saving" });
    input.tasks.slice(0, 3).forEach(t => { t.runs[1]!.costUsd = 2; });
    input.tasks.slice(3).forEach(t => { t.runs[1]!.costUsd = 0.125; });
    expect(previewPlan(input)).toMatchObject({
      recommendation: "single", reason: "no-clear-saving", split: { totals: { spend: { apiUsd: { typical: 1, high: 2.875 } } } },
    });
  });
});
