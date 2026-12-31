import { useEffect, useState } from "react";
import { api, isRateLimited, type SchedulerStatus } from "../api.js";
import { startPolling } from "../board/poll.js";
import { useBoard } from "../board/useBoard.js";
import { overviewGroup, type Mission } from "../board/execution.js";
import { usePlaced } from "./missionPlaces.js";
import { syncAttentionBadge, watchTitleCount } from "../pwa/badge.js";

export interface NeedsYouCounts {
  needsYou: Mission[];
  running: Mission[];
}

/**
 * Sorts missions by the plane's own task stage (task-stage v1): `needs-you` is a decision or block
 * waiting on you, `working` and `verifying` are work in flight. A finished mission whose pull request waits for you needs you too (API 2.86). Nothing is derived here; only a plane
 * older than 2.9, which publishes no stage, falls back to the Overview grouping of the same read. A mission that was put
 * off until later is not counted as needing you: that is what putting it off means.
 */
export function needsYouCounts(tasks: readonly Mission[]): NeedsYouCounts {
  const needsYou: Mission[] = [];
  const running: Mission[] = [];
  for (const task of tasks) {
    const group = task.follow ? "needs-you" : task.stage
      ? task.stage.value === "needs-you" ? "needs-you" : task.stage.value === "working" || task.stage.value === "verifying" ? "running" : "other"
      : overviewGroup(task);
    if (group === "needs-you") { if (!task.place?.laterUntil) needsYou.push(task); }
    else if (group === "running") running.push(task);
  }
  return { needsYou, running };
}

const missionHref = (id: string) => `#/shell/${encodeURIComponent(id)}`;

/** Where one click goes: the one mission that needs you (or the one running), otherwise the grouped Overview. */
export function badgeTarget({ needsYou, running }: NeedsYouCounts): { href: string; label: string } {
  if (needsYou.length === 1) return { href: missionHref(needsYou[0]!.id), label: `Open the mission that needs you: ${needsYou[0]!.goal}` };
  if (needsYou.length > 1) return { href: "#/overview", label: `${needsYou.length} missions need you. Open Overview` };
  if (running.length === 1) return { href: missionHref(running[0]!.id), label: `Open the running mission: ${running[0]!.goal}` };
  return { href: "#/overview", label: running.length ? `${running.length} missions running. Open Overview` : "Nothing needs you. Open Overview" };
}

/** Scheduler state, read and never inferred. It moved out of the badge text into its tooltip. */
export function schedulerSummary(status: SchedulerStatus | null | "unavailable"): string {
  if (status === null) return "Reading scheduler";
  if (status === "unavailable") return "Scheduler status unavailable";
  const state = status.armed ? "Scheduler armed" : status.enabled ? "Scheduler idle" : "Scheduler disabled";
  return `${state} · ${status.dueConditions} due · ${status.openDispatches} open`;
}

function useSchedulerStatus() {
  const [status, setStatus] = useState<SchedulerStatus | null | "unavailable">(null);
  useEffect(() => {
    let disposed = false;
    // A refused read (429) keeps the last status; only a real failure says "unavailable".
    const load = () => api.schedulerStatus().then(s => { if (!disposed) setStatus(s); })
      .catch((e: unknown) => { if (!disposed) setStatus(prev => (isRateLimited(e) && prev !== null ? prev : "unavailable")); });
    const poller = startPolling(load, 10_000);
    return () => { disposed = true; poller.stop(); };
  }, []);
  return status;
}

/**
 * The top bar's one status: what needs you and what is running, read through `useBoard()`. A click
 * opens that mission. The scheduler's own state sits in the tooltip, and stays visible only as a
 * warning: when it cannot be read or is disabled.
 */
export function NeedsYouBadge() {
  const { tasks, error, loading } = useBoard(0, true);
  const scheduler = useSchedulerStatus();
  const counts = needsYouCounts(usePlaced(tasks));
  const target = badgeTarget(counts);
  const schedulerWarning = scheduler === "unavailable" || (scheduler !== null && !scheduler.enabled);
  const unread = loading || (!!error && !tasks.length);
  // The same count the badge shows. While the list is unread nothing is claimed: no icon badge, no title count.
  const attention = unread ? 0 : counts.needsYou.length;
  useEffect(() => { syncAttentionBadge(attention); }, [attention]);
  useEffect(() => watchTitleCount(attention), [attention]);
  const tone = unread ? (error ? "limit" : "neutral") : counts.needsYou.length ? "human" : counts.running.length ? "active" : "neutral";
  return <div className={`os-health tone-${tone}`} role="status" title={schedulerSummary(scheduler)}>
    <i />
    {loading ? <span>Reading missions</span>
      : unread ? <span>Mission status unavailable</span>
      : <a className="os-health-link" href={target.href} title={`${target.label}\n${schedulerSummary(scheduler)}`}>
        <b>{counts.needsYou.length} {counts.needsYou.length === 1 ? "needs" : "need"} you</b><span className="os-health-sep"> · </span><span>{counts.running.length} running</span>
      </a>}
    {schedulerWarning && <span className="os-health-warning">{schedulerSummary(scheduler).split(" · ")[0]}</span>}
  </div>;
}
