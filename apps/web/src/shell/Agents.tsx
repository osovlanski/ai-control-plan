import { useEffect, useRef, useState } from "react";
import {
  api, isRateLimited, type Assistant, type AssistantLifecycle, type CapabilityChange, type ConformanceResult,
  type ProviderLabStatus, type RuntimeCatalog, type SchedulerStatus,
} from "../api.js";
import { Button, Card } from "../ui.jsx";
import { startPolling } from "../board/poll.js";
import { AddAgent } from "./AddAgent.js";
import { AgentPanel, type AgentAction } from "./AgentPanel.js";
import { agentSeats, agentsHeadline, agoText, silentText, spentText, splitSeats, type Cooldown } from "./agent-room.js";
import { ModelCatalogCard, useModelCatalog } from "./ModelCatalog.js";
import { PriceProposals } from "./PriceProposals.js";
import { labCandidateStanding, noReadingText, probeEvidence, unconfiguredRuntimes } from "./runtime-registry.js";
import { decisionsByBrand, UNREAD_LAB_PROVIDERS } from "./provider-lab.js";
import { Vessel } from "./Vessel.js";

function labStatusChip(status: ProviderLabStatus["decisions"][number]["status"]) {
  return <span className="agent-chip" data-tone={status === "recommend" ? "ok" : status === "concluded" ? "muted" : "warn"}>
    {status === "recommend" ? "Recommendation · operator approval required" : status === "concluded" ? "Study concluded" : "Collecting evidence"}
  </span>;
}

function ProviderLabPanel({ configuredModels }: { configuredModels: ReadonlySet<string> | null }) {
  const [status, setStatus] = useState<ProviderLabStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setBusy(true);
    try {
      setStatus(await api.providerLabStatus());
      setError(null);
    } catch {
      setError("Could not read the saved Provider Lab status. Check the Plane's API logs.");
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => { void load(); }, []);

  return (
    <section className="provider-lab-panel" aria-label="Provider Lab">
      <div className="provider-lab-heading">
        <div>
          <h2>Scheduled study</h2>
          <p>Saved experiment evidence from the Provider Lab autopilot, by brand. This view is read-only; refresh does not call a provider or change routing.</p>
        </div>
        <Button variant="secondary" onClick={() => void load()} disabled={busy}>{busy ? "Reading…" : "Refresh"}</Button>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {!error && !status && <p role="status">Reading saved Provider Lab status…</p>}
      {!error && status?.state === "not-configured" && (
        <Card>
          <strong>No scheduled study report is available on this Plane.</strong>
          <p>Configure the Provider Lab autopilot and let it write its first status report. The CLI and scheduling steps are in the <a href="https://github.com/osovlanski/ai-control-plan/blob/main/docs/provider-lab.md" target="_blank" rel="noreferrer">Provider Lab runbook</a>.</p>
        </Card>
      )}
      {!error && status?.state === "available" && (
        <>
          <p className="provider-lab-updated">Saved status updated {status.updatedAt ? new Date(status.updatedAt).toLocaleString() : "at an unknown time"}.</p>
          {status.decisions.length === 0 && <Card>No approved model candidates are recorded.</Card>}
          <div className="provider-lab-decisions">
            {decisionsByBrand(status.decisions).map(({ brand, decisions }) => (
              <section key={brand} className="provider-lab-brand" aria-label={`${brand} study`}>
                <Card>
                  <h3>{brand}</h3>
                  {decisions.map((decision) => {
                    const runtime = labCandidateStanding(decision.model, configuredModels);
                    return (
                      <div key={decision.model} className="provider-lab-decision">
                        <div className="provider-lab-decision-heading">
                          {decisions.length > 1 && <code className="provider-lab-model">{decision.model}</code>}
                          {labStatusChip(decision.status)}
                          <span className="agent-chip provider-lab-runtime" data-tone={runtime.tone}>{runtime.label}</span>
                        </div>
                        <p>{decision.attempts} saved attempts · {decision.evidenceCount} evidence runs · {decision.deferredCount} deferred runs</p>
                        {decision.recommendation === "operator_approval_required" && <p className="provider-lab-approval">This recommendation does not enable a model or alter routing. Operator approval is still required.</p>}
                        <details className="catalog-disclosure">
                          <summary>Model and study detail{decision.blockers.length > 0 ? ` · why no change (${decision.blockers.length})` : ""}</summary>
                          <dl className="provider-lab-facts"><dt>Model ID</dt><dd><code>{decision.model}</code></dd></dl>
                          {decision.blockers.length > 0 && <>
                            <p className="provider-lab-blockers-label">Why the study is not recommending a change</p>
                            <ul>{decision.blockers.map((blocker, index) => <li key={`${index}-${blocker}`}>{blocker}</li>)}</ul>
                          </>}
                        </details>
                      </div>
                    );
                  })}
                </Card>
              </section>
            ))}
          </div>
        </>
      )}
      <section className="provider-lab-unread" aria-labelledby="provider-lab-unread-heading">
        <h2 id="provider-lab-unread-heading">Also tested, not shown here</h2>
        <p>These results have no read route on the Plane yet, so this tab cannot show them. Each link says where the evidence is.</p>
        <ul>
          {UNREAD_LAB_PROVIDERS.map((provider) => (
            <li key={provider.brand}>
              <div className="provider-lab-decision-heading">
                <strong>{provider.brand}</strong>
                <span className="agent-chip" data-tone="muted">No read route yet</span>
              </div>
              <p>{provider.tested}</p>
              <p className="provider-lab-where"><a href={provider.href} target="_blank" rel="noreferrer">{provider.where}</a> · <span>Models: {provider.models}</span></p>
            </li>
          ))}
        </ul>
      </section>
    </section>
  );
}

