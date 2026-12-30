import { useEffect, useId, useState } from "react";
import changed from "../assets/orbit/bead-waiting.webp";
import off from "../assets/orbit/bead-quiet.webp";
import on from "../assets/orbit/bead-running.webp";
import globe from "../assets/orbit/still.webp";
import { api, type ToolRegistry } from "../api.js";
import { agoText } from "./agent-room.js";
import { AppsTabs, registryError } from "./AppsTabs.js";
import { appOf, assistants, beadLayout, failureText, freshChanges, onShelf, SHELVES, toolLabel, toolOrigin, toolReach, toolsHeadline, toolState, type Fresh, type Tool, type ToolKind, type ToolState } from "./tool-shelf.js";

const BEAD: Record<ToolState, string> = { fresh: changed, on, off };
const LONG_SHELF = 12;

/** One kind of tool as a jar with a bead for each. What changed lately lies on top, and what is off at the bottom. */
function Jar({ states }: { states: ToolState[] }) {
  const { size, perRow, shown } = beadLayout(states.length);
  // The jar's picture is 3 by 4, so a share of its width is three quarters of that share of its height.
  return <span className="tool-jar" aria-hidden="true">
    {states.slice(0, shown).reverse().map((state, i) => {
      const row = Math.floor(i / perRow);
      return <img key={i} src={BEAD[state]} alt="" draggable={false} className={`is-${state}`} style={{
        width: `${size}%`, left: `${17 + (i % perRow) * size * 1.02 + (row % 2) * size * .3}%`, bottom: `${10 + row * size * .66}%`,
      }} />;
    })}
    {/* The Agents page's glass, with its light picture in the light themes. */}
    <span className="vessel-glass" />
  </span>;
}

function ToolPanel({ tool, label, fresh, now }: { tool: Tool; label: string; fresh: Fresh | undefined; now: number }) {
  const app = appOf(tool);
  const secrets = tool.requirements.secretRefs.map(s => s.name);
  const reach = toolReach(tool);
  const facts = [
    ["Used by", assistants(tool) || "No assistant"],
    ["Reach", reach],
    ["Needs", secrets.length ? `${secrets.join(", ")}. Kept on the server` : null],
    ["From", toolOrigin(tool)],
    [fresh?.word ?? "", fresh ? agoText(fresh.at, now) : null],
  ].filter((f): f is [string, string] => !!f[1]);
  return <article id="tool-panel" className="tool-panel" aria-label={label}>
    <p className="tool-what"><img src={BEAD[tool.enabled ? "on" : "off"]} alt="" className={tool.enabled ? undefined : "is-off"} />
      {SHELVES.find(s => s.kind === tool.kind)?.one}. {tool.enabled ? "On" : "Off"}</p>
    <h2 dir="auto">{tool.name}</h2>
    {app ? <p className="tool-text">Part of the {app} app. <a href="#/apps">Open Apps</a></p>
      : tool.description && <p className="tool-text" dir="auto">{tool.description}</p>}
    <dl>{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd data-warn={v === reach || undefined}>{v}</dd></div>)}</dl>
    <p className="tool-note">Changes are made in Cockpit.</p>
  </article>;
}

