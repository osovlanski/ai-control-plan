import { Bead } from "../board/Bead.js";
import type { Mission } from "../board/execution.js";
import { pulseGroup } from "../orbital.js";
import { agentName } from "../shell/chat-turn.js";
import { checkCounts, type ProcessDetail, type ProcessRow } from "./model.js";
import { axisWords, hoursShown, placeSpan, tubeOf } from "./tubes.js";

const SAYS: Record<string, string> = { "NEEDS-YOU": "Needs you", RUNNING: "Running", WAITING: "Waiting", UNKNOWN: "Running, live status unknown", CREATED: "Not started", COMPLETED: "Done", FAILED: "Failed", CANCELLED: "Stopped" };
export const stateWords = (state: string) => SAYS[state] ?? state.charAt(0) + state.slice(1).toLowerCase().replaceAll("-", " ");
const agents = (row: ProcessRow) => /^[—…]$/.test(row.assistant) ? "" : row.assistant.split("+").map(agentName).join(" and ");
/** Under a name: what it waits for you with, else its state and its agent. */
const under = (row: ProcessRow) => row.cause ?? [stateWords(row.state), agents(row)].filter(Boolean).join(" · ");

const DOTS = 12;
/** The checks of the last run as dots; a long plan is a number. */
function Checks({ detail }: { detail: ProcessDetail | undefined }) {
  const counts = checkCounts(detail);
  if (!counts) return <span className="sv-dots" />;
  const shown = (["passed", "failed", "blocked"] as const).filter(k => counts[k] > 0);
  const words = shown.map(k => `${counts[k]} ${k}`).join(", ");
  const many = shown.reduce((n, k) => n + counts[k], 0) > DOTS;
  return <span className="sv-dots" role="img" aria-label={`Checks: ${words || "none counted"}`} title={words}>
    {shown.map(k => many ? <b key={k} data-check={k}>{counts[k]}</b> : Array.from({ length: counts[k] }, (_, i) => <i key={`${k}${i}`} data-check={k} />))}
  </span>;
}

/** Every mission as a tube of light: when it ran, when it waited and when it needed you, up to now. */
export function MissionTubes({ rows, details, tasks, selected, now, onSelect, onInspect }: {
  rows: ProcessRow[]; details: Record<string, ProcessDetail>; tasks: Mission[]; selected: string | undefined; now: number;
  onSelect: (id: string) => void; onInspect: (id: string) => void;
}) {
  const hours = hoursShown(tasks, details, now);
  const [first, middle] = axisWords(hours);
  return <>
    <div className="sv-axis" aria-hidden="true"><span>{first}</span><span>{middle}</span><span>Now</span><b>Context</b><b>Checks</b></div>
    <ul className="sv-missions" aria-label={`Missions, the last ${hours === 1 ? "hour" : `${hours} hours`}`}>
      {rows.map(row => {
        const tube = tubeOf(row.task, details[row.pid], now, hours);
        const fill = /^\d+%$/.test(row.ctx) ? Number.parseInt(row.ctx, 10) : null;
        const end = tube.spans.at(-1);
        return <li key={row.pid}><button type="button" className="sv-mission" data-state={row.state.toLowerCase()} data-pid={row.pid} aria-pressed={row.pid === selected} title={row.goal}
          onClick={() => onSelect(row.pid)} onDoubleClick={() => onInspect(row.pid)}>
          <span className="sv-name"><strong dir="auto">{row.goal}</strong><small className={row.cause ? "is-cause" : undefined}>{under(row)}</small></span>
          <span className="sv-track">
            {tube.words && <em>{tube.words}</em>}
            {tube.spans.map(span => {
              const at = placeSpan(span, now, hours);
              return <i key={`${span.kind}${span.from}`} data-kind={span.kind} data-cut={at.cut || undefined} style={{ right: `${at.right}%`, width: `${at.width}%` }} />;
            })}
            {end && <span className="sv-end" style={{ right: `${placeSpan(end, now, hours).right}%` }}><Bead group={pulseGroup(row.rawState)} /></span>}
          </span>
          {fill === null ? <span className="sv-gauge" />
            : <span className="sv-gauge" role="img" aria-label={`Context ${row.ctx}${row.ctxStale ? ", an old reading" : ""}`} title={row.ctx} data-high={fill > 70 || undefined} data-stale={row.ctxStale || undefined}><i style={{ height: `${Math.min(100, fill)}%` }} /></span>}
          <Checks detail={details[row.pid]} />
        </button></li>;
      })}
    </ul>
  </>;
}
