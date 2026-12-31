import { Fragment, useEffect, useState } from "react";
import { api, type CatalogModel, type ClearTaskStatus, type ModelPriceProposal, type SizeTableRecheck } from "../api.js";
import { Button, Card } from "../ui.jsx";
import { checkedTaskNote, clearTaskNote, currentScores, latestPrice, modelName, priceText, scoreCredits, scoresByEffort, scoreText, sizeRows, splitCatalog } from "./model-catalog.js";

const day = (iso: string) => iso.slice(0, 10);
const None = ({ what }: { what: string }) => <span className="model-none"><span aria-hidden="true">—</span><span className="sr-only">{what}</span></span>;

/** A publisher's credit line with its link, and the licence linked where the publisher names one. */
function Credit({ text }: { text: string }) {
  const url = /https?:\/\/[^\s),]+/.exec(text)?.[0];
  const licensed = /,?\s*CC BY 4\.0$/.test(text);
  const name = text.replace(/,?\s*CC BY 4\.0$/, "").replace(url ?? "", "").replace(/\s*\(\)|\s*—\s*$/g, "").trim();
  return <>{url ? <a href={url} target="_blank" rel="noreferrer">{name}</a> : name}
    {licensed && <> (<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>)</>}</>;
}

/** Every stored fact with its own source and dates, as the plane serves it. */
function SourceRecords({ model: m }: { model: CatalogModel }) {
  return (
    <details className="catalog-disclosure model-records">
      <summary>Source records</summary>
      <ul>
        <li>
          {m.provider} · {m.status} · {m.provenance.tier} via {m.provenance.source} · {m.freshness} · observed {m.provenance.observedAt}
          {/* Each fact names its own source: a filled gap is not the entry's evidence. */}
          {m.contextWindowTokens ? ` · advertised context ${m.contextWindowTokens.value} (${m.contextWindowTokens.provenance.source}; observed ${m.contextWindowTokens.provenance.observedAt})` : " · advertised context unknown"}
        </li>
        <li>
          {m.capabilities
            ? `Capabilities: ${Object.entries(m.capabilities.value).map(([key, value]) => `${key}: ${value}`).join(", ")} · ${m.capabilities.provenance.source} · observed ${m.capabilities.provenance.observedAt}`
            : "Capability evidence unavailable"}
        </li>
        {m.pricing.length === 0 && <li>Price evidence unavailable</li>}
        {m.pricing.map((p) => (
          <li key={`${p.pricingVersion}-${p.appliesTo?.servingProvider ?? ""}-${p.appliesTo?.accountKind ?? ""}`}>
            price {p.inputPerMtok}/{p.outputPerMtok} {p.currency} per Mtok · version {p.pricingVersion} · {p.provenance.source} · {p.provenance.tier} · observed {p.provenance.observedAt} · {p.freshness}
            {p.appliesTo ? ` · applies to ${p.appliesTo.servingProvider}${p.appliesTo.accountKind ? `/${p.appliesTo.accountKind}` : ""}` : " · applicability not established"}
            {" · evidence only, not an enforcement tariff"}
            {p.provenance.attribution ? ` · ${p.provenance.attribution}` : ""}
          </li>
        ))}
        {/* K8: benchmark publication date, model release date and our fetch date are three separate facts, shown apart. */}
        {(m.benchmarkPriors ?? []).map((b, i) => (
          <li key={`${b.dimension}-${i}`}>
            {b.dimension} prior {b.normalized.toFixed(2)} · {b.provenance.source} · {b.provenance.tier}
            {b.provenance.benchmark ? ` · release ${b.provenance.benchmark.release}` : ""}
            {b.provenance.benchmark?.configuration ? ` (${b.provenance.benchmark.configuration})` : ""}
            {b.provenance.benchmark?.sourceSlug ? ` · aa-slug ${b.provenance.benchmark.sourceSlug}` : ""}
            {` · raw ${b.raw.value} ${b.raw.unit}`}
            {` · benchmark published ${b.provenance.benchmark?.publishedAt ?? "n/a"}`}
            {` · model released ${b.provenance.benchmark?.modelReleaseDate ?? "n/a"}`}
            {` · fetched ${day(b.provenance.observedAt)} · ${b.freshness}`}
            {b.provenance.attribution ? ` · ${b.provenance.attribution}` : ""}
          </li>
        ))}
      </ul>
    </details>
  );
}

