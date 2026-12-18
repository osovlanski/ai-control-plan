// Persist only fixed categories and numeric delays. Error strings can contain
// project identifiers, credentials or prompt text.
export interface QuotaDiagnostic {
  limit: "requests_per_minute" | "tokens_per_minute" | "requests_per_day" | "unknown";
  retryAfterSeconds?: number;
  retryDelaySeconds?: number;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function limitOf(id: unknown): QuotaDiagnostic["limit"] {
  if (typeof id !== "string") return "unknown";
  if (/RequestsPerDay/i.test(id)) return "requests_per_day";
  if (/RequestsPerMinute/i.test(id)) return "requests_per_minute";
  if (/TokensPerMinute/i.test(id)) return "tokens_per_minute";
  return "unknown";
}

export async function quotaDiagnostic(response: Response): Promise<QuotaDiagnostic> {
  const result: QuotaDiagnostic = { limit: "unknown" };
  const header = response.headers.get("retry-after");
  if (header && /^\d{1,5}$/.test(header)) result.retryAfterSeconds = Number(header);
  const reader = response.body?.getReader();
  if (!reader) return result;
  try {
    const buffer = new Uint8Array(16 * 1024);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > buffer.length) return result;
      buffer.set(value, size);
      size += value.length;
    }
    const body: unknown = JSON.parse(new TextDecoder().decode(buffer.subarray(0, size)));
    if (!object(body) || !object(body.error) || !Array.isArray(body.error.details)) return result;
    const limits = new Set<QuotaDiagnostic["limit"]>();
    for (const detail of body.error.details) {
      if (!object(detail)) continue;
      if (detail["@type"] === "type.googleapis.com/google.rpc.QuotaFailure" && Array.isArray(detail.violations)) {
        for (const violation of detail.violations) limits.add(limitOf(object(violation) ? violation.quotaId : null));
      }
      if (detail["@type"] === "type.googleapis.com/google.rpc.RetryInfo"
        && typeof detail.retryDelay === "string" && /^\d{1,5}(\.\d{1,9})?s$/.test(detail.retryDelay)) {
        result.retryDelaySeconds = Number(detail.retryDelay.slice(0, -1));
      }
    }
    if (limits.size === 1) result.limit = [...limits][0]!;
  } catch {
    // Malformed or interrupted error bodies must still defer the batch.
  } finally {
    void reader.cancel().catch(() => {});
  }
  return result;
}
