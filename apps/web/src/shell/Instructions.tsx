import { useEffect, useState } from "react";
import edited from "../assets/orbit/bead-needs.webp";
import quiet from "../assets/orbit/bead-quiet.webp";
import ok from "../assets/orbit/bead-running.webp";
import behind from "../assets/orbit/bead-waiting.webp";
import { api, ApiError, type CockpitInstructions } from "../api.js";
import { agoText } from "./agent-room.js";
import { AppsTabs } from "./AppsTabs.js";
import { AGENT, FILE_STATE, fileWords, firstFile, firstPlace, instructionsHeadline, instructionsTrouble, list, partsOf, placeName, rowMiddle, sizeWords, type InstructionFile, type Part, type Place } from "./instructions-view.js";

const BEAD: Record<InstructionFile["state"], string> = { ok, edited, behind, unwritten: quiet, left: quiet };
const Bead = ({ state }: { state: InstructionFile["state"] }) => <img src={BEAD[state]} alt="" draggable={false} className={state === "unwritten" || state === "left" ? "is-off" : undefined} />;
type Picked = { part: number } | { file: number };

function FilePanel({ file }: { file: InstructionFile }) {
  return <article id="instructions-panel" className="tool-panel" aria-label={AGENT[file.assistant]}>
    <p className="tool-what"><Bead state={file.state} />{FILE_STATE[file.state]}</p>
    <h2>{AGENT[file.assistant]}</h2>
    <p className="tool-text">{fileWords(file)}</p>
    <dl>
      <div><dt>File</dt><dd>{file.name}{file.files > 1 ? `, ${file.files} files` : ""}</dd></div>
      {file.parts.length > 0 && <div><dt>Made of</dt><dd dir="auto">{list(file.parts)}</dd></div>}
      {file.size > 0 && <div><dt>Length</dt><dd>{sizeWords(file.size)}</dd></div>}
    </dl>
    <p className="tool-note">{file.state === "ok" ? "Change a part in Cockpit, and every file follows." : "See the difference and settle it in Cockpit."}</p>
  </article>;
}
function PartPanel({ part, readers }: { part: Part; readers: string[] }) {
  return <article id="instructions-panel" className="tool-panel" aria-label={part.name}>
    <p className="tool-what">A part you wrote once</p>
    <h2 dir="auto">{part.name}</h2>
    {part.about && <p className="tool-text" dir="auto">{part.about}</p>}
    <dl><div><dt>Read by</dt><dd>{list(readers)}</dd></div><div><dt>Length</dt><dd data-warn={part.long || undefined}>{sizeWords(part.size)}{part.long ? ", too long to be read in full" : ""}</dd></div></dl>
    <p className="tool-note">Its text is in Cockpit.</p>
  </article>;
}

/** Each part on the left runs into the files it is written to, on the right. */
function Flow({ place, all }: { place: Place; all: readonly Part[] }) {
  const parts = partsOf(place, all), files = place.files;
  const [picked, setPicked] = useState<Picked>({ file: firstFile(place) });
  const lit = (p: Part, f: InstructionFile) => "part" in picked ? parts[picked.part] === p : files[picked.file] === f;
  const file = "file" in picked ? files[picked.file]! : undefined, part = "part" in picked ? parts[picked.part]! : undefined;
  return <>
    <div className="flow" style={{ minHeight: Math.max(parts.length * 54, files.length * 70) }}>
      <div className="flow-parts" role="group" aria-label="Parts">
        {parts.map((p, i) => <button key={p.name} type="button" aria-pressed={p === part} aria-controls="instructions-panel" onClick={() => setPicked({ part: i })}><span dir="auto">{p.name}</span></button>)}
      </div>
      <div className="flow-lines" aria-hidden="true"><svg viewBox="0 0 100 100" preserveAspectRatio="none">
        {parts.flatMap((p, i) => files.map((f, j) => {
          if (!f.parts.includes(p.name)) return null;
          const from = rowMiddle(i, parts.length), to = rowMiddle(j, files.length);
          return <path key={`${i}-${j}`} d={`M0 ${from}C50 ${from} 50 ${to} 100 ${to}`} data-state={f.state} data-on={lit(p, f) || undefined} />;
        }))}
      </svg></div>
      <div className="flow-files" role="group" aria-label="Files">
        {files.map((f, i) => <button key={f.assistant} type="button" aria-pressed={f === file} aria-controls="instructions-panel" onClick={() => setPicked({ file: i })}>
          <Bead state={f.state} /><span><strong>{AGENT[f.assistant]}</strong><small>{FILE_STATE[f.state]}</small></span></button>)}
      </div>
    </div>
    {part ? <PartPanel key={part.name} part={part} readers={files.filter(f => f.parts.includes(part.name)).map(f => AGENT[f.assistant])} /> : file && <FilePanel key={file.assistant} file={file} />}
  </>;
}

/** The Instructions page: the parts a person wrote once, and the file each agent reads them from. It only looks; nothing here writes a file. */
export function Instructions() {
  const [view, setView] = useState<CockpitInstructions>();
  const [error, setError] = useState<Error>();
  const [now, setNow] = useState(() => Date.now());
  const [at, setAt] = useState<number>();
  useEffect(() => {
    let disposed = false;
    api.cockpitInstructions().then(answer => { if (!disposed) { setNow(Date.now()); setView(answer); } })
      .catch((err: Error) => { if (!disposed) setError(err); });
    return () => { disposed = true; };
  }, []);
  const places = view?.on ? view.places : [], open = at ?? firstPlace(places), place = places[open];
  const trouble = error && instructionsTrouble(error);
  return <section className="apps-page instructions-page" aria-label="Instructions">
    <header className="apps-head">
      <div>
        <h1><span className="sr-only">Instructions. </span>{instructionsHeadline(view, error)}</h1>
        {view && <p className="apps-what">You write each part once, and every agent gets its own file. Read from Cockpit {agoText(view.checkedAt, now)}.</p>}
      </div>
      <AppsTabs current="instructions" />
    </header>
    {trouble && <p role={error instanceof ApiError && error.status === 503 ? "status" : "alert"} className="apps-note">{trouble}</p>}
    {view && !view.on && <p className="apps-note">Cockpit is not set to write them, so each agent reads only the file it has.</p>}
    {view && view.unreadable.length > 0 && <p role="status" className="tools-trouble">Cockpit can’t read {list(view.unreadable)}, so no agent gets it.</p>}
    {places.length > 1 && <div className="flow-places" role="group" aria-label="Where the files are">
      {places.map((p, i) => <button key={i} type="button" aria-pressed={i === open} onClick={() => setAt(i)}><span dir="auto">{placeName(p.name)}</span>{p.files.some(f => f.state !== "ok") && <em>{p.files.filter(f => f.state !== "ok").length}<span className="sr-only"> to look at</span></em>}</button>)}
    </div>}
    {place && <Flow key={open} place={place} all={view!.parts} />}
    {view?.on && !view.parts.length && <>
      <p className="apps-note">{!view.today ? "Parts are written in Cockpit, and show up here." : view.today.length ? "Now each agent reads its own file, and they can say different things. Cockpit can make the first parts from these." : "No agent has a file of its own either. The first part is written in Cockpit."}</p>
      {!!view.today?.length && <ul className="flow-today" aria-label="Files the agents have now">{view.today.map((f, i) => <li key={i}><img src={quiet} alt="" className="is-off" /><span><strong>{AGENT[f.assistant]}</strong><small dir="auto">{f.name}, {f.place ?? "every project"}</small></span></li>)}</ul>}
    </>}
  </section>;
}
