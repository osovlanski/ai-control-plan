import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { NormalizedEvent } from "@agent-plane/core";
import { CodexAppServerProtocol } from "./codex-app-server-protocol.js";
import { codexSdkBinary } from "./codex-sdk-binary.js";

/**
 * Codex account rate limits, read from the SDK-bundled app-server (0.154.0).
 *
 * Shape source: `codex app-server generate-ts` of the pinned binary, and
 * openai/codex@rust-v0.154.0 `codex-rs/app-server-protocol/src/protocol/v2/account.rs`
 * (`RateLimitSnapshot`, `RateLimitWindow`) plus `codex-rs/protocol/src/protocol.rs`
 * (`resets_at`: Unix seconds). The request is `account/rateLimits/read`
 * (`GetAccountRateLimitsResponse`); during a turn the app-server forwards each
 * core `TokenCount.rate_limits` as the notification `account/rateLimits/updated`
 * (`{ rateLimits: RateLimitSnapshot }`, sparse: a null field is unavailable, not cleared).
 *
 * Only the windows' percent and reset time and the enumerated reached type are read.
 * Account id, plan, credit balance and the upsell banner are never copied anywhere.
 */
export interface CodexQuotaWindow { window: string; usedPercent: number; resetsAt?: string }

/** The pinned enum (`RateLimitReachedType`). Anything else is ignored rather than echoed. */
/** Same near-limit line as Claude (`NEAR_LIMIT_UTILIZATION` 0.9), in percent. */
const NEAR_LIMIT_PERCENT = 90;

const REACHED_TYPES = new Set([
  "rate_limit_reached",
  "workspace_owner_credits_depleted",
  "workspace_member_credits_depleted",
  "workspace_owner_usage_limit_reached",
  "workspace_member_usage_limit_reached",
]);

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A provider limit id becomes part of a bucket name only when it is a short plain token. */
function limitName(limitId: unknown, fallback = "codex"): string {
  return typeof limitId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(limitId) ? limitId : fallback;
}

/**
 * The windows of one `RateLimitSnapshot` as quota rows. Buckets are `<limitId>.primary` and
 * `<limitId>.secondary` (`codex` when the id is absent), the same names on the probe and the
 * run stream so `QuotaProjection` compares like with like. A null window is skipped.
 */
export function codexRateLimitWindows(snapshot: unknown, fallbackId?: string): CodexQuotaWindow[] {
  const s = object(snapshot);
  const id = limitName(s.limitId, limitName(fallbackId));
  return (["primary", "secondary"] as const).flatMap((slot) => {
    const w = s[slot];
    if (w === null || typeof w !== "object") return [];
    const { usedPercent, resetsAt } = w as Record<string, unknown>;
    if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) return [];
    const reset = typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0 ? new Date(resetsAt * 1000) : undefined;
    return [{ window: `${id}.${slot}`, usedPercent, ...(reset && Number.isFinite(reset.getTime()) ? { resetsAt: reset.toISOString() } : {}) }];
  });
}

/** The pinned reached type of a snapshot, or undefined when absent or not one of the enum values. */
export function codexRateLimitReached(snapshot: unknown): string | undefined {
  const value = object(snapshot).rateLimitReachedType;
  return typeof value === "string" && REACHED_TYPES.has(value) ? value : undefined;
}

/**
 * Maps one `account/rateLimits/updated` notification the way Claude maps `rate_limit_event`:
 * an explicit provider reached type is `limit.hit`; a window at or above the near-limit line
 * (90%) is `limit.approaching`; any other window is a quota-only `usage.updated`. A
 * notification with no readable window and no reached type maps to nothing. `raw` is never set:
 * the snapshot also carries account and credit fields that must not be persisted.
 */
export function codexRateLimitEvent(params: unknown): Omit<NormalizedEvent, "runId" | "ts"> | undefined {
  const snapshot = object(params).rateLimits;
  const quota = codexRateLimitWindows(snapshot);
  const reached = codexRateLimitReached(snapshot);
  const worst = quota.reduce<CodexQuotaWindow | undefined>((a, b) => (a && a.usedPercent >= b.usedPercent ? a : b), undefined);
  if (reached) return { type: "limit.hit", summary: `Codex limit reached (${reached})`, payload: quota.length ? { quota } : {} };
  if (!worst) return undefined;
  if (worst.usedPercent >= NEAR_LIMIT_PERCENT) {
    return { type: "limit.approaching", summary: `Codex quota warning (${worst.usedPercent}% of ${worst.window})`, payload: { quota } };
  }
  return { type: "usage.updated", summary: `Quota ${worst.usedPercent}% of ${worst.window}`, payload: { quota } };
}

