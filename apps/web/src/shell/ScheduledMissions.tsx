import { useEffect, useRef, useState } from "react";
import type { AutopilotStateV1, Schedule, ScheduleOccurrence } from "@agent-plane/core";
import { api, isRateLimited, type SchedulerStatus } from "../api.js";
import { missionState, type Mission } from "../board/execution.js";
import { startPolling, type Poller } from "../board/poll.js";
import { useBoard } from "../board/useBoard.js";
import { MissionStatus } from "../ui.js";
import {
  describeCron, localTime, occurrenceText, partitionSchedules, recentRuns, relativeTime, type ScheduleGroup,
} from "./schedule-view.js";
import "../styles/scheduled-missions.css";

/**
 * Schedules change rarely and fire on the plane's clock, so this page reads the list and the
 * Autopilot state once a minute: two reads a minute, against the plane's 120. Mission states come
 * from the shared board read (no extra reads); a schedule's history is read only when opened.
 */
const SCHEDULES_POLL_MS = 60_000;
const missionHref = (id: string) => `#/shell/${encodeURIComponent(id)}`;
const viewerZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; }
};

function MissionLink({ taskId, tasks }: { taskId: string; tasks: Mission[] }) {
  const task = tasks.find(t => t.id === taskId);
  return <a className="schedule-mission" href={missionHref(taskId)}>
    {task ? <MissionStatus state={missionState(task)} /> : <span className="schedule-mission-id">{taskId}</span>}
    <span>Open mission</span>
  </a>;
}

function Cadence({ cron, timezone }: { cron: string; timezone: string }) {
  const sentence = describeCron(cron);
  return <p className="schedule-cadence">
    <span>{sentence ?? "Custom schedule"}</span>
    <span className="schedule-zone">{timezone}</span>
    <code title="Cron expression, in the schedule's time zone">{cron}</code>
  </p>;
}

/** Recorded occurrences, read when the row is opened and not polled. */
function History({ group, tasks }: { group: ScheduleGroup; tasks: Mission[] }) {
  const [rows, setRows] = useState<ScheduleOccurrence[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  // The list is re-read every minute; key the history on the schedule IDs, not the array.
  const ids = group.members.map(m => m.scheduleId).join(",");
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    setRows(null);
    setError(null);
    Promise.all(ids.split(",").map(id => api.schedule(id))).then(details => {
      if (disposed) return;
      const all = details.flatMap(d => [...d.queuedOccurrences, ...d.occurrences.filter(o => o.outcome !== "queued")]);
      setRows(all.sort((a, b) => b.occurrenceAt.localeCompare(a.occurrenceAt)).slice(0, 8));
    }).catch((e: unknown) => { if (!disposed) setError(e instanceof Error ? e.message : String(e)); });
    return () => { disposed = true; };
  }, [open, ids]);
  return <details className="schedule-history" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>History</summary>
    {error ? <p role="alert">History unavailable: {error}</p>
      : !rows ? <p role="status">Reading history…</p>
      : !rows.length ? <p>Nothing has fired yet.</p>
      : <ol>{rows.map(o => <li key={`${o.scheduleId}:${o.occurrenceAt}`}>
        <time dateTime={o.occurrenceAt}>{localTime(o.occurrenceAt)}</time>
        <span>{occurrenceText(o)}</span>
        {o.taskId && <MissionLink taskId={o.taskId} tasks={tasks} />}
      </li>)}</ol>}
    <p className="schedule-fine">
      If a run is still going when the next one is due, this schedule {group.members[0]!.overlap === "queue" ? "queues the new run" : "skips the new run"}.
    </p>
  </details>;
}

