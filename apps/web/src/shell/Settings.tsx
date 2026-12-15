import { useEffect, useState } from "react";
import { api, type SchedulerStatus, type Workspace } from "../api.js";
import { useRemoteSession } from "../auth/remote-session.js";
import { schedulerSummary } from "./NeedsYouBadge.js";

/**
 * Pages that are off the rail. Their URLs keep working; this list and Spotlight reach them.
 * `ready` marks a page that shows real records today rather than a description of what is planned.
 */
function morePages(workspace: Workspace | null) {
  const delivery = !!workspace?.sessionInput?.enabled;
  return [
    { href: "#/memory", label: "Memory", text: "Searchable memory with its sources.", ready: false },
    { href: "#/routing", label: "Routing", text: "Workspace routing policy. Each mission already shows why it went where it did.", ready: false },
    { href: "#/traces", label: "Traces", text: delivery ? "Messages that could not be delivered to a running mission, and their retry." : "A timeline across missions.", ready: delivery },
    { href: "#/tools", label: "Tools", text: "Skills, plugins and MCP servers your agents can use. Cockpit manages them today.", ready: false },
    { href: "#/about", label: "About", text: "How Agentic OS works, from goal to verified result.", ready: true },
  ] as const;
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

/** Settings: what this workspace is, where its limits are, and the pages that are not on the rail. */
export function Settings({ workspace, error }: { workspace: Workspace | null; error: string | null }) {
  const scheduler = useScheduler();
  const remote = useRemoteSession();
  const pending = error ? "Unavailable" : "Reading…";
  const repositories = workspace?.repoAllowlist ?? [];
  return <section className="application-workspace settings-page" aria-label="Settings">
    <div className="application-heading"><h1>Settings</h1><p>Your workspace, its limits, and the pages that are not on the rail.</p></div>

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
      <p>Colours follow your device's light or dark setting.</p>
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
          {!page.ready && <span className="settings-later">Coming later</span>}
          <p>{page.text}</p>
        </li>)}
      </ul>
    </section>
  </section>;
}
