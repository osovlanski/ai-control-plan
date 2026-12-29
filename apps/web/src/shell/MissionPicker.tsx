import type { PickKey, picksOf } from "./missionMenu.js";

const LABELS: Record<PickKey, string> = { all: "All", 7: "7 days", 30: "30 days", 90: "90 days", never: "Never started or cancelled" };

/** The foot of the menu while missions are being ticked: what one press ticks, how many are ticked, and the one action. */
export function MissionPicker({ ticked, picks, inArchive, onPick, onCancel, onDone }: {
  ticked: readonly string[]; picks: ReturnType<typeof picksOf>; inArchive: boolean;
  onPick: (ids: readonly string[]) => void; onCancel: () => void; onDone: () => void;
}) {
  const chosen = new Set(ticked);
  const chip = ({ key, ids }: { key: PickKey; ids: string[] }) => {
    const on = ids.length === chosen.size && ids.every(id => chosen.has(id));
    return <button key={key} type="button" aria-pressed={on} onClick={() => onPick(on ? [] : ids)}
      aria-label={Number(key) ? `Older than ${LABELS[key]}` : undefined}>{LABELS[key]}</button>;
  };
  const older = picks.filter(p => Number(p.key)), rest = picks.filter(p => !Number(p.key));
  return <div className="mission-picker" role="group" aria-label="Selected missions" tabIndex={-1}>
    <p className="mission-picker-count"><strong role="status">{chosen.size ? `${chosen.size} selected` : "Tick missions"}</strong>
      <button type="button" onClick={onCancel}>Cancel</button></p>
    {older.length > 0 && <div className="mission-picks"><span>Older than</span>{older.map(chip)}</div>}
    <div className="mission-picks">{rest.map(chip)}</div>
    <button type="button" className="btn btn-primary" disabled={!chosen.size} onClick={onDone}>{inArchive ? "Restore" : "Archive"}</button>
    <p className="mission-picker-note">{inArchive ? "They go back to the list in this browser." : "This hides them in this browser only. Nothing is deleted."}</p>
  </div>;
}
