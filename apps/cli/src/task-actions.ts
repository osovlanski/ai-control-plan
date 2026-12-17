import { createHash, randomUUID } from "node:crypto";
import type { ModelReadout } from "@agent-plane/core";
import type { PreviewResponse } from "../../api/src/modules/composer/service.js";
import type { RoutingExplanation } from "../../web/src/api.js";
import { PlaneError, type PlaneClient } from "./client.js";
import { taskRepository } from "./task-repo.js";

export type TaskSelection = { assistant?: string; model?: string; maxRuntimeMs?: number };

export function runtimeMinutesToMs(value: string): number | undefined {
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return undefined;
  const ms = Math.round(Number(value) * 60_000);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

export function runtimeLimitText(ms: number | undefined): string {
  if (ms === undefined || !Number.isSafeInteger(ms) || ms <= 0) return "Runtime cap: unavailable";
  const duration = ms % 60_000 === 0 ? `${ms / 60_000} min` : ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`;
  return `Runtime cap: ${duration} per run (time awaiting approval not counted)`;
}

export function missingTask(error: unknown, taskId: string, detail = "") {
  if (error instanceof PlaneError && error.status === 404) return new PlaneError(`no task ${taskId}${detail}`, 404);
  return error;
}

function compositionOverrides(selection: TaskSelection, assistantId?: string) {
  const { model, maxRuntimeMs } = selection;
  if (model === undefined && assistantId === undefined && maxRuntimeMs === undefined) return {};
  return { overrides: {
    ...(model !== undefined || assistantId !== undefined ? { harness_model: { model, assistantId } } : {}),
    ...(maxRuntimeMs !== undefined ? { policy: { budget: { max_runtime_ms: maxRuntimeMs } } } : {}),
  } };
}

export async function createTask(client: PlaneClient, goal: string, repo?: string, runAs?: string, idempotencyKey = randomUUID().toString()): Promise<string> {
  try {
    const receipt = await client.request<{ taskId?: unknown } | null>("POST", "/api/tasks", {
      body: { goal, idempotencyKey, ...taskRepository(repo), runAs },
    });
    if (typeof receipt?.taskId !== "string" || !receipt.taskId.trim()) {
      throw new PlaneError("POST /api/tasks did not answer with a task ID");
    }
    return receipt.taskId;
  } catch (e) {
    if (e instanceof PlaneError && e.status !== undefined && e.status >= 400 && e.status < 500 &&
      e.reason !== "idempotency_in_progress" && e.status !== 408 && e.status !== 429) throw e;
    const detail = e instanceof Error ? e.message : String(e);
    throw new PlaneError(`Task creation could not be confirmed: ${detail}. Recover the task with aos task new using --idempotency-key ${idempotencyKey}, the same goal, repository, run-as option, plane and credential.`);
  }
}

type RouteResponse = RoutingExplanation & { modelSelection?: ModelReadout };

export async function routeTask(client: PlaneClient, taskId: string, selection: TaskSelection): Promise<RouteResponse> {
  let explanation: RouteResponse;
  try {
    explanation = await client.request("POST", `/api/tasks/${encodeURIComponent(taskId)}/route`, {
      body: { assistantId: selection.assistant, ...compositionOverrides({ model: selection.model }) },
    });
  } catch (e) { throw missingTask(e, taskId); }
  if (typeof explanation?.ruleFired !== "string" || !Array.isArray(explanation.candidates)) {
    throw new PlaneError("The plane did not return a routing explanation");
  }
  return explanation;
}

export async function composeTask(client: PlaneClient, taskId: string, selection: TaskSelection): Promise<PreviewResponse> {
  let preview: PreviewResponse;
  try {
    preview = await client.request("POST", `/api/tasks/${encodeURIComponent(taskId)}/compose`, {
      body: compositionOverrides(selection, selection.assistant),
    });
  } catch (e) {
    if (e instanceof PlaneError && e.reason === "composer_disabled") throw e;
    if (e instanceof PlaneError && e.status === 400 && e.reason) {
      throw new PlaneError(`${e.message} (${e.reason})`, e.status, e.reason);
    }
    throw missingTask(e, taskId);
  }
  if (!Array.isArray(preview?.decision?.stages) ||
    !["composed", "failed", "skipped"].includes(preview?.outcome?.status)) {
    throw new PlaneError("The plane did not return a composition preview");
  }
  if (preview.outcome.status === "composed" &&
    (!preview.specDraft || !preview.compositionDigest || !/^sha256:[a-f0-9]{64}$/.test(preview.compositionDigest))) {
    throw new PlaneError("The plane did not return a complete composed preview");
  }
  return preview;
}

export function composedDigest(preview: PreviewResponse): string {
  if (preview.outcome.status === "composed" && preview.compositionDigest) return preview.compositionDigest;
  const detail = preview.outcome.status === "composed" ? "digest unavailable" : preview.outcome.reason;
  const why = preview.outcome.status === "failed" ? preview.outcome.detail : undefined;
  throw new PlaneError(`Composition ${preview.outcome.status} (${detail})${why ? `: ${why}` : ""}.`);
}

interface StartReceipt {
  taskId: string;
  runId?: string;
  assistantId: string;
  replayed?: boolean;
  queued?: boolean;
  reason?: string;
}

export async function startTask(client: PlaneClient, taskId: string, selection: TaskSelection, digest?: string): Promise<StartReceipt> {
  // A start is one operation per task. The plane fingerprints the arguments under this key.
  const idempotencyKey = `aos-start:${createHash("sha256").update(taskId).digest("hex")}`;
  let result: StartReceipt | null;
  try {
    result = await client.request("POST", `/api/tasks/${encodeURIComponent(taskId)}/start`, {
      body: {
        idempotencyKey,
        assistantId: selection.assistant,
        ...compositionOverrides(selection),
        ...(digest === undefined ? {} : { confirm: { compositionDigest: digest } }),
      },
    });
  } catch (e) {
    const status = e instanceof PlaneError ? e.status : undefined;
    const detail = e instanceof Error ? e.message : String(e);
    if (status === undefined || status === 408 || (status >= 200 && status < 300) || status >= 500) {
      throw ambiguousStart(detail, taskId);
    }
    if (e instanceof PlaneError && e.reason) {
      const retry = e.reason === "idempotency_in_progress" ? " Retry with the same arguments, plane and credential." : "";
      throw new PlaneError(`${e.reason} (${detail}).${retry}`, status, e.reason);
    }
    throw missingTask(e, taskId);
  }
  if (!result || result.taskId !== taskId || typeof result.assistantId !== "string" || !result.assistantId.trim() ||
    (!(result.queued === true && result.reason === "resource_wait") && (typeof result.runId !== "string" || !result.runId.trim()))) {
    throw ambiguousStart("the plane did not return a run ID and assistant for this task", taskId);
  }
  return result;
}

function ambiguousStart(detail: string, taskId: string): PlaneError {
  return new PlaneError(`Start outcome is ambiguous: ${detail}. Check aos task status ${taskId} or retry aos task start with the same arguments, plane and credential.`);
}

export function startText(result: StartReceipt): string {
  if (result.queued === true && result.reason === "resource_wait") {
    return `${result.replayed === true ? "Previously queued" : "Queued"} ${result.taskId} on ${result.assistantId}: its account is full, so it starts by itself when a slot frees`;
  }
  return `${result.replayed === true ? "Previously started" : "Started"} run ${result.runId} on ${result.assistantId}`;
}

export async function answerApproval(client: PlaneClient, taskId: string, requestId: string, approved: boolean) {
  const inspect = "Check aos task approvals <task-id> before sending another decision.";
  let receipt: { ok?: unknown } | null;
  try {
    receipt = await client.request("POST", `/api/tasks/${encodeURIComponent(taskId)}/input`, {
      body: { kind: "approval", requestId, approved },
      redirect: "error",
    });
  } catch (e) {
    const status = e instanceof PlaneError ? e.status : undefined;
    const detail = e instanceof Error ? e.message : String(e);
    if (status === 409) throw new PlaneError(`${detail}. ${inspect}`, status);
    if (status === undefined || status === 408 || status >= 500 || (status >= 200 && status < 300)) {
      throw new PlaneError(`Approval decision outcome is ambiguous: ${detail}. ${inspect}`, status);
    }
    throw e;
  }
  if (receipt?.ok !== true) {
    throw new PlaneError(`Approval decision outcome is ambiguous: the plane did not confirm it. ${inspect}`);
  }
  return receipt;
}
