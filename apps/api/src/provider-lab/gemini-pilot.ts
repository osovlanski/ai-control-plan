import { createHash } from "node:crypto";
import { jcs } from "@agent-plane/core";
import type Database from "better-sqlite3";
import type { AccountCap } from "./account-reservation.js";
import { isGeminiVersion, readGeminiResponse, type GeminiExecutionReceipt } from "./gemini-execution.js";
import { labSchedule, type LabSchedule, type Outcome } from "./resumable-schedule.js";

const model = "gemini-3.6-flash";
const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const digest = (value: unknown) => createHash("sha256").update(jcs(value)).digest("hex");
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

interface GeminiPilotGrant {
  mode: "synthetic";
  approved: true;
  scheduleHash: string;
  expectedModelVersion: string;
  validFromMs: number;
  expiresAtMs: number;
  project: AccountCap & { billingDisabled: true; freeTierVerified: true; microUsd: 0 };
  campaign: { requests: number; dailyRequests: number; quotaUnits: number };
  request: { maxInputUnits: number; maxOutputTokens: number; maxQuotaUnits: number };
}

interface GeminiPilotOptions {
  readGrant: () => GeminiPilotGrant | null;
  prepare: (slot: Readonly<LabSchedule["windows"][number][number]>) =>
    { text: string; inputUnitsUpperBound: number } | null;
  fetch: typeof fetch;
  now: () => number;
}

function validGrant(grant: GeminiPilotGrant | null, schedule: LabSchedule, now: number): grant is GeminiPilotGrant {
  if (schedule.track !== "gab1" || grant?.mode !== "synthetic" || grant.approved !== true ||
      grant.scheduleHash !== digest(schedule) || !isGeminiVersion(grant.expectedModelVersion) ||
      ![now, grant.validFromMs, grant.expiresAtMs].every(n => Number.isSafeInteger(n) && n >= 0) ||
      now < grant.validFromMs || now >= grant.expiresAtMs) return false;
  const { project, campaign, request } = grant;
  return !!project && !!campaign && !!request && project.billingDisabled === true &&
    project.freeTierVerified === true && project.microUsd === 0 &&
    /^[a-f0-9]{64}$/.test(project.accountHash) &&
    [project.requests, project.dailyRequests, project.quotaUnits, campaign.requests, campaign.dailyRequests,
      campaign.quotaUnits, request.maxInputUnits, request.maxOutputTokens, request.maxQuotaUnits].every(positive) &&
    project.requests <= 72 && project.dailyRequests <= 36 &&
    request.maxInputUnits + request.maxOutputTokens <= request.maxQuotaUnits;
}

function retryAfterMs(value: string | null, now: number) {
  if (!value) return 0;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return delay > 0 ? Math.min(delay, Number.MAX_SAFE_INTEGER - now) : 0;
}

/** Exercise the Gemini HTTP boundary against an injected offline transport.
 * The pilot has no credential reader, live mode or registered executor. */
export async function runGeminiPilotNext(db: Database.Database, input: LabSchedule, options: GeminiPilotOptions) {
  const schedule = structuredClone(input);
  const grant = structuredClone(options.readGrant());
  const started = options.now();
  const synthetic = { evidenceKind: "synthetic" } as const;
  if (!validGrant(grant, schedule, started)) return { ...synthetic, status: "blocked" } as const;

  const { project, campaign, request, expectedModelVersion } = grant;
  const total = Math.min(campaign.requests, Math.floor(campaign.quotaUnits / request.maxQuotaUnits));
  if (!total) return { ...synthetic, status: "budget" } as const;
  const runner = labSchedule(db, schedule, {
    policyHash: digest(["gemini-pilot-v2", model, expectedModelVersion, project.accountHash, campaign, request]),
    geminiExecution: { requestedModel: model, expectedVersion: expectedModelVersion },
    total,
    daily: campaign.dailyRequests,
    expiresAtMs: grant.expiresAtMs,
    account: {
      accountHash: project.accountHash, requests: project.requests, dailyRequests: project.dailyRequests,
      microUsd: 0, quotaUnits: project.quotaUnits, maxMicroUsdPerClaim: 0,
      maxQuotaUnitsPerClaim: request.maxQuotaUnits,
    },
  });
  const decision = runner.reserve(started);
  if (decision.status !== "reserved") return { ...synthetic, ...decision };

  const { claim, deadlineMs, slotId, window, pass } = decision.reservation;
  const slot = schedule.windows[window]!.find(candidate => candidate.slotId === slotId)!;
  const settle = (outcome: Outcome | "unknown", at: number, delay = 0, receipt?: GeminiExecutionReceipt) => {
    const settled = runner.finish(claim, Math.min(Math.max(at, started), deadlineMs), outcome, delay, receipt);
    return {
      ...synthetic, status: "settled", claim, slotId, pass, outcome: settled,
      ...(settled === "answered" && receipt ? { execution: receipt } : {}),
    } as const;
  };

  let prompt: ReturnType<GeminiPilotOptions["prepare"]>;
  let unchanged: boolean;
  try {
    prompt = options.prepare(Object.freeze(slot));
    unchanged = jcs(options.readGrant()) === jcs(grant);
  } catch {
    return settle("harness-fault", started);
  }
  if (!prompt || typeof prompt.text !== "string" || !prompt.text ||
      !positive(prompt.inputUnitsUpperBound) || prompt.inputUnitsUpperBound > request.maxInputUnits) {
    return settle("harness-fault", started);
  }
  const beforeSend = options.now();
  if (!unchanged || !Number.isSafeInteger(beforeSend) || beforeSend < started || beforeSend >= deadlineMs) {
    return settle("harness-fault", started);
  }

  let outcome: Outcome | "unknown" = "unknown";
  let retryAfter: string | null = null;
  let receipt: GeminiExecutionReceipt | undefined;
  try {
    const response = await options.fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(deadlineMs - beforeSend),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt.text }] }],
        generationConfig: { maxOutputTokens: request.maxOutputTokens },
      }),
    });
    if (response.ok) {
      receipt = readGeminiResponse(await response.json(), expectedModelVersion);
      outcome = "answered";
    } else {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 429 || response.status === 503) {
        outcome = response.status === 429 ? "429" : "503";
        retryAfter = response.headers.get("retry-after");
      } else {
        outcome = "harness-fault";
      }
    }
  } catch {
    // A dropped connection or invalid reply does not establish what Gemini used.
  }

  const finished = options.now();
  if (!Number.isSafeInteger(finished) || finished < beforeSend || finished >= deadlineMs) return settle("unknown", deadlineMs);
  return settle(outcome, finished, retryAfterMs(retryAfter, finished), receipt);
}
