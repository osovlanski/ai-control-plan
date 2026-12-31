import { useEffect, useState } from "react";
import layer from "../assets/apps/layer.webp";
import globe from "../assets/orbit/still.webp";
import ring from "../assets/schedule/day-ring-small.webp";
import { api, type SchedulerStatus, type Workspace } from "../api.js";
import { setTheme, THEMES, useTheme } from "../theme.js";
import { agentSeats, splitSeats } from "./agent-room.js";
import { whenWords } from "./day-clock.js";
import { MISSION_SCHEDULED_PATH } from "./routes.js";
import { partitionSchedules } from "./schedule-view.js";
import { VersionCard } from "./VersionCard.js";
import { Vessel } from "./Vessel.js";

/**
 * Pages that are off the rail. Their URLs keep working; this list and Spotlight reach them.
 * A page is listed once it shows real records. Routing only describes a plan, so it stays
 * out of the list, and Traces joins it while delivery records exist. Tools is a tab of Apps.
 */
function morePages(workspace: Workspace | null) {
  const delivery = !!workspace?.sessionInput?.enabled;
  return [
    { href: "#/about", label: "About", text: "How Agentic OS works, from goal to verified result." },
    { href: "#/memory", label: "Memory", text: "The notes your agents keep, and new ones that wait for you." },
    { href: "#/usage", label: "Usage", text: "What ran as missions, what ran outside, and what slowed it down." },
    { href: "#/health", label: "Health", text: "What hangs on Cockpit, and what stopped." },
    ...(delivery ? [{ href: "#/traces", label: "Traces", text: "Messages that could not be delivered to a running mission, and their retry." }] : []),
  ];
}

/** One read when Settings opens: undefined while it is read, null when it could not be. */
function useOnce<T>(read: () => Promise<T>): T | null | undefined {
  const [value, setValue] = useState<T | null>();
  useEffect(() => {
    let disposed = false;
    read().then(v => { if (!disposed) setValue(v); }).catch(() => { if (!disposed) setValue(null); });
    return () => { disposed = true; };
  }, []);
  return value;
}

/** One press changes the whole screen. Each globe stands on its theme's own background, taken from the theme itself. */
function ThemePicker() {
  const choice = useTheme();
  return <fieldset className="theme-picker">
    <legend className="sr-only">Colour theme</legend>
    {([...THEMES, { key: "device", label: "Match device" }] as const).map(({ key, label }) => <label key={key}>
      <input type="radio" name="theme" value={key} checked={choice === key} onChange={() => setTheme(key)} />
      <span className="theme-world" aria-hidden="true">
        {(key === "device" ? ["abyss", "mist"] : [key]).map(theme => <i key={theme} data-theme={theme} />)}
        {key !== "device" && <img src={globe} alt="" draggable={false} />}
      </span>
      {label}
    </label>)}
  </fieldset>;
}

/** The agents that can work, as they stand on their own page, small. One that can't be read leaves the count the workspace gives. */
function AgentsCard({ workspace, pending }: { workspace: Workspace | null; pending: string }) {
  const seats = useOnce(async () => {
    const [agents, cooldowns, catalog] = await Promise.all([api.assistants(), api.cooldowns().catch(() => []), api.runtimeCatalog().catch(() => null)]);
    return splitSeats(agentSeats(agents, cooldowns, catalog)).working;
  });
  return <section className="settings-card settings-agents" aria-labelledby="settings-agents">
    <h2 id="settings-agents">Agents</h2>
    {seats?.length ? <ul className="settings-vessels">{seats.map(s => <li key={s.a.id}>
      <Vessel room={s.room} resting={!!s.cooldown} off={s.standing.label === "Disabled"} /><span>{s.name}<span className="sr-only">, {s.words.label}</span></span></li>)}</ul>
      : <p>{workspace ? workspace.assistants.length ? `${workspace.assistants.length} configured` : "None yet." : pending}</p>}
    <a href="#/agents">Open Agents</a>
  </section>;
}

function SchedulerCard() {
  const status = useOnce<SchedulerStatus>(api.schedulerStatus);
  const schedules = useOnce(api.schedules);
  const next = schedules && partitionSchedules(schedules).active[0]?.nextFireAt;
  return <section className="settings-card settings-scheduler" aria-labelledby="settings-scheduler">
    <h2 id="settings-scheduler">Scheduler</h2>
    <div>
      <img src={ring} alt="" className={status && !status.enabled ? "is-off" : undefined} draggable={false} />
      <div>
        <p className="settings-big">{status === undefined ? "Reading…" : !status ? "Unavailable" : status.armed ? "On" : status.enabled ? "Idle" : "Off"}</p>
        {schedules && status?.enabled && <p>{next ? `Next ${whenWords(next, Date.now())}` : "Nothing planned"}</p>}
        {status && <p className="settings-fine">{status.dueConditions} due · {status.openDispatches} open</p>}
      </div>
    </div>
    <a href={`#/${MISSION_SCHEDULED_PATH}`}>Open Scheduled</a>
  </section>;
}

/** Settings: how this workspace looks, what it holds, where its limits are, and the pages off the rail. */
export function Settings({ workspace, error }: { workspace: Workspace | null; error: string | null }) {
  const pending = error ? "Unavailable" : "Reading…";
  const repositories = workspace?.repoAllowlist ?? [];
  return <section className="settings-page" aria-label="Settings">
    <h1>Settings</h1>
    <div className="settings-grid">
      <VersionCard />
      <section className="settings-card settings-colour" aria-labelledby="settings-appearance">
        <h2 id="settings-appearance">Colour</h2>
        <ThemePicker />
      </section>

      <section className="settings-card" aria-labelledby="settings-workspace">
        <h2 id="settings-workspace">Workspace</h2>
        <p className="settings-big">{workspace?.workspace ?? pending}</p>
        {workspace && (repositories.length
          ? <ul className="settings-repos" aria-label="Repositories">{repositories.map(r => <li key={r}><b>{r.split("/").filter(Boolean).at(-1) ?? r}</b> <code>{r}</code></li>)}</ul>
          : <p>No repositories. Missions run without one.</p>)}
      </section>

      <AgentsCard workspace={workspace} pending={pending} />
      <SchedulerCard />

      <section className="settings-card settings-more" aria-labelledby="settings-more">
        <h2 id="settings-more">More pages</h2>
        <div>
          <img src={layer} alt="" draggable={false} />
          <ul>{morePages(workspace).map(page => <li key={page.href}>
            <a href={page.href}>{page.label}</a>
            <p>{page.text}</p>
          </li>)}</ul>
        </div>
      </section>
    </div>
    <p className="settings-fine">Provider sign-in, models and machine-wide assistant settings are managed in Cockpit.</p>
  </section>;
}
