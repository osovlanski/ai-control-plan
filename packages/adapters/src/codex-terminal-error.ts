import type { NormalizedEvent } from "@agent-plane/core";

export function codexTerminalError(message: string, raw?: unknown): Omit<NormalizedEvent, "runId" | "ts"> {
  // A generic model_not_found or transient RPC warning is insufficient.
  const code = "model_not_in_accessible_catalog";
  const summary = message.replace(/\s+/g, " ").trim();
  return {
    type: "error",
    summary: summary.length > 200 ? `${summary.slice(0, 199)}…` : summary,
    ...(/\bmodel_not_in_accessible_catalog\b/.test(message) ? { payload: { kind: "model_unsuitable", code } } : {}),
    ...(raw !== undefined ? { raw } : {}),
  };
}
