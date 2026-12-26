import { useEffect, useRef, useState } from "react";
import { ApiError, api, isRateLimited, type SessionDetail, type SessionVerification, type TaskDetail } from "../api.js";
import type { Mission } from "../board/execution.js";
import { POLL_MS, startPolling } from "../board/poll.js";
import { readGateRemaining } from "../read-budget.js";
import { approvalTools, processState, restartOfferedIn, type Attention, type ProcessDetail } from "./model.js";

const BATCH = 6;
const MAX_ROWS = 60;

/** Settles a read into its value or `"unavailable"`; `undefined` means the row did not need it. */
const settle = async <T,>(want: boolean, read: () => Promise<T>): Promise<T | "unavailable" | undefined> =>
  want ? read().catch(() => "unavailable" as const) : undefined;

/** Settled rows read per board cycle while the list catches up. Live rows are read every cycle. */
const SETTLED_ROWS_PER_PASS = 1;
/** Live (RUNNING / NEEDS-YOU) rows read per board cycle. */
const LIVE_ROWS_PER_PASS = 3;

/*
 * The plane's answers per row, kept across visits to Processes so that opening it again does not
 * re-read every row: an entry is reused while the plane reports the same `updatedAt`. Like the
 * board, this holds what the plane said and computes nothing.
 */
const rowCache = new Map<string, { updatedAt: string; detail: ProcessDetail }>();
type Asked = Map<string, { tool: string | null; at: string | null }>;
// An ended run's settled session and an approval's tool and time never change, so each is read once.
const settledSessions: Record<string, SessionDetail> = {};
const approvalToolNames: Asked = new Map();
let composerOn: boolean | null = null;

const cachedDetails = (): Record<string, ProcessDetail> =>
  Object.fromEntries([...rowCache].map(([id, e]) => [id, e.detail]));

/**
 * Per-row reads for the process list: the task detail (runs, resolved model), the composer's
 * budget read (tokens, cost), the K9 context read for RUNNING rows, the last ended run's session
 * (verification checks) and, for NEEDS-YOU rows, the live sessions (pending approvals, recovery
 * offer). Live rows are re-read every board cycle; a settled row is read once per `updatedAt`, one
 * row per cycle, so opening a long list never spends the plane's read budget in one burst. Nothing
 * is read while a 429 is being waited out.
 */
export function useProcessDetails(tasks: Mission[], active: boolean) {
  const [details, setDetails] = useState<Record<string, ProcessDetail>>(cachedDetails);
  const busy = useRef(false);
  // An in-flight batch outlives a newer task list (it re-reads on the next poll); only unmount discards it.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!active || busy.current || readGateRemaining() > 0) return;
    const disposed = () => !mounted.current;
    const rows = tasks.slice(0, MAX_ROWS);
    const live = rows.filter(t => t.state === "RUNNING" || processState(t) === "NEEDS-YOU").slice(0, LIVE_ROWS_PER_PASS);
    const settled = rows.filter(t => !live.includes(t) && t.state !== "RUNNING" && rowCache.get(t.id)?.updatedAt !== t.updatedAt)
      .slice(0, SETTLED_ROWS_PER_PASS);
    const stale = [...live.filter(t => t.state === "RUNNING" || rowCache.get(t.id)?.updatedAt !== t.updatedAt), ...settled];
    if (!stale.length) return;
    busy.current = true;
    void (async () => {
      try {
        if (composerOn === null) {
          const w = await api.workspace().catch(() => undefined);
          if (w) composerOn = w.composer?.enabled !== false;
        }
        const composer = composerOn !== false;
        for (let i = 0; i < stale.length && !disposed() && readGateRemaining() === 0; i += BATCH) {
          const batch = stale.slice(i, i + BATCH);
          const read = await Promise.allSettled(batch.map(async t => {
            const state = processState(t);
            const [detail, budget, context, attention] = await Promise.allSettled([
              api.task(t.id),
              composer ? api.compositionBudget(t.id) : Promise.reject(new Error("off")),
              settle(state === "RUNNING", () => api.taskContext(t.id)),
              settle(state === "NEEDS-YOU" && t.state !== "LIMIT_PAUSED", () => readAttention(t, approvalToolNames)),
            ]);
            if (detail.status === "rejected") throw detail.reason;
            const p: ProcessDetail = {
              detail: detail.value,
              budget: budget.status === "fulfilled" ? budget.value : composer ? "unavailable" : "off",
              context: context.status === "fulfilled" ? context.value : "unavailable",
              session: await lastSession(detail.value, settledSessions),
              attention: attention.status === "fulfilled" ? attention.value : "unavailable",
            };
            // A row whose budget or context read was refused (429) is read again on a later cycle.
            const refused = [budget, context, attention].some(r => r.status === "rejected" && isRateLimited(r.reason));
            return [t, p, refused] as const;
          }));
          if (disposed()) return;
          const next: Record<string, ProcessDetail> = {};
          for (const r of read) if (r.status === "fulfilled") {
            const [t, p, refused] = r.value;
            next[t.id] = p;
            rowCache.set(t.id, { updatedAt: refused ? "" : t.updatedAt, detail: p });
          }
          setDetails(d => ({ ...d, ...next }));
        }
      } finally {
        busy.current = false;
      }
    })();
  }, [tasks, active]);
  return details;
}

