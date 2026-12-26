import { useEffect, useRef, useState } from "react";
import type { AutopilotStateV1, Schedule, ScheduleWeek } from "@agent-plane/core";
import { api, isRateLimited, type SchedulerStatus } from "../api.js";
import { Bead } from "../board/Bead.js";
import { startPolling, type Poller } from "../board/poll.js";
import { useBoard } from "../board/useBoard.js";
import { DayClock, DayRing } from "./DayClock.js";
import { dayRuns, scheduleHeadline, timeText, untilText, whenWords, type Run } from "./day-clock.js";
import { describeCron, partitionSchedules, type ScheduleGroup } from "./schedule-view.js";
import { AutopilotWindows, PausedSchedules, RecentRuns, SchedulePanel, viewerZone } from "./SchedulePanel.js";
import "../styles/scheduled-missions.css";

/**
 * Schedules change rarely and fire on the plane's clock, so this page reads the list, the week's runs
 * and the Autopilot state once a minute: three reads a minute, against the plane's 120. Mission states come
 * from the shared board read (no extra reads); a schedule's history is read only when opened.
 */
const SCHEDULES_POLL_MS = 60_000;
/** Rows of a day before "Show all". */
const ROWS = 8;
type Side = "schedule" | "autopilot" | "recent" | "paused";
const text = (e: unknown) => e instanceof Error ? e.message : String(e);

function RunRow({ run, picked, when, onPick }: { run: Run; picked: boolean; when?: string; onPick: (key: string) => void }) {
  return <li><button type="button" aria-pressed={picked} onClick={() => onPick(run.group.key)} aria-label={`${when ?? timeText(run.at)}, ${run.group.goal}, ${run.words}${run.copies > 1 ? `, ${run.copies} copies` : ""}`}>
    <time dateTime={run.at}>{when ?? timeText(run.at)}</time><Bead group={run.bead} /><span dir="auto" title={run.group.goal}>{run.group.goal}</span>{run.copies > 1 && <em>×{run.copies}</em>}
  </button></li>;
}

