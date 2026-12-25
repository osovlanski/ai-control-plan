import { useEffect, useState } from "react";
import { api, type SchedulerStatus, type Workspace } from "../api.js";
import { useRemoteSession } from "../auth/remote-session.js";
import { setTheme, THEMES, useTheme } from "../theme.js";
import { schedulerSummary } from "./NeedsYouBadge.js";

/**
 * Pages that are off the rail. Their URLs keep working; this list and Spotlight reach them.
 * A page is listed once it shows real records. Memory, Routing and Tools only describe a plan, so they stay
 * out of the list, and Traces joins it while delivery records exist.
 */
function morePages(workspace: Workspace | null) {
  const delivery = !!workspace?.sessionInput?.enabled;
  return [
    ...(delivery ? [{ href: "#/traces", label: "Traces", text: "Messages that could not be delivered to a running mission, and their retry." }] : []),
    { href: "#/about", label: "About", text: "How Agentic OS works, from goal to verified result." },
  ];
}

/** Read once when Settings opens. The same summary sits in the needs-you badge tooltip. */
function useScheduler() {
  const [status, setStatus] = useState<SchedulerStatus | null | "unavailable">(null);
  useEffect(() => {
    let disposed = false;
    api.schedulerStatus().then(s => { if (!disposed) setStatus(s); })
      .catch(() => { if (!disposed) setStatus("unavailable"); });
    return () => { disposed = true; };
  }, []);
  return status;
}

/** One press changes the whole screen. The swatches take their colours from the themes themselves. */
function ThemePicker() {
  const choice = useTheme();
  return <fieldset className="theme-picker">
    <legend className="sr-only">Colour theme</legend>
    {([{ key: "device", label: "Match device" }, ...THEMES] as const).map(({ key, label }) => <label key={key}>
      <input type="radio" name="theme" value={key} checked={choice === key} onChange={() => setTheme(key)} />
      <span className="theme-swatch" aria-hidden="true">
        {(key === "device" ? ["abyss", "mist"] : [key]).map(theme => <span key={theme} data-theme={theme}>Aa<i /></span>)}
      </span>
      {label}
    </label>)}
  </fieldset>;
}

/** Settings: what this workspace is, where its limits are, and the pages off the rail that have something to show. */
export function Settings({ workspace, error }: { workspace: Workspace | null; error: string | null }) {
  const scheduler = useScheduler();
  const remote = useRemoteSession();
  const pending = error ? "Unavailable" : "Reading…";
  const repositories = workspace?.repoAllowlist ?? [];
  return <section className="application-workspace settings-page" aria-label="Settings">
    <div className="application-heading"><h1>Settings</h1><p>Your workspace and its limits.</p></div>

    <section className="settings-section" aria-labelledby="settings-workspace">
      <h2 id="settings-workspace">Workspace</h2>
      <dl className="settings-facts">
        <dt>Name</dt><dd>{workspace?.workspace ?? pending}</dd>
        <dt>Repositories</dt>
        <dd>{!workspace ? pending : repositories.length
          ? <ul className="settings-repos">{repositories.map(r => <li key={r}><code>{r}</code></li>)}</ul>
          : "None. Missions run without a repository."}</dd>
        <dt>Agents</dt>
        <dd>{workspace ? <>{workspace.assistants.length} configured · <a href="#/agents">Open Agents</a></> : pending}</dd>
        <dt>Scheduler</dt><dd>{schedulerSummary(scheduler)}</dd>
      </dl>
      <p className="settings-note">Provider sign-in, models and machine-wide assistant settings are managed in Cockpit.</p>
    </section>

    <section className="settings-section" aria-labelledby="settings-appearance">
      <h2 id="settings-appearance">Appearance</h2>
      <ThemePicker />
    </section>

    {remote && <section className="settings-section" aria-labelledby="settings-account">
      <h2 id="settings-account">Account</h2>
      <p>You are signed in through the private link.</p>
      <button type="button" className="btn settings-signout" onClick={remote.signOut}>Sign out</button>
    </section>}

    <section className="settings-section" aria-labelledby="settings-more">
      <h2 id="settings-more">More pages</h2>
      <ul className="settings-pages">
        {morePages(workspace).map(page => <li key={page.href}>
          <a href={page.href}>{page.label}</a>
          <p>{page.text}</p>
        </li>)}
      </ul>
    </section>
  </section>;
}
