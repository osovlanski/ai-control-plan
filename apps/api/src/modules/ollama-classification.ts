import { TASK_KINDS } from "@agent-plane/core";

const endpoint = "http://127.0.0.1:11434";
export const OLLAMA_CLASSIFICATION_DEADLINE_MS = 6000;

const format = {
  type: "object",
  properties: { kind: { type: "string", enum: TASK_KINDS }, requires_approval: { type: "boolean" } },
  required: ["kind", "requires_approval"],
  additionalProperties: false,
};

export async function installedOllamaDigest(model: string, signal: AbortSignal) {
  const response = await fetch(`${endpoint}/api/tags`, {
    redirect: "error", signal,
  });
  if (!response.ok) throw new Error(`Ollama model lookup failed (HTTP ${response.status}).`);
  const data = await response.json() as { models?: Array<{ name: string; digest: string }> };
  return data.models?.find(item => item.name === model)?.digest;
}

export async function classifyWithOllama(goal: string, model: string, systemPrompt: string, signal: AbortSignal) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let status: number | undefined;
  try {
    const response = await fetch(`${endpoint}/api/chat`, {
      method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model, stream: false, think: false, format, keep_alive: "5m",
        options: { temperature: 0, num_ctx: 2048, num_predict: 64 },
        messages: [{ role: "system", content: systemPrompt }, { role: "user", content: goal }],
      }),
    });
    status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      return { outcome: "http_error" as const, status, elapsedMs: elapsed() };
    }
    const data = await response.json() as { message?: { content?: string }; load_duration?: number };
    const output = JSON.parse(data.message?.content ?? "") as { kind?: unknown; requires_approval?: unknown } | null;
    const kind = TASK_KINDS.find(candidate => candidate === output?.kind);
    if (!kind || typeof output?.requires_approval !== "boolean" || Object.keys(output).length !== 2) {
      return { outcome: "invalid_response" as const, status, elapsedMs: elapsed() };
    }
    const loadMs = typeof data.load_duration === "number" ? data.load_duration / 1e6 : undefined;
    return { outcome: "suggestion" as const, kind, approvalSuggested: output.requires_approval, loadMs, elapsedMs: elapsed() };
  } catch {
    const outcome: "timeout" | "connection_error" | "invalid_response" = signal.aborted ? "timeout" : status === undefined ? "connection_error" : "invalid_response";
    return { outcome, status, elapsedMs: elapsed() };
  }
}
