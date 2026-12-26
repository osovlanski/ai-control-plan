import { useEffect, useRef, useState } from "react";
import type { RuntimeCatalogEntry } from "../api.js";
import { Button } from "../ui.jsx";
import { configEntry, configSnippet } from "./runtime-registry.js";

type CopyKind = "snippet" | "entry";
const STEPS = ["Install", "Sign in", "Copy one entry", "Restart, then check"];

/**
 * Pick one agent, then four steps, one at a time. The YAML stays hidden until asked for. Nothing here writes
 * configuration: the plane never installs, signs in or edits config.
 */
export function AddAgent({ entries, takenIds, onRecheck, onClose }: {
  entries: RuntimeCatalogEntry[]; takenIds: string[]; onRecheck: () => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [provider, setProvider] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const [showYaml, setShowYaml] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { if (dialog.current && !dialog.current.open) dialog.current.showModal(); }, []);

  const pick = (next: string | null) => { setProvider(next); setStep(0); setShowYaml(false); setNote(null); };
  const go = (next: number) => { setStep(next); setNote(null); };
  const agent = entries.find((e) => e.provider === provider);
  const copy = async (kind: CopyKind, text: string) => {
    try { await navigator.clipboard.writeText(text); setNote({ ok: true, text: `Copied ${kind}.` }); }
    catch { setNote({ ok: false, text: "Copy failed: show the YAML, select the text and copy it." }); }
  };
  // The dialog closes itself, so the browser gives the focus back to the button that opened it.
  const close = () => dialog.current?.close();

  return <dialog ref={dialog} className="agent-add" aria-labelledby="agent-add-title" onClose={onClose}
    onClick={(event) => { if (event.target === dialog.current) close(); }}>
    <div className="agent-add-body">
      <div className="agent-add-head">
        <h2 id="agent-add-title">{agent ? `Add ${agent.label}` : "Add an agent"}</h2>
        <button type="button" className="agent-round" aria-label="Close" onClick={close}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
      </div>
      {!agent && <>
        <p className="fine-print">Pick one and follow four steps. Agentic OS never installs an agent, signs in or writes config for you.</p>
        {entries.length === 0
          ? <p>Every agent this version knows is already set up.</p>
          : <ul className="agent-add-list">{entries.map((e) => <li key={e.provider}>
              <button type="button" onClick={() => pick(e.provider)}>
                <strong>{e.label}</strong><span>{e.provider} · {e.transport}</span>
                {e.maturity === "scaffold" && <span className="agent-chip" data-tone="warn">scaffold</span>}
              </button></li>)}</ul>}
      </>}
      {agent && <section aria-label={`Add ${agent.label}`}>
        <p className="fine-print">
          {agent.maturity === "scaffold" ? "Scaffold: event mapping not proven. " : ""}
          {agent.approvalModes.length ? `Enforces: ${agent.approvalModes.join(", ")}` : "Enforces no approval mode"}
          {` · conformance ${agent.conformanceRequired ? "required before routing" : "not required"}`}
        </p>
        <ol className="agent-steps">{STEPS.map((name, i) => <li key={name}>
          <button type="button" aria-current={i === step ? "step" : undefined} data-done={i < step || undefined} onClick={() => go(i)}><i aria-hidden="true">{i + 1}</i><span>{name}</span></button>
        </li>)}</ol>
        <div className="agent-step" role="group" aria-label={`Step ${step + 1} of 4`}>
          {step === 0 && <><h3>Install {agent.label}</h3>
            <p>{agent.docs?.install
              ? <>Follow the <a href={agent.docs.install} target="_blank" rel="noreferrer">official install guide</a> on the computer that runs Agentic OS.</>
              : "This build lists no official install link. Use the provider’s own instructions."}</p></>}
          {step === 1 && <><h3>Sign in</h3>
            <p>{agent.docs?.auth
              ? <>Sign in with the agent’s own tool, as the <a href={agent.docs.auth} target="_blank" rel="noreferrer">official sign-in guide</a> says.</>
              : "This build lists no official sign-in link. Use the provider’s own tools."}</p></>}
          {step === 2 && <><h3>Add it to <code>config.yaml</code></h3>
            <p>
              Copy the entry and paste it under the existing <code>assistants:</code> key in this workspace’s <code>config.yaml</code>,
              matching its indentation. If the file has no <code>assistants:</code> key, copy the full snippet instead.
              Set any options the agent needs.
            </p>
            <div className="runtime-actions">
              <Button onClick={() => void copy("entry", configEntry(agent.provider, takenIds))}>Copy entry</Button>
              <Button variant="secondary" onClick={() => void copy("snippet", configSnippet(agent.provider, takenIds))}>Copy snippet</Button>
              <button type="button" className="agent-link" aria-expanded={showYaml} aria-controls="agent-add-yaml" onClick={() => setShowYaml((v) => !v)}>{showYaml ? "Hide YAML" : "Show YAML"}</button>
            </div>
            <div id="agent-add-yaml" hidden={!showYaml}>
              {showYaml && <pre className="runtime-snippet" aria-label={`Config snippet for ${agent.label}`}><code>{configSnippet(agent.provider, takenIds)}</code></pre>}
            </div></>}
          {step === 3 && <><h3>Restart, then check</h3>
            <p>Agentic OS reads <code>config.yaml</code> when it starts. After the restart {agent.label} gets its own vessel on this page, where you can test it. The page reads again every minute.</p>
            <div className="runtime-actions"><Button onClick={() => { onRecheck(); setNote({ ok: true, text: "Reading the agents again." }); }}>Check now</Button></div></>}
          <p role="status" className="agent-add-note" data-tone={note?.ok === false ? "danger" : undefined}>{note?.text ?? ""}</p>
        </div>
        <div className="agent-add-foot">
          <button type="button" className="agent-link" onClick={() => (step === 0 ? pick(null) : go(step - 1))}>{step === 0 ? "Other agents" : "Back"}</button>
          {step < 3 && <Button variant="secondary" onClick={() => go(step + 1)}>Next step</Button>}
        </div>
      </section>}
    </div>
  </dialog>;
}
