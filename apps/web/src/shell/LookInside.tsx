import { useEffect, useRef, useState } from "react";
import type { ToolLook } from "../api.js";
import { AskFirst } from "./AskFirst.js";
import { canInstall, checkHeadline, checkText, folderName, installFacts, nothingText, type Ready } from "./look-view.js";
import { things } from "./health-view.js";

/**
 * From where a tool is published to an installed tool, in two presses: the first has Cockpit read it and check it, and the
 * second installs what was checked. Nothing is installed by looking.
 */
export function LookInside({ what, about, busy, look, onInstall }: {
  /** The first button's word. */
  what: string; about: string; busy: boolean;
  look: (path?: string) => Promise<ToolLook>; onInstall: (found: Ready) => void;
}) {
  const [found, setFound] = useState<ToolLook>();
  const [failed, setFailed] = useState("");
  const [looking, setLooking] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  async function start(path?: string) {
    setLooking(true);
    setFailed("");
    try { const answer = await look(path); if (here.current) setFound(answer); }
    catch (err) { if (here.current) setFailed(err instanceof Error ? err.message : String(err)); }
    if (here.current) setLooking(false);
  }
  if (looking) return <p role="status" className="tool-note">Cockpit is reading it, and Claude checks every file. This can take two minutes.</p>;
  const again = <button type="button" className="btn app-approve" disabled={busy} onClick={() => void start()}>{found || failed ? "Try again" : what}</button>;
  if (failed) return <section className="look"><p role="alert" className="error">{failed}</p>{again}</section>;
  if (!found) return <section className="look">{again}<p className="tool-note">{about}</p></section>;
  if (found.state === "same") return <p role="status" className="tool-note">You have the newest version.</p>;
  if (found.state === "none") return <section className="look"><p role="status" className="find-text">{nothingText(found.why)}</p>{found.why === "unreadable" && again}</section>;
  if (found.state === "choose") return <section className="look">
    <h3>{things(found.paths.length, "skill")} in it</h3>
    <div className="look-folders" role="group" aria-label="Skills in it">{found.paths.map(p =>
      <button key={p} type="button" className="btn" title={p} disabled={busy} onClick={() => void start(p)}>{folderName(p)}</button>)}</div>
    <p className="tool-note">Pick one to look inside. Nothing is installed yet.</p>
  </section>;
  const verb = found.update ? "Update" : "Install";
  return <section className="look" aria-label="What is inside">
    <h3 data-warn={!canInstall(found) || undefined}>{checkHeadline(found)}</h3>
    <p className="find-text" dir="auto">{checkText(found)}</p>
    {!!found.check?.findings.length && <ul>{found.check.findings.map((f, i) => <li key={i} dir="auto">{f}</li>)}</ul>}
    <dl>
      <div><dt>Name</dt><dd>{found.name}</dd></div>
      <div><dt>Files</dt><dd>{found.files}{found.runs ? `, ${found.runs} can run` : ""}. <a href={found.url} target="_blank" rel="noreferrer noopener">Read them</a></dd></div>
      <div><dt>From</dt><dd>{found.repo}</dd></div>
    </dl>
    {canInstall(found) ? <AskFirst what={verb} name={found.name} facts={installFacts(found)} busy={busy} onYes={() => onInstall(found)} /> : found.check && !found.check.finished && again}
  </section>;
}
