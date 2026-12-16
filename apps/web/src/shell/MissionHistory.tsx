import { missionState, overviewGroup, type Mission, type OverviewGroup } from "../board/execution.js";
import { MissionStatus } from "../ui.js";

const destination = (id: string) => `#/shell/${encodeURIComponent(id)}`;

/** The same three groups as the Overview mission list (overviewGroup), in the same order. */
export const HISTORY_GROUPS: ReadonlyArray<readonly [OverviewGroup, string]> = [
  ["needs-you", "Needs you"], ["running", "Running"], ["other", "Other"],
];

/** The Missions history rail: every mission from the board read, grouped by its effective state. */
export function MissionHistory({ tasks, loading, error, taskId }: {
  tasks: Mission[];
  loading: boolean;
  error: string | null;
  taskId?: string;
}) {
  // A failed read keeps the last rows but cannot vouch for their state, so they stay ungrouped.
  const groups = error
    ? [["other", "", tasks] as const]
    : HISTORY_GROUPS.map(([key, label]) => [key, label, tasks.filter(t => overviewGroup(t) === key)] as const);
  return <aside className="shell-history" aria-label="Mission history">
    <div className="shell-history-heading"><h2>History</h2><a className="btn" href="#/shell">New mission</a></div>
    {loading ? <p role="status">Reading history…</p> : error ? <p role="alert">{tasks.length ? `Showing the last successful read (${error}). States may be out of date.` : `History unavailable: ${error}.`}</p>
      : !tasks.length && <p>No missions recorded yet.</p>}
    <nav aria-label="Mission history">
      {groups.map(([key, label, rows]) => rows.length > 0 && <div key={key} role={label ? "group" : undefined}
        className={`shell-history-group shell-history-${key}`} aria-label={label || undefined}>
        {label && <h3>{label} <span className="shell-history-count">{rows.length}</span></h3>}
        {rows.map(task => <a key={task.id} href={destination(task.id)} title={task.goal} aria-current={task.id === taskId ? "page" : undefined}>
          <strong>{task.goal}</strong>
          <MissionStatus state={missionState(task)} label={error ? "State unavailable" : undefined}>
            <span className="shell-history-id">· {task.id}</span>
          </MissionStatus>
        </a>)}
      </div>)}
    </nav>
  </aside>;
}
