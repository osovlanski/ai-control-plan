import { useEffect, useState } from "react";
import { api, type SchedulerStatus, type TaskContext } from "./api.js";
import { ContextReadout } from "./board/readouts.js";
import { agentName } from "./agent-name.js";
import { agoText } from "./shell/agent-room.js";

const OUTCOME: Record<SchedulerStatus["probes"][number]["outcome"], string> = {
  ok: "it answered", unavailable: "it gave no answer", unauthorized: "it needs a sign-in", unsupported: "it has no way to answer",
};

/** How full the agent's context is, and when Agentic OS last asked this mission's agents what they have left. Read when it is opened. */
export function TaskRoom({ taskId, assistants }: { taskId: string; assistants: readonly string[] }) {
  const [read, setRead] = useState<{ context: TaskContext | null; scheduler: SchedulerStatus | null } | null>(null);
  useEffect(() => {
    let disposed = false;
    void Promise.all([api.taskContext(taskId).catch(() => null), api.schedulerStatus().catch(() => null)])
      .then(([context, scheduler]) => { if (!disposed) setRead({ context, scheduler }); });
    return () => { disposed = true; };
  }, [taskId]);
  if (!read) return <p role="status">Reading…</p>;
  return <>
    <ContextReadout context={read.context} />
    <LimitChecks scheduler={read.scheduler} assistants={assistants} />
  </>;
}

/** The idle checks of the agents that worked on this mission. The limits an agent reported while it worked are in the log. */
export function LimitChecks({ scheduler, assistants }: { scheduler: SchedulerStatus | null; assistants: readonly string[] }) {
  if (!scheduler) return <p role="status" className="error">The limit checks can't be read now.</p>;
  if (!scheduler.probesEnabled) return <p className="fine-print">Agentic OS doesn't check agents' limits between missions here. What they report while they work is in the log, under Time.</p>;
  const probes = scheduler.probes.filter(p => assistants.includes(p.assistantId));
  if (!probes.length) return <p className="fine-print">Limits were not checked between missions yet.</p>;
  return <ul className="fine-print" aria-label="Limit checks">{probes.map(p => <li key={p.assistantId}>
    {agentName(p.assistantId)}'s limits were last checked {agoText(p.attemptedAt)}: {OUTCOME[p.outcome]}{p.detail ? `. ${p.detail}` : "."}</li>)}</ul>;
}
