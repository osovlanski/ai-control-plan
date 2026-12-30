import still from "../assets/orbit/still.webp";
import { useBoard } from "../board/useBoard.js";
import { unseenFinished } from "./historyPrefs.js";
import { useMissionPlaces } from "./missionPlaces.js";

/**
 * The start of the top bar on every Missions page: the way home, as the small globe, and the way into the
 * history. The history button leaves while the history is open; its own Close button is in the same corner.
 */
export function MissionsLead({ home, workspace, historyOpen, onHistory }: {
  home: boolean; workspace: string | null; historyOpen: boolean; onHistory: () => void;
}) {
  const { tasks } = useBoard(0, true);
  const { prefs } = useMissionPlaces(workspace, tasks);
  const unseen = unseenFinished(tasks, prefs).length;
  return <div className="missions-lead">
    {!home && <a className="missions-pill missions-home-link" href="#/shell" aria-label="Missions home">
      <img src={still} alt="" width="26" height="26" /><span>Home</span></a>}
    {!historyOpen && <button type="button" className={`missions-pill missions-history-open${home ? " is-home" : ""}`} aria-expanded={false}
      aria-label={unseen ? `All missions, ${unseen} finished and not opened yet` : "All missions"} onClick={onHistory}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v14H4zM9.5 5v14" /></svg><span>All missions</span>
      {unseen > 0 && <i className="shell-history-unseen" aria-hidden="true" />}</button>}
  </div>;
}
