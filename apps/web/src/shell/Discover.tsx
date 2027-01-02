import { useEffect, useId, useState } from "react";
import { api, ApiError, type CockpitFinds, type FindWords } from "../api.js";
import { AppsTabs } from "./AppsTabs.js";
import { AskFirst } from "./AskFirst.js";
import { LookInside } from "./LookInside.js";
import type { Ready } from "./look-view.js";
import { canLook, findKind, findsHeadline, findsTrouble, FIRST_LOOK, fitsWord, FULL_SCORE, hostOf, localDay, newest, nextStep, scoreWords, starWords, type Find } from "./discover-view.js";
import { dayName } from "./usage-view.js";

const TURN = 2 * Math.PI * 46;
/** A find as a drop of glass, with the ring around it filled as far as it fits. */
const Drop = ({ find, look }: { find: Find; look: string }) => <span className="find-drop" aria-hidden="true">
  <span className="idea-drop" data-stage="idea" data-look={look} />
  <svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="46" />{find.score !== null && <circle cx="50" cy="50" r="46" data-fit strokeDasharray={`${TURN * find.score / FULL_SCORE} ${TURN}`} />}</svg>
  {find.score !== null && <b>{find.score}</b>}
</span>;

function FindPanel({ find, words, today, canChange, busy, onInstall, onDrop }: {
  find: Find; words: FindWords | "none" | undefined; today: string; canChange: boolean; busy: boolean; onInstall: (found: Ready) => void; onDrop: () => void;
}) {
  const parts: Array<[string, string | null]> = words && words !== "none" ? [["Why you", words.why], ["Look out", words.watch]] : [];
  return <article id="find-panel" className="tool-panel find-panel" aria-label={find.name}>
    <p className="tool-what">{findKind(find)}</p>
    <h2 dir="auto">{find.name}</h2>
    {words === undefined ? <p className="find-text">Asking Cockpit what it is.</p>
      : words === "none" || !(words.what || words.why || words.watch) ? <p className="find-text">Cockpit has no words about it.</p>
        : words.what && <p className="find-text" dir="auto">{words.what}</p>}
    {parts.map(([name, text]) => text && <section key={name}><h3>{name}</h3><p className="find-text" dir="auto">{text}</p></section>)}
    <dl>
      <div><dt>Fits you</dt><dd>{scoreWords(find)}</dd></div>
      {find.stars !== null && <div><dt>Liked</dt><dd>{starWords(find.stars)}</dd></div>}
      <div><dt>Found</dt><dd>{dayName(find.foundOn, today, true)}</dd></div>
      {find.url && <div><dt>Page</dt><dd><a href={find.url} target="_blank" rel="noreferrer noopener">{hostOf(find.url)}</a></dd></div>}
    </dl>
    {canChange && canLook(find)
      ? <LookInside what="Look inside" busy={busy} about="Not checked for safety yet. Claude reads every file first, which uses a little of your plan." look={path => api.lookAtFind(find.id, path)} onInstall={onInstall} />
      : <p className="tool-note">{nextStep(find, canChange)}</p>}
    {canChange && <div className="tool-acts"><AskFirst what="Not for me" name={find.name} facts={["It leaves this list, and nothing is installed.", "Cockpit keeps it under what you rejected."]} busy={busy} onYes={onDrop} /></div>}
  </article>;
}

/** On a narrow page the panel is under the drops, so a press brings it into view. */
function showPanel() {
  const panel = document.getElementById("find-panel");
  if (!panel) return;
  const { top, bottom } = panel.getBoundingClientRect();
  if (top > innerHeight - 160 || bottom < 160) panel.scrollIntoView({ block: "start" });
}

