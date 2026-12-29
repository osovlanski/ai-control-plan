import { useEffect, useState, type CSSProperties } from "react";
import { ApiError, api } from "../api.js";
import drivers from "../assets/about/drivers.webp";
import kernel from "../assets/about/kernel.webp";
import services from "../assets/about/services.webp";
import shell from "../assets/about/shell.webp";
import globe from "../assets/orbit/still.webp";
import "../styles/about.css";
import { LAYER_NAMES, PART_STATES, layerParts, stateWord, type LayerName, type PlaneReads } from "./about-layers.js";

/** The steps of a mission: what happens in a line, and the whole of it. */
const PATH = [
  { title: "Prompt", line: "You say what you want done, and where.", text: "Describe the goal, repository and constraints in a Missions thread. Previewing records a task and its route without starting an agent; follow-ups stay in the same thread." },
  { title: "Routing", line: "It picks an agent and tells you why.", text: "Filter configured assistants by capability, availability and policy, then explain the choice. When enabled, composition also prepares assets, context and a run policy." },
  { title: "Execution", line: "The agent works in its own copy, and asks before a risky step.", text: "Start the selected adapter in the task workspace and stream events. Approvals can pause the run; configured waits and failover can continue from a checkpoint." },
  { title: "Verification", line: "Your checks run, and the evidence is kept.", text: "Evaluate the configured checks and preserve their evidence. Checks can pass, fail, be blocked or be skipped. Required failures or blocked checks need operator attention." },
  { title: "Result", line: "You read the answer next to its proof.", text: "Review the answer, changes, checkpoint and verification record. Provider completion alone does not prove correctness; skipped checks are not passing checks." },
] as const;

const LAYERS: Record<LayerName, { picture: string; role: string; flow?: string }> = {
  Shell: { picture: shell, role: "Where you work", flow: "Goals, approvals and answers go down" },
  Kernel: { picture: kernel, role: "The control plane", flow: "Runs start in isolated workspaces" },
  Drivers: { picture: drivers, role: "The agents that do the work", flow: "Events, usage and results come back up" },
  Services: { picture: services, role: "Evidence and state" },
};

/** One read when the page opens: a part's state is what the plane said then. */
async function readPlane(): Promise<PlaneReads> {
  const orNull = <T,>(read: Promise<T>) => read.catch(() => null);
  const [workspace, assistants, catalog, autopilot, apps] = await Promise.all([
    orNull(api.workspace()), orNull(api.assistants()), orNull(api.runtimeCatalog()), orNull(api.autopilotState()),
    // 503 is the plane's answer for "not linked to Cockpit's list", which is off and not a failed read.
    api.installedAgents().catch((e: unknown) => (e instanceof ApiError && e.status === 503 ? "off" as const : null)),
  ]);
  return { workspace, assistants, catalog, autopilot, apps };
}

/** What the chosen layer holds. Every part says whether it works here, and in one line what it is. */
export function LayerPanel({ name, read }: { name: LayerName; read: PlaneReads | null }) {
  const [picked, setPicked] = useState<string | null>(null);
  const parts = read ? layerParts(name, read) : [];
  const part = parts.find(p => p.name === picked);
  const { role, flow } = LAYERS[name];
  return <section id="about-layer" className="about-layer" aria-labelledby="about-layer-name" aria-busy={!read}>
    <h2 id="about-layer-name">{name}</h2>
    <p>{role}</p>
    {!read ? <p role="status" className="about-flow">Reading what is on…</p> : <>
      <ul className="about-parts">
        {parts.map(p => <li key={p.name}><button type="button" aria-label={`${p.name}, ${stateWord(p.state)}`} data-state={p.state} aria-pressed={p === part} aria-controls="about-part" onClick={() => setPicked(p === part ? null : p.name)}>
          <i aria-hidden="true" />{p.name}</button></li>)}
      </ul>
      <ul className="about-key" aria-label="What the marks mean">
        {PART_STATES.filter(([id]) => parts.some(p => p.state === id)).map(([id, word]) => <li key={id} data-state={id}><i aria-hidden="true" />{word}</li>)}
      </ul>
      <p id="about-part" className="about-flow" role="status">{part ? <><b>{part.name}.</b> {part.text}</> : flow ?? "Press a part to see what it does."}</p>
    </>}
  </section>;
}

/** The four layers as sheets of glass, one above the other, and what the chosen one holds. */
function Layers() {
  const [picked, setPicked] = useState<LayerName>("Kernel");
  const [read, setRead] = useState<PlaneReads | null>(null);
  useEffect(() => {
    let disposed = false;
    void readPlane().then(r => { if (!disposed) setRead(r); });
    return () => { disposed = true; };
  }, []);
  return <div className="about-built">
    <ol className="about-stack" aria-label="Agentic OS layers, top to bottom">
      {LAYER_NAMES.map((name, i) => <li key={name} style={{ "--at": i } as CSSProperties}>
        <button type="button" aria-pressed={name === picked} aria-controls="about-layer" onClick={() => setPicked(name)}>
          <span>{name}</span><img src={LAYERS[name].picture} alt="" draggable={false} />
        </button>
      </li>)}
    </ol>
    <LayerPanel key={picked} name={picked} read={read} />
  </div>;
}

/** The five steps as one globe that clears on the way. */
function Path() {
  const [picked, setPicked] = useState(0);
  const step = PATH[picked]!;
  return <div className="about-path">
    <ol aria-label="From prompt to result">
      {PATH.map((s, i) => <li key={s.title}><button type="button" aria-pressed={i === picked} aria-controls="about-step" data-step={i + 1} onClick={() => setPicked(i)}>
        <i><img src={globe} alt="" draggable={false} /></i><span>{s.title}</span></button></li>)}
    </ol>
    <section id="about-step" className="about-step" aria-labelledby="about-step-name">
      <h2 id="about-step-name"><span className="sr-only">{step.title}: </span>{step.line}</h2>
      <p>{step.text}</p>
    </section>
  </div>;
}

const VIEWS = [["built", "How it’s built"], ["path", "How a mission runs"]] as const;

const ARCHITECTURE = "https://github.com/osovlanski/ai-control-plan/blob/main/docs/ARCHITECTURE.md";

/** About: what the system is made of and what of it is on here, or how a mission goes through it. */
export function About() {
  const [view, setView] = useState<(typeof VIEWS)[number][0]>("built");
  return <article className="about-page" aria-labelledby="about-title">
    <header className="about-head">
      <h1 id="about-title"><span className="sr-only">About Agentic OS. </span>{view === "built" ? "Four layers." : "From goal to proof."}</h1>
      <div className="about-tabs" role="group" aria-label="About">
        {VIEWS.map(([id, label]) => <button key={id} type="button" aria-pressed={id === view} onClick={() => setView(id)}>{label}</button>)}
      </div>
    </header>
    <p className="about-lede">{view === "built" ? "What this workspace is made of, and what is on in it right now." : "What happens between your words and the result."}</p>
    {view === "built" ? <Layers /> : <Path />}
    <p className="about-more"><a href={ARCHITECTURE} target="_blank" rel="noreferrer">The architecture in full, on GitHub</a></p>
  </article>;
}
