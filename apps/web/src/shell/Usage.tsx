import { useEffect, useState, type KeyboardEvent } from "react";
import { api, ApiError, type CockpitUsage } from "../api.js";
import { agoText } from "./agent-room.js";
import { dayName, dayWords, findingWords, topOf, usageHeadline, usageTrouble, type Day } from "./usage-view.js";

function Days({ days }: { days: Day[] }) {
  const last = days.length - 1, today = days[last]!.date, top = topOf(days);
  const [at, setAt] = useState(last);
  const outside = days[0]!.outside !== null;
  const shown = days[at] ?? days[last]!;
  const move = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const to = ({ ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: last } as Record<string, number>)[e.key];
    if (to === undefined || !days[to]) return;
    e.preventDefault();
    setAt(to);
    (e.currentTarget.parentElement!.children[to] as HTMLElement).focus();
  };
  return <section className="usage-days" aria-label="Day by day">
    <p className="usage-read"><b>{dayName(shown.date, today, true)}</b> <span>{dayWords(shown)}</span></p>
    <div className="usage-plot">
      <span className="usage-top" aria-hidden="true">{top}</span>
      <div className="usage-bars" role="group" aria-label="Days">
        {days.map((d, i) => <button key={d.date} type="button" tabIndex={i === at ? 0 : -1} aria-pressed={i === at}
          aria-label={`${dayName(d.date, today, true)}. ${dayWords(d)}`} onClick={() => setAt(i)} onMouseEnter={() => setAt(i)} onFocus={() => setAt(i)} onKeyDown={e => move(e, i)}>
          {!!d.outside && <i data-outside style={{ height: `${d.outside / top * 100}%` }} />}
          {!!d.missions && <i style={{ height: `${d.missions / top * 100}%` }} />}
        </button>)}
      </div>
      <p className="usage-ends" aria-hidden="true"><span>{dayName(days[0]!.date, today)}</span><span>Today</span></p>
    </div>
    <p className="usage-key"><span><i />Missions</span>{outside && <span><i data-outside />Claude Code outside Agentic OS</span>}</p>
  </section>;
}

/** The Usage page: what ran as missions and what ran outside them, day by day, and what slowed the work down. It only looks. */
export function Usage() {
  const [usage, setUsage] = useState<CockpitUsage>();
  const [error, setError] = useState<Error>();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let disposed = false;
    api.cockpitUsage().then(answer => { if (!disposed) { setNow(Date.now()); setUsage(answer); } })
      .catch((err: Error) => { if (!disposed) setError(err); });
    return () => { disposed = true; };
  }, []);
  const trouble = error && usageTrouble(error);
  const most = usage?.tools?.[0]?.uses ?? 1;
  return <section className="apps-page usage-page" aria-label="Usage">
    <header className="apps-head">
      <div>
        <h1><span className="sr-only">Usage. </span>{usageHeadline(usage, error)}</h1>
        {usage && <p className="apps-what">The last {usage.days.length} days. Read from Cockpit {agoText(usage.checkedAt, now)}.</p>}
      </div>
      <a className="health-back" href="#/settings">Settings</a>
    </header>
    {trouble && <p role={error instanceof ApiError && error.status === 503 ? "status" : "alert"} className="apps-note">{trouble}</p>}
    {usage && <div className="usage-body">
      <div className="usage-main">
        <Days days={usage.days} />
        {usage.outside === null && <p className="tool-note">Cockpit did not give its sessions, so only missions are here.</p>}
        {usage.atLeast && <p className="tool-note">Cockpit gives the 200 sessions with the most trouble. More ran outside.</p>}
        <section className="usage-tools" aria-label="Used most">
          <h2>Used most</h2>
          {!usage.tools ? <p className="apps-note">Cockpit did not say which skills ran.</p> : !usage.tools.length ? <p className="apps-note">No skill ran in these days.</p>
            : <ul>{usage.tools.map(t => <li key={`${t.kind}:${t.name}`}><span dir="auto">{t.name}</span><b>{t.uses}<span className="sr-only"> {t.uses === 1 ? "use" : "uses"}</span></b><i aria-hidden="true"><u style={{ width: `${t.uses / most * 100}%` }} /></i></li>)}</ul>}
        </section>
      </div>
      <section className="usage-slow" aria-label="What slowed you down">
        <h2>What slowed you down</h2>
        {!usage.findings ? <p className="apps-note">Cockpit did not give its findings.</p> : !usage.findings.length ? <p className="apps-note">Cockpit found nothing.</p>
          : usage.findings.map((f, i) => { const { title, text, link } = findingWords(f); return <article key={i} className="tool-panel">
            <h3 dir="auto">{title}</h3><p>{text}</p>{link && <a href={link.href}>{link.label}</a>}
          </article>; })}
      </section>
    </div>}
  </section>;
}
