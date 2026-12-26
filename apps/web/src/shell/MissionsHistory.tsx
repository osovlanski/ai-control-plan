import { useBoard } from "../board/useBoard.js";
import { MissionHistory } from "./MissionHistory.js";
import type { Route } from "./routes.js";

/** The history column of every Missions page, fed by the shared board read. */
export function MissionsHistory({ route, workspace, open, sheet, listsRevision, onClose }: {
  route: Extract<Route, { screen: "shell" | "ideas" | "scheduled" }>;
  workspace: string | null; open: boolean; sheet: boolean; listsRevision: number; onClose: () => void;
}) {
  const { tasks, error, loading } = useBoard(0, true);
  return <MissionHistory tasks={tasks} loading={loading} error={error} workspace={workspace} open={open} sheet={sheet} onClose={onClose} listsRevision={listsRevision}
    taskId={route.screen === "shell" ? route.taskId : undefined} view={route.screen === "shell" ? "conversations" : route.screen}
    ideaId={route.screen === "ideas" ? route.ideaId : undefined} scheduleId={route.screen === "scheduled" ? route.scheduleId : undefined} />;
}