function ModelDetail({ model }: { model: CatalogModel }) {
  const efforts = scoresByEffort(model);
  const price = latestPrice(model);
  const expired = (model.benchmarkPriors ?? []).some((p) => p.freshness === "expired");
  return (
    <>
      {efforts.length > 0 && (
        <table className="model-efforts" aria-label={`${modelName(model)} scores by effort`}>
          <thead><tr><th scope="col">Effort</th><th scope="col">Quality</th><th scope="col">Coding</th><th scope="col">Speed</th></tr></thead>
          <tbody>
            {efforts.map((row) => (
              <tr key={row.effort}>
                <th scope="row">{row.effort}</th>
                <td>{row.general ?? <None what="no score" />}</td>
                <td>{row.coding ?? <None what="no score" />}</td>
                <td>{row.speed ?? <None what="no score" />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {expired && <p>Expired scores are left out here and kept in the source records.</p>}
      <p>
        <code>{model.modelId}</code>
        {model.availableVia.length ? ` · offered by ${model.availableVia.join(", ")}` : " · no agent lists it"}
        {model.provenance.tier === "measured-own" && ` · last seen here ${day(model.provenance.observedAt)}`}
        {price && ` · price read ${day(price.provenance.observedAt)}`}
      </p>
      <SourceRecords model={model} />
    </>
  );
}

function ModelTable({ models, label }: { models: CatalogModel[]; label: string }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <table className="model-table" aria-label={label}>
      <thead>
        <tr>
          <th scope="col">Model</th>
          <th scope="col">Price<small>in / out, per 1M tokens</small></th>
          <th scope="col">Quality<small>out of 100</small></th>
          <th scope="col" className="model-wide">Coding<small>test score</small></th>
          <th scope="col" className="model-wide">Speed<small>tokens a second</small></th>
        </tr>
      </thead>
      <tbody>
        {models.map((model) => {
          const expanded = open === model.modelKey;
          const panelId = `model-${model.modelKey.replace(/[^\w-]/g, "_")}`;
          const price = latestPrice(model);
          return (
            <Fragment key={model.modelKey}>
              <tr>
                <th scope="row">
                  <button type="button" className="agent-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={() => setOpen(expanded ? null : model.modelKey)}>
                    <span className="agent-chevron" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
                    <span>{modelName(model)}</span>
                  </button>
                </th>
                <td>
                  {price ? priceText(price) : <None what="no price" />}
                  {price?.freshness === "expired" && <small className="model-outdated">out of date</small>}
                </td>
                <td>{scoreText(currentScores(model, "general")) ?? <None what="no score" />}</td>
                <td className="model-wide">{scoreText(currentScores(model, "coding")) ?? <None what="no score" />}</td>
                <td className="model-wide">{scoreText(currentScores(model, "speed")) ?? <None what="no score" />}</td>
              </tr>
              <tr id={panelId} hidden={!expanded} className="model-detail"><td colSpan={5}>{expanded && <ModelDetail model={model} />}</td></tr>
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

/** Which models the plane picks by task size, and which of those picks a person should check again. Open only when one needs it. */
function SizeTables({ tables, clearTasks }: { tables: SizeTableRecheck[]; clearTasks?: ClearTaskStatus }) {
  const rows = sizeRows(tables);
  const stale = rows.filter((row) => row.recheck).length;
  const clear = clearTaskNote(clearTasks);
  const checked = checkedTaskNote(clearTasks);
  const stopped = clearTasks?.stopped || clearTasks?.withChecks?.stopped;
  if (!rows.length && !clear && !checked) return null;
  return (
    <details className="catalog-disclosure size-tables" open={stale > 0 || stopped}>
      <summary>Models by task size{stale > 0 && ` · ${stale} to recheck`}{stopped && " · Sonnet first stopped"}</summary>
      <ul>
        {clear && <li><strong>Claude, clear tasks</strong><div>{clear}</div></li>}
        {checked && <li><strong>Claude, normal tasks in a project with checks</strong><div>{checked}</div></li>}
        {rows.map((row) => (
          <li key={row.key}>
            <strong>{row.name}</strong>{row.recheck && <> <span className="size-recheck">Recheck</span></>}
            <div>Checked with <code>{row.checkedModel}</code> on {row.checkedOn}. {row.note}</div>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** The one read of the model catalog. The page holds it, so prices that wait for a person show on every visit. */
export function useModelCatalog() {
  const [proposals, setProposals] = useState<ModelPriceProposal[]>([]);
  const [models, setModels] = useState<CatalogModel[] | null>(null);
  const [sizeTables, setSizeTables] = useState<SizeTableRecheck[]>([]);
  const [clearTasks, setClearTasks] = useState<ClearTaskStatus>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => {
    void api.models().then((r) => { setModels(r.models); setProposals(r.priceProposals ?? []); setSizeTables(r.sizeTables ?? []); setClearTasks(r.clearTasks); setError(null); })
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
  return { models, proposals, sizeTables, clearTasks, error, busy, refresh, approved };
}

/**
 * K7 model catalog: evidence, never a ranking. One line per model; the scores by effort and every stored record with
 * its provenance open from that line. Provider discovery remains the authority for which assistant can serve a model.
 */
export function ModelCatalogCard({ catalog: { models, sizeTables, clearTasks, error, busy, refresh } }: { catalog: ReturnType<typeof useModelCatalog> }) {
  const { current, earlier } = splitCatalog(models ?? []);
  const credits = scoreCredits(models ?? []);

  return (
    <Card>
      <div className="model-catalog">
        <div className="model-catalog-head">
          <p>A model listed here is not always one your agents can use.</p>
          <Button variant="secondary" onClick={() => void refresh()} disabled={busy}>{busy ? "Refreshing…" : "Refresh"}</Button>
        </div>
        {error && <p>Catalog unavailable: {error}. Routing is unaffected.</p>}
        {!error && models === null && <p role="status">Reading model catalog…</p>}
        {!error && models?.length === 0 && <p>No models yet. Refresh to collect them from your agents and this workspace’s own runs.</p>}
        <SizeTables tables={sizeTables} clearTasks={clearTasks} />
        {current.length > 0 && <ModelTable models={current} label="Models" />}
        {earlier.length > 0 && (
          <details className="catalog-disclosure">
            <summary>{earlier.length === 1 ? "1 earlier model" : `${earlier.length} earlier models`}</summary>
            <ModelTable models={earlier} label="Earlier models" />
          </details>
        )}
        {credits.length > 0 && (
          <p className="fine-print">
            A range covers the effort levels tested. Scores: {credits.map((text, i) => <Fragment key={text}>{i > 0 && " · "}<Credit text={text} /></Fragment>)}
          </p>
        )}
      </div>
    </Card>
  );
}
