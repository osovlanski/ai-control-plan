import { useEffect, useState, type CSSProperties } from "react";
import { ApiError, api } from "../api.js";
import drivers from "../assets/about/drivers.webp";
import kernel from "../assets/about/kernel.webp";
import services from "../assets/about/services.webp";
import shell from "../assets/about/shell.webp";
import claude from "../assets/apps/coral.webp";
import codex from "../assets/apps/teal.webp";
import look from "../assets/chapters/look.webp";
import run from "../assets/chapters/run.webp";
import think from "../assets/chapters/think.webp";
import you from "../assets/orbit/bead-needs.webp";
import globe from "../assets/orbit/still.webp";
import clock from "../assets/schedule/day-ring-small.webp";
import "../styles/about.css";
import { HELPER_NAMES, LAYER_NAMES, PART_STATES, helperParts, layerParts, stateWord, type HelperName, type LayerName, type Part, type PlaneReads } from "./about-layers.js";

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

function usePlane(): PlaneReads | null {
  const [read, setRead] = useState<PlaneReads | null>(null);
  useEffect(() => {
    let disposed = false;
    void readPlane().then(r => { if (!disposed) setRead(r); });
    return () => { disposed = true; };
  }, []);
  return read;
}

/** Parts to press. Every one says whether it works here, and in one line what it is. */
function Parts({ parts, hint }: { parts: Part[] | null; hint: string }) {
  const [picked, setPicked] = useState<string | null>(null);
  if (!parts) return <p role="status" className="about-flow">Reading what is on…</p>;
  const part = parts.find(p => p.name === picked);
  return <>
    <ul className="about-parts">
      {parts.map(p => <li key={p.name}><button type="button" aria-label={`${p.name}, ${stateWord(p.state)}`} data-state={p.state} aria-pressed={p === part} aria-controls="about-part" onClick={() => setPicked(p === part ? null : p.name)}>
        <i aria-hidden="true" />{p.name}</button></li>)}
    </ul>
    <ul className="about-key" aria-label="What the marks mean">
      {PART_STATES.filter(([id]) => parts.some(p => p.state === id)).map(([id, word]) => <li key={id} data-state={id}><i aria-hidden="true" />{word}</li>)}
    </ul>
    <p id="about-part" className="about-flow" role="status">{part ? <><b>{part.name}.</b> {part.text}</> : hint}</p>
  </>;
}

/** What the chosen layer holds. */
export function LayerPanel({ name, read }: { name: LayerName; read: PlaneReads | null }) {
  const { role, flow } = LAYERS[name];
  return <section id="about-layer" className="about-layer" aria-labelledby="about-layer-name" aria-busy={!read}>
    <h2 id="about-layer-name">{name}</h2>
    <p>{role}</p>
    <Parts parts={read && layerParts(name, read)} hint={flow ?? "Press a part to see what it does."} />
  </section>;
}

