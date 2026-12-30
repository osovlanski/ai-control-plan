import { describe, expect, it } from "vitest";
import type { SessionResult, TaskEvent } from "./api.js";
import { failureWhy } from "./failure-why.js";
import { noSteps } from "./shell/chat-turn.js";

const failed = (message: string): SessionResult => ({ outcome: "failed", terminalState: "FAILED", failure: { kind: "x", retryable: false, message } });
const inventory = (detail: string) => `the provider's startup inventory does not match the profile (${detail})`;

describe("why a mission failed", () => {
  it("names the app whose tool server is down, and keeps the plane's words behind it", () => {
    const message = inventory("runtime_mcp: servers not serving: installed_career_server (failed)");
    expect(failureWhy(failed(message), [], "r")).toEqual({ short: "It failed. Career's tool server did not start.", detail: message });
    expect(failureWhy(failed(inventory("runtime_mcp: servers not serving: installed_diy_server (failed), docs (needs-auth)")), [], "r", ["DIY"])?.short)
      .toBe("It failed. DIY's tool server did not start. The tool server docs needs a sign-in.");
  });
  it("puts the other startup refusals in plain words", () => {
    expect(failureWhy(failed(inventory("runtime_plugins: plugins outside the profile loaded: user-plugin")), [], "r")?.short).toContain("other tools or skills than planned");
    expect(failureWhy(failed("the provider reported no startup inventory, so the full profile sha256:0 is unproven"), [], "r")?.short).toContain("did not confirm its tools");
  });
  it("says any other reason as it was recorded, once", () => {
    expect(failureWhy(failed("provider stream never began"), [], "r")).toEqual({ short: "It failed. Provider stream never began.", detail: null });
    expect(failureWhy({ outcome: "failed", terminalState: "FAILED", verification: { passed: false, checks: [] } }, [], "r")?.short).toBe("It failed. The required checks did not pass.");
  });
  it("falls back to the run's own last error, and says when nothing was recorded", () => {
    const events = [{ type: "error", run_id: "old", summary: "other run" }, { type: "error", run_id: "r", summary: "spawn failed" }] as TaskEvent[];
    expect(failureWhy(null, events, "r")?.short).toBe("It failed. Spawn failed.");
    expect(failureWhy(null, [], "r")?.short).toBe("It failed, and no reason was recorded.");
    expect(failureWhy(undefined, events, "r")).toBeNull(); // still being read
  });
  it("says that a mission answered directly only when it completed", () => {
    expect(noSteps("COMPLETED")).toMatch(/^It answered directly/);
    for (const state of ["FAILED", "CANCELLED"]) expect(noSteps(state)).toBe("It ended before the agent took a step.");
    expect(noSteps("RUNNING")).toBe("No steps yet.");
  });
});
