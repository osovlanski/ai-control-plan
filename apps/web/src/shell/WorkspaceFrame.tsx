import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { MISSIONS, NAVIGATION, navigationScreen, type Route } from "./routes.js";
import { Spotlight, type SpotlightDestination } from "./Spotlight.js";
import { UserMenu } from "./UserMenu.js";
import { useBoard } from "../board/useBoard.js";
import { unseenFinished, useSeenBaseline } from "./historyPrefs.js";
import { useMissionPlaces } from "./missionPlaces.js";

type NavItem = { screen: string; label: string; icon: string };
const PUBLIC_DESTINATIONS = [{ label: MISSIONS.label, href: "#/shell", group: "Daily work", keywords: "home overview" }];

function NavLink({ item, current, unseen = 0 }: { item: NavItem; current: boolean; unseen?: number }) {
  return <a className="os-nav" href={`#/${item.screen}`} aria-current={current ? "page" : undefined}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d={item.icon} /></svg>
    <span>{item.label}</span>
    {unseen > 0 && <span className="os-nav-unseen" role="img" aria-label={`${unseen} finished, not opened yet`}
      title="Finished, not opened yet">{unseen > 99 ? "99+" : unseen}</span>}
  </a>;
}

export function WorkspaceFrame({ route, label, main, topbar, lead, aside = false, children, publicMode = false, workspace = null }: {
  route: Route;
  /** The workspace name from `GET /api/workspace`, shown in the account block. Null while unread. */
  workspace?: string | null;
  label: string;
  main: RefObject<HTMLElement | null>;
  topbar: ReactNode;
  /** What the top bar starts with instead of the page name. */
  lead?: ReactNode;
  /** The page has a column open beside the rail, so the workspace starts after it. */
  aside?: boolean;
  children: ReactNode;
  publicMode?: boolean;
}) {
  // Finished-not-seen count for Missions: the shared board read, which also says what was opened on any device. Quiet by design: not a needs-you state, never a push.
  const { tasks, loading, error } = useBoard(0, !publicMode);
  const { prefs, update: updatePrefs } = useMissionPlaces(publicMode ? null : workspace, tasks);
  useSeenBaseline(publicMode ? null : workspace, !publicMode && !loading && !error, tasks, prefs, updatePrefs);
  const unseenCount = unseenFinished(tasks, prefs).length;
  const current = publicMode ? MISSIONS.screen : navigationScreen(route);
  const primary = publicMode ? [MISSIONS] : NAVIGATION.primary;
  const system = publicMode ? [] : NAVIGATION.system;
  // Four destinations on every screen size: the rail on desktop, one bottom row on phones.
  // The account block sits at the foot of the rail (an avatar in the top bar on phones). Sign out is
  // in its menu, remote mode only.
  const [spotlightOpen, setSpotlightOpen] = useState(false);
  const spotlightTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSpotlightOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return <div className={`os-shell${publicMode ? " is-public" : ""}${!publicMode && route.screen === "shell" ? " is-shell-mode" : ""}${lead ? " has-lead" : ""}${aside ? " has-aside" : ""}`}>
    <a className="skip-link" href="#main-content" onClick={e => { e.preventDefault(); main.current?.focus(); }}>Skip to workspace</a>
    <div className="os-environment" aria-hidden="true" />
    <aside className="os-rail">
      <div className="os-identity"><div className="os-mark" aria-hidden="true" />
        <div><strong>Agentic <em>OS</em></strong><span>A workspace for AI work</span></div>
      </div>
      <nav aria-label="System">
        <div className="os-nav-primary">
          {primary.map(n => <NavLink key={n.screen} item={n} current={current === n.screen} unseen={n.screen === MISSIONS.screen ? unseenCount : 0} />)}
        </div>
        {system.length > 0 && <div id="os-nav-system" className="os-nav-system">
          <span className="os-nav-group" aria-hidden="true">System</span>
          {system.map(n => <NavLink key={n.screen} item={n} current={current === n.screen} />)}
        </div>}
      </nav>
      <UserMenu workspace={workspace} publicMode={publicMode} />
    </aside>
    <div className="os-main">
      <header className="os-topbar">
        {lead ?? <div className="os-brand"><strong>{label}</strong><span>Agentic OS</span></div>}
        <button ref={spotlightTrigger} type="button" className="os-spotlight-trigger"
          aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" onClick={() => setSpotlightOpen(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 5 5" /></svg>
          <span>Search</span><kbd>⌘ / Ctrl K</kbd>
        </button>
        {topbar}
        <UserMenu workspace={workspace} publicMode={publicMode} compact />
      </header>
      {spotlightOpen && <Spotlight items={publicMode ? PUBLIC_DESTINATIONS : undefined} onClose={() => {
        setSpotlightOpen(false);
      }} onNavigate={(destination: SpotlightDestination) => {
        window.location.hash = destination.href;
        setSpotlightOpen(false);
      }} />}
      <main id="main-content" tabIndex={-1} ref={main}>
        {children}
      </main>
    </div>
  </div>;
}
