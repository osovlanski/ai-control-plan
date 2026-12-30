import { useEffect, useId, useState } from "react";
import look from "../assets/orbit/bead-needs.webp";
import quiet from "../assets/orbit/bead-quiet.webp";
import running from "../assets/orbit/bead-running.webp";
import { api, ApiError, type CockpitMemory } from "../api.js";
import { agoText } from "./agent-room.js";
import { things } from "./health-view.js";
import { beadSize, fits, memoryHeadline, memoryTrouble, spot, TIDY, WAITING_KIND, type Note, type Tidy, type Waiting } from "./memory-view.js";

const beadOf = (n: Note, marked: boolean) => n.kind === "missing" ? quiet : marked ? look : running;
type Fact = [string, string | null | undefined];
const Facts = ({ facts }: { facts: Fact[] }) => <dl>{facts.filter(f => f[1]).map(([k, v]) => <div key={k}><dt>{k}</dt><dd dir="auto">{v}</dd></div>)}</dl>;

function InboxPanel({ inbox, at, onAt }: { inbox: CockpitMemory["inbox"]; at: number; onAt: (n: number) => void }) {
  const w: Waiting | undefined = inbox?.waiting[at];
  if (!w) return <article id="memory-panel" className="tool-panel" aria-label="Inbox">
    <h2>{!inbox ? "The inbox did not answer." : inbox.on ? "The inbox is empty." : "The inbox is off."}</h2>
    <p className="tool-text">{!inbox ? "What waits for you is not known now." : inbox.on ? "New notes come only from missions that worked. Nothing is kept without you." : "Cockpit is not set to collect notes from missions."}</p>
  </article>;
  const of = inbox!.waiting.length;
  return <article id="memory-panel" className="tool-panel" aria-label="Inbox">
    <p className="tool-what"><img src={look} alt="" />{of > 1 ? `${at + 1} of ${of}, from a mission` : "From a mission"}</p>
    <h2 dir="auto">{w.name}</h2>
    {w.about && <p className="tool-text" dir="auto">{w.about}</p>}
    {w.text && w.text !== w.about && <p className="memory-body" dir="auto" tabIndex={0}>{w.text}</p>}
    <Facts facts={[["Kind", WAITING_KIND[w.kind]], ["Goes into", w.into ?? "A group you pick"], ["Replaces", w.replaces.join(", ")],
      ["Checks", w.checksPassed === null ? "None ran" : w.checksPassed ? "Passed" : "Did not pass"]]} />
    <p className="memory-acts"><a href={`#/missions/${w.taskId}`}>Open the mission</a>
      {of > 1 && <button type="button" onClick={() => onAt((at + 1) % of)}>Next</button>}</p>
    <p className="tool-note">Keep it or throw it away in Cockpit.</p>
  </article>;
}

function NotePanel({ note, links, now, onBack }: { note: Note; links: number; now: number; onBack: () => void }) {
  return <article id="memory-panel" className="tool-panel" aria-label={note.name}>
    <p className="tool-what"><img src={beadOf(note, note.tidy.length > 0)} alt="" className={note.kind === "missing" ? "is-off" : undefined} />{note.kind === "missing" ? "Nobody wrote it yet" : note.kind === "index" ? "Index of notes" : "Note"}</p>
    <h2 dir="auto">{note.name}</h2>
    {note.about && <p className="tool-text" dir="auto">{note.about}</p>}
    <Facts facts={[["Kept in", note.kind === "index" ? null : note.project], ["Linked to", links ? things(links, "note") : "No other note"], ["Changed", note.changedAt && agoText(note.changedAt, now)]]} />
    {TIDY.filter(t => note.tidy.includes(t.kind)).map(t => <p key={t.kind} className="memory-tidy"><b>{t.name}.</b> {t.text}</p>)}
    <p className="memory-acts"><button type="button" onClick={onBack}>Back to the inbox</button></p>
    <p className="tool-note">Its full text opens in Cockpit.</p>
  </article>;
}

