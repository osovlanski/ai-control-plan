import { useState } from "react";

/** One change a person makes: the first press opens what it does, and the second press does it. */
export function AskFirst({ what, name, facts, busy, onYes }: { what: string; name: string; facts: string[]; busy: boolean; onYes: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <button type="button" className="btn app-approve" disabled={busy} onClick={() => setAsking(true)}>{busy ? "Working…" : what}</button>;
  return <div className="app-ask" role="group" aria-label={`${what} ${name}?`}>
    <strong>{what} {name}?</strong>
    <ul>{facts.map(f => <li key={f}>{f}</li>)}</ul>
    <button type="button" className="btn btn-primary" onClick={() => { setAsking(false); onYes(); }}>{what}</button>
    <button type="button" className="btn" autoFocus onClick={() => setAsking(false)}>Not now</button>
  </div>;
}
