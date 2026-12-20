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

const LIFECYCLE = [
  { title: "Prompt", text: "Describe the goal, repository and constraints in a Missions thread. Previewing records a task and its route without starting an agent; follow-ups stay in the same thread." },
  { title: "Routing", text: "Filter configured assistants by capability, availability and policy, then explain the choice. When enabled, composition also prepares assets, context and a run policy." },
  { title: "Execution", text: "Start the selected adapter in the task workspace and stream events. Approvals can pause the run; configured waits and failover can continue from a checkpoint." },
  { title: "Verification", text: "Evaluate the configured checks and preserve their evidence. Checks can pass, fail, be blocked or be skipped. Required failures or blocked checks need operator attention." },
  { title: "Result", text: "Review the answer, changes, checkpoint and verification record. Provider completion alone does not prove correctness; skipped checks are not passing checks." },
] as const;

const LAYERS: ReadonlyArray<{ name: string; role: string; parts: ReadonlyArray<[string, ScopeBucket]>; flow?: string }> = [
  { name: "Shell", role: "Where you work", flow: "Goals, approvals and answers go down",
    parts: [["Missions and chat threads", "implemented"], ["Scheduled", "implemented"], ["Apps", "gated"], ["Overview", "implemented"], ["aos CLI", "implemented"], ["Phone app", "implemented"], ["Phone over MCP", "implemented"], ["Needs-you alerts", "gated"]] },
  { name: "Kernel", role: "The control plane", flow: "Runs start in isolated workspaces",
    parts: [["Router", "implemented"], ["Model selection", "shadow"], ["Composer", "gated"], ["Scheduler", "implemented"], ["Autopilot", "gated"], ["Approvals", "implemented"]] },
  { name: "Drivers", role: "Assistant runtimes", flow: "Events, usage and results come back up",
    parts: [["Claude Code", "implemented"], ["Codex", "implemented"], ["Cursor", "implemented"], ["Bedrock", "implemented"], ["OpenRouter", "gated"]] },
  { name: "Services", role: "Evidence and state",
    parts: [["Verification", "implemented"], ["Checkpoints and recovery", "implemented"], ["Usage and telemetry", "implemented"], ["Memory via Cockpit", "shadow"], ["Installed agents via Cockpit", "gated"], ["Cost dashboard", "planned"]] },
];

const scopeTone = (id: ScopeBucket) => `about-scope-tone about-scope-${id}`;

