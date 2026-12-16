import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AssistantId, NormalizedEvent, RunSpec } from "@agent-plane/core";
import { CodexAdapter } from "../src/codex.js";
import { codexRateLimitEvent, codexRateLimitWindows, readCodexRateLimits } from "../src/codex-rate-limits.js";

// A real child process speaking the 0.154.0 JSONL framing; no Codex login, no network.
const FAKE = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const SECRETS = /FAKE-[a-z-]+-not-real/;
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "codex-rl-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const read = (mode: string, timeoutMs = 2_000) =>
  readCodexRateLimits({ binary: FAKE, timeoutMs, env: { ...process.env, FAKE_CODEX_MODE: mode, FAKE_CODEX_LOG: join(dir, "log.jsonl") } });

describe("readCodexRateLimits (idle account/rateLimits/read)", () => {
  it("reads both windows of the single-bucket view and copies nothing else", async () => {
    const outcome = await read("ok");
    expect(outcome).toEqual({ status: "ok", buckets: [
      { bucket: "codex.primary", usedPercent: 42, resetsAt: new Date(1797440000 * 1000).toISOString() },
      { bucket: "codex.secondary", usedPercent: 7, resetsAt: new Date(1797900000 * 1000).toISOString() },
    ] });
    expect(JSON.stringify(outcome)).not.toMatch(SECRETS);
    // The exact requests the probe sends: initialize, initialized, one read without reset-credit details.
    const sent = readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(sent.map((f) => f.method)).toEqual(["initialize", "initialized", "account/rateLimits/read"]);
    expect(sent[2].params).toEqual({ excludeResetCreditDetails: true });
  });

  it("prefers the multi-bucket view, names buckets by limit id and reports the pinned reached type", async () => {
    const outcome = await read("multi");
    expect(outcome).toEqual({
      status: "ok",
      buckets: [
        { bucket: "codex.primary", usedPercent: 100, resetsAt: new Date(1797440000 * 1000).toISOString() },
        { bucket: "codex.secondary", usedPercent: 61 },
        { bucket: "codex_other.primary", usedPercent: 3 },
      ],
      detail: "provider reports limit reached (rate_limit_reached)",
    });
  });

  it.each([
    ["unauth", "unauthorized", "codex account authentication required"],
    ["error", "unavailable", "app-server rate-limits read failed (-32603)"],
    ["empty", "unavailable", "app-server reported no rate-limit windows"],
    ["hang", "unavailable", "app-server rate-limits read timed out or disconnected"],
    ["garbage", "unavailable", "app-server rate-limits read timed out or disconnected"],
    ["crash", "unavailable", "app-server did not initialize"],
  ])("classifies %s without echoing the server or its stderr", async (mode, status, detail) => {
    const outcome = await read(mode, 500);
    expect(outcome).toEqual({ status, buckets: [], detail });
    expect(JSON.stringify(outcome)).not.toMatch(SECRETS);
  });

  it("reports a missing binary as unavailable and never throws", async () => {
    expect(await readCodexRateLimits({ binary: join(dir, "absent-codex"), timeoutMs: 500 })).toEqual({
      status: "unavailable", buckets: [], detail: "app-server did not initialize",
    });
  });
});

describe("rate-limit snapshot mapping", () => {
  it("skips null, negative and non-numeric windows and refuses an odd limit id", () => {
    expect(codexRateLimitWindows({ limitId: "../etc FAKE-id-not-real", primary: { usedPercent: 5, resetsAt: null }, secondary: { usedPercent: -1 } }))
      .toEqual([{ window: "codex.primary", usedPercent: 5 }]);
    expect(codexRateLimitWindows({ primary: { usedPercent: "50" }, secondary: null })).toEqual([]);
    expect(codexRateLimitWindows(null)).toEqual([]);
  });

  it("maps nothing for an update with no window and no reached type", () => {
    expect(codexRateLimitEvent({ rateLimits: { primary: null, secondary: null, rateLimitReachedType: null } })).toBeUndefined();
    expect(codexRateLimitEvent(undefined)).toBeUndefined();
  });

  it("is a limit.hit with an empty payload when only the reached type is known", () => {
    expect(codexRateLimitEvent({ rateLimits: { primary: null, rateLimitReachedType: "workspace_owner_credits_depleted" } }))
      .toEqual({ type: "limit.hit", summary: "Codex limit reached (workspace_owner_credits_depleted)", payload: {} });
  });
});

describe("app-server run stream over a real child process", () => {
  it("emits usage.updated, limit.approaching and one limit.hit from account/rateLimits/updated", async () => {
    process.env.FAKE_CODEX_MODE = "run";
    try {
      const owner = new CodexAdapter("codex" as AssistantId, { appServerInput: true, codex: { codexPathOverride: FAKE } });
      const run: RunSpec = { taskId: "AG-test" as never, prompt: "prompt", workdir: dir, permissionPolicy: { mode: "read-only" }, env: { redactionRules: [], maxRuntimeMs: 10_000 } };
      const handle = await owner.start(run);
      const events: NormalizedEvent[] = [];
      for await (const event of owner.events(handle)) events.push(event);
      expect(events.map((e) => e.type)).toEqual(["run.started", "usage.updated", "limit.approaching", "limit.hit", "error", "run.ended"]);
      expect(events.find((e) => e.type === "limit.hit")?.payload).toEqual({ quota: [{ window: "codex.primary", usedPercent: 100, resetsAt: new Date(1797440000 * 1000).toISOString() }] });
      expect(JSON.stringify(events)).not.toMatch(SECRETS);
    } finally {
      delete process.env.FAKE_CODEX_MODE;
    }
  });
});
