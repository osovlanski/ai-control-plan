import { useState, type CSSProperties, type ReactNode } from "react";
import drivers from "../assets/about/drivers.webp";
import kernel from "../assets/about/kernel.webp";
import services from "../assets/about/services.webp";
import shell from "../assets/about/shell.webp";
import globe from "../assets/orbit/still.webp";
import "../styles/about.css";
import { SCOPE, SCOPE_BUCKETS, scopeSummary, type ScopeBucket } from "./about-data.js";
import { StackedBar } from "./AboutCharts.js";
import { AboutLive } from "./AboutLive.js";

const COMPONENTS = [
  ["Shell / desktop", "Operator UI", "Describe a goal in a Missions chat thread, preview its route, answer approvals, open installed agents in Apps and inspect the work in Overview."],
  ["Kernel / scheduler", "Control plane", "Owns task and run state, durable waits, resource admission, checkpoints and recovery. The router records why an assistant is eligible and why it was chosen."],
  ["Processes", "Tasks and runs", "A task holds the goal; a run is an execution attempt by an assistant. Repository work uses isolated worktrees. Compare and race can run alternative attempts."],
  ["Device drivers", "Provider adapters", "A shared execution interface connects Claude Code, Codex and other configured environments. Each adapter declares its capabilities; support differs by provider."],
  ["Package manager / configuration", "Cockpit and the Composer", "Cockpit owns installed assets and global configuration. Installed agents such as DIY are listed in Apps and pinned by digest. When enabled, the Composer selects supported assets, requests a context bundle and binds a per-run profile."],
  ["Memory / filesystem", "Context and checkpoints", "Context bundles supply instructions and selected memory. Checkpoints preserve work for continuation. Cockpit owns durable memory; context observations report what a provider exposes."],
  ["System logs / accounting", "Events and usage evidence", "Normalized events, routing decisions, verification results and usage records explain what happened. Unknown model identity, tokens or cost remain explicit."],
] as const;

/** The steps of a mission: what happens in a line, and the whole of it. */
const PATH = [
  { title: "Prompt", line: "You say what you want done, and where.", text: "Describe the goal, repository and constraints in a Missions thread. Previewing records a task and its route without starting an agent; follow-ups stay in the same thread." },
  { title: "Routing", line: "It picks an agent and tells you why.", text: "Filter configured assistants by capability, availability and policy, then explain the choice. When enabled, composition also prepares assets, context and a run policy." },
  { title: "Execution", line: "The agent works in its own copy, and asks before a risky step.", text: "Start the selected adapter in the task workspace and stream events. Approvals can pause the run; configured waits and failover can continue from a checkpoint." },
  { title: "Verification", line: "Your checks run, and the evidence is kept.", text: "Evaluate the configured checks and preserve their evidence. Checks can pass, fail, be blocked or be skipped. Required failures or blocked checks need operator attention." },
  { title: "Result", line: "You read the answer next to its proof.", text: "Review the answer, changes, checkpoint and verification record. Provider completion alone does not prove correctness; skipped checks are not passing checks." },
] as const;

const LAYERS: ReadonlyArray<{ name: string; picture: string; role: string; parts: ReadonlyArray<[string, ScopeBucket]>; flow?: string }> = [
  { name: "Shell", picture: shell, role: "Where you work", flow: "Goals, approvals and answers go down",
    parts: [["Missions and chat threads", "implemented"], ["Scheduled", "implemented"], ["Apps", "gated"], ["Overview", "implemented"], ["aos CLI", "implemented"], ["Phone app", "implemented"], ["Phone over MCP", "implemented"], ["Needs-you alerts", "gated"]] },
  { name: "Kernel", picture: kernel, role: "The control plane", flow: "Runs start in isolated workspaces",
    parts: [["Router", "implemented"], ["Model selection", "shadow"], ["Composer", "gated"], ["Scheduler", "implemented"], ["Autopilot", "gated"], ["Approvals", "implemented"]] },
  { name: "Drivers", picture: drivers, role: "Assistant runtimes", flow: "Events, usage and results come back up",
    parts: [["Claude Code", "implemented"], ["Codex", "implemented"], ["Cursor", "implemented"], ["Bedrock", "implemented"], ["OpenRouter", "gated"]] },
  { name: "Services", picture: services, role: "Evidence and state",
    parts: [["Verification", "implemented"], ["Checkpoints and recovery", "implemented"], ["Usage and telemetry", "implemented"], ["Memory via Cockpit", "shadow"], ["Installed agents via Cockpit", "gated"], ["Cost dashboard", "planned"]] },
];

const scopeTone = (id: ScopeBucket) => `about-scope-tone about-scope-${id}`;

