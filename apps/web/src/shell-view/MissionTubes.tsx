import { goalTitle } from "../goal-title.js";
import { Bead } from "../board/Bead.js";
import type { Mission } from "../board/execution.js";
import { pulseGroup } from "../orbital.js";
import { agentName } from "../shell/chat-turn.js";
import { checkCounts, type ProcessDetail, type ProcessRow } from "./model.js";
import { axisWords, hoursShown, placeSpan, tubeOf } from "./tubes.js";

const SAYS: Record<string, string> = { "NEEDS-YOU": "Needs you", RUNNING: "Running", WAITING: "Waiting", UNKNOWN: "Running, live status unknown", CREATED: "Not started", COMPLETED: "Done", FAILED: "Failed", CANCELLED: "Stopped" };
export const stateWords = (state: string) => SAYS[state] ?? state.charAt(0) + state.slice(1).toLowerCase().replaceAll("-", " ");
const agents = (row: ProcessRow) => /^[—…]$/.test(row.assistant) ? "" : row.assistant.split("+").map(agentName).join(" and ");
/** An agent's memory for one mission, once it is nearly full. Below that it changes nothing for you, and the Context tab has it. */
const NEARLY_FULL = 70;
const memory = (row: ProcessRow) => /^\d+%$/.test(row.ctx) && !row.ctxStale && row.state === "RUNNING" && Number.parseInt(row.ctx, 10) > NEARLY_FULL ? `memory ${row.ctx} full` : "";
/** Under a name: what it waits for you with, else its state and its agent. */
const under = (row: ProcessRow) => row.cause ?? [stateWords(row.state), agents(row)].filter(Boolean).join(" · ");

const CHECK_WORDS = { failed: "failed", blocked: "couldn’t run", passed: "passed" } as const;
/** The checks of the last run in words, the worst first. */
function Checks({ detail }: { detail: ProcessDetail | undefined }) {
  const counts = checkCounts(detail);
  const shown = (["failed", "blocked", "passed"] as const).filter(k => counts && counts[k] > 0);
  return <span className="sv-checked">{shown.map(k => <span key={k} data-check={k}>{counts![k]} {CHECK_WORDS[k]}</span>)}</span>;
}

/** Every mission as a tube of light: when it ran, when it waited and when it needed you, up to now. */
export function MissionTubes({ rows, details, tasks, selected, now, onSelect, onInspect }: {
  rows: ProcessRow[]; details: Record<string, ProcessDetail>; tasks: Mission[]; selected: string | undefined; now: number;
  onSelect: (id: string) => void; onInspect: (id: string) => void;
}) {
  const hours = hoursShown(tasks, details, now);
  const [first, middle] = axisWords(hours);
  // No mission here has run a check: there is nothing to give a column to.
  const checked = rows.some(row => { const c = checkCounts(details[row.pid]); return !!c && c.failed + c.blocked + c.passed > 0; });
  return <div className="sv-tubes" data-checked={checked || undefined}>
    <div className="sv-axis" aria-hidden="true"><span>{first}</span><span>{middle}</span><span>Now</span>{checked && <b>Checks</b>}</div>
    <ul className="sv-missions" aria-label={`Missions, the last ${hours === 1 ? "hour" : `${hours} hours`}`}>
      {rows.map(row => {
        const tube = tubeOf(row.task, details[row.pid], now, hours);
        const end = tube.spans.at(-1);
        return <li key={row.pid}><button type="button" className="sv-mission" data-state={row.state.toLowerCase()} data-pid={row.pid} aria-pressed={row.pid === selected} title={row.goal}
          onClick={() => onSelect(row.pid)} onDoubleClick={() => onInspect(row.pid)}>
          <span className="sv-name"><strong dir="auto">{goalTitle(row.goal)}</strong><small className={row.cause ? "is-cause" : undefined}>{under(row)}{!row.cause && memory(row) && <span className="sv-memory"> · {memory(row)}</span>}</small></span>
          <span className="sv-track">
            {tube.words && <em>{tube.words}</em>}
            {tube.spans.map(span => {
              const at = placeSpan(span, now, hours);
              return <i key={`${span.kind}${span.from}`} data-kind={span.kind} data-cut={at.cut || undefined} style={{ right: `${at.right}%`, width: `${at.width}%` }} />;
            })}
            {end && <span className="sv-end" style={{ right: `${placeSpan(end, now, hours).right}%` }}><Bead group={pulseGroup(row.rawState)} /></span>}
          </span>
          {checked && <Checks detail={details[row.pid]} />}
        </button></li>;
      })}
    </ul>
  </div>;
}
