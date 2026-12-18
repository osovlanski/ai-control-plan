import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { maxRequests, scheduledExperiment } from "../src/provider-lab/gemini-experiment.js";
import { quotaDiagnostic } from "../src/provider-lab/quota.js";
import { runGemini } from "../src/provider-lab/run-gemini.js";

function throttle(quotaId: string) {
  return Response.json({ error: { message: "private text", details: [
    { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId, quotaDimensions: { project: "private project" } }] },
    { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12.5s" },
  ] } }, { status: 429, headers: { "retry-after": "15" } });
}

it.each([
  ["GenerateRequestsPerDayPerProjectPerModel-FreeTier", "requests_per_day"],
  ["GenerateContentInputTokensPerMinutePerModel", "tokens_per_minute"],
  ["unrecognized", "unknown"],
])("retains only known quota categories for %s", async (id, limit) => {
  expect(await quotaDiagnostic(throttle(id))).toEqual({ limit, retryAfterSeconds: 15, retryDelaySeconds: 12.5 });
});

it("discards malformed, oversized and nonnumeric metadata", async () => {
  for (const body of ["invalid", " ".repeat(17000) + await throttle("RequestsPerDay").text()]) {
    expect(await quotaDiagnostic(new Response(body, { headers: { "retry-after": "private" } }))).toEqual({ limit: "unknown" });
  }
});

it("records one sanitized 429 through task creation with a stubbed transport", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lab-key-"));
  const keyFile = join(dir, "key");
  const transport = vi.fn(async () => throttle("GenerateRequestsPerMinutePerProjectPerModel-FreeTier"));
  try {
    writeFileSync(keyFile, "FAKE-gemini-not-real");
    vi.stubEnv("AOS_GEMINI_TASK_SHADOW_KEY_FILE", keyFile);
    vi.stubGlobal("fetch", transport);
    const run = await runGemini("live", maxRequests, scheduledExperiment("gemini-fake"), trial =>
      trial.result.outcome === "http_error");
    expect(transport).toHaveBeenCalledTimes(1);
    expect(run.trials).toMatchObject([{
      taskCreated: true, result: { outcome: "http_error", status: 429 },
      quota: { limit: "requests_per_minute", retryAfterSeconds: 15, retryDelaySeconds: 12.5 },
    }]);
    expect(JSON.stringify(run)).not.toMatch(/private|FAKE-gemini|GenerateRequests/);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