/** The Discover page: the tools Cockpit's search found and nobody decided on, the best fit first. A skill can be looked into and installed, and each find can leave the list, when the server is set up for it. */
export function Discover() {
  const [view, setView] = useState<CockpitFinds>();
  const [error, setError] = useState<Error>();
  const [now, setNow] = useState(() => Date.now());
  const [picked, setPicked] = useState<string>();
  const [word, setWord] = useState("");
  const [all, setAll] = useState(false);
  const [words, setWords] = useState<Record<string, FindWords | "none">>({});
  const [canChange, setCanChange] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; tools: boolean }>();
  const [failed, setFailed] = useState("");
  const drops = useId();
  useEffect(() => {
    let disposed = false;
    api.toolPowers().then(() => { if (!disposed) setCanChange(true); }, () => undefined);
    api.cockpitFinds().then(answer => { if (!disposed) { setNow(Date.now()); setView(answer); } })
      .catch((err: Error) => { if (!disposed) setError(err); });
    return () => { disposed = true; };
  }, []);

  async function change(what: string, done: { text: string; tools: boolean }, work: () => Promise<unknown>) {
    setBusy(true);
    setSaid(undefined);
    setFailed("");
    try { await work(); setSaid(done); } catch (err) { setFailed(`Can’t ${what}: ${err instanceof Error ? err.message : String(err)}`); }
    // Read again also after a failure: the find may have left the list since the page was opened.
    try { setView(await api.cockpitFinds()); } catch { /* the list that is shown stays */ }
    setBusy(false);
  }

  const finds = view?.finds ?? [], today = localDay(now);
  const fits = finds.filter(f => fitsWord(f, word)), shown = all || word.trim() ? fits : fits.slice(0, FIRST_LOOK);
  const chosen = shown.find(f => f.id === picked) ?? shown[0], id = chosen?.id;
  useEffect(() => {
    if (!id) return;
    let disposed = false;
    api.cockpitFind(id).catch(() => "none" as const).then(answer => { if (!disposed) setWords(known => known[id] && answer === "none" ? known : { ...known, [id]: answer }); });
    return () => { disposed = true; };
  }, [id]);

  const last = newest(finds, today), trouble = error && findsTrouble(error);
  return <section className="apps-page discover-page" aria-label="Discover">
    <header className="apps-head">
      <div>
        <h1><span className="sr-only">Discover. </span>{findsHeadline(view, error)}</h1>
        {view && <p className="apps-what">{last ? `Cockpit’s search found them, and you decide. ${last.text}` : "Cockpit’s search has nothing that waits for you."}</p>}
      </div>
      <AppsTabs current="discover" />
    </header>
    {failed && <p role="alert" className="error"><bdi>{failed}</bdi></p>}
    {said && <p role="status" className="apps-note"><bdi>{said.text}</bdi>{said.tools && <> <a href="#/tools">Open Tools</a></>}</p>}
    {trouble && <p role={error instanceof ApiError && error.status === 503 ? "status" : "alert"} className="apps-note">{trouble}</p>}
    {view && (!finds.length || last?.quiet) && <p className="apps-note">{finds.length ? "Nothing new came for more than a week." : "New finds come with the next search."} <a href="#/health">See in Health if the search runs</a></p>}
    {finds.length > 0 && <div className="discover-body">
      <div className="discover-list">
        {finds.length > FIRST_LOOK && <input className="input" type="search" value={word} onChange={e => setWord(e.target.value)} placeholder="Find by name or kind" aria-label="Find by name or kind" />}
        <div id={drops} className="find-drops" role="group" aria-label="Finds">
          {shown.map(f => <button key={f.id} type="button" aria-pressed={f === chosen} aria-controls="find-panel" onClick={() => { setPicked(f.id); requestAnimationFrame(showPanel); }}>
            <Drop find={f} look={finds.indexOf(f) % 2 ? "b" : "a"} />
            <span><strong dir="auto">{f.name}</strong><small>{findKind(f)}</small><span className="sr-only">, fits {scoreWords(f).toLowerCase()}</span></span>
          </button>)}
        </div>
        {!shown.length && <p className="apps-note">No find fits that.</p>}
        {shown.length < fits.length && <button type="button" className="find-more" aria-controls={drops} onClick={() => setAll(true)}>Show all {fits.length}</button>}
        {view!.more > 0 && <p className="tool-note">{view!.more} more with a lower fit are only in Cockpit.</p>}
      </div>
      {chosen && <FindPanel key={chosen.id} find={chosen} words={words[chosen.id]} today={today} canChange={canChange} busy={busy}
        onInstall={found => void change(`install ${found.name}`, { text: `${found.name} is installed.`, tools: true }, () => api.installLook(found.look))}
        onDrop={() => void change(`drop ${chosen.name}`, { text: `${chosen.name} left the list.`, tools: false }, () => api.dismissFind(chosen.id))} />}
    </div>}
  </section>;
}
