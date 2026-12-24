import { describe, expect, it } from "vitest";
import { ApiError, failureText, repeatLostWrite } from "./api.js";

/** Answers each call with the next outcome, and counts the calls. */
const scripted = (outcomes: unknown[]) => {
  const run = { calls: 0, write: async () => {
    const next = outcomes[run.calls++];
    if (next instanceof Error) throw next;
    return next;
  } };
  return run;
};
const lost = () => new TypeError("Failed to fetch");
const inProgress = () => new ApiError("still being handled", 409, "idempotency_in_progress", {}, null);

describe("repeatLostWrite", () => {
  it("repeats a lost answer, and waits out a first request that is still being handled", async () => {
    const run = scripted([lost(), inProgress(), "created"]);
    await expect(repeatLostWrite(run.write, [0, 0])).resolves.toBe("created");
    expect(run.calls).toBe(3);
  });
  it("never repeats an answer from the plane", async () => {
    const run = scripted([new ApiError("not allowed", 403, "repo_not_allowed", {}, null), "created"]);
    await expect(repeatLostWrite(run.write, [0, 0])).rejects.toThrow("not allowed");
    expect(run.calls).toBe(1);
  });
  it("gives up after the last wait", async () => {
    const run = scripted([lost(), lost(), lost(), "created"]);
    await expect(repeatLostWrite(run.write, [0, 0])).rejects.toThrow(TypeError);
    expect(run.calls).toBe(3);
  });
});

describe("failureText", () => {
  it("says what a lost answer is, and keeps the plane's own words as one sentence", () => {
    expect(failureText(lost())).toBe("The connection dropped before the plane's answer arrived.");
    expect(failureText(new Error("HTTP 500"))).toBe("HTTP 500.");
    expect(failureText(new Error("Too many reads. Retrying in 5 s."))).toBe("Too many reads. Retrying in 5 s.");
  });
});
