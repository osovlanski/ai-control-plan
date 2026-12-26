import { OVERVIEW_MODES, type OverviewMode } from "./overviewMode.js";

/**
 * The Overview page header: the page name, one view switch (Orbit | Processes) and the way
 * to start something new, which is Missions. It stays put across the views, so the switch
 * never moves under the pointer or the keyboard.
 */
export function OverviewHeader({ mode, onMode, onNewMission }: {
  mode: OverviewMode; onMode: (mode: OverviewMode) => void; onNewMission: () => void;
}) {
  return <div className="board-head overview-head">
    <h1>Overview</h1>
    <div className="overview-head-actions">
      <div className="overview-switch" role="group" aria-label="Overview view">
        {OVERVIEW_MODES.map(([key, label, title]) => <button key={key} type="button" title={title}
          aria-pressed={mode === key} onClick={() => onMode(key)}>{label}</button>)}
      </div>
      <button type="button" className="btn overview-new" onClick={onNewMission}>New mission</button>
    </div>
  </div>;
}
