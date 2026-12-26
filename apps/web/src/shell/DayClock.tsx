import type { AutopilotStateV1, ScheduleDay } from "@agent-plane/core";
import ringSmall from "../assets/schedule/day-ring-small.webp";
import ring from "../assets/schedule/day-ring.webp";
import { Bead } from "../board/Bead.js";
import { arcPath, clockPoint, marks, timeText, wallHour, windowArcs, type DayRuns, type Mark, type Run } from "./day-clock.js";

const HOURS = [0, 3, 6, 9, 12, 15, 18, 21];
const hourText = (hour: number) => new Date(2030, 0, 1, hour).toLocaleTimeString([], { hour: "2-digit" });
const place = (hour: number, radius?: number) => { const { left, top } = clockPoint(hour, radius); return { left: `${left}%`, top: `${top}%` }; };
const runName = (r: Run) => `${r.group.goal}, ${timeText(r.at)}, ${r.words}${r.copies > 1 ? `, ${r.copies} copies` : ""}`;
const markName = (m: Mark) => m.runs.length === 1 ? runName(m.runs[0]!) : `${m.runs.length} runs: ${m.runs.map(runName).join("; ")}`;

/** The empty glass, for a page with nothing to put on it. */
export const DayRing = () => <img src={ring} srcSet={`${ringSmall} 680w, ${ring} 1120w`} sizes="(max-width: 640px) 92vw, 560px" alt="" draggable={false} />;

/**
 * One day as a glass ring: noon on top, midnight below, clockwise. Each bead is a run, the line is now, and the thin
 * arc inside is an Autopilot window. Pressing a bead picks its schedule. A bead that stands for several goes through them.
 */
export function DayClock({ day, today, now, picked, windows, big, small, onPick }: {
  day: DayRuns & Pick<ScheduleDay, "from" | "to">; today: boolean; now: number;
  /** The key of the schedule the panel shows. */
  picked?: string;
  windows: AutopilotStateV1["windows"];
  /** The middle: a time and a few words. */
  big: string; small: string;
  onPick: (key: string) => void;
}) {
  const next = (m: Mark) => m.runs[(m.runs.findIndex((r) => r.group.key === picked) + 1) % m.runs.length]!.group.key;
  const hand = today ? [clockPoint(wallHour(now), .315), clockPoint(wallHour(now), .497)] as const : null;
  return <div className="day-clock" role="group" aria-label="The day as a clock">
    <DayRing />
    <svg viewBox="0 0 100 100" aria-hidden="true">
      {windowArcs(day, windows).map((w) => <path key={w.id} className="day-window" d={arcPath(w.from, w.to, .318)} />)}
      {hand && <path className="day-hand" d={`M${hand[0].left} ${hand[0].top}L${hand[1].left} ${hand[1].top}`} />}
    </svg>
    {HOURS.map((h) => <span key={h} className={h % 6 ? "day-hour is-between" : "day-hour"} style={place(h, .285)} aria-hidden="true">{hourText(h)}</span>)}
    {day.often.flatMap((o) => o.more ? [] : o.runs.map((r) => <i key={r.key} className={`day-dot group-${r.bead}${o.group.key === picked ? " is-on" : ""}`} style={place(wallHour(r.at))} aria-hidden="true" />))}
    {marks(day.runs).map((m) => {
      const on = m.runs.some((r) => r.group.key === picked);
      return <button key={m.runs[0]!.key} type="button" className="day-mark" style={place(m.hour)} aria-pressed={on} aria-label={markName(m)}
        title={m.runs.map((r) => `${timeText(r.at)} ${r.group.goal}`).join("\n")} onClick={() => onPick(next(m))}>
        <Bead group={m.bead} />{m.runs.length > 1 && <b>{m.runs.length}</b>}
      </button>;
    })}
    <p className="day-middle"><strong>{big}</strong><span>{small}</span></p>
  </div>;
}
