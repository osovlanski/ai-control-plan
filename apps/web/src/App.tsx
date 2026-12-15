import { useEffect, useRef, useState } from "react";
import { api, type SchedulerStatus, type Workspace } from "./api.js";
import { TaskDetail } from "./TaskDetail.jsx";
import { OrbitalBoard } from "./OrbitalBoard.js";
import { onAuthExpired } from "./auth.js";
import { StandaloneShell } from "./shell/StandaloneShell.js";
import type { NewTaskDraftHandle } from "./NewTask.js";
import { MissionIdeas } from "./shell/MissionIdeas.js";
import { Catalog } from "./shell/Agents.js";
import { ApplicationWorkspace } from "./shell/ApplicationWorkspace.js";
import { MISSION_IDEAS_PATH, NAVIGATION, navigationScreen, readRoute, useShellRoute } from "./shell/routes.js";
import { ShellView } from "./shell-view/ShellView.js";
import { useOverviewView } from "./shell-view/viewMode.js";
import { About } from "./shell/About.js";
import { WorkspaceFrame } from "./shell/WorkspaceFrame.js";

/** Scheduler ownership as the system health signal — read, never inferred. */
function SystemHealth() {
  const [status, setStatus] = useState<SchedulerStatus | null | "unavailable">(null);
  useEffect(() => {
    const load = () => api.schedulerStatus().then(setStatus).catch(() => setStatus("unavailable"));
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);
  const tone =
    status === null ? "neutral" : status === "unavailable" ? "limit" : status.armed ? "active" : status.enabled ? "neutral" : "human";
  return (
    <div className={`os-health tone-${tone}`} role="status">
      <i />
      {status === null ? (
        "Reading scheduler"
      ) : status === "unavailable" ? (
        "Scheduler status unavailable"
      ) : (
        <>
          <b>{status.armed ? "Scheduler armed" : status.enabled ? "Scheduler idle" : "Scheduler disabled"}</b>
          <span>
            {status.dueConditions} due · {status.openDispatches} open
          </span>
        </>
      )}
    </div>
  );
}

export function App() {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [rawRoute] = useShellRoute();
  // Keep the legacy route and normalize the `#/mission` alias at the application boundary.
  const route = rawRoute.key === "mission" || rawRoute.key.startsWith("mission/")
    ? readRoute(`#/shell${rawRoute.key.slice("mission".length)}`) : rawRoute;
  const [view, setView] = useOverviewView();
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const main = useRef<HTMLElement>(null);
  const shellDraft = useRef<NewTaskDraftHandle>(null);
  const focusShellDraft = useRef(false);
  const previousRoute = useRef(readRoute().key);
  const current = navigationScreen(route);
  const label = [...NAVIGATION.primary, ...NAVIGATION.system].find(n => n.screen === current)?.label ?? "Page unavailable";
  useEffect(() => {
    document.documentElement.classList.toggle("shell-overview", route.screen === "overview" && view === "shell");
    return () => document.documentElement.classList.remove("shell-overview");
  }, [route.screen, view]);

  useEffect(() => onAuthExpired(() => setExpired(true)), []);
  useEffect(() => {
    let disposed = false;
    api.workspace().then(w => { if (!disposed) setWorkspace(w); })
      .catch((e: Error) => { if (!disposed) setError(e.message); });
    return () => { disposed = true; };
  }, []);
  useEffect(() => {
    document.title = `${label} · Agentic OS`;
    let focusTimer: number | undefined;
    if (previousRoute.current !== route.key) {
      previousRoute.current = route.key;
      // Let browser history restore its saved focus before moving focus into
      // the new route. On back/forward navigation, focusing synchronously
      // here can be overwritten by the browser's later focus restoration.
      focusTimer = window.setTimeout(() => {
        main.current?.focus();
        window.scrollTo(0, 0);
        if (focusShellDraft.current && route.key === "shell") {
          focusShellDraft.current = false;
          shellDraft.current?.focusGoal();
        }
      });
    } else if (focusShellDraft.current && route.key === "shell") {
      focusShellDraft.current = false;
      shellDraft.current?.focusGoal();
    }
    return () => { if (focusTimer !== undefined) window.clearTimeout(focusTimer); };
  }, [route.key, label]);

  if (expired) return <div className="os-expired">
    <h1>Session expired — re-open with <code>pnpm --filter @agent-plane/api open</code></h1>
  </div>;
  return <WorkspaceFrame route={route} label={label} main={main} topbar={<>
    {route.screen === "overview" && <div className="overview-toggle" role="group" aria-label="Overview view">
      <button type="button" aria-pressed={view === "orbit"} onClick={() => setView("orbit")}>Orbit</button>
      <button type="button" aria-pressed={view === "shell"} onClick={() => setView("shell")}>Shell</button>
    </div>}
    {workspace && <span className="os-workspace">{workspace.workspace}</span>}
    <SystemHealth />
  </>}>
    {error && <p className="error" role="alert">Workspace unavailable: {error}</p>}
    {/* Retain private in-memory drafts while navigating applications. */}
    <div hidden={route.screen !== "overview" || view !== "orbit"}>
      <OrbitalBoard active={route.screen === "overview" && view === "orbit"} onOpen={taskId => { window.location.hash = `/missions/${encodeURIComponent(taskId)}`; }} />
    </div>
    {route.screen === "overview" && view === "shell" && <ShellView active workspace={workspace?.workspace ?? null} repositories={workspace?.repoAllowlist ?? []}
      onOpen={taskId => { window.location.hash = `/missions/${encodeURIComponent(taskId)}`; }} />}
    {((route.screen === "shell" && !route.taskId) || route.screen === "ideas") &&
      <nav className="mission-views" aria-label="Mission views">
        <a href="#/shell" aria-current={route.screen === "shell" ? "page" : undefined}>Conversations</a>
        <a href={`#/${MISSION_IDEAS_PATH}`} aria-current={route.screen === "ideas" ? "page" : undefined}>Ideas</a>
      </nav>}
    {route.screen === "ideas" && <MissionIdeas key={route.key} ideaId={route.ideaId} onOpenInShell={(goal, constraints, sourceIdea) => {
      const result = shellDraft.current?.loadDraft(goal, constraints, sourceIdea) ?? "busy";
      if (result === "opened") {
        focusShellDraft.current = true;
        window.location.hash = "/shell";
      }
      return result;
    }} />}
    <div hidden={route.screen !== "shell"}><StandaloneShell draftHandle={shellDraft} active={route.screen === "shell"}
      taskId={route.screen === "shell" ? route.taskId : undefined} /></div>
    {route.screen === "mission" && <TaskDetail key={route.taskId} taskId={route.taskId}
      onBack={() => { window.location.hash = `/shell/${encodeURIComponent(route.taskId)}`; }} />}
    {route.screen === "agents" && <><div className="application-heading"><h1>Agents</h1>
      <p>Runtime setup, provider evidence and conformance. Missions route automatically.</p></div><Catalog /></>}
    {route.screen === "about" && <About />}
    {route.screen !== "overview" && route.screen !== "mission" && route.screen !== "shell" && route.screen !== "agents" && route.screen !== "about" && route.screen !== "ideas" &&
      <ApplicationWorkspace screen={route.screen} workspace={workspace} />}
  </WorkspaceFrame>;
}
