import { goalTitle } from "../goal-title.js";
import { useEffect, useRef, useState } from "react";
import type { AutopilotStateV1, Schedule, ScheduleOccurrence } from "@agent-plane/core";
import { api } from "../api.js";
import { Bead } from "../board/Bead.js";
import { missionState, type Mission } from "../board/execution.js";
import { MissionStatus } from "../ui.js";
import { pastText, recordedRun, timeText, whenWords } from "./day-clock.js";
import { describeCron, localTime, occurrenceText, recentRuns, type ScheduleGroup } from "./schedule-view.js";

const missionHref = (id: string) => `#/shell/${encodeURIComponent(id)}`;
/** The browser may not know its zone. The times are then only its own. */
export const viewerZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } };

function MissionLink({ taskId, tasks }: { taskId: string; tasks: Mission[] }) {
  const task = tasks.find(t => t.id === taskId);
  return <a className="schedule-mission" href={missionHref(taskId)}>
    {task ? <MissionStatus state={missionState(task)} /> : <span className="schedule-mission-id">{taskId}</span>}
    <span>Open mission</span>
  </a>;
}

/** "Every day at 02:00", and the zone it is meant in when that is not the reader's own. */
function Cadence({ group }: { group: ScheduleGroup }) {
  return <p className="schedule-cadence">{describeCron(group.cron) ?? <>Custom schedule <code>{group.cron}</code></>}
    {group.timezone !== viewerZone() && <span className="schedule-zone"> {group.timezone} time</span>}</p>;
}

