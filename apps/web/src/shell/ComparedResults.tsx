import { useState } from "react";
import { api, type Comparison, type TaskDetail, type TaskEvent } from "../api.js";
import { comparedHeadline, comparedResults, differences, type ComparedResult } from "./compared.js";
import { splitLead } from "./chapters.js";
import { HowRows } from "./HowItGotHere.js";
import { RichText } from "./RichText.js";

/** Longer replies fold, so the two results stay beside each other. */
const REPLY_FOLD = 260;

function Reply({ text }: { text: string }) {
  const split = splitLead(text), rest = split?.rest ?? text, long = rest.length > REPLY_FOLD;
  const [open, setOpen] = useState(false);
  return <div className="compared-reply">
    {split && <p className="compared-lead" dir="auto">{split.lead}</p>}
    <div className={long && !open ? "is-clamped" : undefined}><RichText text={rest} /></div>
    {long && <button type="button" className="chat-fold" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show the whole answer"}</button>}
  </div>;
}

function Result({ result, busy, onKeep }: { result: ComparedResult; busy: boolean; onKeep: (() => void) | null }) {
  const { name, model, unfinished, rows, reply, files, branch, outcome } = result;
  return <article className={`compared-result${outcome ? ` is-${outcome}` : ""}`} aria-label={name}>
    <header><h3>{name}</h3>{outcome && <span className="compared-outcome">{outcome === "kept" ? "Kept" : "Not kept"}</span>}</header>
    {(model?.text || model?.note) && <p className="compared-model">{model.text || model.note}{model.text && model.note && <small>{model.note}</small>}</p>}
    {unfinished && <p className="compared-unfinished">{unfinished}</p>}
    <HowRows rows={rows} />
    {reply && <Reply text={reply} />}
    {(files.length > 0 || branch) && <details className="task-fold"><summary>{files.length ? "Files" : "Branch"}</summary>
      {files.length > 0 && <ul className="compared-files">{files.map(f => <li key={f.path}><bdi>{f.path}</bdi>{f.only && <small>only here</small>}</li>)}</ul>}
      {branch && <p className="fine-print">Branch <code>{branch}</code></p>}
    </details>}
    {onKeep && <button type="button" className="btn btn-primary compared-keep" disabled={busy} onClick={onKeep}>Keep {name}'s result</button>}
  </article>;
}

/**
 * The results of agents that did the same mission side by side. While it waits for a choice every result has its
 * button; the plane merges the kept one and leaves the others on their branches.
 */
export function ComparedResults({ taskId, comparison, runs, events, waiting, onKept }: {
  taskId: string; comparison: Comparison; runs: TaskDetail["runs"]; events: readonly TaskEvent[];
  /** The mission waits for this choice. */
  waiting: boolean; onKept: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const results = comparedResults(comparison, runs, events);
  const { title, note } = comparedHeadline(comparison, results);
  const apart = differences(comparison, results);
  const keep = (runId: string) => {
    setBusy(true); setError("");
    void api.resolveComparison(taskId, runId).catch((e: unknown) => setError(`Not kept: ${e instanceof Error ? e.message : String(e)}`))
      .then(onKept).finally(() => setBusy(false));
  };
  return <section className="compared" aria-label="Compared results">
    <h2>{title}</h2>
    {apart.length > 0 && <p className="compared-apart">{apart.join(" ")}</p>}
    <div className="compared-results">{results.map(r => <Result key={r.runId} result={r} busy={busy}
      onKeep={waiting && !comparison.decided ? () => keep(r.runId) : null} />)}</div>
    {error && <p className="error" role="alert">{error}</p>}
    {note && <p className="compared-note">{note}</p>}
    {comparison.decided?.mergedRef && <p className="fine-print">Merged as <code>{comparison.decided.mergedRef.slice(0, 8)}</code></p>}
  </section>;
}