/** The Memory page: what waits for a person, and every note the agents keep as a bead on a map. It only looks; nothing here keeps, changes or drops a note. */
export function Memory() {
  const [memory, setMemory] = useState<CockpitMemory>();
  const [error, setError] = useState<Error>();
  const [now, setNow] = useState(() => Date.now());
  const [picked, setPicked] = useState<number>();
  const [group, setGroup] = useState<Tidy>();
  const [word, setWord] = useState("");
  const [at, setAt] = useState(0);
  const names = useId();
  useEffect(() => {
    let disposed = false;
    api.cockpitMemory().then(answer => { if (!disposed) { setNow(Date.now()); setMemory(answer); } })
      .catch((err: Error) => { if (!disposed) setError(err); });
    return () => { disposed = true; };
  }, []);

  const notes = memory?.notes ?? [], links = memory?.links ?? [];
  const note = picked === undefined ? undefined : notes[picked];
  const shown = fits(notes, word, group), lit = new Set(shown), filtered = !!word.trim() || !!group;
  const linked = (i: number) => links.filter(l => l.includes(i)).length;
  const groups = TIDY.map(t => ({ ...t, n: notes.filter(x => x.tidy.includes(t.kind)).length })).filter(t => t.n);
  const kept = notes.filter(n => n.kind === "note").length;
  const trouble = error && memoryTrouble(error);
  const chosenGroup = groups.find(g => g.kind === group);
  return <section className="apps-page memory-page" aria-label="Memory">
    <header className="apps-head">
      <div>
        <h1><span className="sr-only">Memory. </span>{memoryHeadline(memory, error)}</h1>
        {memory && <p className="apps-what">{memory.notes ? `Your agents keep ${things(kept, "note")}. ` : ""}Read from Cockpit {agoText(memory.checkedAt, now)}.</p>}
      </div>
      <a className="health-back" href="#/settings">Settings</a>
    </header>
    {trouble && <p role={error instanceof ApiError && error.status === 503 ? "status" : "alert"} className="apps-note">{trouble}</p>}
    {memory && <div className="memory-body-grid">
      <div className="memory-side">
        {note ? <NotePanel key={picked} note={note} links={linked(picked!)} now={now} onBack={() => setPicked(undefined)} />
          : <InboxPanel inbox={memory.inbox} at={at} onAt={setAt} />}
      </div>
      {!memory.notes ? <p className="apps-note">Cockpit did not give its notes, so the map is not here.</p> : !notes.length ? <p className="apps-note">No agent wrote a note yet.</p> : <div className="memory-notes">
        <div className="memory-find">
          <input className="input" type="search" value={word} onChange={e => setWord(e.target.value)} placeholder="Find a note" aria-label="Find a note" />
          {groups.length > 0 && <div className="memory-groups" role="group" aria-label="Notes to tidy">
            {groups.map(g => <button key={g.kind} type="button" aria-pressed={g.kind === group} onClick={() => setGroup(g.kind === group ? undefined : g.kind)}>{g.name} {g.n}</button>)}
          </div>}
        </div>
        {chosenGroup && <p className="memory-why">{chosenGroup.text}</p>}
        {/* The map is a picture of the list below it, which is what a keyboard and a screen reader use. */}
        <div className="memory-map" aria-hidden="true">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none">{links.map(([a, b]) => {
            const from = spot(notes[a]!), to = spot(notes[b]!);
            return <line key={`${a}-${b}`} x1={from.left} y1={from.top} x2={to.left} y2={to.top} data-on={a === picked || b === picked || undefined} />;
          })}</svg>
          {notes.map((n, i) => {
            const { left, top } = spot(n), size = beadSize(n.kind, notes.length);
            return <button key={i} type="button" tabIndex={-1} title={n.name} data-on={i === picked || undefined} data-dim={filtered && !lit.has(i) || undefined} data-kind={n.kind}
              style={{ left: `${left}%`, top: `${top}%`, width: size, height: size }} onClick={() => setPicked(i)}>
              <img src={beadOf(n, !!group && lit.has(i))} alt="" draggable={false} />
              {(n.kind === "index" || i === picked) && <span dir="auto">{n.name}</span>}
            </button>;
          })}
        </div>
        <div id={names} className="tool-names memory-names" role="group" aria-label="Notes">
          {shown.map(i => <button key={i} type="button" aria-pressed={i === picked} aria-controls="memory-panel" onClick={() => setPicked(i)}>
            <img src={beadOf(notes[i]!, notes[i]!.tidy.length > 0)} alt="" draggable={false} className={notes[i]!.kind === "missing" ? "is-off" : undefined} />
            <span dir="auto">{notes[i]!.name}</span>
            {notes[i]!.kind !== "note" && <span className="sr-only">, {notes[i]!.kind === "index" ? "index" : "not written"}</span>}
          </button>)}
        </div>
        {!shown.length && <p className="apps-note">No note fits that.</p>}
        {memory.more > 0 && <p className="tool-note">{things(memory.more, "note")} with few links {memory.more === 1 ? "is" : "are"} not drawn. Cockpit shows all of them.</p>}
        {memory.checked === false && <p className="tool-note">The check for notes to tidy is off in Cockpit.</p>}
      </div>}
    </div>}
  </section>;
}
