import { useCallback, useEffect, useRef, useState } from "react";
import { useBoard } from "./board/useBoard.js";
import { CalmOverview } from "./board/CalmOverview.js";
import { useDiagnostics } from "./board/diagnosticsPref.js";
import { useMissionSnapshot } from "./board/useMissionSnapshot.js";
import { actualLifecycle, fieldPulse, modelNodes, type ActualExecution } from "./orbital.js";
import { MissionActivity, SystemOverview } from "./board/Overview.js";
import { MissionShell } from "./shell/MissionShell.js";
import { Inspector, type Snapshot } from "./board/Inspector.js";
import { OrbitalField, type Satellite } from "./board/OrbitalField.js";
import { TaskRegister, type Filter } from "./board/TaskRegister.js";
import { executionRead, missionState, overviewGroup, type Mission } from "./board/execution.js";

const terminal = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const rank = (t: Mission) => { const group = overviewGroup(t); return group === "needs-you" ? 0 : group === "running" ? 1 : terminal.has(t.state) ? 3 : 2; };
const MAX_BODIES = 8;

export function OrbitalBoard({
  onOpen,
  active = true,
}: {
  onOpen: (id: string) => void;
  active?: boolean;
}) {
  const [revision, setRevision] = useState(0);
  const { tasks, assistants, cooldowns, error, loading, unavailable } = useBoard(revision, active);
  const [pendingSelection, setPendingSelection] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [inspected, setSnapshot] = useState<Snapshot | null>(null);
  const [diagnostics, setDiagnostics] = useDiagnostics();
  const [focusRequest, setFocusRequest] = useState(0);
  const onSnapshot = useCallback((s: Snapshot | null) => {
    setSnapshot(s);
  }, []);
  // The toggle sits in the header while diagnostics are open (so nothing adds height above them)
  // and below the mission list while they are closed; keep keyboard focus on it when it moves.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [toggled, setToggled] = useState(false);
  useEffect(() => { if (toggled) { toggleRef.current?.focus(); setToggled(false); } }, [toggled, diagnostics]);

  const visible = tasks.filter(
    (t) =>
      (filter === "all" ||
        (filter === "attention"
          ? overviewGroup(t) === "needs-you"
          : !terminal.has(t.state))) &&
      `${t.goal} ${t.id}`.toLowerCase().includes(query.toLowerCase()),
  ).sort((a, b) => rank(a) - rank(b));
  const current = pendingSelection && !tasks.some(t => t.id === pendingSelection)
    ? undefined : visible.find((t) => t.id === selected) ?? visible[0];
  const bodies = visible.slice(0, MAX_BODIES);
  if (current && !bodies.some((t) => t.id === current.id)) bodies[bodies.length - 1] = current;
  // Calm mode reads the selected mission itself; with diagnostics open the Inspector owns that read.
  const { snapshot: calmSnapshot, error: calmError } = useMissionSnapshot(!diagnostics && active ? current?.id ?? null : null, revision);
  const snapshot = diagnostics ? inspected : calmError ? null : calmSnapshot;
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

  const diagnosticsToggle = <section className={`diagnostics-toggle${diagnostics ? "" : " diagnostics-toggle-below"}`} aria-label="Diagnostics">
    <button ref={toggleRef} type="button" className="btn" aria-expanded={diagnostics} aria-controls="overview-diagnostics"
      title="Execution field, routing decision, quota, waits and the full mission register"
      onClick={() => { if (diagnostics) { setFilter("all"); setQuery(""); } setDiagnostics(!diagnostics); setToggled(true); }}>
      {diagnostics ? "Hide diagnostics" : "Show diagnostics"}
    </button>
  </section>;

  return (
    <div className="orbital-workspace">
      <div className="board-head">
        <div>
          <span className="eyebrow">Overview</span>
          <h1>Overview</h1>
          <p>What needs you, and what is running.</p>
        </div>
        {diagnostics && diagnosticsToggle}
      </div>
      {!diagnostics && <CalmOverview tasks={visible} current={current} snapshot={forCurrent ? snapshot : null} pulse={pulse}
        loading={loading} error={error} onSelect={id => { setFilter("all"); setQuery(""); setSelected(id); }}
        onOpen={onOpen} onNewMission={() => setFocusRequest(n => n + 1)}
        onShowAll={() => setDiagnostics(true)} />}
      {!diagnostics && diagnosticsToggle}
      <MissionShell active={active} focusRequest={focusRequest} selected={current ?? null} snapshot={forCurrent ? snapshot : null}
        onOpen={() => current && onOpen(current.id)}
        onChanged={() => setRevision(r => r + 1)}
        onStarted={id => { setPendingSelection(id); setFilter("all"); setQuery(""); setSelected(id); setRevision(r => r + 1); }} />
      {error && (
        <p role="alert" className="error">
          Task refresh failed: {error}. {tasks.length ? "Showing the last successful snapshot." : "No task data available."}
        </p>
      )}
      {!!unavailable.length && <p role="status" className="error">Unavailable reads: {unavailable.join(", ")}. Provider and approval visibility may be incomplete.</p>}
      {diagnostics && <div id="overview-diagnostics" className="overview-diagnostics">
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
                : "Describe a goal above. The router previews which assistant it would choose, and why, before anything runs."}
            </p>
          </section>
        )}
        <MissionActivity tasks={tasks} selectedId={current?.id ?? null} snapshot={forCurrent ? snapshot : null}
          loading={loading} error={error} onSelect={(id) => { setFilter("all"); setQuery(""); setSelected(id); }} />
        <section className="orbital-map" aria-label="Task orbital map">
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
