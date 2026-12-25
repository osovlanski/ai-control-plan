import { useCallback, useEffect, useState } from "react";
import { useBoard } from "./board/useBoard.js";
import { CalmOverview } from "./board/CalmOverview.js";
import { useMissionSnapshot } from "./board/useMissionSnapshot.js";
import { actualLifecycle, fieldPulse, modelNodes, type ActualExecution } from "./orbital.js";
import { MissionActivity, SystemOverview } from "./board/Overview.js";
import { Inspector, type Snapshot } from "./board/Inspector.js";
import { OrbitalField, type Satellite } from "./board/OrbitalField.js";
import { TaskRegister, type Filter } from "./board/TaskRegister.js";
import { executionRead, missionState, overviewGroup, type Mission } from "./board/execution.js";

const terminal = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const rank = (t: Mission) => { const group = overviewGroup(t); return group === "needs-you" ? 0 : group === "running" ? 1 : terminal.has(t.state) ? 3 : 2; };
const MAX_BODIES = 8;

/**
 * The Overview's Summary and Map views over one board read. Map is what "Show diagnostics" used to
 * open: the field, inspector and full register. Writing a mission happens on Missions, not here.
 */
export function OrbitalBoard({
  onOpen,
  onNewMission,
  onShowAll,
  map = false,
  active = true,
}: {
  onOpen: (id: string) => void;
  onNewMission: () => void;
  onShowAll: () => void;
  map?: boolean;
  active?: boolean;
}) {
  const { tasks, assistants, cooldowns, error, loading, unavailable } = useBoard(0, active);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [inspected, setSnapshot] = useState<Snapshot | null>(null);
  const onSnapshot = useCallback((s: Snapshot | null) => {
    setSnapshot(s);
  }, []);
  // Leaving the Map drops its register filter, so Summary always lists the whole workspace.
  useEffect(() => { if (!map) { setFilter("all"); setQuery(""); } }, [map]);

  const visible = tasks.filter(
    (t) =>
      (filter === "all" ||
        (filter === "attention"
          ? overviewGroup(t) === "needs-you"
          : !terminal.has(t.state))) &&
      `${t.goal} ${t.id}`.toLowerCase().includes(query.toLowerCase()),
  ).sort((a, b) => rank(a) - rank(b));
  // Summary opens on what needs you or runs; with neither, on the latest result rather than a mission nobody started.
  const latestResult = !map && visible[0] && overviewGroup(visible[0]) === "other"
    ? visible.filter((t) => t.state === "COMPLETED" || t.state === "FAILED").reduce<Mission | undefined>((a, b) => a && a.updatedAt >= b.updatedAt ? a : b, undefined)
    : undefined;
  const current = visible.find((t) => t.id === selected) ?? latestResult ?? visible[0];
  const bodies = visible.slice(0, MAX_BODIES);
  if (current && !bodies.some((t) => t.id === current.id)) bodies[bodies.length - 1] = current;
  // Summary reads the selected mission itself; on the Map the Inspector owns that read.
  const { snapshot: calmSnapshot, error: calmError } = useMissionSnapshot(!map && active ? current?.id ?? null : null, 0);
  const snapshot = map ? inspected : calmError ? null : calmSnapshot;
  const pulse = fieldPulse(tasks);
  const now = Date.now();
  const executing = current?.state === "RUNNING" && snapshot?.detail.id === current.id
    ? executionRead(snapshot.detail, snapshot.sessions).assistants : [];
  // K13 SHADOW: the model recommendation "would choose" for the selected mission,
  // only while it stays advisory. In `applied` mode the winner is the one
  // executing, so the executing marker already covers it.
  const forCurrent = snapshot?.detail.id === current?.id;
  const recommendation = forCurrent ? snapshot?.routing.at(-1)?.explanation.modelRecommendation : undefined;
  const routedAssistant = forCurrent ? snapshot?.routing.at(-1)?.chosen ?? null : null;
  // What Agentic OS is actually executing / about to execute. The requested
  // model comes ONLY from the persisted decision's execution record; a run that
  // named no model stays `Model: unspecified` — never invented.
  const actual: ActualExecution = {
    assistantId: executing[0] ?? routedAssistant,
    modelSelector: recommendation?.execution.requestedModelSelector ?? null,
    running: !loading && !error && executing.length > 0,
    // Truthful lifecycle from the selected mission's canonical/effective state —
    // never derived from the field's visual state.
    lifecycle: current ? actualLifecycle(missionState(current)) : "routed",
  };
  const models = modelNodes(recommendation, actual);
  const shadowChoice = recommendation && recommendation.mode === "shadow" && recommendation.recommended
    ? recommendation.candidates.find((c) => c.label === recommendation.recommended)?.assistantId
    : undefined;
  // When the selected mission has a model recommendation, the model-candidate
  // nodes ARE the constellation (assistant + selector). The assistant-only
  // satellites would then be redundant and just crowd the field, so drop them.
  const satellites: Satellite[] = models.length
    ? []
    : assistants.map((a) => ({
        assistant: a,
        executing: !loading && !error && executing.includes(a.id),
        cooling: cooldowns.some((c) => c.assistantId === a.id && Date.parse(c.until) > now),
        shadow: a.id === shadowChoice,
      }));

  return (
    <div className="orbital-workspace">
      {!map && <CalmOverview tasks={visible} current={current} snapshot={forCurrent ? snapshot : null} pulse={pulse}
        loading={loading} error={error} onSelect={id => { setFilter("all"); setQuery(""); setSelected(id); }}
        onOpen={onOpen} onNewMission={onNewMission} onShowAll={onShowAll} />}
      {error && (
        <p role="alert" className="error">
          Task refresh failed: {error}. {tasks.length ? "Showing the last successful snapshot." : "No task data available."}
        </p>
      )}
      {!!unavailable.length && <p role="status" className="error">Unavailable reads: {unavailable.join(", ")}. Provider and approval visibility may be incomplete.</p>}
      {map && <div id="overview-diagnostics" className="overview-diagnostics">
      <div className="orbital-layout">
        <SystemOverview pulse={pulse} loading={loading} error={error} hasSnapshot={tasks.length > 0}
          attentionSelected={filter === "attention"} onAttention={() => setFilter(filter === "attention" ? "all" : "attention")} />
        {current ? (
          active && <Inspector key={current.id} task={current} onOpen={() => onOpen(current.id)} onSnapshot={onSnapshot} />
        ) : (
          <section className="inspector empty" aria-label="Selected task inspector">
            <span className="eyebrow">{loading ? "Connecting" : "Execution ready"}</span>
            <h2>
              {loading ? "Reading your workspace…" : error ? "Mission state unavailable" : tasks.length ? "No matching missions" : "Your first mission starts here."}
            </h2>
            <p>
              {error ? "The task read failed. Mission state will appear when the connection recovers." : tasks.length
                ? "Adjust the filter or search."
                : "Start one from Missions. The router previews which assistant it would choose, and why, before anything runs."}
            </p>
          </section>
        )}
        <MissionActivity tasks={tasks} selectedId={current?.id ?? null} snapshot={forCurrent ? snapshot : null}
          loading={loading} error={error} onSelect={(id) => { setFilter("all"); setQuery(""); setSelected(id); }} />
        <section className="orbital-map orbit-field" aria-label="Task orbital map">
          {active && <OrbitalField
            tasks={bodies}
            totalTasks={visible.length}
            selectedId={current?.id ?? null}
            onSelect={setSelected}
            pulse={pulse}
            satellites={satellites}
            models={models}
            actual={actual}
            readAvailable={!loading && !error}
          />}
          <div className="map-caption">
            <span>Ring = state group · angle = index, not a forecast.</span>
            <span>Select a body to inspect.</span>
          </div>
          <div className="map-legend">
            <span className="tone-active">
              <i /> Solid blue: ACTUAL run / route
            </span>
            <span className="model-shadow-key">
              <i /> Dashed amber: K13 SHADOW “would choose” (not running)
            </span>
            <span className="model-excluded-key">
              <i /> Muted node: hard-filtered — a score can’t resurrect it
            </span>
            <span className="tone-human">
              <i /> Beacon: needs you
            </span>
            <span className="tone-resource hollow">
              <i /> Hollow + horizon: scheduler wait
            </span>
            <span className="tone-complete">
              <i /> Outer, faded: settled
            </span>
          </div>
        </section>
      </div>
      {loading || (error && !tasks.length) ? <section id="mission-register" className="task-register" aria-label="Mission register">
        <p role="status">{loading ? "Reading mission register…" : "Mission register unavailable. Waiting for a successful task read."}</p>
      </section> : <TaskRegister
        tasks={visible}
        selectedId={current?.id ?? null}
        onSelect={setSelected}
        filter={filter}
        onFilter={setFilter}
        query={query}
        onQuery={setQuery}
      />}
      </div>}
    </div>
  );
}
