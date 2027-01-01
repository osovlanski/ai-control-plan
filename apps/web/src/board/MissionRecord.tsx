import { useState } from "react";
import { modelIdentityView, nextStep, observedModel, resourceNextStep, verificationFromEvent, waitKindLabel, actualLifecycle } from "../orbital.js";
import { VerificationChecks, VerificationVerdict } from "../VerificationChecks.js";
import { AssistantEligibility, QuotaReadout, ContextReadout, ModelRecommendationReadout, DecisionSummary, ScheduleQueueReadout } from "./readouts.js";
import { executionRead, missionState, type Mission } from "./execution.js";
import { WorkspaceCompositionPanel } from "../TaskDetail.js";
import type { Snapshot } from "./useMissionSnapshot.js";

const TABS = ["execution", "decision", "context", "schedule", "quota"] as const;

/** Everything the plane recorded about one mission: its runs, why it was routed so, its context, its waits and the limit checks. */
export function MissionRecord({ task, snapshot }: { task: Mission; snapshot: Snapshot }) {
  const [tab, setTab] = useState<typeof TABS[number]>("execution");
  const [compositionOpen, setCompositionOpen] = useState(false);
  const [runId, setRunId] = useState("");
  const { detail } = snapshot;
  const run = detail.runs.find((r) => r.id === runId) ?? detail.runs.at(-1);
  const session = snapshot.sessions.find((s) => s.sessionId === run?.id);
  const assistant = snapshot.assistants.find((a) => a.id === run?.assistant_id);
  // This run's latest recorded verification evidence, read as the plane wrote it.
  const verification = snapshot.events.filter((e) => e.run_id === run?.id).map(verificationFromEvent).filter((v) => v !== null).at(-1) ?? null;
  // Persisted provider evidence, falling back to this run's own start event for rows written before K7. Never the requested selector.
  const identity = modelIdentityView(run?.modelIdentity, observedModel(snapshot.events, run?.id));
  const latestRun = detail.runs.at(-1);
  const currentExecution = executionRead(detail, snapshot.sessions);
  const effectiveState = missionState({ state: detail.state, execution: currentExecution });
  const routing = snapshot.routing.at(-1);
  const wait = detail.wait;
  const resourceWait = detail.resourceWait ?? null;
  const resourceClaim = detail.resourceClaim ?? null;
  const schedulerEnabled = detail.schedulerEnabled !== false;

  const routingSummary = (
    <dl className="decision-strip" aria-label="Decision summary">
      <div>
        <dt>Decided</dt>
        <dd>
          {latestRun ? (
            <>
              Last run on <span className="mono">{latestRun.assistant_id}</span>
            </>
          ) : routing?.chosen ? (
            <>
              Route to <span className="mono">{routing.chosen}</span>
            </>
          ) : routing ? (
            "No eligible assistant"
          ) : (
            "Not routed yet"
          )}
        </dd>
      </div>
      <div>
        <dt>Because</dt>
        <dd>
          {routing ? (
            <>
              <span className="mono">{routing.explanation.ruleFired}</span>
              {routing.explanation.userOverride ? " · operator override" : ""}
            </>
          ) : wait ? (
            wait.reason
          ) : (
            "No routing decision recorded"
          )}
        </dd>
      </div>
      <div>
        <dt>Next</dt>
        <dd>
          {nextStep({
            state: effectiveState,
            wait,
            schedulerEnabled,
            assistant: currentExecution.assistants.join(", ") || undefined,
            pauseKind: (detail as { pause_kind?: string | null }).pause_kind,
            resourceWait,
          })}
        </dd>
      </div>
    </dl>
  );

  return <>
    <p className="record-id"><code className="task-id">{task.id}</code></p>
    {routing?.explanation.modelRecommendation && <DecisionSummary recommendation={routing.explanation.modelRecommendation} actual={{
      assistantId: latestRun?.assistant_id ?? routing.chosen ?? null, running: currentExecution.assistants.length > 0, lifecycle: actualLifecycle(missionState(task)),
    }} />}
    {routingSummary}
    <div className="inspector-tabs" role="group" aria-label="Inspector sections">
      {TABS.map((t) => <button key={t} type="button" aria-pressed={tab === t} onClick={() => setTab(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>)}
    </div>
      {tab === "execution" && (
        <div className="inspector-content">
          {session && (
            <p
              className={
                session.sessionState === "AWAITING_APPROVAL" ? "tone-human" : ""
              }
            >
              Session: <strong>{session.sessionState}</strong>
              {session.sessionState === "AWAITING_APPROVAL"
                ? " · Approval required; open task controls to review."
                : session.sessionState === "VERIFYING"
                  ? " · Verification in progress; task outcome is separate."
                  : ""}
            </p>
          )}
          {detail.runs.length > 0 && (
            <label className="run-select">
              Run{" "}
              <select
                value={run?.id}
                onChange={(e) => setRunId(e.target.value)}
              >
                {detail.runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.assistant_id} · {r.id} · {r.state}
                  </option>
                ))}
              </select>
            </label>
          )}
          {/* Persisted provider evidence first; the event stream is the
              fallback for runs recorded before the identity columns existed. */}
          <dl className="identity-grid">
            <div>
              <dt>Harness / assistant</dt>
              <dd className="mono">{run?.assistant_id ?? "Not started"}</dd>
            </div>
            <div>
              <dt>Provider adapter</dt>
              <dd>{assistant?.provider ?? "Unknown"}</dd>
            </div>
            <div>
              <dt>Requested model</dt>
              <dd className="mono">{identity.requested}</dd>
            </div>
            <div>
              <dt>Served model</dt>
              {/* Unknown is a legitimate answer, not a failure: it is muted, not
                  styled as an error. */}
              <dd className={identity.servedKnown ? "mono" : "muted"}>{identity.served}</dd>
            </div>
            <div>
              <dt>Serving provider</dt>
              <dd>{identity.servingProvider ?? assistant?.provider ?? "Unknown"}</dd>
            </div>
          </dl>
          <p className="fine-print">
            Requested and served identity are separate facts. Served identity comes
            only from this run’s own provider evidence — never from today’s aliases
            or catalog.
          </p>
          {verification && (
            <>
              <h3>Verification</h3>
              <p>
                Verification <VerificationVerdict verification={verification} />
              </p>
              <VerificationChecks verification={verification} />
            </>
          )}
          <h3>Recent run activity</h3>
          <ol className="event-list">
            {snapshot.events
              .filter((e) => e.run_id === run?.id)
              .slice(-3)
              .reverse()
              .map((e) => (
                <li key={`${e.run_id}-${e.seq}`}>
                  <time>
                    {new Date(e.ts).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </time>
                  <div>
                    <strong>{e.type}</strong>
                    <span dir="auto">{e.summary}</span>
                  </div>
                </li>
              ))}
          </ol>
          {!snapshot.events.some((e) => e.run_id === run?.id) && (
            <p className="fine-print">No recorded events for this run.</p>
          )}
        </div>
      )}
      {tab === "decision" && (
        <div className="inspector-content">
          <details className="decision-evidence">
            <summary>Routing and model evidence</summary>
            {routing?.explanation.modelRecommendation ? routingSummary : null}
            <h3>Recorded task routing</h3>
            <p>
              {routing
                ? `The router selected ${routing.chosen ?? "no eligible assistant"} using ${routing.explanation.ruleFired}.`
                : "No routing decision recorded."}
            </p>
            {routing && (
              <>
                <p className="fine-print">
                  {new Date(routing.at).toLocaleString()} · Latest task decision;
                  not a per-run CompositionDecision.
                </p>
                {routing.explanation.userOverride && (
                  <p>User override: {routing.explanation.userOverride}</p>
                )}
                {routing.explanation.tieBreaker && (
                  <p>Tie-break: {routing.explanation.tieBreaker}</p>
                )}
                <AssistantEligibility candidates={routing.explanation.candidates} />
              </>
            )}
            <ModelRecommendationReadout
              recommendation={routing?.explanation.modelRecommendation}
            />
          </details>
          <details onToggle={(e) => setCompositionOpen(e.currentTarget.open)}>
            <summary>Composition</summary>
            {/* Mounted on open: check the workspace capability before reading composition. */}
            {compositionOpen && (
              <WorkspaceCompositionPanel taskId={task.id} runs={detail.runs}
                refreshKey={`${detail.state}:${detail.runs.length}`} />
            )}
          </details>
        </div>
      )}
      {tab === "context" && (
        <div className="inspector-content">
          <h3>Context</h3>
          <ContextReadout context={snapshot.context} />
        </div>
      )}
      {tab === "schedule" && (
        <div className="inspector-content">
          <h3>Its wait</h3>
          {wait ? (
            <>
          <dl className="identity-grid">
                <div>
                  <dt>Wait kind</dt>
                  <dd>{waitKindLabel(wait)}</dd>
                </div>
                <div>
                  <dt>Condition state</dt>
                  <dd>
                    {wait.state} · generation {wait.generation}
                  </dd>
                </div>
                <div>
                  <dt>Next eligible time</dt>
                  <dd>
                    <time dateTime={wait.notBefore}>
                      {new Date(wait.notBefore).toLocaleString()}
                    </time>
                  </dd>
                </div>
                <div>
                  <dt>Automatic wakes used</dt>
                  <dd>{wait.autoWakes ?? 0}</dd>
                </div>
                <div>
                  <dt>Checkpoint anchor</dt>
                  <dd>
                    {wait.checkpointId
                      ? `${wait.checkpointId.slice(0, 12)} — continuation resumes from here`
                      : "None — fresh start on wake"}
                  </dd>
                </div>
                <div>
                  <dt>Wait subjects</dt>
                  <dd>
                    {wait.kind === "dependency"
                      ? `${wait.dependsOn?.join(", ") || "—"} · on failure: ${wait.onDependencyFailure ?? "wait-input"}`
                      : wait.kind === "resource"
                        ? `${wait.resource ?? "—"} · ${wait.units ?? 1} unit(s)`
                        : wait.assistants?.join(", ") || "—"}
                  </dd>
                </div>
              </dl>
              {(resourceWait || resourceClaim) && (
                <>
                  <h3>Resource slot</h3>
                  <dl className="identity-grid">
                    <div>
                      <dt>Pool</dt>
                      <dd>{resourceWait?.resource ?? resourceClaim?.resource}</dd>
                    </div>
                    <div>
                      <dt>Requested units</dt>
                      <dd>{resourceWait?.units ?? resourceClaim?.units}</dd>
                    </div>
                    <div>
                      <dt>Availability</dt>
                      <dd>
                        {!resourceWait
                          ? "Not waiting — this task holds its slot"
                          : resourceWait.capacity === undefined
                            ? "Pool not declared — capacity unknown"
                            : `${resourceWait.availableUnits} of ${resourceWait.capacity} free · ${resourceWait.claimedUnits} claimed`}
                      </dd>
                    </div>
                    <div>
                      <dt>Queue position</dt>
                      <dd>
                        {!resourceWait
                          ? "Not queued"
                          : resourceWait.queuePosition === 0
                            ? `Outside the queue · ${resourceWait.queueLength} ready ahead of it`
                            : `${resourceWait.queuePosition} of ${resourceWait.queueLength} · durable FIFO by requirement age`}
                      </dd>
                    </div>
                    <div>
                      <dt>Why waiting</dt>
                      <dd>
                        {resourceWait
                          ? `${resourceWait.blockedBy}${resourceWait.blockedReason ? ` · ${resourceWait.blockedReason}` : ""}`
                          : "not waiting"}
                      </dd>
                    </div>
                    <div>
                      <dt>Claim state</dt>
                      <dd>
                        {resourceClaim
                          ? `Holds ${resourceClaim.units} unit(s) of ${resourceClaim.resource} since ${new Date(resourceClaim.claimed_at).toLocaleString()}`
                          : "No slot claimed"}
                      </dd>
                    </div>
                  </dl>
                  {resourceWait && <p className="fine-print">{resourceNextStep(resourceWait)}</p>}
                </>
              )}
              <p className="fine-print">
                Reason: {wait.reason} · Routing happens at wake, not now. The
                map position is an index, not this time.
              </p>
              {!schedulerEnabled && (
                <p role="status" className="error">
                  Automatic scheduling is disabled for this workspace. The task
                  stays waiting until an operator uses Run now.
                </p>
              )}
              {!!wait.blockers?.length && (
                <>
                  <h3>Quota blocker evidence</h3>
                  <ul className="candidate-list">
                    {wait.blockers.map((b, i) => (
                      <li key={i}>
                        <strong>{b.assistantId}</strong>
                        <span className="tone-limit">{b.kind}</span>
                        <small>
                          {b.reason} · source {b.source} · provenance{" "}
                          {b.resetProvenance}
                          {b.scope.bucket ? ` · bucket ${b.scope.bucket}` : ""}
                          {b.scope.account
                            ? ` · account ${b.scope.account}`
                            : ""}
                          {b.retryAt
                            ? ` · retry ${new Date(b.retryAt).toLocaleString()}`
                            : ""}{" "}
                          · observed{" "}
                          {new Date(b.observedAt).toLocaleString()}
                        </small>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {!!wait.history?.length && (
                <>
                  <h3>Wait history</h3>
                  <ol className="event-list">
                    {wait.history
                      .slice(-5)
                      .reverse()
                      .map((h, i) => (
                        <li key={i}>
                          <time>{new Date(h.at).toLocaleString()}</time>
                          <div>
                            <strong>
                              {h.actor} · {h.outcome}
                            </strong>
                            {h.reason && <span>{h.reason}</span>}
                          </div>
                        </li>
                      ))}
                  </ol>
                </>
              )}
            </>
          ) : (
            <p>
              It waits for nothing. A mission gets a wait when you give it a time, or when a limit stops it.
            </p>
          )}
          {!!detail.schedulerEvents?.length && (
            <>
              <h3>Scheduler events</h3>
              <ol className="event-list">
                {detail.schedulerEvents
                  .slice(-6)
                  .reverse()
                  .map((e) => (
                    <li key={e.id}>
                      <time>{new Date(e.at).toLocaleString()}</time>
                      <div>
                        <strong>{e.type}</strong>
                        {typeof e.payload.reason === "string" && (
                          <span>{e.payload.reason}</span>
                        )}
                      </div>
                    </li>
                  ))}
              </ol>
            </>
          )}
          {!!detail.dispatches?.length && (
            <p className="fine-print">
              Latest dispatch:{" "}
              {detail.dispatches.at(-1)!.phase} · origin{" "}
              {detail.dispatches.at(-1)!.origin} · path{" "}
              {detail.dispatches.at(-1)!.execution_path}
            </p>
          )}
          <h3>Recurring schedules</h3>
          <p className="fine-print"><a href="#/missions/board/scheduled">Open Scheduled missions</a> for every schedule, its next run and its last mission.</p>
          <ScheduleQueueReadout />
        </div>
      )}
      {tab === "quota" && (
        <QuotaReadout
          scheduler={snapshot.scheduler}
          unavailable={snapshot.unavailable.includes("Scheduler status")}
        />
      )}
  </>;
}
