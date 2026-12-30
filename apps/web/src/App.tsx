import { useEffect, useRef, useState } from "react";
import { api, type Workspace } from "./api.js";
import { TaskDetail } from "./TaskDetail.jsx";
import { OrbitalBoard } from "./OrbitalBoard.js";
import { onAuthExpired } from "./auth.js";
import { StandaloneShell } from "./shell/StandaloneShell.js";
import type { NewTaskDraftHandle } from "./NewTask.js";
import { MissionIdeas } from "./shell/MissionIdeas.js";
import { ScheduledMissions } from "./shell/ScheduledMissions.js";
import { Apps } from "./shell/Apps.js";
import { Tools } from "./shell/Tools.js";
import { Health } from "./shell/Health.js";
import { Memory } from "./shell/Memory.js";
import { Usage } from "./shell/Usage.js";
import { Discover } from "./shell/Discover.js";
import { Instructions } from "./shell/Instructions.js";
import { Catalog } from "./shell/Agents.js";
import { ApplicationWorkspace } from "./shell/ApplicationWorkspace.js";
import { MissionsHistory } from "./shell/MissionsHistory.js";
import { MissionsLead } from "./shell/MissionsLead.js";
import { useHistoryPanel } from "./shell/historyPanel.js";
import { readRoute, screenLabel, useShellRoute } from "./shell/routes.js";
import { ShellView } from "./shell-view/ShellView.js";
import { useOverviewMode, useProcessNumbers } from "./board/overviewMode.js";
import { OverviewHeader } from "./board/OverviewHeader.js";
import { About } from "./shell/About.js";
import { Settings } from "./shell/Settings.js";
import { WorkspaceFrame } from "./shell/WorkspaceFrame.js";
import { NeedsYouBadge } from "./shell/NeedsYouBadge.js";

export function App() {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [rawRoute] = useShellRoute();
  // Keep the legacy route and normalize the `#/mission` alias at the application boundary.
  const route = rawRoute.key === "mission" || rawRoute.key.startsWith("mission/")
    ? readRoute(`#/shell${rawRoute.key.slice("mission".length)}`) : rawRoute;
  const [mode, setMode] = useOverviewMode();
  const [numbers, toggleNumbers] = useProcessNumbers();
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const main = useRef<HTMLElement>(null);
  const shellDraft = useRef<NewTaskDraftHandle>(null);
  const focusShellDraft = useRef(false);
  const previousRoute = useRef(readRoute().key);
  const label = screenLabel(route);
  // Every Missions page shares the history: closed on the home until you open it, beside an open mission.
  const missions = route.screen === "shell" || route.screen === "ideas" || route.screen === "scheduled";
  const home = route.screen === "shell" && !route.taskId;
  const history = useHistoryPanel(home ? "home" : "work", route.key);
  const [ideas, setIdeas] = useState(0);
  // The name keys this browser's pins; "" when it could not be read, null while it is.
  const workspaceName = workspace ? workspace.workspace ?? "" : error ? "" : null;
  const showHistory = (open: boolean) => {
    history.setOpen(open);
    // The button you pressed is gone: its pair takes the focus.
    window.setTimeout(() => document.querySelector<HTMLElement>(open ? ".shell-history-close" : ".missions-history-open")?.focus());
  };
  // Missions is where a mission is written: the Overview sends you there with the caret in the goal.
  const newMission = () => {
    focusShellDraft.current = true;
    window.location.hash = "/shell";
  };
  const openMission = (taskId: string) => { window.location.hash = `/missions/${encodeURIComponent(taskId)}`; };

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
  return <WorkspaceFrame route={route} label={label} main={main} workspace={workspace?.workspace ?? null} aside={missions && history.open && !history.phone}
    lead={missions ? <MissionsLead home={home} workspace={workspaceName} historyOpen={history.open} onHistory={() => showHistory(true)} /> : undefined} topbar={<>
    <NeedsYouBadge />
  </>}>
    {error && <p className="error" role="alert">Workspace unavailable: {error}</p>}
    {route.screen === "overview" && <OverviewHeader mode={mode} onMode={setMode} numbers={numbers} onNumbers={toggleNumbers} onNewMission={newMission} />}
    {/* Keep the board mounted so its selection survives a trip to another view. */}
    <div hidden={route.screen !== "overview" || mode === "processes"}>
      <OrbitalBoard active={route.screen === "overview" && mode !== "processes"}
        onOpen={openMission} onNewMission={newMission} />
    </div>
    {route.screen === "overview" && mode === "processes" && <ShellView active numbers={numbers} repositories={workspace?.repoAllowlist ?? []}
      onOpen={openMission} />}
    {missions && <MissionsHistory route={route} workspace={workspaceName} open={history.open} sheet={history.phone} listsRevision={ideas} onClose={() => showHistory(false)} />}
    {route.screen === "scheduled" && <ScheduledMissions active scheduleId={route.scheduleId} />}
    {route.screen === "ideas" && <MissionIdeas key={route.key} ideaId={route.ideaId} onSaved={() => setIdeas(n => n + 1)} onOpenInShell={(goal, constraints, sourceIdea) => {
      const result = shellDraft.current?.loadDraft(goal, constraints, sourceIdea) ?? "busy";
      if (result === "opened") {
        focusShellDraft.current = true;
        window.location.hash = "/shell";
      }
      return result;
    }} />}
    <div hidden={route.screen !== "shell"}><StandaloneShell draftHandle={shellDraft} active={route.screen === "shell"}
      workspace={workspaceName} taskId={route.screen === "shell" ? route.taskId : undefined} /></div>
    {route.screen === "mission" && <TaskDetail key={route.taskId} taskId={route.taskId} focusApproval={route.focus === "approval"}
      onBack={() => { window.location.hash = `/shell/${encodeURIComponent(route.taskId)}`; }} />}
    {route.screen === "apps" && <Apps />}
    {route.screen === "tools" && <Tools />}
    {route.screen === "health" && <Health />}
    {route.screen === "memory" && <Memory />}
    {route.screen === "usage" && <Usage />}
    {route.screen === "discover" && <Discover />}
    {route.screen === "instructions" && <Instructions />}
    {route.screen === "agents" && <Catalog />}
    {route.screen === "about" && <About />}
    {route.screen === "settings" && <Settings workspace={workspace} error={error} />}
    {route.screen !== "overview" && route.screen !== "mission" && route.screen !== "shell" && route.screen !== "apps" && route.screen !== "tools" && route.screen !== "health" && route.screen !== "memory" && route.screen !== "usage" && route.screen !== "discover" && route.screen !== "instructions" && route.screen !== "agents" && route.screen !== "about" && route.screen !== "ideas" && route.screen !== "scheduled" && route.screen !== "settings" &&
      <ApplicationWorkspace screen={route.screen} workspace={workspace} />}
  </WorkspaceFrame>;
}
