import { useEffect, useState } from "react";
import { api, type SessionResult, type TaskEvent } from "./api.js";

/** Why a run failed: one plain line, and what the plane recorded word for word when the line says it in other words. */
export interface FailureWhy { short: string; detail: string | null }

const SERVER_STATE: Record<string, string> = { failed: "did not start", "needs-auth": "needs a sign-in", disabled: "is turned off" };

/** "installed_career_server" is the Career app; another server keeps its own name. */
function serverOwner(server: string, apps: readonly string[]): string {
  const id = /^installed_([a-z0-9_-]+)_server$/.exec(server)?.[1];
  if (!id) return `The tool server ${server}`;
  const name = apps.find(a => a.toLowerCase() === id.toLowerCase()) ?? id[0]!.toUpperCase() + id.slice(1);
  return `${name}'s tool server`;
}

const sentence = (text: string) => { const t = text.trim(); return `${t[0]!.toUpperCase()}${t.slice(1)}${/[.!?…]$/.test(t) ? "" : "."}`; };

function plain(message: string, apps: readonly string[]): string {
  const down = /servers not serving: ([^;)]+\([a-z-]+\)(?:, [^;)]+\([a-z-]+\))*)/.exec(message)?.[1];
  if (down) return down.split(", ").map(entry => {
    const [, server, state] = /^(.+) \(([a-z-]+)\)$/.exec(entry) ?? [];
    return server ? `${serverOwner(server, apps)} ${SERVER_STATE[state!] ?? "is not running"}.` : sentence(entry);
  }).join(" ");
  if (message.startsWith("the provider's startup inventory does not match")) return "The agent started with other tools or skills than planned, so it was stopped.";
  if (message.startsWith("the provider reported no startup inventory")) return "The agent did not confirm its tools and skills when it started, so it was stopped.";
  return sentence(message);
}

/** `result` is the session's own record; undefined while it is read, null when there is none. */
export function failureWhy(result: SessionResult | null | undefined, events: readonly TaskEvent[], runId: string | undefined, apps: readonly string[] = []): FailureWhy | null {
  if (result === undefined) return null;
  const message = result?.failure?.message?.trim()
    || (result?.verification?.passed === false ? "the required checks did not pass" : "")
    || events.filter(e => e.type === "error" && e.run_id === runId).at(-1)?.summary.trim();
  if (!message) return { short: "It failed, and no reason was recorded.", detail: null };
  const why = plain(message, apps);
  return { short: `It failed. ${why}`, detail: why === sentence(message) ? null : message };
}

/** Reads a failed run's result once. A session that cannot be read (an older run, a missing grant) has none. */
export function useRunResult(runId: string | undefined, failed: boolean): SessionResult | null | undefined {
  const [read, setRead] = useState<{ runId: string; result: SessionResult | null } | null>(null);
  useEffect(() => {
    if (!failed || !runId) return;
    let disposed = false;
    void api.session(runId).then(s => s.result, () => null).then(result => { if (!disposed) setRead({ runId, result }); });
    return () => { disposed = true; };
  }, [runId, failed]);
  if (!runId) return null;
  return read?.runId === runId ? read.result : undefined;
}
