import { useEffect, useState } from "react";
import { api, type AssistantScore, type SchedulerStatus } from "../api.js";
import { useBoard } from "../board/useBoard.js";
import type { Mission } from "../board/execution.js";
import type { Assistant } from "../api.js";
import { createdPerDay, outcomeRows, percent, quotaRows, stateBreakdown } from "./about-data.js";
import { DailyColumns, Meter, StateBar, quotaTone } from "./AboutCharts.js";

type OneShot<T> = { state: "loading" } | { state: "ok"; value: T } | { state: "unavailable" };

/** One read when the page opens. These are not polled: About is a summary, not a monitor. */
function useOneShot<T>(read: () => Promise<T>): OneShot<T> {
  const [result, setResult] = useState<OneShot<T>>({ state: "loading" });
  useEffect(() => {
    let disposed = false;
    read().then(value => { if (!disposed) setResult({ state: "ok", value }); })
      .catch(() => { if (!disposed) setResult({ state: "unavailable" }); });
    return () => { disposed = true; };
  }, [read]);
  return result;
}

const readScores = () => api.scores();
const readScheduler = () => api.schedulerStatus();

/** The commit this UI was built from (build stamp meta). Says nothing about the box's deploy state. */
function buildCommit(): string | null {
  if (typeof document === "undefined") return null;
  const commit = document.querySelector<HTMLMetaElement>('meta[name="agent-plane-build"]')?.content ?? "";
  return /^[0-9a-f]{7,40}$/.test(commit) ? commit : null;
}

/** Live workspace charts: the board read the Overview uses, plus one telemetry and one scheduler read. */
export function AboutLive() {
  const board = useBoard(0, true);
  const scores = useOneShot(readScores);
  const scheduler = useOneShot(readScheduler);
  return <LiveView tasks={board.tasks} assistants={board.assistants} cooldowns={board.cooldowns}
    loading={board.loading} error={board.error} unavailable={board.unavailable}
    scores={scores} scheduler={scheduler} commit={buildCommit()} now={new Date()} />;
}