/** The four layers as sheets of glass, one above the other, and what the chosen one holds. */
function Layers() {
  const [picked, setPicked] = useState<LayerName>("Kernel");
  const read = usePlane();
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

const WHO = { you: { name: "You", picture: you }, claude: { name: "Claude", picture: claude }, codex: { name: "Codex", picture: codex } } as const;
type Who = keyof typeof WHO;

/**
 * One job three ways, stop by stop: who has the work, and what happens to it there. `loops` are the stops that repeat
 * by themselves. By hand you pick the models, so they are named; here the size of the task picks them.
 */
const WAYS: ReadonlyArray<{ id: string; name: string; stops: ReadonlyArray<readonly [Who, string]>; loops?: readonly [number, number]; line: string; text: string }> = [
  { id: "one", name: "One tool", stops: [["you", "Ask"], ["claude", "Opus writes"], ["you", "Review it"]],
    line: "Enough for a question or a small change.",
    text: "Open the tool itself, it is the shortest way. But no other model reads the work, so you are its only reviewer." },
  { id: "hand", name: "Two tools, by hand", stops: [["you", "Ask"], ["claude", "Opus writes"], ["you", "Hand it over"], ["codex", "Astra reviews"], ["you", "Bring findings back"], ["claude", "Opus fixes"], ["you", "Hand it over again"], ["codex", "Astra reviews"], ["you", "Check and decide"]],
    line: "A second model reads the work, and you pass it back and forth.",
    text: "Neither tool knows what the other one did. You pass on the goal, the version and the findings, and keep track of what is still open." },
  { id: "aos", name: "With Agentic OS", stops: [["you", "Ask"], ["claude", "Claude writes"], ["you", "Press review"], ["codex", "Codex reviews"], ["claude", "Claude fixes"], ["codex", "Codex reviews"], ["you", "Decide"]], loops: [3, 5],
    line: "The same two agents, and the work moves between them by itself.",
    text: "One approval on a finished mission starts it. Codex reads that exact commit, Claude gets the findings, and it repeats, up to three reviews. It passes only when your checks pass too. Merging stays with you." },
];
/** The parts of the system by the job they take over, each next to how it goes by hand. */
const HELPERS: Record<HelperName, { picture: string; role: string; line: string }> = {
  Operator: { picture: think, role: "Plans the job", line: "By hand you break up the job and guess what it costs. Here you can get a plan first, and approve it." },
  Composer: { picture: look, role: "Prepares each run", line: "By hand you load the same instructions again and again. Here each run gets the ones that fit it." },
  Kernel: { picture: globe, role: "Decides who and when", line: "By hand you pick the tool and come back when a limit ends. Here that is done for you." },
  Harness: { picture: run, role: "Runs every agent alike", line: "By hand each tool has its own rules and its own log. Here one set holds for all of them." },
  Autopilot: { picture: clock, role: "Works while you’re away", line: "By hand nothing moves until you ask. Here it can work through your list in hours you book." },
  "Around you": { picture: you, role: "Keeps it in one place", line: "By hand every tool has its own app and history. Here it is one site, on your phone too." },
};

/** The six parts as glass signs, and what the chosen one takes off your hands. */
function Helpers({ read }: { read: PlaneReads | null }) {
  const [picked, setPicked] = useState<HelperName>("Operator");
  return <section className="about-layer" aria-labelledby="about-hands" aria-busy={!read}>
    <h2 id="about-hands">Off your hands</h2>
    <ul className="about-helpers" aria-label="Who does it here">
      {HELPER_NAMES.map(name => {
        const off = read !== null && helperParts(name, read).every(p => p.state === "off");
        return <li key={name} data-off={off || undefined}><button type="button" aria-pressed={name === picked} aria-controls="about-helper" onClick={() => setPicked(name)}>
          <img src={HELPERS[name].picture} alt="" draggable={false} /><span>{name}</span><small>{HELPERS[name].role}{off && <em>Off here</em>}</small></button></li>;
      })}
    </ul>
    <div id="about-helper" className="about-helper" role="group" aria-label={picked}>
      <p>{HELPERS[picked].line}</p>
      <Parts key={picked} parts={read && helperParts(picked, read)} hint="Press one to see what it does." />
    </div>
  </section>;
}

const yourStops = (way: (typeof WAYS)[number]) => way.stops.filter(([who]) => who === "you").length;

/** The same job in one tool, in two by hand and here, and what else moves off your hands. */
export function Why({ read }: { read: PlaneReads | null }) {
  const [picked, setPicked] = useState("aos");
  const way = WAYS.find(w => w.id === picked)!;
  return <div className="about-why">
    <ul className="about-ways" aria-label="One job, three ways">
      {WAYS.map(w => <li key={w.id} data-picked={w === way || undefined}>
        <button type="button" aria-pressed={w === way} aria-controls="about-way" onClick={() => setPicked(w.id)}>{w.name}<small>{yourStops(w)} stops for you</small></button>
        <ol aria-label={`${w.name}, stop by stop`}>
          {w.stops.map(([who, what], i) => <li key={i} data-who={who} data-loops={(w.loops && i >= w.loops[0] && i <= w.loops[1]) || undefined}>
            <img src={WHO[who].picture} alt="" draggable={false} /><span>{who === "you" && <span className="sr-only">You: </span>}{what}</span></li>)}
        </ol>
      </li>)}
    </ul>
    <ul className="about-key about-who" aria-label="Who has the work">
      {Object.entries(WHO).map(([id, { name, picture }]) => <li key={id}><img src={picture} alt="" />{name}</li>)}
      <li><i aria-hidden="true" />Repeats by itself</li>
    </ul>
    <section id="about-way" className="about-step" aria-labelledby="about-way-name">
      <h2 id="about-way-name"><span className="sr-only">{way.name}: </span>{way.line}</h2>
      <p>{way.text}</p>
    </section>
    <Helpers read={read} />
  </div>;
}

const VIEWS = [["built", "How it’s built"], ["path", "How a mission runs"], ["why", "Why use it"]] as const;
type View = (typeof VIEWS)[number][0];
const HEADS: Record<View, { title: string; lede: string }> = {
  built: { title: "Four layers.", lede: "What this workspace is made of, and what is on in it right now." },
  path: { title: "From goal to proof.", lede: "What happens between your words and the result." },
  why: { title: "Same agents, fewer handovers.", lede: "One job, three ways: one agent writes it, another reviews it, and the findings get fixed." },
};
function LiveWhy() { return <Why read={usePlane()} />; }

const ARCHITECTURE = "https://github.com/osovlanski/ai-control-plan/blob/main/docs/ARCHITECTURE.md";

/** About: what the system is made of and what of it is on here, how a mission goes through it, or why not by hand. */
export function About() {
  const [view, setView] = useState<View>("built");
  return <article className="about-page" aria-labelledby="about-title">
    <header className="about-head">
      <h1 id="about-title"><span className="sr-only">About Agentic OS. </span>{HEADS[view].title}</h1>
      <div className="about-tabs" role="group" aria-label="About">
        {VIEWS.map(([id, label]) => <button key={id} type="button" aria-pressed={id === view} onClick={() => setView(id)}>{label}</button>)}
      </div>
    </header>
    <p className="about-lede">{HEADS[view].lede}</p>
    {view === "built" ? <Layers /> : view === "path" ? <Path /> : <LiveWhy />}
    <p className="about-more"><a href={ARCHITECTURE} target="_blank" rel="noreferrer">The architecture in full, on GitHub</a></p>
  </article>;
}