const TABS = [["agents", "Agents"], ["models", "Models"], ["lab", "Lab"]] as const;
type Tab = (typeof TABS)[number][0];
/** With no agent there is no level to know: the page shows a plain empty glass. */
const EMPTY = { id: "none", name: "", left: 0 };
const NOTHING = { windows: [EMPTY], tightest: EMPTY, old: false };

/** Which agent the page opens on: the most room first, then a ready one without a reading, then one with nothing left. */
const roomRank = (s: ReturnType<typeof agentSeats>[number]) => s.standing.label !== "Ready" ? -1 : s.room.tightest ? s.room.tightest.left! : .5;

/** The Agents page: a glass vessel for each agent, filled by what it reports as left, and one panel for the chosen one. */
export function Catalog() {
  const [activeTab, setActiveTab] = useState<Tab>("agents");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [assistants, setAssistants] = useState<Assistant[]>([]);
  const [scheduler, setScheduler] = useState<SchedulerStatus | null>(null);
  const [cooldowns, setCooldowns] = useState<Cooldown[]>([]);
  const [busy, setBusy] = useState<{ id: string; action: AgentAction } | null>(null);
  const [changes, setChanges] = useState<CapabilityChange[]>([]);
  const [catalog, setCatalog] = useState<RuntimeCatalog | null>(null);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, ConformanceResult>>({});
  const [picked, setPicked] = useState<string | null>(null);
  const [details, setDetails] = useState(false);
  const [adding, setAdding] = useState(false);
  const models = useModelCatalog();

  const load = async () => {
    const [agents, limits, updates, runtimes, sched] = await Promise.allSettled([api.assistants(), api.cooldowns(), api.changes(), api.runtimeCatalog(), api.schedulerStatus()]);
    // A read refused with 429 keeps what is on screen (the label below still says it is unavailable).
    const kept = (r: PromiseSettledResult<unknown>) => r.status === "rejected" && isRateLimited(r.reason);
    if (!kept(agents)) setAssistants(agents.status === "fulfilled" ? agents.value : []);
    if (!kept(limits)) setCooldowns(limits.status === "fulfilled" ? limits.value : []);
    if (!kept(updates)) setChanges(updates.status === "fulfilled" ? updates.value : []);
    if (!kept(sched)) setScheduler(sched.status === "fulfilled" ? sched.value : null);
    if (!kept(runtimes)) setCatalog(runtimes.status === "fulfilled" ? runtimes.value : null);
    setUnavailable([
      agents.status === "rejected" ? "Agents" : "",
      limits.status === "rejected" ? "Cooldowns" : "",
      updates.status === "rejected" ? "Capability changes" : "",
      runtimes.status === "rejected" ? "The list of agents you can add" : "",
    ].filter(Boolean));
    setLoaded(true);
  };
  useEffect(() => { const poller = startPolling(load, 60_000); return () => poller.stop(); }, []);

  // Every write route answers with the plane's re-read lifecycle: show it at once, so a test result
  // and the lifecycle beside it never disagree while the full re-read is in flight.
  const applyLifecycle = (id: string, lifecycle: AssistantLifecycle) =>
    setAssistants((list) => list.map((x) => (x.id === id ? { ...x, lifecycle } : x)));

  const act = async (a: Assistant, action: AgentAction) => {
    setBusy({ id: a.id, action });
    setPicked(a.id);
    setActionError(null);
    setNotice(null);
    try {
      if (action === "sync") await api.syncAssistant(a.id);
      if (action === "test") {
        const result = await api.testAssistant(a.id);
        setTests((t) => ({ ...t, [a.id]: result }));
        applyLifecycle(a.id, result.lifecycle);
        // What did not pass is never left behind a closed fold.
        if (result.status !== "pass") setDetails(true);
      }
      if (action === "disable") {
        const r = await api.disableAssistant(a.id);
        applyLifecycle(a.id, r.lifecycle);
        setNotice(r.changed ? `${a.id} is disabled for future routing. Sessions already running are not stopped.` : `${a.id} was already disabled by operator.`);
      }
      if (action === "enable") {
        const r = await api.enableAssistant(a.id);
        applyLifecycle(a.id, r.lifecycle);
        const configNote = r.lifecycle.enablement.config ? "" : " Workspace config still disables it.";
        setNotice(`${a.id}: ${r.changed ? "operator override cleared." : "had no operator override."}${configNote}`);
      }
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const read = !unavailable.includes("Agents");
  const cooldownsRead = !unavailable.includes("Cooldowns");
  const seats = agentSeats(assistants, cooldowns, catalog);
  const { working, signedOut } = splitSeats(seats);
  const facts = working.map((s) => ({ name: s.name, standing: s.standing.label, room: s.room }));
  const chosen = seats.find((s) => s.a.id === picked)
    ?? working.reduce<(typeof seats)[number] | undefined>((best, s) => (!best || roomRank(s) > roomRank(best) ? s : best), undefined);
  // The page opens on the agent with the most room, then stays on it: a later read must not swap the panel under a finger.
  const first = loaded && !picked ? chosen?.a.id : undefined;
  useEffect(() => { if (first) setPicked(first); }, [first]);
  const configuredModels = loaded && read ? new Set(assistants.flatMap((a) => a.manifest?.core.models.map((m) => m.id) ?? [])) : null;
  const today = changes.filter((c) => Date.now() - Date.parse(c.observed_at) < 86400000);
  const addable = loaded && catalog && read ? unconfiguredRuntimes(catalog.runtimes, assistants.map((a) => a.provider)) : null;
  const line = { agents: loaded && read && [spentText(facts), silentText(facts)].filter(Boolean).join(" "), models: "Published prices and public test scores.", lab: "A study never changes routing by itself." }[activeTab];
  const add = addable && <button type="button" className="agent-pill agent-add-open" aria-label="Add an agent" onClick={() => setAdding(true)}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg><span>Add<i> an agent</i></span></button>;

  return (
    <div className="agents-workspace">
      <header className="agents-head">
        <div>
          <h1>{activeTab === "agents" ? agentsHeadline({ loaded, read, cooldownsRead, seats: facts }) : activeTab === "models" ? "What models cost and score." : "Models under study."}</h1>
          {line && <p>{line}</p>}
        </div>
        <div className="agents-tools">
          <div className="agents-tabs" role="tablist" aria-label="Agents workspace" onKeyDown={(event) => {
            const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
            if (!step) return;
            event.preventDefault();
            const next = (TABS.findIndex(([key]) => key === activeTab) + step + TABS.length) % TABS.length;
            setActiveTab(TABS[next]![0]);
            tabRefs.current[next]?.focus();
          }}>
            {TABS.map(([key, label], i) => <button key={key} ref={(node) => { tabRefs.current[i] = node; }} type="button" role="tab" id={`agents-${key}-tab`}
              aria-selected={activeTab === key} aria-controls={`agents-${key}-panel`} tabIndex={activeTab === key ? 0 : -1} onClick={() => setActiveTab(key)}>{label}</button>)}
          </div>
          {activeTab === "agents" && add}
        </div>
      </header>
      <div id="agents-agents-panel" className="agents-page" role="tabpanel" aria-labelledby="agents-agents-tab" hidden={activeTab !== "agents"}>
        {!!unavailable.length && <p role="status" className="error">Can’t be read: {unavailable.join(", ")}. What is missing here is not a sign that an agent is free.</p>}
        {assistants.length > 0 && <div className="agent-row" role="group" aria-label="Agents">
          {working.map((s) => <button key={s.a.id} type="button" className="agent-seat" aria-pressed={s === chosen} aria-controls="agent-panel" data-agent={s.a.id} onClick={() => setPicked(s.a.id)}>
            <Vessel room={s.room} resting={!!s.cooldown} off={s.standing.label === "Disabled"} />
            <strong>{s.name}</strong>
            <span className="agent-word" data-tone={s.words.tone}>{s.words.label}</span>
            {s.room.old && s.room.tightest?.readAt && s.words.label.endsWith("left") && <small>read {agoText(s.room.tightest.readAt)}</small>}
          </button>)}
        </div>}
        {signedOut.length > 0 && <p className="agents-out">Not signed in: {signedOut.map((s) => <button key={s.a.id} type="button" className="agent-link" aria-pressed={s === chosen} aria-controls="agent-panel" data-agent={s.a.id}
          onClick={() => setPicked(s.a.id)}>{s.name}</button>)}</p>}
        {loaded && read && assistants.length === 0 && <div className="agents-none"><Vessel room={NOTHING} />
          <p>Pick one and follow four steps. Nothing is installed for you.</p></div>}
        {chosen && <AgentPanel assistant={chosen.a} name={chosen.name} room={chosen.room} standing={chosen.standing.label} cooldown={chosen.cooldown}
          silence={noReadingText(!!chosen.a.manifest?.core.reportsLimits, probeEvidence(scheduler, chosen.a.id))} test={tests[chosen.a.id]}
          busy={busy?.id === chosen.a.id ? busy.action : undefined} anyBusy={!!busy} details={details} onDetails={() => setDetails((d) => !d)} onAct={(action) => void act(chosen.a, action)} />}
        {actionError && <p role="alert" className="error">{actionError}</p>}
        <p role="status" className="agents-notice">{notice ?? ""}</p>
        <PriceProposals proposals={models.proposals} onChange={models.approved} />
        {loaded && !unavailable.includes("Capability changes") && <details className="catalog-disclosure"><summary>What changed today</summary>
          {today.length === 0 ? <p>No capability changes observed today.</p> : <ul className="agent-changes">{today.map((c, i) => <li key={i}><strong>{c.assistant_id}</strong>: {c.field}, {c.old_value || "(none)"} → {c.new_value || "(none)"}</li>)}</ul>}</details>}
      </div>
      {activeTab === "models" && <div id="agents-models-panel" className="agents-page" role="tabpanel" aria-labelledby="agents-models-tab">
        <PriceProposals proposals={models.proposals} onChange={models.approved} />
        <ModelCatalogCard catalog={models} />
      </div>}
      {activeTab === "lab" && <div id="agents-lab-panel" role="tabpanel" aria-labelledby="agents-lab-tab"><ProviderLabPanel configuredModels={configuredModels} /></div>}
      {adding && addable && <AddAgent entries={addable} takenIds={assistants.map((a) => a.id)} onRecheck={() => void load()} onClose={() => setAdding(false)} />}
    </div>
  );
}
