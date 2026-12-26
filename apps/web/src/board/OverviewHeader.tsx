import { processesHeadline } from "../shell-view/tubes.js";
import { OVERVIEW_MODES, type OverviewMode } from "./overviewMode.js";
import { useBoard } from "./useBoard.js";

/** Processes says in its title what needs you, from the same read as the list under it. */
function ProcessesTitle() {
  const { tasks, loading, error } = useBoard(0, true);
  const words = processesHeadline(tasks, !loading && (!error || tasks.length > 0));
  return <h1>{words ? <><span className="sr-only">Overview. </span>{words}</> : "Overview"}</h1>;
}

/**
 * The Overview page header: the page name, one view switch (Orbit | Processes) and the way
 * to start something new, which is Missions. It stays put across the views, so the switch
 * never moves under the pointer or the keyboard.
 */
export function OverviewHeader({ mode, onMode, numbers, onNumbers, onNewMission }: {
  mode: OverviewMode; onMode: (mode: OverviewMode) => void; numbers: boolean; onNumbers: () => void; onNewMission: () => void;
}) {
  return <div className="board-head overview-head">
    {mode === "processes" ? <ProcessesTitle /> : <h1>Overview</h1>}
    <div className="overview-head-actions">
      {mode === "processes" && <button type="button" className="btn overview-numbers" aria-pressed={numbers} onClick={onNumbers}>{numbers ? "Hide numbers" : "Show numbers"}</button>}
      <div className="overview-switch" role="group" aria-label="Overview view">
        {OVERVIEW_MODES.map(([key, label, title]) => <button key={key} type="button" title={title}
          aria-pressed={mode === key} onClick={() => onMode(key)}>{label}</button>)}
      </div>
      <button type="button" className="btn overview-new" onClick={onNewMission}>New mission</button>
    </div>
  </div>;
}