/** The last run's session once it has ended, for CHECKS. A settled result is cached by session id. */
async function lastSession(detail: TaskDetail, cache: Record<string, SessionDetail>): Promise<SessionDetail | "unavailable" | undefined> {
  const last = detail.runs.at(-1);
  if (!last?.ended_at) return undefined;
  const cached = cache[last.id];
  if (cached) return cached;
  try {
    const s = await api.session(last.id);
    if (s.result) cache[last.id] = s;
    return s;
  } catch {
    return "unavailable";
  }
}

/** A NEEDS-YOU row's live sessions: pending approvals with their tool, and the recovery offer. */
async function readAttention(task: Mission, tools: Asked): Promise<Attention> {
  const live = (await api.sessions(task.id)).filter(s => !s.endedAt);
  const sessions = await Promise.all(live.slice(0, BATCH).map(s => api.session(s.sessionId)));
  const pending = sessions.flatMap(s => s.approvals.filter(a => a.state === "pending").map(a => a.providerRequestId));
  if (pending.some(id => !tools.has(id))) {
    // The tool is named on the `approval.requested` event only; read the events once per new request.
    const named = approvalTools(await api.events(task.id).catch(() => []));
    for (const id of pending) { const asked = named.get(id); if (asked) tools.set(id, asked); }
  }
  return {
    approvals: pending.map(requestId => ({ requestId, tool: null, at: null, ...tools.get(requestId) })),
    restartOffered: restartOfferedIn(task.id, task.state, sessions),
  };
}

export interface PendingApproval { sessionId: string; requestId: string }

/** The selected task's pending approvals, from its live sessions. Never an arbitrary owner: all are listed. */
export function usePendingApprovals(taskId: string | null, wanted: boolean, revision: number) {
  const [pending, setPending] = useState<PendingApproval[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    setPending([]);
    setError(null);
    setLoading(!!taskId && wanted);
    if (!taskId || !wanted) return;
    let disposed = false;
    const load = async () => {
      try {
        const live = (await api.sessions(taskId)).filter(s => !s.endedAt);
        const details = await Promise.all(live.slice(0, BATCH).map(s => api.session(s.sessionId)));
        if (disposed) return;
        setPending(details.flatMap(s => s.approvals.filter(a => a.state === "pending")
          .map(a => ({ sessionId: s.sessionId, requestId: a.providerRequestId }))));
        setError(null);
      } catch (e) {
        if (!disposed) setError((e as Error).message);
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    const poller = startPolling(load, POLL_MS);
    return () => { disposed = true; poller.stop(); };
  }, [taskId, wanted, revision]);
  return { pending, error, loading };
}

export type TabRead<T> = { status: "idle" } | { status: "loading" } | { status: "ok"; value: T } | { status: "error"; message: string };

/**
 * One detail tab's own read. It runs only while `key` is set (the tab is visible and has something to
 * read), again every 4 s while the task is live, and once more when the task stops being live or an
 * action bumps `revision`. A different key starts from `loading`, never the previous task's value.
 */
export function useTabRead<T>(key: string | null, read: () => Promise<T>, live: boolean, revision: number): TabRead<T> {
  const [state, setState] = useState<{ key: string | null; read: TabRead<T> }>({ key: null, read: { status: "idle" } });
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (key === null) return;
    let disposed = false;
    setState(s => (s.key === key ? s : { key, read: { status: "loading" } }));
    const load = async () => {
      try {
        const value = await latest.current();
        if (!disposed) setState({ key, read: { status: "ok", value } });
      } catch (e) {
        // A refused read (429) keeps the tab's last value; the next poll retries.
        if (!disposed) setState(s => (isRateLimited(e) && s.key === key && s.read.status === "ok" ? s
          : { key, read: { status: "error", message: (e as Error).message } }));
      }
    };
    if (!live) { void load(); return () => { disposed = true; }; }
    const poller = startPolling(load, POLL_MS);
    return () => { disposed = true; poller.stop(); };
  }, [key, live, revision]);
  if (key === null) return { status: "idle" };
  return state.key === key ? state.read : { status: "loading" };
}

/** A run's session, or `undefined` for a run with no Harness session (the legacy path answers 404). */
export const readSession = (runId: string): Promise<SessionDetail | undefined> =>
  api.session(runId).catch(e => { if (e instanceof ApiError && e.status === 404) return undefined; throw e; });

/** A run's verification plan and runs, or `null` where the route has none (404). */
export const readVerification = (runId: string): Promise<SessionVerification | null> =>
  api.verification(runId).catch(e => { if (e instanceof ApiError && e.status === 404) return null; throw e; });
