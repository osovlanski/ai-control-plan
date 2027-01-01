/**
 * API 2.60: a part of a split mission that the plane held, because the part it builds on finished without changing
 * a file. Usually that agent stopped with a question, so its answer is one click away and starting is still possible.
 */
import { useEffect, useState } from "react";
import { StartRound } from "./TaskReviews.js";
import { api, type TaskDetail } from "./api.js";
import { MissionNote } from "./shell/MissionNote.js";

/**
 * The owner's own wait replaces the dependency, and run-now starts it at once. Its time is a minute away so the plane's
 * timer does not race run-now, and close enough that the start they confirmed still happens if that second call is lost.
 */
export async function startAnyway(taskId: string) {
  const wait = await api.attachWait(taskId, { kind: "time", notBefore: new Date(Date.now() + 60_000).toISOString(), reason: "Started by its owner" });
  await api.runNow(taskId, wait.generation);
}

type Held = Pick<TaskDetail, "id" | "state" | "pause_kind" | "wait">;

/** Pure: whether the plane held this part for want of work to build on. */
export const isHeldPart = (t: Pick<Held, "state" | "pause_kind">): boolean => t.state === "WAITING_INPUT" && t.pause_kind === "dependency_unchanged";

export function HeldPart({ task, onStarted }: { task: Held; onStarted: () => void }) {
  if (!isHeldPart(task)) return null;
  const before = task.wait?.dependsOn?.[0];
  return <div className="held-part"><MissionNote sign="you" label="Why it did not start" lead="It did not start." rest={<>
    The part before it finished without changing any file.{before && <>{" "}<a href={`#/missions/${encodeURIComponent(before)}`}>Read what its agent said</a></>}</>}>
    <StartRound label="Start it anyway" secondary note="It uses quota, and the parts after it follow by themselves." onStarted={onStarted}
      run={() => startAnyway(task.id)} />
  </MissionNote></div>;
}

/** The list of parts knows only a state, so a part that waits for the person is read once to say why. */
export function HeldPartOf({ taskId, onStarted }: { taskId: string; onStarted: () => void }) {
  const [task, setTask] = useState<Held | null>(null);
  useEffect(() => {
    let active = true;
    void api.task(taskId).then((t) => { if (active) setTask(t); }).catch(() => undefined);
    return () => { active = false; };
  }, [taskId]);
  return task && <HeldPart task={task} onStarted={onStarted} />;
}
