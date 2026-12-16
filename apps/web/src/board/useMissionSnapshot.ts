import { useEffect, useState } from "react";
import { openTaskEventStream } from "../TaskDetail.js";
import { POLL_MS, startPolling } from "./poll.js";
import { onAuthExpired } from "../auth.js";
import {
  api,
  type Assistant,
  type TaskContext,
  type TaskDetail,
  type TaskEvent,
  type RoutingExplanation,
  type SessionSummary,
  type SchedulerStatus,
} from "../api.js";

export type Snapshot = {
  detail: TaskDetail;
  events: TaskEvent[];
  routing: Array<{
    chosen: string | null;
    at: string;
    explanation: RoutingExplanation;
  }>;
  assistants: Assistant[];
  sessions: SessionSummary[];
  scheduler: SchedulerStatus | null;
  context: TaskContext | null;
  unavailable: string[];
};


/** A settled mission changes rarely (a late verification, a restart): read it this often. */
const SETTLED_MS = 30_000;
/** With the event stream open the stream is the hint; durable reads reconcile this often. */
const STREAMED_MS = 12_000;
/** Routing, provider discovery and scheduler status change rarely: read at most this often. */
const SLOW_MS = 16_000;
/** Stream hints closer together than this collapse into one read. */
const HINT_MS = 1000;
/** A mission that is waiting (not started, waiting on input, a resource or a limit) is read this often. */
const WAITING_MS = 8000;
const SETTLED = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
/** States where the run itself moves: read at the board's cadence. */
const MOVING = new Set(["ROUTING", "RUNNING", "HANDING_OFF"]);

/*
 * The last snapshot of the few most recent missions, so a view that mounts on a mission another
 * view just read (Missions, Summary, Processes and the Map all show the current one) starts from
 * it instead of re-reading everything. What the plane said, nothing computed; dropped on expiry.
 */
const recent = new Map<string, { snapshot: Snapshot; at: number; slowAt: number }>();
const RECENT_MAX = 8;
function remember(snapshot: Snapshot, slowAt: number) {
  recent.delete(snapshot.detail.id);
  recent.set(snapshot.detail.id, { snapshot, at: Date.now(), slowAt });
  while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value!);
}
if (typeof window !== "undefined") onAuthExpired(() => recent.clear());

/**
 * One mission's durable snapshot. Reads the task, its events and sessions every 4 s while the run
 * moves, 8 s while it waits, 12 s with the event stream open and 30 s once settled; its context too
 * until it settles;
 * routing, providers and scheduler status at most every 16 s. The tab being hidden pauses it, a 429 delays
 * it, and a failed read keeps the last good snapshot.
 */
export function useMissionSnapshot(taskId: string | null, revision = 0, stream = false) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!taskId) { setSnapshot(null); setError(null); return; }
    let disposed = false;
    let streaming = false;
    const cached = recent.get(taskId);
    let last: Snapshot | null = cached?.snapshot ?? null;
    let slowAt = cached?.slowAt ?? 0;
    if (cached) setSnapshot(cached.snapshot);
    let streamTimer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (disposed) return;
      const prior = last?.detail.id === taskId ? last : null;
      const settled = prior ? SETTLED.has(prior.detail.state) : false;
      const slow = !prior || Date.now() - slowAt >= SLOW_MS;
      if (slow) slowAt = Date.now();
      const keep = <T,>(read: () => Promise<T>, value: T | undefined, fresh: boolean): Promise<T> =>
        fresh || value === undefined ? read() : Promise.resolve(value);
      try {
        const [detail, events, routing, assistants, sessions, scheduler, context] =
          await Promise.allSettled([
            api.task(taskId),
            api.events(taskId),
            keep(() => api.routing(taskId), prior?.routing, slow),
            keep(() => api.assistants(), prior?.assistants, slow),
            api.sessions(taskId),
            keep(() => api.schedulerStatus(), prior?.scheduler ?? undefined, slow),
            keep(() => api.taskContext(taskId), prior?.context ?? undefined, slow || !settled),
          ]);
        if (detail.status === "rejected") throw detail.reason;
        if (!disposed) {
          // A refused read keeps the last value it had rather than blanking the panel.
          const next: Snapshot = {
            detail: detail.value,
            events: events.status === "fulfilled" ? events.value : prior?.events ?? [],
            routing: routing.status === "fulfilled" ? routing.value : prior?.routing ?? [],
            assistants:
              assistants.status === "fulfilled" ? assistants.value : prior?.assistants ?? [],
            sessions: sessions.status === "fulfilled" ? sessions.value : prior?.sessions ?? [],
            scheduler:
              scheduler.status === "fulfilled" ? scheduler.value : prior?.scheduler ?? null,
            context: context.status === "fulfilled" ? context.value : prior?.context ?? null,
            unavailable: [
              events.status === "rejected" ? "Events" : "",
              routing.status === "rejected" ? "Routing" : "",
              assistants.status === "rejected" ? "Provider discovery" : "",
              sessions.status === "rejected" ? "Sessions" : "",
              scheduler.status === "rejected" ? "Scheduler status" : "",
              context.status === "rejected" ? "Context observation" : "",
            ].filter(Boolean),
          };
          last = next;
          remember(next, slowAt);
          setSnapshot(next);
          setError(null);
        }
      } catch (e) {
        if (!disposed) setError((e as Error).message);
      }
    };
    const every = () => {
      const state = last?.detail.id === taskId ? last.detail.state : undefined;
      if (state && SETTLED.has(state)) return SETTLED_MS;
      if (streaming) return STREAMED_MS;
      return state && !MOVING.has(state) ? WAITING_MS : POLL_MS;
    };
    // A snapshot another view read moments ago is shown as is; the first read here waits out its age.
    // A revision bump (a command) always reads at once.
    const age = cached ? Date.now() - cached.at : Infinity;
    const poller = startPolling(load, every, { firstIn: revision === 0 && age < every() ? every() - age : 0 });
    // The stream is only an invalidation hint. Always reconcile durable reads.
    const invalidate = () => {
      if (streamTimer === undefined) streamTimer = setTimeout(() => { streamTimer = undefined; poller.now(); }, HINT_MS);
    };
    const source = stream ? openTaskEventStream(taskId, invalidate, {
      onOpen: () => { streaming = true; invalidate(); },
      onError: () => { streaming = false; },
    }) : null;
    return () => {
      source?.close();
      clearTimeout(streamTimer);
      disposed = true;
      poller.stop();
    };
  }, [taskId, revision, stream]);
  return { snapshot: snapshot?.detail.id === taskId ? snapshot : null, error };
}
