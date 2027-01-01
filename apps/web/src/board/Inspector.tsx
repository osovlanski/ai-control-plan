import { useCallback, useEffect, useState } from "react";
import { api } from "../api.js";
import { failureWhy, useRunResult } from "../failure-why.js";
import { goalTitle } from "../goal-title.js";
import { describeState, nextStep, pulseGroup } from "../orbital.js";
import { agentName } from "../shell/chat-turn.js";
import { HowAgents, HowRows } from "../shell/HowItGotHere.js";
import { missionHow } from "../shell/mission-how.js";
import { MissionState } from "../ui.jsx";
import { WaitingSummary } from "../WaitingSummary.js";
import { Bead } from "./Bead.js";
import { executionRead, missionState, type Mission } from "./execution.js";
import { MissionRecord } from "./MissionRecord.js";
import { useMissionRecord } from "./overviewMode.js";
import { useMissionSnapshot, type Snapshot } from "./useMissionSnapshot.js";

export type { Snapshot } from "./useMissionSnapshot.js";

/**
 * The selected mission beside Orbit and Processes: how it stands, what it waits for with the buttons for that, and the same
 * lines as How it got here, for every agent. Everything the plane recorded is folded under it, and stays open once opened.
 */
export function Inspector({ task, onOpen, onSnapshot }: {
  task: Mission;
  onOpen: () => void;
  /** Lets the field light the assistant that is executing this mission. */
  onSnapshot?: (s: Snapshot | null) => void;
}) {
  const [nonce, setNonce] = useState(0);
  const { snapshot, error } = useMissionSnapshot(task.id, nonce);
  const [recordOpen, setRecordOpen] = useMissionRecord();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    // A failed refresh is not evidence that the previous owner still executes.
    onSnapshot?.(error ? null : snapshot);
  }, [snapshot, error, onSnapshot]);
  const detail = snapshot?.detail;
  const execution = snapshot ? executionRead(snapshot.detail, snapshot.sessions) : undefined;
  const state = detail ? missionState({ state: detail.state, execution }) : missionState(task);
  const pauseKind = (detail as { pause_kind?: string | null } | undefined)?.pause_kind;
  const how = snapshot ? missionHow(snapshot) : null;
  const lastRun = detail?.runs.at(-1);
  const failed = state === "FAILED";
  const result = useRunResult(lastRun?.id, failed);
  const failure = failed && snapshot ? failureWhy(result, snapshot.events, lastRun?.id, detail?.attachedApps) : null;
  const wait = detail?.wait?.state === "active" && state === "WAITING_RESOURCE" ? detail.wait : null;
  const enabled = detail?.schedulerEnabled !== false;
  // What comes next is news only while it is not over; a wait has its own sentence.
  const next = !detail || wait || ["COMPLETED", "CANCELLED"].includes(state) || failure ? null
    : nextStep({ state, wait: detail.wait, schedulerEnabled: enabled, assistant: execution?.assistants.map(agentName).join(", ") || undefined, pauseKind, resourceWait: detail.resourceWait ?? null });

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="inspector" aria-label="Selected task inspector">
      <header>
        <Bead group={pulseGroup(state)} />
        <div><h2 dir="auto" title={task.goal}>{goalTitle(task.goal)}</h2>{next && <p>{next}</p>}</div>
        <MissionState state={state} label={describeState(state, pauseKind).label} />
        <button type="button" className="btn" onClick={onOpen}>Open all</button>
      </header>
      {error && <p role="alert" className="error">This mission can't be read now: {error}.{snapshot ? " This is how it was the last time." : ""}</p>}
      {!snapshot && !error && <p role="status" className="status-line">Reading this mission…</p>}
      {!!snapshot?.unavailable.length && <p role="status" className="error">Unavailable reads: {snapshot.unavailable.join(", ")}.</p>}
      {wait && <WaitingSummary wait={wait} enabled={enabled} started={!!lastRun} resourceWait={detail!.resourceWait ?? null}>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act(() => api.runNow(task.id, wait.generation))}>Run now</button>
        <button type="button" className="btn" disabled={busy} onClick={() => void act(() => api.attachWait(task.id, {
          kind: "time", notBefore: new Date(Date.now() + 10 * 60_000).toISOString(), reason: "Operator replaced the wait (+10 min)",
        }))}>In 10 minutes</button>
        <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void act(() => api.cancel(task.id))}>Cancel mission</button>
      </WaitingSummary>}
      {actionError && <p role="alert" className="error">{actionError}</p>}
      {how && (how.agents.length > 0 || how.rows.length > 0) && <div className="inspector-how">
        <HowAgents agents={how.agents} failure={failure} />
        {how.rows.length > 0 && <HowRows rows={how.rows} />}
      </div>}
      {snapshot && <details className="task-fold inspector-record" open={recordOpen} onToggle={e => setRecordOpen(e.currentTarget.open)}>
        <summary>The whole record</summary>
        {recordOpen && <div className="task-fold-body"><MissionRecord task={task} snapshot={snapshot} /></div>}
      </details>}
    </section>
  );
}