/** The Tools page: everything Cockpit installed for the agents, a jar for each kind. It only looks; nothing here changes a tool. */
export function Tools() {
  const [view, setView] = useState<ToolRegistry>();
  const [fresh, setFresh] = useState<ReadonlyMap<string, Fresh>>(new Map());
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState("");
  const [kind, setKind] = useState<ToolKind>();
  const [picked, setPicked] = useState<string>();
  const [word, setWord] = useState("");
  const names = useId();
  useEffect(() => {
    let disposed = false;
    // The page works without the changes, so a failed read of them only leaves the blue beads out.
    void Promise.all([api.toolRegistry(), api.toolChanges().catch(() => [])]).then(([registry, changes]) => {
      if (disposed) return;
      const at = Date.now();
      setNow(at);
      setFresh(freshChanges(changes, at));
      setView(registry);
    }).catch((err: Error) => { if (!disposed) setError(registryError(err)); });
    return () => { disposed = true; };
  }, []);

  const tools = view?.assets ?? [];
  const shelves = SHELVES.map(s => ({ ...s, tools: onShelf(tools, s.kind, fresh) }));
  const shelf = shelves.find(s => s.kind === kind) ?? shelves.find(s => s.tools.length) ?? shelves[0]!;
  const listed = word ? shelf.tools.filter(t => `${t.name} ${t.description}`.toLowerCase().includes(word.trim().toLowerCase())) : shelf.tools;
  const chosen = shelf.tools.find(t => t.id === picked) ?? listed[0];
  const newest = [...fresh].find(([id]) => tools.some(t => t.id === id));
  const newestName = newest && tools.find(t => t.id === newest[0])?.name;
  const trouble = view && (!view.enabled ? view.observedAt ? "The link to Cockpit is off, so this is the last list it gave." : ""
    : view.lastFailure ? failureText(view.lastFailure) : view.stale ? "This list is old. Cockpit was not read since." : "");

  return <section className="apps-page tools-page" aria-label="Tools">
    <header className="apps-head">
      <div>
        <h1><span className="sr-only">Tools. </span>{toolsHeadline(view, !!error)}</h1>
        {view?.observedAt && <p className="apps-what">
          {newest && <>{newest[1].word} last: <bdi>{newestName}</bdi>. </>}Read from Cockpit {agoText(view.observedAt, now)}.</p>}
      </div>
      <AppsTabs current="tools" />
    </header>
    {error && <p role="alert" className="error">{error}</p>}
    {!view && !error && <p role="status" className="apps-note">Opening the last list from Cockpit.</p>}
    {trouble && <p role="status" className="tools-trouble">{trouble}</p>}
    {view && !tools.length && <div className="apps-none"><img className="tools-globe" src={globe} alt="" draggable={false} />
      <p>{!view.enabled ? "The link is switched on in the settings file on your server." : view.observedAt ? "Tools are installed in Cockpit, and show up here." : "The list comes with the next read."}</p></div>}
    {tools.length > 0 && <>
      <div className="tool-jars" role="group" aria-label="Kinds of tools">
        {shelves.map(s => {
          const states = s.tools.map(t => toolState(t, fresh));
          const news = states.filter(x => x === "fresh").length;
          return <button key={s.kind} type="button" aria-pressed={s === shelf} aria-controls={names} onClick={() => { setKind(s.kind); setWord(""); }}>
            <Jar states={states} />
            <strong>{s.many}</strong>
            <small data-news={news || undefined}>{!s.tools.length ? "None" : news ? `${s.tools.length}, ${news} changed` : s.tools.length}</small>
          </button>;
        })}
      </div>
      {shelf.tools.length === 0 ? <p className="apps-note">Cockpit has no {shelf.many.replace(/^[A-Z](?=[a-z])/, c => c.toLowerCase())}.</p> : <div className="tools-body">
        <div className="tool-shelf">
          {shelf.tools.length > LONG_SHELF && <input className="input" type="search" value={word} onChange={e => setWord(e.target.value)}
            placeholder={`Find in ${shelf.many}`} aria-label={`Find in ${shelf.many}`} />}
          <div id={names} className="tool-names" role="group" aria-label={shelf.many}>
            {listed.map(t => {
              const state = toolState(t, fresh);
              return <button key={t.id} type="button" aria-pressed={t === chosen} aria-controls="tool-panel" onClick={() => setPicked(t.id)}>
                <img src={BEAD[state]} alt="" draggable={false} className={`is-${state}`} />
                <span dir="auto">{toolLabel(t, shelf.tools)}</span>
                {state !== "on" && <span className="sr-only">, {state === "off" ? "off" : fresh.get(t.id)!.word.toLowerCase()}</span>}
              </button>;
            })}
          </div>
          {!listed.length && <p className="apps-note">No tool fits that.</p>}
        </div>
        {chosen && <ToolPanel key={chosen.id} tool={chosen} label={toolLabel(chosen, shelf.tools)} fresh={fresh.get(chosen.id)} now={now} />}
      </div>}
    </>}
  </section>;
}