function ScheduleCard({ group, tasks, now, linked }: { group: ScheduleGroup; tasks: Mission[]; now: number; linked: boolean }) {
  const copies = group.members.length;
  const card = useRef<HTMLLIElement>(null);
  useEffect(() => { if (linked) card.current?.scrollIntoView({ block: "nearest" }); }, [linked]);
  return <li ref={card} className={linked ? "schedule-card is-linked" : "schedule-card"}>
    <div className="schedule-main">
      <h3 dir="auto" title={group.goal}>{group.goal}</h3>
      <Cadence cron={group.cron} timezone={group.timezone} />
      <div className="schedule-chips">
        {group.activeTaskIds.length > 0 && <span className="schedule-chip chip-running">Running now</span>}
        {group.queued > 0 && <span className="schedule-chip chip-queued">{group.queued} queued</span>}
        {copies > 1 && <span className="schedule-chip chip-warn" title="Identical schedules: each copy starts its own mission">{copies} active copies: runs {copies} times</span>}
        {group.system && <span className="schedule-chip">System</span>}
      </div>
      <p className="schedule-last">
        <span className="schedule-label">Last run</span>
        {group.last?.lastFiredAt ? <>
          <time dateTime={group.last.lastFiredAt}>{localTime(group.last.lastFiredAt)}</time>
          {group.last.lastTaskId && <MissionLink taskId={group.last.lastTaskId} tasks={tasks} />}
        </> : <span>Not run yet</span>}
      </p>
      {group.activeTaskIds.length > 0 && <p className="schedule-last">
        <span className="schedule-label">Running</span>
        {group.activeTaskIds.map(id => <MissionLink key={id} taskId={id} tasks={tasks} />)}
      </p>}
      <History group={group} tasks={tasks} />
    </div>
    <div className="schedule-next">
      <span className="schedule-label">Next run</span>
      {group.nextFireAt ? <>
        <time dateTime={group.nextFireAt}>{localTime(group.nextFireAt)}</time>
        <span className="schedule-relative">{relativeTime(group.nextFireAt, now)}</span>
      </> : <span>Not planned</span>}
    </div>
  </li>;
}

