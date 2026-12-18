import { createHash } from "node:crypto";
import type { LabRun } from "./report.js";

export const scheduledV2 = "gemini-task-shadow-autopilot-v2";
export const batchLimitMs = 18 * 60_000;

export interface RetryOptions {
  serviceTimeoutSeconds: number;
  intervalSeconds?: number;
}

export function retryInterval(options: RetryOptions) {
  const seconds = options.intervalSeconds ?? 20;
  if (!Number.isInteger(seconds) || seconds < 15 || seconds > 20) {
    throw new Error("Scheduled V2 requires 15–20 seconds between requests.");
  }
  if (!Number.isSafeInteger(options.serviceTimeoutSeconds) || options.serviceTimeoutSeconds < 1200) {
    throw new Error("Scheduled V2 requires a confirmed service timeout of at least 1200 seconds.");
  }
  return seconds * 1000;
}

function throttle(run: LabRun) {
  return run.trials.find(({ result }) => result.outcome === "http_error" && result.status === 429);
}

// A complete pair set consumes the entire daily reservation. Retry the whole
// batch in a later slot, never individual calls or fragments across windows.
export function retryAfter(runs: LabRun[]): string | undefined {
  const latest = runs.at(-1);
  if (!latest || !throttle(latest)) return;
  const quota = throttle(latest)?.quota;
  let streak = 0;
  for (let i = runs.length - 1; i >= 0 && throttle(runs[i]!); i--) streak++;
  const hour = 3_600_000;
  const backoff = Math.min(48, 6 * 2 ** (streak - 1)) * hour;
  // Stable across restarts and previews. Never shorten an advertised delay.
  const jitter = createHash("sha256").update(latest.id).digest().readUInt16BE() % 60_000;
  const hinted = Math.max(quota?.retryAfterSeconds ?? 0, quota?.retryDelaySeconds ?? 0) * 1000;
  // A Pacific quota day can last 25 hours across a fall clock change.
  const daily = quota?.limit === "requests_per_day" ? 25 * hour : 0;
  return new Date(Date.parse(latest.finishedAt) + Math.max(backoff, hinted, daily) + jitter).toISOString();
}
