import { useCallback, useEffect, useRef, useState } from "react";
import { useBoard } from "./board/useBoard.js";
import { CalmOverview } from "./board/CalmOverview.js";
import { useMissionSnapshot } from "./board/useMissionSnapshot.js";
import { fieldPulse, pulseGroup, type PulseGroup } from "./orbital.js";
import { Inspector, type Snapshot } from "./board/Inspector.js";
import { Orbit } from "./board/Orbit.js";
import { useOverviewPanels } from "./board/overviewMode.js";
import { TaskRegister } from "./board/TaskRegister.js";
import { missionState, overviewGroup, type Mission } from "./board/execution.js";

const terminal = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const rank = (t: Mission) => { const group = overviewGroup(t); return group === "needs-you" ? 0 : group === "running" ? 1 : terminal.has(t.state) ? 3 : 2; };
const MAX_BODIES = 8;
const CHIPS: ReadonlyArray<readonly [PulseGroup, (n: number) => string, string]> = [
  ["attention", n => n === 1 ? "needs you" : "need you", "tone-human"], ["running", () => "running", "status-running"],
  ["waiting", () => "waiting", "tone-resource"], ["ready", () => "not started", "tone-neutral"],
  ["unknown", () => "status unknown", "tone-neutral"], ["settled", () => "done", "tone-neutral"],
];

/**
 * The Overview's Orbit view: the globe with up to eight missions, chips that name and filter the
 * states, and one card for the selected mission. The full list and the recorded evidence open under
 * it on request. Writing a mission happens on Missions, not here.
 */
export function OrbitalBoard({ onOpen, onNewMission, active = true }: {
  onOpen: (id: string) => void;
  onNewMission: () => void;
  active?: boolean;
}) {
  const { tasks, error, loading, unavailable } = useBoard(0, active);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<PulseGroup | null>(null);
  const [query, setQuery] = useState("");
  const [panels, togglePanel] = useOverviewPanels();
  const [ambient, setAmbient] = useState(false);
  const [inspected, setSnapshot] = useState<Snapshot | null>(null);
  const onSnapshot = useCallback((s: Snapshot | null) => { setSnapshot(s); }, []);
  const card = useRef<HTMLDivElement>(null);
  const ambientButton = useRef<HTMLButtonElement>(null);
  const showAll = panels.includes("missions");
  const showDetails = panels.includes("details");
  // Closing the list drops its search, so Orbit never hides a mission for a word you cannot see.
  useEffect(() => { if (!showAll) setQuery(""); }, [showAll]);
  useEffect(() => { if (!active) setAmbient(false); }, [active]);
  useEffect(() => {
    if (!ambient) return;
    // The scene alone: styles hide the rest of the app, which also takes it out of the tab order.
    document.documentElement.classList.add("orbit-ambient");
    const leave = (event: KeyboardEvent) => { if (event.key === "Escape") { setAmbient(false); ambientButton.current?.focus(); } };
    window.addEventListener("keydown", leave);
    return () => { document.documentElement.classList.remove("orbit-ambient"); window.removeEventListener("keydown", leave); };
  }, [ambient]);

  const visible = tasks.filter(t => (!filter || pulseGroup(missionState(t)) === filter) && `${t.goal} ${t.id}`.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => rank(a) - rank(b));
  // Opens on what needs you or runs; with neither, on the latest result rather than a mission nobody started.
  const latestResult = visible[0] && overviewGroup(visible[0]) === "other"
    ? visible.filter((t) => t.state === "COMPLETED" || t.state === "FAILED").reduce<Mission | undefined>((a, b) => a && a.updatedAt >= b.updatedAt ? a : b, undefined)
    : undefined;
  const current = visible.find((t) => t.id === selected) ?? latestResult ?? visible[0];
  const bodies = visible.slice(0, MAX_BODIES);
  if (current && !bodies.some((t) => t.id === current.id)) bodies[bodies.length - 1] = current;
  // The card reads the selected mission itself; with the details open the Inspector owns that read.
  const { snapshot: cardSnapshot, error: cardError } = useMissionSnapshot(!showDetails && active ? current?.id ?? null : null, 0);
  const read = showDetails ? inspected : cardError ? null : cardSnapshot;
  const snapshot = read?.detail.id === current?.id ? read : null;
  const pulse = fieldPulse(tasks);
  const unread = loading || (!!error && !tasks.length);
  const chips = unread ? [] : CHIPS.filter(([group]) => pulse[group] > 0 || filter === group);

  return (
    <div className="orbital-workspace">
      {error && (
        <p role="alert" className="error">
          Task refresh failed: {error}. {tasks.length ? "Showing the last successful snapshot." : "No task data available."}
        </p>
      )}
      {!!unavailable.length && <p role="status" className="error">Unavailable reads: {unavailable.join(", ")}. Provider and approval visibility may be incomplete.</p>}
      <div className={`orbit-stage${ambient ? " is-ambient" : ""}`}>
        <div className="orbit-chips" role="group" aria-label="Filter missions">
          {chips.map(([group, label, tone]) => <button key={group} type="button" className={`orbit-chip ${tone}`} aria-pressed={filter === group}
            onClick={() => setFilter(filter === group ? null : group)}><i aria-hidden="true" /><b>{pulse[group]}</b> {label(pulse[group])}</button>)}
        </div>
        <section className="orbital-map" aria-label="Task orbital map">
          {active && <Orbit tasks={bodies} selectedId={current?.id ?? null} onSelect={setSelected} readAvailable={!loading && !error} avoid={card} />}
        </section>
        <div ref={card} className="orbit-card">
          <CalmOverview tasks={visible} current={current} snapshot={snapshot} loading={loading} error={error}
            onSelect={id => { setFilter(null); setQuery(""); setSelected(id); }} onOpen={onOpen} onNewMission={onNewMission} />
        </div>
        <div className="orbit-tools">
          <button type="button" className="btn" aria-expanded={showAll} aria-controls="overview-missions" onClick={() => togglePanel("missions")}>
            All missions{unread ? "" : ` ${tasks.length}`}</button>
          <button type="button" className="btn" aria-expanded={showDetails} aria-controls="overview-details" onClick={() => togglePanel("details")}>Details</button>
          <button ref={ambientButton} type="button" className="btn orbit-ambient-button" aria-pressed={ambient} title={ambient ? "Back to the Overview (Esc)" : "Orbit alone, on the whole window"}
            onClick={() => setAmbient(on => !on)}>{ambient ? "Exit" : "Ambient"}</button>
        </div>
      </div>
      {showDetails && <div id="overview-details" className="overview-details">
        {current ? (
          active && <Inspector key={current.id} task={current} onOpen={() => onOpen(current.id)} onSnapshot={onSnapshot} />
        ) : <p role="status" className="status-line">{loading ? "Reading your workspace…" : "Select a mission to see its recorded evidence."}</p>}
      </div>}
      {showAll && <div id="overview-missions">
        {unread ? <section className="task-register" aria-label="Mission register">
          <p role="status">{loading ? "Reading mission register…" : "Mission register unavailable. Waiting for a successful task read."}</p>
        </section> : <TaskRegister tasks={visible} selectedId={current?.id ?? null} onSelect={setSelected} query={query} onQuery={setQuery} />}
      </div>}
    </div>
  );
}