export function About() {
  return <article className="about-page" aria-labelledby="about-title">
    <header className="application-heading about-intro">
      <span className="eyebrow">About / How work gets done</span>
      <h1 id="about-title">About Agentic OS</h1>
      <p className="about-intro-lede">One workspace to coordinate work across AI assistants,
        stay in control as it runs, and inspect the evidence behind the result.</p>
      <p>Agentic OS is a local-first control plane. It helps explain where work runs and what
        happened while keeping workspace policy and approvals in your hands.</p>
    </header>

    <section className="about-section" aria-labelledby="about-purpose">
      <span className="eyebrow">01 · What you can do</span>
      <h2 id="about-purpose">Coordinate, supervise and verify</h2>
      <div className="about-pillars">
        <section aria-labelledby="about-coordinate">
          <span className="about-pillar-number" aria-hidden="true">01</span>
          <h3 id="about-coordinate">Choose where work runs</h3>
          <p>Describe a goal and constraints, preview an explainable route, then start it in a configured assistant environment.</p>
        </section>
        <section aria-labelledby="about-supervise">
          <span className="about-pillar-number" aria-hidden="true">02</span>
          <h3 id="about-supervise">Stay in control</h3>
          <p>Follow run events and progress. Approvals can pause execution, and configured waits or recovery can preserve the recorded state.</p>
        </section>
        <section aria-labelledby="about-verify">
          <span className="about-pillar-number" aria-hidden="true">03</span>
          <h3 id="about-verify">Inspect the result</h3>
          <p>Review the response alongside verification evidence. A completed provider run is not proof of correctness; skipped checks are not passes.</p>
        </section>
      </div>
    </section>

    <section className="about-section" aria-labelledby="about-live-title">
      <span className="eyebrow">02 · Live workspace</span>
      <h2 id="about-live-title">What is happening in this workspace</h2>
      <p>Read from this plane as you look. Where the plane does not report something, the chart says so instead of guessing.</p>
      <AboutLive />
    </section>

    <section className="about-section" aria-labelledby="about-map-title">
      <span className="eyebrow">03 · System map</span>
      <h2 id="about-map-title">How the pieces fit</h2>
      <p>Four layers, top to bottom. The border of each part shows how it ships by default.</p>
      <ol className="about-map" aria-label="Agentic OS layers, top to bottom">
        {LAYERS.map(layer => <li key={layer.name} className="about-map-layer">
          <div className="about-map-box">
            <div className="about-map-label"><h3>{layer.name}</h3><span>{layer.role}</span></div>
            <ul className="about-map-parts">
              {layer.parts.map(([part, bucket]) => <li key={part} className={scopeTone(bucket)}>
                {part}<span className="about-sr-only"> ({SCOPE_BUCKETS.find(b => b.id === bucket)!.label})</span>
              </li>)}
            </ul>
          </div>
          {layer.flow && <p className="about-map-flow">{layer.flow}</p>}
        </li>)}
      </ol>
      <ul className="about-map-key" aria-label="Border key">
        {SCOPE_BUCKETS.map(b => <li key={b.id}><i className={scopeTone(b.id)} aria-hidden="true" />{b.label}</li>)}
      </ul>
    </section>

    <section className="about-section" aria-labelledby="about-status">
      <span className="eyebrow">04 · Scope</span>
      <h2 id="about-status">Implemented, gated and planned</h2>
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
    </section>

    <section className="about-section" aria-labelledby="about-architecture-title">
      <details className="about-architecture">
        <summary aria-controls="about-architecture-details">
          <span className="about-architecture-label">
            <span className="eyebrow">05 · Architecture</span>
            <span id="about-architecture-title" className="about-architecture-title">How the system is organized</span>
          </span>
          <span className="about-architecture-action">
            <span className="about-architecture-show">Show architecture</span>
            <span className="about-architecture-hide">Hide architecture</span>
          </span>
        </summary>
        <div id="about-architecture-details" className="about-architecture-details">
          <h2 id="about-linux">An operating-system analogy</h2>
          <p>Like a traditional Linux system, Agentic OS separates the interface, scheduling,
            execution and shared services. This is an architectural analogy: Agentic OS is an
            application running on your host OS, not a Linux distribution or a replacement for its security boundaries.</p>
          <table className="about-comparison">
            <caption>Linux concepts and their Agentic OS counterparts</caption>
            <thead><tr><th scope="col">Linux system</th><th scope="col">Agentic OS</th></tr></thead>
            <tbody>{COMPONENTS.map(([linux, component, explanation]) => <tr key={linux}>
              <th scope="row">{linux}</th><td><strong>{component}</strong><p>{explanation}</p></td>
            </tr>)}</tbody>
          </table>
        </div>
      </details>
    </section>

    <section className="about-section" aria-labelledby="about-lifecycle">
      <span className="eyebrow">06 · Lifecycle</span>
      <h2 id="about-lifecycle">From prompt to result</h2>
      <p>The normal path is prompt → routing → execution → verification → result.
        A wait, approval or recovery can pause that path; the recorded state explains what happens next.</p>
      <ol className="about-lifecycle">
        {LIFECYCLE.map(({ title, text }, index) => <li key={title}>
          <span className="about-step" aria-hidden="true">0{index + 1}</span>
          <div><h3>{title}</h3><p>{text}</p></div>
        </li>)}
      </ol>
    </section>

    <footer className="about-footer">
      <p>Inspect the evidence behind your next run.</p>
      <nav aria-label="Explore Agentic OS">
        <a className="btn" href="#/overview">Open Overview</a>
        <a className="btn" href="#/agents">Inspect agents</a>
        <a className="btn" href="#/routing">Explore routing</a>
      </nav>
    </footer>
  </article>;
}
