import { useEffect, useRef, useState } from "react";
import {
  api, isRateLimited, type Assistant, type AssistantLifecycle, type CapabilityChange, type CatalogModel, type ConformanceResult, type ModelPriceProposal,
  type ProviderLabStatus, type RuntimeCatalog, type SchedulerStatus, type RuntimeCatalogEntry,
} from "../api.js";
import { Button, Card, QuotaBar, tokens } from "../ui.jsx";
import { PriceProposals } from "./PriceProposals.js";
import { startPolling } from "../board/poll.js";
import {
  agentStanding, agentTally, shownStanding, authText, connectionChip, FIT_CHIP, labCandidateStanding, quotaChip, probeEvidence, configEntry, configSnippet, conformanceText, enablementText, installedText, lifecycleDigest, statusTone, unconfiguredRuntimes,
} from "./runtime-registry.js";
import { decisionsByBrand, UNREAD_LAB_PROVIDERS } from "./provider-lab.js";

/**
 * K7 model catalog card: evidence with its provenance, never a ranking. The
 * catalog says what is known about a model; provider discovery (above) remains
 * the authority for which assistant can serve it.
 */
function ModelCatalogCard() {
  const [proposals, setProposals] = useState<ModelPriceProposal[]>([]);
  const [models, setModels] = useState<CatalogModel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => {
    void api.models().then((r) => { setModels(r.models); setProposals(r.priceProposals ?? []); setError(null); })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };
  useEffect(load, []);

  const refresh = async () => {
    setBusy(true);
    try { await api.refreshModels(); load(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  const approved = (next: ModelPriceProposal[]) => { setProposals(next); load(); };

  return (
    <>
      <PriceProposals proposals={proposals} onChange={approved} />
      <details className="catalog-disclosure"><summary>Model catalog & evidence</summary>
        <Card>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0.7rem" }}>
            <strong>Model catalog</strong>
            <span style={{ fontSize: "0.8rem", color: tokens.muted }}>identity + price + external benchmark evidence (K7/K8)</span>
            <span style={{ marginLeft: "auto" }}>
              <Button variant="secondary" onClick={() => void refresh()} disabled={busy}>
                {busy ? "Refreshing…" : "Refresh"}
              </Button>
            </span>
          </div>
          <p className="fine-print">Catalog and benchmark evidence do not grant routing eligibility. Availability comes from configured assistant discovery.</p>
          {error && <p style={{ margin: "0.6rem 0 0", fontSize: "0.85rem", color: tokens.muted }}>Catalog unavailable: {error}. Routing is unaffected.</p>}
          {!error && models === null && <p role="status">Reading model catalog…</p>}
          {!error && models?.length === 0 && (
            <p style={{ margin: "0.6rem 0 0", fontSize: "0.85rem", color: tokens.muted }}>
              No catalog evidence yet — refresh to collect it from provider discovery and this workspace’s own runs.
            </p>
          )}
          {models?.map((m) => (
            <div key={m.modelKey} style={{ marginTop: "0.6rem", fontSize: "0.83rem", overflowWrap: "anywhere" }}>
              <strong>{m.modelId}</strong>{" "}
              <span style={{ color: tokens.muted }}>
                {m.provider} · {m.status} · {m.provenance.tier} via {m.provenance.source} · {m.freshness} · observed {m.provenance.observedAt}
                {/* Each fact names its own source: a filled gap is not the entry's evidence. */}
                {m.contextWindowTokens ? ` · advertised context ${m.contextWindowTokens.value} (${m.contextWindowTokens.provenance.source}; observed ${m.contextWindowTokens.provenance.observedAt})` : " · advertised context unknown"}
                {m.availableVia.length ? ` · via ${m.availableVia.join(", ")}` : " · no assistant advertises it"}
              </span>
              <div style={{ color: tokens.muted }}>
                {m.capabilities
                  ? `Capabilities: ${Object.entries(m.capabilities.value).map(([key, value]) => `${key}: ${value}`).join(", ")} · ${m.capabilities.provenance.source} · observed ${m.capabilities.provenance.observedAt}`
                  : "Capability evidence unavailable"}
              </div>
              {m.pricing.length === 0 && <div style={{ color: tokens.muted }}>Price evidence unavailable</div>}
              {m.pricing.map((p) => (
                <div key={p.pricingVersion} style={{ color: tokens.muted }}>
                  price {p.inputPerMtok}/{p.outputPerMtok} {p.currency} per Mtok · version {p.pricingVersion} · {p.provenance.source} · {p.provenance.tier} · observed {p.provenance.observedAt} · {p.freshness}
                  {p.appliesTo ? ` · applies to ${p.appliesTo.servingProvider}${p.appliesTo.accountKind ? `/${p.appliesTo.accountKind}` : ""}` : " · applicability not established"}
                  {" · evidence only, not an enforcement tariff"}
                </div>
              ))}
              {/* K8: external benchmark priors. Prior evidence about intelligence — not a
                  selection, not availability. Benchmark publication date, model release
                  date and our fetch date are three separate facts and shown apart. */}
              {(m.benchmarkPriors ?? []).map((b, i) => (
                <div key={`${b.dimension}-${i}`} style={{ color: tokens.muted }}>
                  {b.dimension} prior {b.normalized.toFixed(2)} · {b.provenance.source} · {b.provenance.tier}
                  {b.provenance.benchmark ? ` · release ${b.provenance.benchmark.release}` : ""}
                  {b.provenance.benchmark?.configuration ? ` (${b.provenance.benchmark.configuration})` : ""}
                  {b.provenance.benchmark?.sourceSlug ? ` · aa-slug ${b.provenance.benchmark.sourceSlug}` : ""}
                  {` · raw ${b.raw.value} ${b.raw.unit}`}
                  {` · benchmark published ${b.provenance.benchmark?.publishedAt ?? "n/a"}`}
                  {` · model released ${b.provenance.benchmark?.modelReleaseDate ?? "n/a"}`}
                  {` · fetched ${b.provenance.observedAt.slice(0, 10)} · ${b.freshness}`}
                  {b.provenance.attribution ? ` · ${b.provenance.attribution}` : ""}
                </div>
              ))}
            </div>
          ))}
        </Card>
      </details>
    </>
  );
}

function Lifecycle({ lifecycle }: { lifecycle: AssistantLifecycle }) {
  const { readiness } = lifecycle;
  return (
    <>
      <dl className="runtime-lifecycle">
        <dt>Installed</dt>
        <dd>{installedText(lifecycle.installed)}{lifecycle.installed.observedAt ? ` · probed ${new Date(lifecycle.installed.observedAt).toLocaleString()}` : ""}</dd>
        <dt>Sign-in</dt>
        <dd style={{ color: lifecycle.auth.state === "ok" ? tokens.ok : tokens.warn }}>{authText(lifecycle.auth)}</dd>
        <dt>Conformance</dt>
        <dd>
          {conformanceText(lifecycle.conformance)}{lifecycle.conformance.checkedAt ? ` · tested ${new Date(lifecycle.conformance.checkedAt).toLocaleString()}` : ""}
          {lifecycle.conformance.state === "stale" && lifecycle.installed.state === "unknown" && (
            <div style={{ color: tokens.muted }}>No capability probe has observed a version yet, so a stored result cannot be matched to one.</div>
          )}
        </dd>
        <dt>Enablement</dt>
        <dd>{enablementText(lifecycle.enablement)}{lifecycle.enablement.operatorChangedAt ? ` · changed ${new Date(lifecycle.enablement.operatorChangedAt).toLocaleString()}` : ""}</dd>
        <dt>Ready</dt>
        <dd>
          <strong style={{ color: readiness.ready ? tokens.ok : tokens.danger }}>{readiness.ready ? "Yes" : "No"}</strong>
          {readiness.reasons.length > 0 && <ul className="runtime-reasons" aria-label="Why not ready">{readiness.reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
        </dd>
      </dl>
      <p className="fine-print">Ready covers only checks that do not depend on a task. The router still decides each task against {lifecycle.requestDependent.join(", ")}.</p>
    </>
  );
}

function TestReport({ result }: { result: ConformanceResult }) {
  const tone = statusTone(result.status);
  return (
    <section className="runtime-test" aria-label={`Test result for ${result.assistantId}`}>
      <p style={{ margin: 0 }}>
        <strong style={{ color: tokens[tone] }}>Test {result.status}</strong>
        <span style={{ color: tokens.muted }}>
          {` · CLI ${result.cliVersion ?? "version not repeated"} · descriptor v${result.descriptorVersion} · ${new Date(result.checkedAt).toLocaleString()} · ${result.recorded ? "recorded" : "not recorded"}`}
        </span>
      </p>
      {result.reasons.length > 0 && <p style={{ margin: "0.3rem 0 0", color: tokens.muted }}>Reasons: {result.reasons.join(", ")}</p>}
      <div className="runtime-checks">
        <table>
          <thead><tr><th scope="col">Check</th><th scope="col">Result</th><th scope="col">Evidence</th><th scope="col">Reason</th></tr></thead>
          <tbody>
            {result.checks.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td style={{ color: tokens[statusTone(c.status)] }}>{c.status}</td>
                <td>{c.level}</td>
                <td>{c.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="fine-print">A pass covers only the checks listed as pass. The test makes no model call and spends no quota.</p>
    </section>
  );
}

type CopyKind = "snippet" | "entry";

/**
 * Guided Add a runtime (ux-03). Pick one runtime, follow four steps; the YAML stays hidden until
 * asked for. Nothing here writes configuration: the plane never installs, signs in or edits config.
 */
function AddRuntime({ entries, takenIds, onRecheck }: { entries: RuntimeCatalogEntry[]; takenIds: string[]; onRecheck: () => void }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [showYaml, setShowYaml] = useState(false);
  const [copied, setCopied] = useState<{ provider: string; kind: CopyKind; ok: boolean } | null>(null);
  const choose = (provider: string) => {
    setSelected((s) => (s === provider ? null : provider));
    setShowYaml(false);
    setCopied(null);
  };
  const copy = async (provider: string, kind: CopyKind, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied({ provider, kind, ok: true });
    } catch {
      setCopied({ provider, kind, ok: false });
    }
  };
  return (
    <details className="catalog-disclosure">
      <summary>Add a runtime</summary>
      <p className="fine-print">
        The plane never installs a runtime, signs in or writes config. Pick a runtime for the steps; you stay in control of every change.
      </p>
      {entries.length === 0 && <Card>Every runtime in this build’s catalogue is already configured.</Card>}
      <ul className="add-runtime-list">
        {entries.map((r) => {
          const open = selected === r.provider;
          const panelId = `add-runtime-${r.provider}`;
          const snippet = configSnippet(r.provider, takenIds);
          const entry = configEntry(r.provider, takenIds);
          const status = copied?.provider === r.provider ? copied : null;
          return (
            <li key={r.provider} className="add-runtime-item">
              <button type="button" className="agent-toggle add-runtime-choice" aria-expanded={open} aria-controls={panelId} onClick={() => choose(r.provider)}>
                <span className="agent-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
                <strong>{r.label}</strong>
                <span className="agent-sub">{r.provider} · {r.transport}</span>
                {r.maturity === "scaffold" && <span className="agent-chip" data-tone="warn">scaffold</span>}
              </button>
              <div id={panelId} hidden={!open} className="add-runtime-panel">
                {open && (
                  <section aria-label={`Add ${r.label}`}>
                    <p className="fine-print" style={{ marginTop: 0 }}>
                      {r.maturity === "scaffold" ? "Scaffold: event mapping not proven. " : ""}
                      {r.approvalModes.length ? `Enforces: ${r.approvalModes.join(", ")}` : "Enforces no approval mode"}
                      {` · conformance ${r.conformanceRequired ? "required before routing" : "not required"}`}
                    </p>
                    <ol className="add-steps">
                      <li>
                        <strong>Install {r.label}</strong>
                        <p>
                          {r.docs?.install
                            ? <a href={r.docs.install} target="_blank" rel="noreferrer">Official install guide</a>
                            : "This build lists no official install link; use the provider’s own instructions."}
                        </p>
                      </li>
                      <li>
                        <strong>Sign in</strong>
                        <p>
                          {r.docs?.auth
                            ? <a href={r.docs.auth} target="_blank" rel="noreferrer">Official sign-in guide</a>
                            : "This build lists no official sign-in link; use the provider’s own tools."}
                        </p>
                      </li>
                      <li>
                        <strong>Add it to <code>config.yaml</code></strong>
                        <p>
                          Copy the entry and paste it under the existing <code>assistants:</code> key in this workspace’s <code>config.yaml</code>,
                          matching its indentation. If the file has no <code>assistants:</code> key, copy the full snippet instead.
                          Set any options the runtime needs.
                        </p>
                        <div className="runtime-actions">
                          <Button variant="secondary" onClick={() => void copy(r.provider, "entry", entry)}>Copy entry</Button>
                          <Button variant="secondary" onClick={() => void copy(r.provider, "snippet", snippet)}>Copy snippet</Button>
                          <button type="button" className="agent-link add-runtime-yaml" aria-expanded={showYaml} aria-controls={`${panelId}-yaml`} onClick={() => setShowYaml((v) => !v)}>
                            {showYaml ? "Hide YAML" : "Show YAML"}
                          </button>
                        </div>
                        <p role="status" className="fine-print" style={{ margin: "0.3rem 0 0", color: status && !status.ok ? tokens.danger : undefined }}>
                          {status ? (status.ok ? `Copied ${status.kind === "entry" ? "entry" : "snippet"}.` : "Copy failed: show the YAML, select the text and copy it.") : ""}
                        </p>
                        <div id={`${panelId}-yaml`} hidden={!showYaml}>
                          {showYaml && <pre className="runtime-snippet" aria-label={`Config snippet for ${r.label}`}><code>{snippet}</code></pre>}
                        </div>
                      </li>
                      <li>
                        <strong>Restart the plane, then check</strong>
                        <p>
                          The plane reads <code>config.yaml</code> at start. Once restarted, {r.label} appears in the list above, where you can Test it.
                          This page rereads every minute.
                        </p>
                        <div className="runtime-actions">
                          <Button variant="secondary" onClick={onRecheck}>Check now</Button>
                        </div>
                      </li>
                    </ol>
                  </section>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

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

type Action = "sync" | "test" | "disable" | "enable";
const BUSY_TEXT: Record<Action, string> = { sync: "Syncing…", test: "Testing…", disable: "Disabling…", enable: "Enabling…" };

export function Catalog() {
  const [activeTab, setActiveTab] = useState<"runtimes" | "provider-lab">("runtimes");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [assistants, setAssistants] = useState<Assistant[]>([]);
  const [scheduler, setScheduler] = useState<SchedulerStatus | null>(null);
  const [cooldowns, setCooldowns] = useState<Array<{ assistantId: string; reason: string; until: string }>>([]);
  const [busy, setBusy] = useState<{ id: string; action: Action } | null>(null);
  const [changes, setChanges] = useState<CapabilityChange[]>([]);
  const [catalog, setCatalog] = useState<RuntimeCatalog | null>(null);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, ConformanceResult>>({});
  // Rows are collapsed by default; a row opens on request, or when its own Test result arrives.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setOpen((o) => { const next = new Set(o); if (!next.delete(id)) next.add(id); return next; });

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
      agents.status === "rejected" ? "Assistant discovery" : "",
      limits.status === "rejected" ? "Cooldowns" : "",
      updates.status === "rejected" ? "Capability changes" : "",
      runtimes.status === "rejected" ? "Runtime catalogue" : "",
    ].filter(Boolean));
    setLoaded(true);
  };
  useEffect(() => { const poller = startPolling(load, 60_000); return () => poller.stop(); }, []);

  // Every write route answers with the plane's re-read lifecycle: show it at once, so a test result
  // and the lifecycle beside it never disagree while the full re-read is in flight.
  const applyLifecycle = (id: string, lifecycle: AssistantLifecycle) =>
    setAssistants((list) => list.map((x) => (x.id === id ? { ...x, lifecycle } : x)));

  const act = async (a: Assistant, action: Action) => {
    setBusy({ id: a.id, action });
    setActionError(null);
    setNotice(null);
    try {
      if (action === "sync") await api.syncAssistant(a.id);
      if (action === "test") {
        const result = await api.testAssistant(a.id);
        setTests((t) => ({ ...t, [a.id]: result }));
        setOpen((o) => new Set(o).add(a.id));
        applyLifecycle(a.id, result.lifecycle);
        setNotice(`${a.id}: test ${result.status}.`);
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

  const coolingDown = (id: string) => cooldowns.some((c) => c.assistantId === id && Date.parse(c.until) > Date.now());
  const configuredModels = loaded && !unavailable.includes("Assistant discovery")
    ? new Set(assistants.flatMap((a) => a.manifest?.core.models.map((m) => m.id) ?? []))
    : null;
  const labels = new Map((catalog?.runtimes ?? []).map((r) => [r.provider, r.label]));
  const today = changes.filter((c) => Date.now() - Date.parse(c.observed_at) < 86400000);

  return (
    <div className="agents-workspace">
      <div className="agents-tabs" role="tablist" aria-label="Agents workspace" onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const next = activeTab === "runtimes" ? "provider-lab" : "runtimes";
        setActiveTab(next);
        tabRefs.current[next === "runtimes" ? 0 : 1]?.focus();
      }}>
        <button ref={(node) => { tabRefs.current[0] = node; }} type="button" role="tab" id="agents-runtimes-tab"
          aria-selected={activeTab === "runtimes"} aria-controls="agents-runtimes-panel" tabIndex={activeTab === "runtimes" ? 0 : -1}
          onClick={() => setActiveTab("runtimes")}>Runtimes</button>
        <button ref={(node) => { tabRefs.current[1] = node; }} type="button" role="tab" id="agents-provider-lab-tab"
          aria-selected={activeTab === "provider-lab"} aria-controls="agents-provider-lab-panel" tabIndex={activeTab === "provider-lab" ? 0 : -1}
          onClick={() => setActiveTab("provider-lab")}>Provider Lab</button>
      </div>
      <div id="agents-runtimes-panel" role="tabpanel" aria-labelledby="agents-runtimes-tab" hidden={activeTab !== "runtimes"}>
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: "0.8rem" }}>
      {!loaded && <p role="status">Reading configured environments…</p>}
      {!!unavailable.length && <p role="status" className="error">Unavailable: {unavailable.join(", ")}. Missing reads are not evidence of availability.</p>}
      {actionError && <p role="alert" className="error">{actionError}</p>}
      <p role="status" className="fine-print" style={{ margin: 0 }}>{notice ?? ""}</p>
      {loaded && !unavailable.includes("Assistant discovery") && assistants.length === 0 && <Card>No assistant environments configured.</Card>}
      {loaded && !unavailable.includes("Capability changes") && <details className="catalog-disclosure"><summary>What changed today</summary><Card>{today.length === 0 ? <p style={{ color: tokens.muted }}>No capability changes observed today.</p> : today.map((c, i) => <p key={i} style={{ fontSize: "0.83rem" }}><strong>{c.assistant_id}</strong>: {c.field} — {c.old_value || "(none)"} → {c.new_value || "(none)"}</p>)}</Card></details>}
      {assistants.length > 0 && (
        <div className="agent-toolbar">
          <span className="agent-tally">{agentTally(assistants.map((a) => shownStanding(agentStanding(a.lifecycle, a.enabled), coolingDown(a.id)).label))}</span>
          <button type="button" className="agent-link" onClick={() => setOpen(open.size === assistants.length ? new Set() : new Set(assistants.map((a) => a.id)))}>
            {open.size === assistants.length ? "Collapse all" : "Expand all"}
          </button>
        </div>
      )}
      {assistants.length > 0 && <p className="fine-print" style={{ margin: 0 }}>Ready covers only checks that do not depend on a task. The router still decides each task.</p>}
      <div className="agent-list">
        {assistants.map((a) => {
          const core = a.manifest?.core;
          const lifecycle = a.lifecycle;
          const cooldown = cooldowns.find(
            (c) => c.assistantId === a.id && Date.parse(c.until) > Date.now(),
          );
          const mine = busy?.id === a.id;
          const operatorDisabled = lifecycle?.enablement.operator === "disabled";
          const borderColor = cooldown ? `${tokens.warn}66` : lifecycle && !lifecycle.enablement.effective ? `${tokens.danger}55` : undefined;
          const standing = shownStanding(agentStanding(lifecycle, a.enabled), !!cooldown);
          const connection = connectionChip(lifecycle?.auth, core?.auth);
          const quota = quotaChip({ cooldown, cooldownsRead: loaded && !unavailable.includes("Cooldowns"), reportsLimits: !!core?.reportsLimits, limits: core?.limits, probe: probeEvidence(scheduler, a.id) });
          const expanded = open.has(a.id);
          const panelId = `agent-details-${a.id}`;
          return (
            <Card key={a.id} style={borderColor ? { borderColor } : undefined}>
              <section aria-label={`Assistant ${a.id}`} className="agent-row">
                <div className="agent-summary">
                  <button type="button" className="agent-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={() => toggle(a.id)}>
                    <span className="agent-chevron" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
                    <strong>{a.id}</strong>
                    <span className="agent-sub">{labels.get(a.provider) ? `${labels.get(a.provider)} (${a.provider})` : a.provider}</span>
                  </button>
                  <span className="agent-signals" role="group" aria-label={`Standing of ${a.id}`}>
                    {[
                      { key: "standing", ...standing, title: "Request-independent checks only." },
                      { key: "connection", ...connection },
                      { key: "quota", ...quota },
                      { key: "fit", ...FIT_CHIP },
                    ].map((chip) => (
                      <span key={chip.key} className="agent-chip" data-signal={chip.key} data-tone={chip.tone} title={chip.title}>{chip.label}</span>
                    ))}
                  </span>
                  <span className="runtime-actions agent-actions">
                    {lifecycle && (
                      <>
                        <Button variant="secondary" onClick={() => void act(a, "test")} disabled={!!busy}>
                          {mine && busy?.action === "test" ? BUSY_TEXT.test : "Test"}
                        </Button>
                        <Button variant={operatorDisabled ? "secondary" : "danger"} onClick={() => void act(a, operatorDisabled ? "enable" : "disable")} disabled={!!busy}>
                          {mine && (busy?.action === "disable" || busy?.action === "enable") ? BUSY_TEXT[busy.action] : operatorDisabled ? "Re-enable routing" : "Disable routing"}
                        </Button>
                      </>
                    )}
                    <Button variant="secondary" onClick={() => void act(a, "sync")} disabled={!!busy}>
                      {mine && busy?.action === "sync" ? BUSY_TEXT.sync : "Sync"}
                    </Button>
                  </span>
                </div>
                {lifecycle && !expanded && (
                  <p className="agent-digest">
                    {lifecycle.readiness.ready ? lifecycleDigest(lifecycle) : `${lifecycle.readiness.reasons.join(" · ")} · ${lifecycleDigest(lifecycle)}`}
                  </p>
                )}
                {cooldown && (
                  <p className="agent-cooldown">
                    Cooling down: {cooldown.reason} — routing will skip it until{" "}
                    {new Date(cooldown.until).toLocaleTimeString()}.
                  </p>
                )}
                <div id={panelId} hidden={!expanded} className="agent-details">
                  {lifecycle ? <Lifecycle lifecycle={lifecycle} /> : (
                    <p style={{ margin: "0.6rem 0 0", fontSize: "0.85rem", color: tokens.muted }}>
                      This plane serves no runtime lifecycle (API 2.10 or later), so Test and Disable are not offered.
                    </p>
                  )}
                  {tests[a.id] && <TestReport result={tests[a.id]!} />}
                  {!core && (
                    <p style={{ margin: "0.6rem 0 0", fontSize: "0.85rem", color: tokens.muted }}>
                      No manifest yet — run a sync to discover capabilities.
                    </p>
                  )}
                  {core && (
                    <details className="catalog-disclosure"><summary>Models & capabilities</summary>
                      <div style={{ marginTop: "0.6rem", fontSize: "0.83rem", color: tokens.muted }}>
                        {core.auth.account ? `account: ${core.auth.account} · ` : ""}models: {core.models.map((m) => m.id).join(", ") || "—"} · resume:{" "}
                        {String(core.canResume)} · mcp: {String(core.canMcp)} · reports limits:{" "}
                        <strong style={{ color: core.reportsLimits ? tokens.ok : tokens.warn }}>
                          {String(core.reportsLimits)}
                        </strong>{" "}
                        · adapter input flag: {String(core.supportsMidRunInput)}
                      </div>
                      <p className="fine-print">The input flag can cover approval replies. Free-text session delivery is not available through the task API.</p>
                      {core.limits?.map((l) => (
                        <div key={l.window} style={{ marginTop: "0.4rem" }}>
                          <QuotaBar usedPercent={l.usedPercent} resetsAt={l.resetsAt} />
                        </div>
                      ))}
                      {a.manifestUpdatedAt && (
                        <div style={{ marginTop: "0.5rem", fontSize: "0.78rem", color: tokens.muted }}>
                          last sync {new Date(a.manifestUpdatedAt).toLocaleString()}
                        </div>
                      )}
                    </details>
                  )}
                </div>
              </section>
            </Card>
          );
        })}
      </div>
      {loaded && catalog && !unavailable.includes("Assistant discovery") && (
        <AddRuntime entries={unconfiguredRuntimes(catalog.runtimes, assistants.map((a) => a.provider))} takenIds={assistants.map((a) => a.id)} onRecheck={() => void load()} />
      )}
      <ModelCatalogCard />
      </div>
      </div>
      {activeTab === "provider-lab" && <div id="agents-provider-lab-panel" role="tabpanel" aria-labelledby="agents-provider-lab-tab"><ProviderLabPanel configuredModels={configuredModels} /></div>}
    </div>
  );
}
