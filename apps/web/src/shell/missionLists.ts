import { useEffect, useState } from "react";
import type { MissionIdea, MissionIdeaStage } from "@agent-plane/core";
import { api } from "../api.js";
import { describeCron, partitionSchedules } from "./schedule-view.js";

export type HistoryView = "conversations" | "ideas" | "scheduled";
export interface ListedSchedule { key: string; id: string; goal: string; when: string }

const STAGES: Record<MissionIdeaStage, string> = { idea: "Idea", needs_clarification: "Needs clarification", ready_to_plan: "Ready to plan" };
export const describeIdeaStage = (stage: MissionIdeaStage) => STAGES[stage];

/** The enabled schedules, soonest first, one row for identical copies: the order of the page beside the list. */
export function listedSchedules(rows: Parameters<typeof partitionSchedules>[0]): ListedSchedule[] {
  return partitionSchedules(rows).active.map(g => ({ key: g.key, id: g.members[0]!.scheduleId, goal: g.goal, when: describeCron(g.cron) ?? "Custom schedule" }));
}

interface Lists { ideas: MissionIdea[] | null; schedules: ListedSchedule[] | null; error: string | null }
const NONE: Lists = { ideas: null, schedules: null, error: null };

/** The list beside the Ideas or the Scheduled page: one read when it opens and one when `revision` changes, no polling. */
export function useMissionLists(view: HistoryView, revision: number): Lists {
  const [lists, setLists] = useState<Lists>(NONE);
  useEffect(() => {
    if (view === "conversations") return;
    let disposed = false;
    const keep = (next: Partial<Lists>) => { if (!disposed) setLists(now => ({ ...now, error: null, ...next })); };
    (view === "ideas" ? api.missionIdeas().then(ideas => keep({ ideas })) : api.schedules().then(rows => keep({ schedules: listedSchedules(rows) })))
      .catch((e: unknown) => keep({ error: e instanceof Error ? e.message : String(e) }));
    return () => { disposed = true; };
  }, [view, revision]);
  return lists;
}
