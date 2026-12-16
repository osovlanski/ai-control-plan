import type { BucketCount, DayColumn, StateBucket } from "./about-data.js";
import { STATE_BUCKETS } from "./about-data.js";

/**
 * Small hand-rolled charts for About V2. Each one carries its own text alternative: the SVG is an
 * image with a one-line summary, and the exact figures are in a visible legend or a table that a
 * screen reader reads instead of the drawing.
 */

/** One horizontal bar split by part. `parts` keep their order; zero parts draw nothing. */
export function StackedBar<T extends string>({ parts, label, tone }: {
  parts: Array<{ id: T; label: string; count: number }>;
  label: string;
  tone: (id: T) => string;
}) {
  const total = parts.reduce((sum, p) => sum + p.count, 0);
  let x = 0;
  return <div className="about-stacked">
    <svg className="about-stacked-bar" viewBox="0 0 100 8" preserveAspectRatio="none" role="img" aria-label={label}>
      <rect className="about-chart-track" x="0" y="0" width="100" height="8" rx="1.5" />
      {total > 0 && parts.map(p => {
        if (!p.count) return null;
        const width = (p.count / total) * 100;
        const rect = <rect key={p.id} className={tone(p.id)} x={x} y="0" width={width} height="8" />;
        x += width;
        return rect;
      })}
    </svg>
    <ul className="about-legend">
      {parts.map(p => <li key={p.id} className={p.count ? undefined : "about-legend-zero"}>
        <i className={tone(p.id)} aria-hidden="true" />
        <span>{p.label}</span>
        <strong>{p.count}</strong>
      </li>)}
    </ul>
  </div>;
}

export const stateTone = (id: StateBucket) => `about-tone about-tone-${id}`;

export function StateBar({ counts }: { counts: BucketCount[] }) {
  const total = counts.reduce((sum, c) => sum + c.count, 0);
  const summary = `${total} missions: ${counts.filter(c => c.count).map(c => `${c.count} ${c.label.toLowerCase()}`).join(", ") || "none"}`;
  return <StackedBar parts={counts} label={summary} tone={stateTone} />;
}

const dayLabel = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

/** Missions created per day, each column stacked by the missions' current state. */
export function DailyColumns({ columns, caption }: { columns: DayColumn[]; caption: string }) {
  const max = Math.max(1, ...columns.map(c => c.total));
  const total = columns.reduce((sum, c) => sum + c.total, 0);
  const busiest = columns.reduce((best, c) => (c.total > best.total ? c : best), columns[0]!);
  const summary = total
    ? `${total} missions created in the last ${columns.length} days; busiest day ${dayLabel(busiest.day)} with ${busiest.total}.`
    : `No missions created in the last ${columns.length} days.`;
  const slot = 10;
  const height = 60;
  return <div className="about-daily">
    <div className="about-daily-plot">
      <span className="about-daily-max" aria-hidden="true">{max}</span>
      <svg viewBox={`0 0 ${columns.length * slot} ${height}`} preserveAspectRatio="none" role="img" aria-label={summary}>
        <line className="about-chart-axis" x1="0" x2={columns.length * slot} y1={height} y2={height} />
        {columns.map((c, i) => {
          let y = height;
          return <g key={c.day}>
            {STATE_BUCKETS.map(b => {
              const n = c.buckets[b.id];
              if (!n) return null;
              const h = (n / max) * (height - 2);
              y -= h;
              return <rect key={b.id} className={stateTone(b.id)} x={i * slot + 2} y={y} width={slot - 4} height={h} />;
            })}
          </g>;
        })}
      </svg>
    </div>
    <div className="about-daily-axis" aria-hidden="true">
      <span>{dayLabel(columns[0]!.day)}</span><span>Today</span>
    </div>
    {/* A table ignores width: 1px, so the visually hidden box wraps it. */}
    <div className="about-sr-only"><table>
      <caption>{caption}</caption>
      <thead><tr><th scope="col">Day</th><th scope="col">Created</th>{STATE_BUCKETS.map(b => <th key={b.id} scope="col">{b.label}</th>)}</tr></thead>
      <tbody>{columns.map(c => <tr key={c.day}>
        <th scope="row">{dayLabel(c.day)}</th><td>{c.total}</td>{STATE_BUCKETS.map(b => <td key={b.id}>{c.buckets[b.id]}</td>)}
      </tr>)}</tbody>
    </table></div>
  </div>;
}

/** A labelled 0–100% bar. The figure is printed beside it; the bar itself is decoration. */
export function Meter({ value, tone = "about-tone about-tone-running" }: { value: number; tone?: string }) {
  const width = Math.min(100, Math.max(0, value));
  return <span className="about-meter" aria-hidden="true">
    <span className={tone} style={{ width: `${width}%` }} />
  </span>;
}

/** Quota tone: amber from 75%, red from 90%, otherwise the running colour. */
export const quotaTone = (used: number) =>
  `about-tone about-tone-${used >= 90 ? "failed" : used >= 75 ? "needs-you" : "running"}`;
