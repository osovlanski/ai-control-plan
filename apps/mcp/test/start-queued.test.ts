/**
 * start_task against a stub plane that answers the API 2.24 start shapes (qcq-04b part 2b, PR #300
 * review): a 202 `resource_wait` is an accepted, queued start, and 409 `account_requires_harness` and
 * `scheduler_disabled` are named refusals, not "the plane refused this service's credential".
 */
import { describe, expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT_DIR, loadContract } from "../src/contract.js";
import { DEFAULT_RATE_LIMITS } from "../src/config.js";
import { RateLimiter } from "../src/ratelimit.js";
import { Tools } from "../src/tools.js";
import type { PlaneClient, PlaneResponse } from "../src/plane.js";

const TASK = "AG-mi8x2k1a";
const WEB = "https://aos.example.invalid";

function toolsFor(start: PlaneResponse) {
  const plane = {
    getTask: async () => ({ status: 200, body: { id: TASK, repo_path: "/repos/dogfood" } }),
    startTask: async () => start,
  } as unknown as PlaneClient;
  return new Tools({
    config: { repos: { dogfood: "/repos/dogfood" }, rateLimits: DEFAULT_RATE_LIMITS },
    contract: loadContract(), plane, limiter: new RateLimiter(), webOrigin: WEB,
  });
}
const start = (t: Tools) => t.call("start_task", { taskId: TASK, idempotencyKey: "FAKE-start-0001-not-real" }, { grantId: "g1" });
const errorOf = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[1]!.text!) as Record<string, unknown>;

describe("start_task with an account-limited assistant (API 2.24)", () => {
  it("returns a queued start as success: WAITING_RESOURCE, no run yet, queued true", async () => {
    const t = toolsFor({ status: 202, body: { queued: true, reason: "resource_wait", account: "claude:plane", limit: 1, liveOwners: 1, detail: "x", assistantId: "claude-code",
      taskId: TASK, state: "WAITING_RESOURCE", startedAt: "2026-12-01T10:00:00.000Z", replayed: false } });
    const r = await start(t);
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({ taskId: TASK, state: "WAITING_RESOURCE", runId: null, assistantId: "claude-code", webLink: `${WEB}/#/missions/${TASK}`,
      replayed: false, startedAt: "2026-12-01T10:00:00.000Z", queued: true, queuedReason: "resource_wait" });
    expect((r.content[0] as { text: string }).text).toMatch(/^Queued AG-mi8x2k1a on claude-code: its account is full/);
    // The account key and limit are not passed to the phone.
    expect(JSON.stringify(r)).not.toContain("claude:plane");
  });

  it("does not treat any other 202 as a start", async () => {
    const r = await start(toolsFor({ status: 202, body: { state: "ROUTING" } }));
    expect(r.isError).toBe(true);
    expect(errorOf(r as never).code).toBe("internal");
  });

  it("names account_requires_harness, not a credential refusal", async () => {
    const r = await start(toolsFor({ status: 409, body: { reason: "account_requires_harness", error: "free text with /srv/path", account: "claude:plane", taskId: TASK, state: "WAITING_INPUT" } }));
    expect(r.isError).toBe(true);
    const e = errorOf(r as never);
    expect(e).toMatchObject({ code: "account_requires_harness", retryable: false });
    expect(JSON.stringify(e)).not.toContain("/srv/path");
  });

  it("names scheduler_disabled", async () => {
    const r = await start(toolsFor({ status: 409, body: { reason: "scheduler_disabled", error: "x", account: "claude:plane", currentState: "CREATED" } }));
    expect(errorOf(r as never)).toMatchObject({ code: "scheduler_disabled", retryable: false });
  });
});

describe("a start that lost its reservation (PR #307 review B1, API 2.28)", () => {
  it("names launch_expired and carries the held state, not the plane's free text", async () => {
    const r = await start(toolsFor({ status: 409, body: { reason: "launch_expired", error: "no longer owns /srv/path", taskId: "T1", state: "WAITING_INPUT" } }));
    const e = errorOf(r as never);
    expect(e).toMatchObject({ code: "launch_expired", retryable: false, currentState: "WAITING_INPUT" });
    expect(JSON.stringify(e)).not.toContain("/srv/path");
  });
});

describe("mcp-tools v1 fixtures for the queued start", () => {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  const compile = (f: string) => ajv.compile(JSON.parse(readFileSync(join(CONTRACT_DIR, f), "utf8")) as Record<string, unknown>);
  const fixture = (dir: string, f: string) => JSON.parse(readFileSync(join(CONTRACT_DIR, "fixtures", dir, f), "utf8")) as unknown;
  it("accepts queued.json and refuses queued: false", () => {
    const v = compile("start_task.output.schema.json");
    expect(v(fixture("start_task.output/valid", "queued.json"))).toBe(true);
    expect(v(fixture("start_task.output/invalid", "queued-false.json"))).toBe(false);
  });
  it("accepts the account_requires_harness error", () => {
    expect(compile("tool-error.schema.json")(fixture("tool-error/valid", "account-requires-harness.json"))).toBe(true);
  });
});