export function ScheduledMissions({ active, scheduleId }: { active: boolean; /** The schedule picked in the list beside the page. */ scheduleId?: string }) {
  const [schedules, setSchedules] = useState<Schedule[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [week, setWeek] = useState<ScheduleWeek | null>(null);
  const [weekError, setWeekError] = useState<string | null>(null);
  const [autopilot, setAutopilot] = useState<AutopilotStateV1 | null>(null);
  const [autopilotError, setAutopilotError] = useState<string | null>(null);
  const [scheduler, setScheduler] = useState<SchedulerStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** The chosen day's date, not its place in the week: tomorrow it is one place earlier. */
  const [date, setDate] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [side, setSide] = useState<Side>("schedule");
  const [history, setHistory] = useState(false);
  const [all, setAll] = useState(false);
  const poller = useRef<Poller | null>(null);
  const { tasks } = useBoard(0, active);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    const load = async () => {
      const [s, w, a] = await Promise.allSettled([api.schedules(), api.scheduleWeek(viewerZone()), api.autopilotState()]);
      if (disposed) return;
      setNow(Date.now());
      // A refused read (429) keeps the last good answer; any other failure says so.
      if (s.status === "fulfilled") { setSchedules(s.value); setError(null); }
      else if (!isRateLimited(s.reason)) setError(text(s.reason));
      if (w.status === "fulfilled") { setWeek(w.value); setWeekError(null); }
      else if (!isRateLimited(w.reason)) { setWeek(null); setWeekError(text(w.reason)); }
      if (a.status === "fulfilled") { setAutopilot(a.value); setAutopilotError(null); }
      else if (!isRateLimited(a.reason)) setAutopilotError(text(a.reason));
    };
    poller.current = startPolling(load, SCHEDULES_POLL_MS);
    // One read: the top-bar badge already polls the scheduler; this only needs its on/off switch.
    api.schedulerStatus().then(s => { if (!disposed) setScheduler(s); }).catch(() => undefined);
    return () => { disposed = true; poller.current?.stop(); poller.current = null; };
  }, [active]);

  const { active: upcoming, paused } = partitionSchedules(schedules ?? []);
  const groups = [...upcoming, ...paused];
  // A schedule picked in the list beside the page is a pick like any other.
  const linked = groups.find(g => g.members.some(m => m.scheduleId === scheduleId))?.key;
  useEffect(() => { if (linked) { setPicked(linked); setSide("schedule"); setHistory(false); } }, [linked, scheduleId]);

  const index = Math.max(0, week?.days.findIndex(d => d.day === date) ?? 0);
  const today = index === 0;
  const days = week?.days.map(d => ({ ...d, ...dayRuns(d, groups, tasks, now) }));
  const day = days?.[index];
  const next = upcoming[0]?.nextFireAt;
  const onDay = [...day?.runs ?? [], ...day?.often.flatMap(o => o.runs) ?? []].sort((a, b) => a.at.localeCompare(b.at));
  // The page opens on what runs next. On another day it opens on that day's first run.
  const chosen: ScheduleGroup | undefined = groups.find(g => g.key === picked) ?? (today ? upcoming[0] : onDay[0]?.group) ?? onDay[0]?.group ?? upcoming[0];
  const mine = onDay.filter(r => r.group === chosen);
  const middle = mine.find(r => r.planned) ?? mine.at(-1);
  const dayName = (iso: string) => new Date(iso).toLocaleDateString([], { weekday: "long" });
  const pick = (key: string) => { setPicked(key); setSide("schedule"); if (key !== chosen?.key) setHistory(false); };
  const open = (to: Side) => setSide(now => now === to ? "schedule" : to);

  const title = error ? "Schedules can’t be read." : !schedules ? "Reading schedules…"
    : scheduleHeadline({ groups: groups.length, enabled: upcoming.length, next, now, ...(day && !today ? { day: { name: dayName(day.from), count: day.count, more: day.more } } : {}) });
  const pausedCount = paused.reduce((n, g) => n + g.members.length, 0);
  const booked = autopilot?.windows.find(w => Date.parse(w.closesAt) > now);
  const ahead = day?.runs.filter(r => r.planned) ?? [], earlier = day?.runs.filter(r => !r.planned) ?? [];
  const zone = viewerZone();
  const rows = (runs: Run[]) => <ol className="schedule-runs">{runs.map(r => <RunRow key={r.key} run={r} picked={r.group === chosen} onPick={pick} />)}</ol>;

  return <div className="scheduled-missions">
    <header className="schedule-head">
      <h1><span className="sr-only">Scheduled missions. </span>{title}</h1>
      <div className="schedule-tools">
        <button type="button" className="schedule-pill" aria-pressed={side === "autopilot"} onClick={() => open("autopilot")}><i aria-hidden="true" />
          <span>Autopilot{booked && <span className="is-extra"> {whenWords(booked.opensAt, now).replace(/^today at /, "")}</span>}</span></button>
        <button type="button" className="schedule-pill" aria-pressed={side === "recent"} onClick={() => open("recent")}><span>Recent<span className="is-extra"> runs</span></span></button>
        {paused.length > 0 && <button type="button" className="schedule-pill" aria-pressed={side === "paused"} onClick={() => open("paused")}>{pausedCount} paused</button>}
        <button type="button" className="schedule-pill is-round" aria-label="Refresh" title="Refresh" onClick={() => poller.current?.now()}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12a7 7 0 1 1-2.2-5.1M19 4v4h-4" /></svg></button>
      </div>
    </header>
    {scheduler && !scheduler.enabled && <p className="schedule-banner" role="status">
      The scheduler is off, so none of these will start until it is turned on in the plane's config.
    </p>}
    {error && <p role="alert">Schedules unavailable: {error}</p>}
    {weekError && <p role="status" className="schedule-banner">The day can’t be drawn: {weekError}. The next runs are still listed.</p>}
    <div className={weekError || error ? "schedule-body" : "schedule-body has-clock"}>
      {days && groups.length > 0 && <div className="schedule-week" role="group" aria-label="Day">{days.map((d, i) => <button key={d.day} type="button" aria-pressed={i === index}
        aria-label={`${i ? dayName(d.from) : "Today"}, ${d.more ? "more than " : ""}${d.count} ${d.count === 1 ? "run" : "runs"}`}
        onClick={() => { setDate(i ? d.day : null); setPicked(null); setSide("schedule"); setHistory(false); setAll(false); }}>
        <small>{i ? new Date(d.from).toLocaleDateString([], { weekday: "short" }) : "Today"}</small><b>{new Date(d.from).getDate()}</b>
        <i style={{ width: d.count ? 6 + Math.min(d.count, 12) * 2 : 0 }} /></button>)}</div>}
      {day && groups.length > 0 && !error ? <DayClock day={day} today={today} now={now} picked={chosen?.key} windows={autopilot?.windows ?? []} onPick={pick}
        big={middle ? timeText(middle.at) : "None"}
        small={!middle ? today ? "today" : dayName(day.from) : !today ? dayName(day.from) : middle.planned ? untilText(middle.at, now) : middle.words} />
        : !error && !weekError && <div className="day-clock"><DayRing /></div>}
      <div className="schedule-side">
        {side === "autopilot" ? <AutopilotWindows state={autopilot} error={autopilotError} />
          : side === "recent" ? <RecentRuns schedules={schedules ?? []} tasks={tasks} />
          : paused.length && (side === "paused" || !chosen) ? <PausedSchedules paused={paused} onPick={pick} />
          : chosen ? <SchedulePanel key={chosen.key} group={chosen} recent={week?.recent ?? []} tasks={tasks} now={now} linked={chosen.key === linked} history={history} onHistory={() => { setPicked(chosen.key); setHistory(h => !h); }} />
          : schedules && !error && <p className="schedule-none">Schedules are made in Cockpit, in its Schedule tab.</p>}
        {day && groups.length > 0 && <section aria-label={today ? "Still to come today" : `Runs on ${dayName(day.from)}`}>
          {rows(all ? ahead : ahead.slice(0, ROWS))}
          {ahead.length > ROWS && <button type="button" className="schedule-more" aria-expanded={all} onClick={() => setAll(a => !a)}>{all ? "Show fewer" : `Show all ${ahead.length}`}</button>}
          {day.often.length > 0 && <ol className="schedule-runs">{day.often.map(o => <li key={o.group.key}><button type="button" aria-pressed={o.group === chosen} onClick={() => pick(o.group.key)}>
            <time>Often</time><Bead group={o.runs.some(r => r.bead === "failed") ? "failed" : "waiting"} /><span dir="auto" title={o.group.goal}>{o.group.goal}</span><em>{describeCron(o.group.cron) ?? "Many times"}</em></button></li>)}</ol>}
          {!ahead.length && !day.often.length && upcoming.length > 0 && <p className="schedule-none">{today ? "Nothing more today." : "Nothing is planned on this day."}</p>}
          {earlier.length > 0 && <details className="schedule-earlier"><summary>Earlier today, {earlier.length}</summary>{rows(earlier)}</details>}
        </section>}
        {!day && weekError && <section aria-label="Next runs"><ol className="schedule-runs">{upcoming.filter(g => g.nextFireAt).map(g => <RunRow key={g.key} picked={g === chosen} onPick={pick}
          when={whenWords(g.nextFireAt!, now)} run={{ key: g.key, group: g, at: g.nextFireAt!, bead: "waiting", words: "Planned", planned: true, copies: g.members.length }} />)}</ol></section>}
      </div>
    </div>
    <p className="schedule-fine schedule-source">Times are in your time zone{zone ? ` (${zone})` : ""}. The plane starts these missions by itself. This page only reads.</p>
  </div>;
}
