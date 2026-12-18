import type * as Timers from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { maxRequests, scheduledExperiment } from "../src/provider-lab/gemini-experiment.js";
import { runGemini } from "../src/provider-lab/run-gemini.js";

const clock = vi.hoisted(() => ({ elapsed: 0 }));
vi.mock("node:timers/promises", async importOriginal => {
  const timers = await importOriginal<typeof Timers>();
  return { ...timers, setTimeout: (ms: number) => {
    if (ms < 15000) return timers.setTimeout(ms);
    clock.elapsed += ms;
    return Promise.resolve();
  } };
});

it("paces all 36 physical starts across both arms outside the observer deadlines", async () => {
  const protocol = scheduledExperiment("gemini-fake", { serviceTimeoutSeconds: 1200 });
  const timer = vi.spyOn(performance, "now").mockImplementation(() => clock.elapsed);
  try {
    const run = await runGemini("mock-error", maxRequests, protocol);
    expect(run.requests).toBe(36);
    expect(run.requestOffsetsMs).toEqual(Array.from({ length: 36 }, (_, index) => index * 20000));
    expect(run.trials.every(t => t.taskCreated && t.result.outcome === "http_error" && t.result.status === 503)).toBe(true);
  } finally {
    timer.mockRestore();
  }
});

it("preserves partial evidence when the next paced request cannot fit the batch deadline", async () => {
  const protocol = scheduledExperiment("gemini-fake", { serviceTimeoutSeconds: 1200 });
  const run = await runGemini("mock-error", maxRequests, protocol, undefined, Date.now() + 20000);
  expect(run).toMatchObject({ requests: 1, batchStopped: "deadline" });
  expect(run.trials).toHaveLength(1);
});