/** The four layers as sheets of glass, one above the other, and what the chosen one holds. */
function Layers() {
  const [picked, setPicked] = useState("Kernel");
  const layer = LAYERS.find(l => l.name === picked)!;
  return <div className="about-built">
    <ol className="about-stack" aria-label="Agentic OS layers, top to bottom">
      {LAYERS.map((l, i) => <li key={l.name} style={{ "--at": i } as CSSProperties}>
        <button type="button" aria-pressed={l === layer} aria-controls="about-layer" onClick={() => setPicked(l.name)}>
          <span>{l.name}</span><img src={l.picture} alt="" draggable={false} />
        </button>
      </li>)}
    </ol>
    <section id="about-layer" className="about-layer" aria-labelledby="about-layer-name">
      <h2 id="about-layer-name">{layer.name}</h2>
      <p>{layer.role}</p>
      <ul className="about-map-parts">
        {layer.parts.map(([part, bucket]) => <li key={part} className={scopeTone(bucket)}>
          {part}<span className="sr-only"> ({SCOPE_BUCKETS.find(b => b.id === bucket)!.label})</span>
        </li>)}
      </ul>
      <ul className="about-map-key" aria-label="Border key">
        {SCOPE_BUCKETS.filter(b => layer.parts.some(([, bucket]) => bucket === b.id)).map(b => <li key={b.id}><i className={scopeTone(b.id)} aria-hidden="true" />{b.label}</li>)}
      </ul>
      {layer.flow && <p className="about-flow">{layer.flow}</p>}
    </section>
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

/** A line that opens. What is inside is made, and read from the plane, only while it is open. */
function Fold({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <section className="about-fold" aria-labelledby={id}>
    <h2 id={id}><button type="button" aria-expanded={open} aria-controls={`${id}-body`} onClick={() => setOpen(!open)}>{title}<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg></button></h2>
    <div id={`${id}-body`} hidden={!open}>{open && children}</div>
  </section>;
}

const VIEWS = [["built", "How it’s built"], ["path", "How a mission runs"]] as const;

/** About: what the system is made of, how a mission goes through it, and the long texts behind three lines. */
export function About() {
  const [view, setView] = useState<(typeof VIEWS)[number][0]>("built");
  return <article className="about-page" aria-labelledby="about-title">
    <header className="about-head">
      <h1 id="about-title"><span className="sr-only">About Agentic OS. </span>{view === "built" ? "Four layers." : "From goal to proof."}</h1>
      <div className="about-tabs" role="group" aria-label="About">
        {VIEWS.map(([id, label]) => <button key={id} type="button" aria-pressed={id === view} onClick={() => setView(id)}>{label}</button>)}
      </div>
    </header>
    <p className="about-lede">One workspace to coordinate work across AI assistants, stay in control as it runs, and inspect the evidence behind the result.</p>
    {view === "built" ? <Layers /> : <Path />}

    <div className="about-folds">
      <Fold id="about-live-title" title="This workspace, live">
        <p>Read from this plane as you look. Where the plane does not report something, the chart says so instead of guessing.</p>
        <AboutLive />
      </Fold>
      <Fold id="about-status" title="What is ready and what is planned">
        <p>What the code ships and its default, not the live configuration of your workspace.
          Routing records and agent capabilities show what a particular run can use.</p>
        <StackedBar parts={scopeSummary()} tone={scopeTone}
          label={`${SCOPE.length} areas: ${scopeSummary().map(b => `${b.count} ${b.label.toLowerCase()}`).join(", ")}`} />
        <div className="about-capabilities">
          {SCOPE.map((area, i) => <section key={area.name} aria-labelledby={`about-scope-${i}`}>
            <span className={`about-status about-status-${area.bucket}`}>{area.status}</span>
            <h3 id={`about-scope-${i}`}>{area.name}</h3>
            <p>{area.text}</p>
          </section>)}
        </div>
      </Fold>
      <Fold id="about-architecture" title="Architecture">
        <p>Agentic OS is a local-first control plane. Like a traditional Linux system, it separates the interface, scheduling,
          execution and shared services. This is an architectural analogy: Agentic OS is an
          application running on your host OS, not a Linux distribution or a replacement for its security boundaries.</p>
        <table className="about-comparison">
          <caption>Linux concepts and their Agentic OS counterparts</caption>
          <thead><tr><th scope="col">Linux system</th><th scope="col">Agentic OS</th></tr></thead>
          <tbody>{COMPONENTS.map(([linux, component, explanation]) => <tr key={linux}>
            <th scope="row">{linux}</th><td><strong>{component}</strong><p>{explanation}</p></td>
          </tr>)}</tbody>
        </table>
      </Fold>
    </div>

    <nav className="about-links" aria-label="Explore Agentic OS">
      <a href="#/overview">Open Overview</a>
      <a href="#/agents">Inspect agents</a>
      <a href="#/routing">Explore routing</a>
    </nav>
  </article>;
}