export function LiveView({ tasks, assistants, cooldowns, loading, error, unavailable, scores, scheduler, commit, now }: {
  tasks: Mission[];
  assistants: Assistant[];
  cooldowns: Array<{ assistantId: string; until: string }>;
  loading: boolean;
  error: string | null;
  unavailable: string[];
  scores: OneShot<AssistantScore[]>;
  scheduler: OneShot<SchedulerStatus>;
  commit: string | null;
  now: Date;
}) {
  const counts = stateBreakdown(tasks);
  const daily = createdPerDay(tasks, now);
  const quotas = quotaRows(assistants, cooldowns, now.getTime());
  const providerRead = !unavailable.includes("Provider discovery");
  return <div className="about-live" aria-busy={loading}>
    {loading && <p role="status" className="about-live-status">Reading your workspace…</p>}
    {error && <p role="alert" className="about-live-status error">Mission read failed: {error}. {tasks.length ? "Charts show the last successful read." : "Mission charts are empty until it recovers."}</p>}
    <div className="about-charts">
      <section className="about-chart about-chart-wide" aria-labelledby="about-chart-states">
        <h3 id="about-chart-states">Missions by state</h3>
        <p className="about-chart-note">Every mission in this workspace, by its current state.</p>
        {!loading && (tasks.length ? <StateBar counts={counts} /> : <p className="about-empty">No missions yet. Start one from Missions and it appears here.</p>)}
      </section>

      <section className="about-chart about-chart-wide" aria-labelledby="about-chart-daily">
        <h3 id="about-chart-daily">Missions created per day</h3>
        <p className="about-chart-note">Last 14 days, coloured by each mission's state now. The plane keeps no state history for this view.
          {daily.outside > 0 && <> {daily.outside} older {daily.outside === 1 ? "mission is" : "missions are"} outside the window.</>}</p>
        {!loading && <DailyColumns columns={daily.columns} caption="Missions created per day by current state" />}
      </section>

      <section className="about-chart" aria-labelledby="about-chart-quota">
        <h3 id="about-chart-quota">Agent quota</h3>
        <p className="about-chart-note">Usage windows as each adapter reports them.</p>
        {!providerRead ? <p className="about-empty">Provider discovery is unavailable right now.</p>
          : !quotas.length ? (loading ? null : <p className="about-empty">No agents are configured.</p>)
          : <ul className="about-rows">{quotas.map(q => <li key={q.assistantId}>
            <div className="about-row-head">
              <strong>{q.assistantId}</strong>
              <span className="about-row-tags">
                <span>{q.provider}</span>
                {!q.enabled && <span className="about-tag-warn">Disabled</span>}
                {q.auth && q.auth !== "ok" && <span className="about-tag-warn">Sign-in {q.auth === "unknown" ? "not verified" : q.auth}</span>}
                {q.cooling && <span className="about-tag-warn">Cooling down</span>}
              </span>
            </div>
            {q.windows.length ? q.windows.map(w => <div key={w.window} className="about-row-meter">
              <span>{w.window.replaceAll("_", " ")}</span>
              <Meter value={w.usedPercent} tone={quotaTone(w.usedPercent)} />
              <span className="about-figure">{Math.round(w.usedPercent)}% used</span>
            </div>) : <p className="about-row-empty">Not reported by this adapter.</p>}
          </li>)}</ul>}
      </section>

      <section className="about-chart" aria-labelledby="about-chart-outcomes">
        <h3 id="about-chart-outcomes">Routing outcomes</h3>
        <p className="about-chart-note">Finished runs per agent over the last 30 days: the telemetry the router reads.</p>
        {scores.state === "loading" ? null
          : scores.state === "unavailable" ? <p className="about-empty">Telemetry is unavailable right now.</p>
          : !scores.value.length ? <p className="about-empty">No finished runs in the last 30 days.</p>
          : <ul className="about-rows">{outcomeRows(scores.value).map(o => <li key={o.assistantId}>
            <div className="about-row-head">
              <strong>{o.assistantId}</strong>
              <span className="about-row-tags"><span>{o.runs} {o.runs === 1 ? "run" : "runs"}</span>
                {o.failovers > 0 && <span>{o.failovers} failover{o.failovers === 1 ? "" : "s"}</span>}
                {o.errors > 0 && <span className="about-tag-warn">{o.errors} error{o.errors === 1 ? "" : "s"}</span>}</span>
            </div>
            <div className="about-row-meter">
              <span>Success</span>
              {o.successRate === null ? <span className="about-row-empty">No sample</span> : <>
                <Meter value={o.successRate * 100} tone="about-tone about-tone-completed" />
                <span className="about-figure">{percent(o.successRate)}</span></>}
            </div>
            <div className="about-row-meter">
              <span>Tests pass</span>
              {o.testPassRate === null ? <span className="about-row-empty">No tests reported</span> : <>
                <Meter value={o.testPassRate * 100} tone="about-tone about-tone-completed" />
                <span className="about-figure">{percent(o.testPassRate)}</span></>}
            </div>
          </li>)}</ul>}
      </section>

      <section className="about-chart" aria-labelledby="about-chart-scheduler">
        <h3 id="about-chart-scheduler">Scheduler</h3>
        <p className="about-chart-note">Read once when this page opened.</p>
        {scheduler.state === "loading" ? null
          : scheduler.state === "unavailable" ? <p className="about-empty">Scheduler status is unavailable right now.</p>
          : <>
            <dl className="about-stats">
              <div><dt>State</dt><dd>{scheduler.value.enabled ? (scheduler.value.armed ? "On · armed" : "On · not armed") : "Off"}</dd></div>
              <div><dt>Due waits</dt><dd>{scheduler.value.dueConditions}</dd></div>
              <div><dt>Open dispatches</dt><dd>{scheduler.value.openDispatches}</dd></div>
            </dl>
            {scheduler.value.resources?.length ? <ul className="about-rows">{scheduler.value.resources.map(r => <li key={r.resource}>
              <div className="about-row-meter">
                <span>{r.resource}</span>
                {r.capacity ? <><Meter value={(r.claimedUnits / r.capacity) * 100} tone={quotaTone((r.claimedUnits / r.capacity) * 100)} />
                  <span className="about-figure">{r.claimedUnits} of {r.capacity}</span></>
                  : <span className="about-row-empty">{r.claimedUnits} claimed, no capacity set</span>}
              </div>
              {r.waitingTaskIds.length > 0 && <p className="about-row-empty">{r.waitingTaskIds.length} waiting</p>}
            </li>)}</ul> : <p className="about-row-empty">No resource pools are configured.</p>}
          </>}
      </section>

      <section className="about-chart about-chart-planned" aria-labelledby="about-chart-planned">
        <h3 id="about-chart-planned">Not charted yet</h3>
        <ul className="about-planned">
          <li><strong>Cost and tokens across missions.</strong> The plane has no workspace total to read yet. Each mission shows its own usage and estimate on its page.</li>
          <li><strong>Verification pass rate across missions.</strong> Verification is reported per session today; open a mission to see its checks.</li>
          <li><strong>Deploy state.</strong> {commit
            ? <>This page was built from commit <code>{commit.slice(0, 12)}</code>. That is the build, not what the host is running.</>
            : <>This build carries no commit stamp, and the page cannot see what the host is running.</>}</li>
        </ul>
      </section>
    </div>
  </div>;
}
