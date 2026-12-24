import { useEffect, useState } from "react";
import type { ModelRecommendation, Schedule, ScheduleOccurrence, ScheduleOverlap } from "@agent-plane/core";
import { api } from "../api.js";
import type { RoutingExplanation, SchedulerStatus, TaskContext } from "../api.js";
import { startPolling } from "./poll.js";
import { actualStatusLine, probeFreshness, type ActualLifecycle } from "../orbital.js";

/** K3 idle quota probe evidence, read from `/api/scheduler/status`. */
export function QuotaReadout({
  scheduler,
  unavailable,
}: {
  scheduler: SchedulerStatus | null;
  unavailable: boolean;
}) {
  return (
    <div className="inspector-content">
      <div className="section-label">
        Idle quota observation <span>K3 · Optional probe</span>
      </div>
      {unavailable || !scheduler ? (
        <p role="status" className="error">
          Scheduler status is unavailable in this read.
        </p>
      ) : !scheduler.probesEnabled ? (
        <p>
          Idle quota probes are <strong>disabled</strong> for this workspace
          (<code>scheduler.quotaProbe: false</code>). Quota evidence still comes
          from run-stream <code>limit.hit</code> events and, on a K2 quota wait,
          the blocker evidence in the Schedule tab.
        </p>
      ) : scheduler.probes.length === 0 ? (
        <p>Probes are enabled but no attempt has been recorded yet.</p>
      ) : (
        <>
          <p className="fine-print">
            One attempt per assistant per window. A probe is an observation, not
            a wake — it revalidates provider headroom before routing decides.
          </p>
          <ul className="candidate-list">
            {scheduler.probes.map((p) => (
              <li key={p.assistantId}>
                <strong>{p.assistantId}</strong>
                <span
                  className={
                    p.outcome === "ok"
                      ? "tone-complete"
                      : p.outcome === "unsupported"
                        ? "tone-neutral"
                        : "tone-limit"
                  }
                >
                  {p.outcome}
                </span>
                <small>
                  freshness {probeFreshness(p.ageMs)} ·{" "}
                  {Math.round(p.ageMs / 1000)}s ago · attempted{" "}
                  {new Date(p.attemptedAt).toLocaleString()}
                  {p.detail ? ` · ${p.detail}` : ""}
                  {p.outcome === "unsupported"
                    ? " · this provider exposes no verified idle endpoint"
                    : ""}
                </small>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="fine-print">
        Scoped bucket / account / provenance for an exhausted window surface on
        the task’s K2 quota wait (Schedule tab), tied to the wake revalidation.
      </p>
    </div>
  );
}

const kTok = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/**
 * K9 context gauge. Two truthful outcomes: KNOWN (occupancy + effective window +
 * source + freshness) or UNAVAILABLE. A percentage renders ONLY on a fresh
 * observation with a known effective window — never from an accounting total or
 * the advertised maximum. Provider auto-compaction shows as "Observed", never as
 * an Agentic OS action.
 */

/** K11 — truthful continuation state. Renders nothing until a context yield happened. */
const CONTINUATION_STOPS: Record<string, string> = {
  continuation_evidence_missing: "Continuation evidence missing",
  continuation_limit_reached: "Continuation limit reached",
  continuation_no_progress: "No progress between continuations",
  successor_immediately_critical: "Successor immediately critical",
};

function ContinuationReadout({ continuation }: { continuation: NonNullable<TaskContext["continuation"]> }) {
  const stop = continuation.waitingReason ? CONTINUATION_STOPS[continuation.waitingReason] : undefined;
  return (
    <dl className="identity-grid">
      <div>
        <dt>Context continuation</dt>
        <dd>
          {continuation.number} of {continuation.limit}
        </dd>
      </div>
      <div>
        <dt>Reason</dt>
        <dd>{continuation.reason}</dd>
      </div>
      {continuation.checkpointId && (
        <div>
          <dt>Checkpoint</dt>
          <dd className="mono">{continuation.checkpointId}</dd>
        </div>
      )}
      {continuation.predecessorSessionId && (
        <div>
          <dt>Predecessor</dt>
          <dd className="mono">{continuation.predecessorSessionId}</dd>
        </div>
      )}
      <div>
        <dt>Successor</dt>
        <dd className={continuation.successorSessionId ? "mono" : "muted"}>
          {continuation.successorSessionId ?? "pending"}
        </dd>
      </div>
      {stop && (
        <div>
          <dt>Waiting for you</dt>
          <dd className="tone-limit">{stop}</dd>
        </div>
      )}
    </dl>
  );
}

export function ContextReadout({ context }: { context: TaskContext | null }) {
  if (!context) {
    return (
      <p role="status" className="error">
        Context observation unavailable in this read.
      </p>
    );
  }

  const continuation = context.continuation ? (
    <ContinuationReadout continuation={context.continuation} />
  ) : null;
  const session = <p className="fine-print">Latest execution session: <span className="mono">{context.sessionId ?? "unavailable"}</span>. This observation is not a task-wide total.</p>;

  const auto = context.autoCompaction?.observed ? (
    <p className="fine-print">
      Provider auto-compaction: <span className="tone-complete">Observed</span>
      {context.autoCompaction.count > 1 ? ` ×${context.autoCompaction.count}` : ""}
      {context.autoCompaction.lastAt
        ? ` · ${new Date(context.autoCompaction.lastAt).toLocaleTimeString()}`
        : ""}
      . This is the provider compacting its own transcript — not an Agentic OS action.
    </p>
  ) : null;

  if (context.status === "unavailable" || !context.observation) {
    const legacy = context.reason === "legacy execution path";
    return (
      <>
        {session}
        <dl className="identity-grid">
          <div>
            <dt>Context</dt>
            <dd className="muted">Occupancy unavailable</dd>
          </div>
        </dl>
        <p>
          {legacy
            ? "Context observation unavailable — legacy execution path."
            : context.reason
              ? context.reason[0]!.toUpperCase() + context.reason.slice(1) + "."
              : "No canonical ContextObservation is available. Usage accounting is not context occupancy."}
        </p>
        {context.capability?.autoManagement === "provider" && context.capability.autoManagementDetail && (
          <p className="fine-print">{context.capability.autoManagementDetail}</p>
        )}
        {auto}
        {continuation}
      </>
    );
  }

  const o = context.observation;
  // Format the canonical observation; never manufacture pressure from a catalog
  // maximum, accounting tokens, or a sample whose source is unavailable.
  const percentage = o.freshness === "live" && o.occupancySource !== "unavailable" &&
    o.effectiveWindowSource !== "unavailable" &&
    typeof o.occupancyTokens === "number" && Number.isFinite(o.occupancyTokens) && o.occupancyTokens >= 0 &&
    typeof o.effectiveWindowTokens === "number" && Number.isFinite(o.effectiveWindowTokens) && o.effectiveWindowTokens > 0 &&
    typeof o.pressure === "number" && Number.isFinite(o.pressure) && o.pressure >= 0
    ? Math.round(o.pressure * 100) : undefined;
  const sourceChip =
    o.occupancySource === "provider-reported"
      ? "Provider-reported"
      : o.occupancySource === "estimated"
        ? `Estimated${o.estimator ? ` (${o.estimator.name} ${o.estimator.version})` : ""}`
        : "Unavailable";

  return (
    <>
      {session}
      <dl className="identity-grid">
        <div>
          <dt>Occupancy</dt>
          <dd>
            {o.occupancyTokens === undefined
              ? "Unavailable"
              : o.effectiveWindowTokens !== undefined
                ? `${kTok(o.occupancyTokens)} / ${kTok(o.effectiveWindowTokens)} tokens`
                : `${kTok(o.occupancyTokens)} tokens`}
          </dd>
        </div>
        <div>
          <dt>Effective window</dt>
          <dd className={o.effectiveWindowTokens === undefined ? "muted" : undefined}>
            {o.effectiveWindowTokens === undefined
              ? "Unknown"
              : `${o.effectiveWindowTokens.toLocaleString()} tokens · ${o.effectiveWindowSource}`}
          </dd>
        </div>
        <div>
          <dt>Method</dt>
          <dd>
            <span className="badge tone-neutral">{sourceChip}</span>
          </dd>
        </div>
        <div>
          <dt>Freshness</dt>
          <dd className={o.freshness === "stale" ? "tone-limit" : "tone-complete"}>
            {o.freshness === "stale" ? "Stale" : "Live"}
            {o.observedAt ? ` · ${new Date(o.observedAt).toLocaleTimeString()}` : ""}
          </dd>
        </div>
      </dl>
      {percentage !== undefined ? (
        <p>
          Context pressure: <strong>{percentage}%</strong>{" "}
          <meter aria-label="Context pressure" value={Math.min(percentage, 100)} min={0} max={100} />
        </p>
      ) : (
        <p className="fine-print">
          {o.freshness === "stale"
            ? "Observation is stale — pressure is not shown."
            : o.effectiveWindowTokens === undefined || o.effectiveWindowSource === "unavailable"
              ? "Effective window unknown — occupancy tokens only, no percentage."
              : "Pressure unavailable in this observation — no percentage."}
        </p>
      )}
      {o.advertisedMaxTokens !== undefined && (
        <p className="fine-print">
          Advertised model maximum: {o.advertisedMaxTokens.toLocaleString()} tokens (separate from the
          provider-managed effective window).
        </p>
      )}
      {auto}
      {continuation}
    </>
  );
}

type RecommendationActual = { assistantId: string | null } & (
  | { recorded: true }
  | { recorded?: false; running: boolean; lifecycle?: ActualLifecycle }
);

/** The recorded decision, readable before its supporting engineering evidence. */
export function DecisionSummary({ recommendation, actual }: {
  recommendation: ModelRecommendation;
  actual: RecommendationActual;
}) {
  const applied = recommendation.mode === "applied";
  const status = actual.recorded
    ? "Recorded selection"
    : actual.lifecycle
      ? actualStatusLine(actual.lifecycle)
      : actual.running ? "Executing" : "Routed · execution unchanged";
  return (
    <section className="mission-decision" aria-label="Decision summary">
      <h3>Decision summary</h3>
      <div className="truth-split">
        <div className="truth truth-actual">
          <span className="truth-tag">ACTUAL{actual.recorded ? " · selected assistant" : ""}</span>
          <strong className="mono">{actual.assistantId ?? "None selected"}</strong>
          <small>
            {status} · {recommendation.execution.requestedModelSelector
              ? `Requested model: ${recommendation.execution.requestedModelSelector}`
              : "Model: unspecified"}
          </small>
        </div>
        <div className={`truth ${applied ? "truth-applied" : "truth-shadow"}`}>
          <span className="truth-tag">{applied ? "APPLIED" : "SHADOW · would choose"}</span>
          <strong className="mono">{recommendation.recommended ?? "No model recommended"}</strong>
          <small>{applied ? "Selector committed to execution request" : "Advice only · did not change execution"}</small>
        </div>
      </div>

      <p className="decision-why"><span>Why</span>{recommendation.reason}</p>
      {actual.recorded ? (
        <>
          <p className="fine-print">{recommendation.execution.detail}</p>
          {applied && <p className="fine-print">Check run evidence for the provider-reported model.</p>}
          <ModelOverride recommendation={recommendation} />
        </>
      ) : (
        <ul className="relationship-key" aria-label="Model relationship key">
          <li className="key-actual"><i />Solid blue · ACTUAL</li>
          <li className="key-shadow"><i />Dashed amber · SHADOW</li>
          <li className="key-excluded"><i />Muted / dotted · EXCLUDED</li>
        </ul>
      )}
    </section>
  );
}

export function AssistantEligibility({ candidates }: { candidates: RoutingExplanation["candidates"] }) {
  if (!candidates.length) return <p className="fine-print">No assistant eligibility evidence was recorded.</p>;
  return (
    <ul className="candidate-list">
      {candidates.map((candidate) => (
        <li key={candidate.assistantId}>
          <strong>{candidate.assistantId}</strong>
          <span className={candidate.passedFilters ? "tone-complete" : "tone-failed"}>
            {candidate.passedFilters ? "Eligible" : "Excluded"}
          </span>
          <small>{candidate.filterFailures.join(" · ") || (candidate.passedFilters
            ? "Passed recorded hard filters"
            : "No exclusion reason recorded")}</small>
        </li>
      ))}
    </ul>
  );
}

function ModelOverride({ recommendation }: { recommendation: ModelRecommendation }) {
  if (!recommendation.userOverride) return null;
  return (
    <p className="fine-print">
      Operator override <span className="mono">{recommendation.userOverride.selector}</span>{" · "}
      {recommendation.userOverride.detail}
    </p>
  );
}

/**
 * K13 recorded recommendation. SHADOW is advice; APPLIED commits a request,
 * never a provider-reported identity. Evidence retains its source and sample size.
 */
export function ModelRecommendationReadout({
  recommendation,
  summaryShown = false,
}: {
  recommendation: ModelRecommendation | null | undefined;
  summaryShown?: boolean;
}) {
  if (!recommendation) {
    return (
      <p className="fine-print">
        No model recommendation was recorded for this decision.
      </p>
    );
  }

  const applied = recommendation.mode === "applied";
  const winner = recommendation.candidates.find((c) => c.label === recommendation.recommended);
  const alternatives = recommendation.candidates.filter((c) => !c.eligible);
  // Eligible, but no dimension could be scored — a runtime selector whose
  // benchmark identity is unproven. Shown truthfully as priorMissing, never
  // fuzzy-matched onto a benchmarked model.
  const unproven = recommendation.candidates.filter(
    (c) => c.eligible && c.total === undefined && c.label !== recommendation.recommended,
  );

  return (
    <>
      <div className="section-label">
        {summaryShown ? "Model selection evidence" : applied ? "Applied model selection" : "Shadow model recommendation"}{" "}
        <span className={applied ? "tone-complete" : "tone-limit"}>
          {applied ? "APPLIED" : "SHADOW"}
        </span>
      </div>

      {!summaryShown && (
        <>
          <p>
            {recommendation.recommended ? (
              <>
                {applied ? "Chose" : "Would choose"}{" "}
                <span className="mono">{recommendation.recommended}</span>.
              </>
            ) : (
              <>No model is recommended: {recommendation.reason}</>
            )}
          </p>
          <p className="fine-print">
            Execution request: <strong>{applied ? "selector committed" : "unchanged"}</strong>.
            {" "}{recommendation.execution.detail}
          </p>
          <p className="fine-print">
            Recorded requested model: <span className="mono">{recommendation.execution.requestedModelSelector ?? "unspecified"}</span>
            {" · "}{recommendation.execution.authority}
          </p>
        </>
      )}

      {winner && (
        <>
          <p className="fine-print">Because:</p>
          <ul className="candidate-list">
            {winner.dimensions.map((d) => (
              <li key={d.dimension}>
                <strong>{d.dimension}</strong>
                <span className={d.score === undefined ? "muted" : "tone-complete"}>
                  {d.score === undefined ? "no evidence" : d.score.toFixed(2)}
                </span>
                <small>
                  {d.telemetry
                    ? `Own runs ${d.n} · weight ${Math.round(d.weight * 100)}% (k=${d.k}) · ${d.telemetry.metric}`
                    : `Own runs 0 · weight 0% (k=${d.k})`}
                  {d.prior
                    ? ` · ${d.prior.source} ${d.prior.value.toFixed(2)} · ${d.prior.freshness}${
                        d.prior.benchmarkRelease ? ` · ${d.prior.benchmarkRelease}` : ""
                      } · observed ${new Date(d.prior.observedAt).toLocaleDateString()}${
                        d.prior.benchmarkPublishedAt ? ` · published ${d.prior.benchmarkPublishedAt}` : ""
                      }`
                    : ` · ${d.missing ?? "no prior"}`}
                  {d.excludedPriors.map((e) => ` · excluded ${e.source}: ${e.reason}`).join("")}
                </small>
              </li>
            ))}
          </ul>
          <p className="fine-print">
            Identity: {winner.identity.basis} — {winner.identity.evidence}
          </p>
          {winner.advisories.length > 0 && (
            <p className="fine-print">Advisory: {winner.advisories.join(" · ")}</p>
          )}
        </>
      )}

      {recommendation.tieBreaker && (
        <p className="fine-print">Tie-break: {recommendation.tieBreaker}</p>
      )}
      {!summaryShown && <ModelOverride recommendation={recommendation} />}

      {alternatives.length > 0 && (
        <>
          <p className="fine-print">Hard-filtered alternatives:</p>
          <ul className="candidate-list">
            {alternatives.map((c) => (
              <li key={c.label}>
                <strong>{c.label}</strong>
                <span className="tone-failed">Excluded</span>
                <small>{c.filterFailures.join(" · ")}</small>
              </li>
            ))}
          </ul>
          <p className="fine-print">
            A benchmark score never resurrects an excluded candidate — hard
            filters run before any score.
          </p>
        </>
      )}

      {unproven.length > 0 && (
        <>
          <p className="fine-print">Eligible, but benchmark identity unproven:</p>
          <ul className="candidate-list">
            {unproven.map((c) => (
              <li key={c.label}>
                <strong>{c.label}</strong>
                <span className="muted">priorMissing</span>
                <small>
                  {c.identity.basis} — {c.identity.evidence} ·{" "}
                  {c.dimensions
                    .filter((d) => d.missing)
                    .map((d) => d.missing)
                    .join(" · ") || "no dimension could be scored"}
                </small>
              </li>
            ))}
          </ul>
          <p className="fine-print">
            No alias or fuzzy match is made to a benchmarked model. The candidate
            stays eligible; it simply carries no prior.
          </p>
        </>
      )}

      {recommendation.missingEvidence.length > 0 && (
        <p className="fine-print">
          Missing evidence: {recommendation.missingEvidence.join(" · ")}
        </p>
      )}

      <details>
        <summary>
          Why this is {applied ? "active" : "shadow"}{" "}
          <span className={applied ? "tone-complete" : "tone-limit"}>
            {recommendation.activation.gates.filter((g) => g.passed).length}/
            {recommendation.activation.gates.length} gates
          </span>
        </summary>
        <ul className="candidate-list">
          {recommendation.activation.gates.map((gate) => (
            <li key={gate.name}>
              <strong>{gate.name}</strong>
              <span className={gate.passed ? "tone-complete" : "tone-failed"}>
                {gate.passed ? "Passed" : "Failed"}
              </span>
              <small>{gate.detail}</small>
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

/**
 * K5 recurring schedules, with `overlap: queue` truth. Everything shown here is
 * read from the plane — the backlog count, the active occurrence task and the
 * queue POSITION all arrive already decided. The browser orders nothing: a
 * second opinion about who runs next is exactly what must not exist.
 */
/**
 * This readout runs its OWN bounded schedule refresh while mounted. It reads the
 * list and then one detail per schedule, so it runs every 30 s, not at the
 * board's 4 s: at 4 s a workspace with 17 schedules alone spent more than the
 * plane's 120 reads a minute. An overlap change still re-reads at once.
 */
const QUEUE_POLL_MS = 30_000;

export function ScheduleQueueReadout() {
  const [schedules, setSchedules] = useState<Schedule[] | null>(null);
  const [occurrences, setOccurrences] = useState<Record<string, ScheduleOccurrence[]>>({});
  const [queuedOccurrences, setQueuedOccurrences] = useState<Record<string, ScheduleOccurrence[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let disposed = false;
    const load = async () => {
      try {
        const rows = await api.schedules();
        const detail = await Promise.all(rows.map((s) => api.schedule(s.scheduleId)));
        if (disposed) return;
        setSchedules(rows);
        setOccurrences(Object.fromEntries(detail.map((d) => [d.scheduleId, d.occurrences])));
        setQueuedOccurrences(Object.fromEntries(detail.map((d) => [d.scheduleId, d.queuedOccurrences])));
        setError(null);
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : String(e));
      }
    };
    // Server truth (promotion, a terminal task, a new queued occurrence, the
    // fallback sweep) can change while this panel stays mounted and idle;
    // this bounded poll is how it eventually catches up without a remount.
    const poller = startPolling(load, QUEUE_POLL_MS);
    return () => { disposed = true; poller.stop(); };
  }, [nonce]);

  async function setOverlap(id: string, overlap: ScheduleOverlap) {
    setBusy(true);
    try { await api.setOverlap(id, overlap); setNonce((n) => n + 1); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  if (error) return <p role="alert" className="error">Schedules are unavailable in this read: {error}</p>;
  if (!schedules) return <p role="status">Reading schedules…</p>;
  if (!schedules.length) return <p>No recurring schedules. Create one from Cockpit's Schedule tab (K6).</p>;

  return (
    <ul className="candidate-list">
      {schedules.map((s) => (
        <li key={s.scheduleId}>
          <strong dir="auto">{s.intent.goal}</strong>
          <span className={s.queuedCount ? "tone-limit" : "tone-neutral"}>
            {s.queuedCount ? `${s.queuedCount} queued` : "no backlog"}
          </span>
          <small>
            <code>{s.cron}</code> · {s.timezone}
            {s.nextFireAt ? ` · next ${new Date(s.nextFireAt).toLocaleString()}` : ""}
            {s.activeTaskId ? ` · running ${s.activeTaskId}` : " · idle"}
          </small>
          <label>
            On overlap{" "}
            <select
              aria-label={`Overlap mode for ${s.intent.goal}`}
              value={s.overlap}
              disabled={busy}
              onChange={(e) => void setOverlap(s.scheduleId, e.target.value as ScheduleOverlap)}
            >
              <option value="skip">Skip</option>
              <option value="queue">Queue</option>
            </select>
          </label>
          <ol className="event-list">
            {/* The queue head first, always — `occurrences` pages RECENT history
                newest-first, so a backlog past that page would otherwise hide
                exactly the occurrence that runs next. */}
            {[...(queuedOccurrences[s.scheduleId] ?? []),
              ...(occurrences[s.scheduleId] ?? []).filter((o) => o.outcome !== "queued")]
              .slice(0, 6).map((o) => (
              <li key={o.occurrenceAt}>
                <time>{new Date(o.occurrenceAt).toLocaleString()}</time>
                <div>
                  <strong>{o.outcome === "queued" ? `Queued · position ${o.queuePosition}` : o.outcome}</strong>
                  <span>
                    {o.outcome === "queued"
                      ? "Queued — waiting for the previous occurrence"
                      : o.outcome === "created" && o.queuedAt
                        ? `Promoted from the queue${o.promotedAt ? ` at ${new Date(o.promotedAt).toLocaleString()}` : ""} · task ${o.taskId}`
                        : o.outcome === "created"
                          ? `Task ${o.taskId}`
                          : o.outcome === "skipped-overlap"
                            ? "Skipped — the previous occurrence was still running"
                            : o.outcome === "skipped-cap"
                              ? "Skipped — daily cap reached"
                              : ""}
                  </span>
                </div>
              </li>
            ))}
          </ol>
        </li>
      ))}
    </ul>
  );
}