function AutopilotWindows({ state, error }: { state: AutopilotStateV1 | null; error: string | null }) {
  if (error) return <p className="schedule-fine">Autopilot windows unavailable: {error}</p>;
  if (!state) return <p role="status" className="schedule-fine">Reading Autopilot windows…</p>;
  const windows = state.windows;
  return <>
    <p className="schedule-fine">
      Autopilot is <strong>{state.status}</strong>. During a booked window it works through the backlog, one item at a time; these are not recurring schedules.
    </p>
    {!windows.length ? <p>No windows booked.</p>
      : <ul className="autopilot-windows">{windows.map(w => <li key={w.id}>
        <time dateTime={w.opensAt}>{localTime(w.opensAt)}</time>
        <span>until {new Date(w.closesAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
        <span>{w.charged} of {w.maxItems} {w.maxItems === 1 ? "item" : "items"} used</span>
        {state.window?.id === w.id && <span className="schedule-chip chip-running">Open now</span>}
        {w.exhaustedByRestore && <span className="schedule-chip chip-warn">Closed by a restore</span>}
      </li>)}</ul>}
  </>;
}

export function ScheduledMissions({ active, scheduleId }: { active: boolean; /** The schedule picked in the list beside the page. */ scheduleId?: string }) {
  const [schedules, setSchedules] = useState<Schedule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autopilot, setAutopilot] = useState<AutopilotStateV1 | null>(null);
  const [autopilotError, setAutopilotError] = useState<string | null>(null);
  const [scheduler, setScheduler] = useState<SchedulerStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const poller = useRef<Poller | null>(null);
  const { tasks } = useBoard(0, active);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    const load = async () => {
      const [s, a] = await Promise.allSettled([api.schedules(), api.autopilotState()]);
      if (disposed) return;
      setNow(Date.now());
      // A refused read (429) keeps the last good list; any other failure says so.
      if (s.status === "fulfilled") { setSchedules(s.value); setError(null); }
      else if (!isRateLimited(s.reason)) setError(s.reason instanceof Error ? s.reason.message : String(s.reason));
      if (a.status === "fulfilled") { setAutopilot(a.value); setAutopilotError(null); }
      else if (!isRateLimited(a.reason)) setAutopilotError(a.reason instanceof Error ? a.reason.message : String(a.reason));
    };
    poller.current = startPolling(load, SCHEDULES_POLL_MS);
    // One read: the top-bar badge already polls the scheduler; this only needs its on/off switch.
    api.schedulerStatus().then(s => { if (!disposed) setScheduler(s); }).catch(() => undefined);
    return () => { disposed = true; poller.current?.stop(); poller.current = null; };
  }, [active]);

  const { active: upcoming, paused } = partitionSchedules(schedules ?? []);
  const runs = recentRuns(schedules ?? []);
  const pausedCount = paused.reduce((n, g) => n + g.members.length, 0);
  const zone = viewerZone();

  return <div className="scheduled-missions">
    <header className="application-heading scheduled-heading">
      <div>
        <h1>Scheduled missions</h1>
        <p>Missions the Control Plane starts on its own, on a repeating schedule. Times are in your time zone{zone ? ` (${zone})` : ""}.</p>
      </div>
      <button type="button" className="btn" onClick={() => poller.current?.now()}>Refresh</button>
    </header>
    {scheduler && !scheduler.enabled && <p className="schedule-banner" role="status">
      The scheduler is off, so none of these will start until it is turned on in the plane's config.
    </p>}
    {error ? <p role="alert">Schedules unavailable: {error}</p>
      : !schedules ? <p role="status">Reading schedules…</p>
      : <>
        <section className="schedule-section" aria-labelledby="schedules-upcoming">
          <h2 id="schedules-upcoming">Coming up <span className="schedule-count">{upcoming.length}</span></h2>
          {!upcoming.length ? <p className="schedule-empty">
            {schedules.length ? "Every schedule is paused." : "No scheduled missions yet. Create one from Cockpit's Schedule tab."}
          </p> : <ul className="schedule-list">{upcoming.map(g => <ScheduleCard key={g.key} group={g} tasks={tasks} now={now} linked={g.members.some(m => m.scheduleId === scheduleId)} />)}</ul>}
        </section>
        <section className="schedule-section" aria-labelledby="schedules-recent">
          <h2 id="schedules-recent">Recent runs</h2>
          {!runs.length ? <p className="schedule-empty">No schedule has run yet.</p>
            : <ol className="schedule-runs">{runs.map(r => <li key={r.schedule.scheduleId}>
              <time dateTime={r.at}>{localTime(r.at)}</time>
              <span className="schedule-run-goal" dir="auto" title={r.schedule.intent.goal}>{r.schedule.intent.goal}</span>
              {r.taskId ? <MissionLink taskId={r.taskId} tasks={tasks} /> : <span className="schedule-fine">No mission started</span>}
            </li>)}</ol>}
        </section>
        {paused.length > 0 && <details className="schedule-section schedule-paused">
          <summary><h2>Paused <span className="schedule-count">{pausedCount}</span></h2></summary>
          <p className="schedule-fine">Paused schedules start nothing. Identical copies are shown as one row.</p>
          <ul className="schedule-paused-list">{paused.map(g => <li key={g.key}>
            <strong dir="auto" title={g.goal}>{g.goal}</strong>
            {g.members.length > 1 && <span className="schedule-chip">{g.members.length} copies</span>}
            <Cadence cron={g.cron} timezone={g.timezone} />
            {g.last?.lastFiredAt && <span className="schedule-fine">Last ran {localTime(g.last.lastFiredAt)}</span>}
          </li>)}</ul>
        </details>}
      </>}
    <section className="schedule-section" aria-labelledby="schedules-autopilot">
      <h2 id="schedules-autopilot">Autopilot windows</h2>
      <AutopilotWindows state={autopilot} error={autopilotError} />
    </section>
    <p className="schedule-fine schedule-source">
      Stored by the Control Plane: recurring schedules and their runs in its database, Autopilot windows alongside. This page is read-only.
    </p>
  </div>;
}