/** Recorded occurrences, read when it is opened and not polled. */
function History({ group, tasks }: { group: ScheduleGroup; tasks: Mission[] }) {
  const [rows, setRows] = useState<ScheduleOccurrence[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The list is re-read every minute; key the history on the schedule IDs, not the array.
  const ids = group.members.map(m => m.scheduleId).join(",");
  useEffect(() => {
    let disposed = false;
    setRows(null);
    setError(null);
    Promise.all(ids.split(",").map(id => api.schedule(id))).then(details => {
      if (disposed) return;
      const all = details.flatMap(d => [...d.queuedOccurrences, ...d.occurrences.filter(o => o.outcome !== "queued")]);
      setRows(all.sort((a, b) => b.occurrenceAt.localeCompare(a.occurrenceAt)).slice(0, 8));
    }).catch((e: unknown) => { if (!disposed) setError(e instanceof Error ? e.message : String(e)); });
    return () => { disposed = true; };
  }, [ids]);
  return <div id="schedule-history" className="schedule-history">
    {error ? <p role="alert">History unavailable: {error}</p>
      : !rows ? <p role="status">Reading history…</p>
      : !rows.length ? <p>Nothing has fired yet.</p>
      : <ol>{rows.map(o => <li key={`${o.scheduleId}:${o.occurrenceAt}`}>
        <time dateTime={o.occurrenceAt}>{localTime(o.occurrenceAt)}</time>
        <span className={o.taskId && !o.queuedAt ? "sr-only" : undefined}>{occurrenceText(o)}</span>
        {o.taskId && <MissionLink taskId={o.taskId} tasks={tasks} />}
      </li>)}</ol>}
    <p className="schedule-fine">If a run is still going when the next one is due, this schedule {group.members[0]!.overlap === "queue" ? "queues the new run" : "skips the new run"}.</p>
    <p className="schedule-fine">Cron <code>{group.cron}</code> in {group.timezone}</p>
  </div>;
}

/** The schedule the page is on: when it runs, how its last runs went, and the way into each of them. */
export function SchedulePanel({ group, recent, tasks, now, linked, history, onHistory }: {
  group: ScheduleGroup; recent: ScheduleOccurrence[]; tasks: Mission[]; now: number;
  /** Picked in the list beside the page. */
  linked: boolean;
  history: boolean; onHistory: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { if (linked) panel.current?.scrollIntoView({ block: "nearest" }); }, [linked, group.key]);
  const ids = new Set(group.members.map(m => m.scheduleId));
  const past = recent.filter(o => ids.has(o.scheduleId)).sort((a, b) => a.occurrenceAt.localeCompare(b.occurrenceAt)).slice(-7).map(o => ({ o, ...recordedRun(o, tasks) }));
  const copies = group.members.length, enabled = group.members[0]!.enabled;
  return <section ref={panel} className="schedule-panel" aria-labelledby="schedule-goal">
    <p className="schedule-kind">{group.system ? "System schedule" : "Schedule"}{!enabled && ", paused"}</p>
    <h2 id="schedule-goal" dir="auto" title={group.goal}>{goalTitle(group.goal)}</h2>
    <Cadence group={group} />
    <div className="schedule-chips">
      {group.activeTaskIds.length > 0 && <span className="schedule-chip chip-running">Running now</span>}
      {group.queued > 0 && <span className="schedule-chip chip-queued">{group.queued} queued</span>}
      {copies > 1 && enabled && <span className="schedule-chip chip-warn" title="Identical schedules: each copy starts its own mission">{copies} active copies: runs {copies} times</span>}
    </div>
    {past.length > 0 && <p className="schedule-past" role="img" aria-label={`Last runs, oldest first: ${past.map(p => p.words).join(", ")}`}>
      {past.map(p => <span key={`${p.o.scheduleId}:${p.o.occurrenceAt}`} title={`${localTime(p.o.occurrenceAt)} ${p.words}`}><Bead group={p.bead} /></span>)}
    </p>}
    <p className="schedule-last">{!group.last?.lastFiredAt ? "Not run yet." : <>
      {past.length > 0 && `${pastText(past.map(p => p.bead))}. `}Last ran <time dateTime={group.last.lastFiredAt}>{whenWords(group.last.lastFiredAt, now)}</time>.</>}</p>
    <div className="schedule-buttons">
      {group.last?.lastTaskId && <a className="btn btn-primary" href={missionHref(group.last.lastTaskId)}>Open last run</a>}
      {group.activeTaskIds.filter(id => id !== group.last?.lastTaskId).map(id => <a key={id} className="btn" href={missionHref(id)}>Open running mission</a>)}
      <button type="button" className="btn" aria-expanded={history} aria-controls="schedule-history" onClick={onHistory}>{history ? "Hide history" : "History"}</button>
    </div>
    {history && <History group={group} tasks={tasks} />}
  </section>;
}

export function RecentRuns({ schedules, tasks }: { schedules: Schedule[]; tasks: Mission[] }) {
  const runs = recentRuns(schedules);
  return <section className="schedule-panel" aria-labelledby="schedules-recent">
    <h2 id="schedules-recent">Recent runs</h2>
    {!runs.length ? <p className="schedule-fine">No schedule has run yet.</p>
      : <ol className="schedule-rows">{runs.map(r => <li key={r.schedule.scheduleId}>
        <strong dir="auto" title={r.schedule.intent.goal}>{goalTitle(r.schedule.intent.goal)}</strong>
        <time dateTime={r.at}>{localTime(r.at)}</time>
        {r.taskId ? <MissionLink taskId={r.taskId} tasks={tasks} /> : <span className="schedule-fine">No mission started</span>}
      </li>)}</ol>}
  </section>;
}

export function PausedSchedules({ paused, onPick }: { paused: ScheduleGroup[]; onPick: (key: string) => void }) {
  return <section className="schedule-panel" aria-labelledby="schedules-paused">
    <h2 id="schedules-paused">Paused</h2>
    <p className="schedule-fine">Paused schedules start nothing. Identical copies are shown as one row.</p>
    <ul className="schedule-rows">{paused.map(g => <li key={g.key}>
      <button type="button" className="schedule-name" dir="auto" title={g.goal} onClick={() => onPick(g.key)}>{goalTitle(g.goal)}</button>
      {g.members.length > 1 && <span className="schedule-chip">{g.members.length} copies</span>}
      <Cadence group={g} />
      {g.last?.lastFiredAt && <span className="schedule-fine">Last ran {localTime(g.last.lastFiredAt)}</span>}
    </li>)}</ul>
  </section>;
}

export function AutopilotWindows({ state, error }: { state: AutopilotStateV1 | null; error: string | null }) {
  return <section className="schedule-panel" aria-labelledby="schedules-autopilot">
    <h2 id="schedules-autopilot">Autopilot windows</h2>
    {error ? <p className="schedule-fine">Autopilot windows unavailable: {error}</p>
      : !state ? <p role="status" className="schedule-fine">Reading Autopilot windows…</p>
      : <>
        <p className="schedule-fine">Autopilot is <strong>{state.status}</strong>. During a booked window it works through the backlog, one item at a time. These are not recurring schedules.</p>
        {!state.windows.length ? <p>No windows booked.</p>
          : <ul className="schedule-rows">{state.windows.map(w => <li key={w.id}>
            <strong><time dateTime={w.opensAt}>{localTime(w.opensAt)}</time> until {timeText(w.closesAt)}</strong>
            <span>{w.charged} of {w.maxItems} {w.maxItems === 1 ? "item" : "items"} used</span>
            {state.window?.id === w.id && <span className="schedule-chip chip-running">Open now</span>}
            {w.exhaustedByRestore && <span className="schedule-chip chip-warn">Closed by a restore</span>}
          </li>)}</ul>}
      </>}
  </section>;
}