export type CodexRateLimitStatus = "ok" | "unavailable" | "unauthorized";
export interface CodexRateLimitRead {
  status: CodexRateLimitStatus;
  /** Empty unless `ok`. */
  buckets: Array<{ bucket: string; usedPercent: number; resetsAt?: string }>;
  /** A fixed, classified phrase. Never a server message, never a credential. */
  detail?: string;
}

export interface CodexRateLimitReadOptions {
  /** The executable. Default: the SDK-bundled binary. Never taken from configuration. */
  binary?: string;
  /** Per request (initialize, read). Default 5 s. */
  timeoutMs?: number;
  /** Child environment. Default: the plane's own, so Codex reads its own login from CODEX_HOME. */
  env?: NodeJS.ProcessEnv;
}

/**
 * One idle `account/rateLimits/read` against a fresh app-server child, then the child is killed.
 * The plane never reads Codex's credentials: the app-server reads its own login, and only the
 * windows come back. Never throws.
 */
export async function readCodexRateLimits(options: CodexRateLimitReadOptions = {}): Promise<CodexRateLimitRead> {
  let binary: string;
  try { binary = options.binary ?? codexSdkBinary(); } catch { return { status: "unavailable", buckets: [], detail: "codex binary not found" }; }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(binary, ["app-server", "--listen", "stdio://"], { cwd: homedir(), env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
  } catch {
    return { status: "unavailable", buckets: [], detail: "app-server did not start" };
  }
  // Diagnostics can contain credentials or account text: drained, never read.
  child.stderr?.resume();
  const stop = () => {
    rpc?.disconnect();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2_000);
    timer.unref();
  };
  let rpc: CodexAppServerProtocol | undefined;
  try {
    if (!child.stdin || !child.stdout) return { status: "unavailable", buckets: [], detail: "app-server did not start" };
    rpc = new CodexAppServerProtocol(child.stdin, child.stdout, () => {}, options.timeoutMs ?? 5_000);
    const r = rpc;
    child.on("error", () => r.disconnect());
    child.on("exit", () => r.disconnect());
    try { await rpc.initialize(); } catch { return { status: "unavailable", buckets: [], detail: "app-server did not initialize" }; }
    let frame;
    try { frame = await rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true }); } catch {
      return { status: "unavailable", buckets: [], detail: "app-server rate-limits read timed out or disconnected" };
    }
    if (frame.error) {
      // Live 0.154.0 with no login: -32600 "codex account authentication required to read rate limits".
      return /authenticat|login|logged in|unauthori[sz]ed/i.test(String(frame.error.message ?? ""))
        ? { status: "unauthorized", buckets: [], detail: "codex account authentication required" }
        : { status: "unavailable", buckets: [], detail: `app-server rate-limits read failed (${Number.isInteger(frame.error.code) ? frame.error.code : "?"})` };
    }
    const result = object(frame.result);
    const byId = object(result.rateLimitsByLimitId);
    const snapshots: Array<[string | undefined, unknown]> = Object.keys(byId).length ? Object.entries(byId) : [[undefined, result.rateLimits]];
    const seen = new Set<string>();
    const buckets = snapshots.flatMap(([id, snapshot]) => codexRateLimitWindows(snapshot, id))
      .filter((w) => (seen.has(w.window) ? false : (seen.add(w.window), true)))
      .map((w) => ({ bucket: w.window, usedPercent: w.usedPercent, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) }));
    const reached = snapshots.map(([, s]) => codexRateLimitReached(s)).find(Boolean);
    if (!buckets.length) return { status: "unavailable", buckets: [], detail: "app-server reported no rate-limit windows" };
    return { status: "ok", buckets, ...(reached ? { detail: `provider reports limit reached (${reached})` } : {}) };
  } catch {
    return { status: "unavailable", buckets: [], detail: "app-server rate-limits read failed" };
  } finally {
    stop();
  }
}
