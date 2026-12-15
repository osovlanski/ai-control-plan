import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { MISSIONS, NAVIGATION, navigationScreen, type Route } from "./routes.js";
import { Spotlight, type SpotlightDestination } from "./Spotlight.js";
import { useRemoteSession } from "../auth/remote-session.js";
import { isRemoteMode } from "../auth/remote.js";

type NavItem = { screen: string; label: string; icon: string };
const PUBLIC_DESTINATIONS = [{ label: MISSIONS.label, href: "#/shell", group: "Daily work", keywords: "home overview" }];

function NavLink({ item, current }: { item: NavItem; current: boolean }) {
  return <a className="os-nav" href={`#/${item.screen}`} aria-current={current ? "page" : undefined}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d={item.icon} /></svg>
    <span>{item.label}</span>
  </a>;
}

export function WorkspaceFrame({ route, label, main, topbar, children, publicMode = false }: {
  route: Route;
  label: string;
  main: RefObject<HTMLElement | null>;
  topbar: ReactNode;
  children: ReactNode;
  publicMode?: boolean;
}) {
  const current = publicMode ? MISSIONS.screen : navigationScreen(route);
  const primary = publicMode ? [MISSIONS] : NAVIGATION.primary;
  const system = publicMode ? [] : NAVIGATION.system;
  // Narrow screens show the daily destinations; the system group opens from More.
  const [more, setMore] = useState(false);
  const [spotlightOpen, setSpotlightOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const spotlightTrigger = useRef<HTMLButtonElement>(null);
  const inSystem = system.some(n => n.screen === current);
  // Remote mode only: Sign out sits last in the System group (rail on desktop, More on phones).
  const session = useRemoteSession();
  const remote = publicMode ? null : session;
  useEffect(() => { setMore(false); }, [route.key]);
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

  return <div className={`os-shell${publicMode ? " is-public" : ""}${!publicMode && route.screen === "shell" ? " is-shell-mode" : ""}`}>
    <a className="skip-link" href="#main-content" onClick={e => { e.preventDefault(); main.current?.focus(); }}>Skip to workspace</a>
    <div className="os-environment" aria-hidden="true" />
    <aside className="os-rail">
      <div className="os-identity"><div className="os-mark" aria-hidden="true" />
        <div><strong>Agentic <em>OS</em></strong><span>A workspace for AI work</span></div>
      </div>
      <nav aria-label="System" onKeyDown={e => {
        if (e.key === "Escape" && more) { setMore(false); moreButton.current?.focus(); }
      }}>
        <div className="os-nav-primary">
          {primary.map(n => <NavLink key={n.screen} item={n} current={current === n.screen} />)}
          {system.length > 0 && <button type="button" ref={moreButton} className={`os-nav os-nav-more${inSystem ? " is-current" : ""}`}
            aria-expanded={more} aria-controls="os-nav-system" onClick={() => setMore(m => !m)}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h.01M12 12h.01M19 12h.01" /></svg>
            <span>More</span>
          </button>}
        </div>
        {system.length > 0 && <div id="os-nav-system" className={`os-nav-system${more ? " is-open" : ""}`}>
          <span className="os-nav-group" aria-hidden="true">System</span>
          {system.map(n => <NavLink key={n.screen} item={n} current={current === n.screen} />)}
          {remote && <button type="button" className="os-nav os-nav-signout" onClick={remote.signOut}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h5v16h-5M10 8l-4 4 4 4M6 12h10" /></svg>
            <span>Sign out</span>
          </button>}
        </div>}
      </nav>
      <div className="os-rail-foot"><span>{publicMode ? "Public read-only access" : isRemoteMode() ? <>Private link<br />You stay in command.</> : <>Local workspace<br />You stay in command.</>}</span></div>
    </aside>
    <div className="os-main">
      <header className="os-topbar">
        <div className="os-brand"><strong>{label}</strong><span>Agentic OS</span></div>
        <button ref={spotlightTrigger} type="button" className="os-spotlight-trigger"
          aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" onClick={() => setSpotlightOpen(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 5 5" /></svg>
          <span>Search</span><kbd>⌘ / Ctrl K</kbd>
        </button>
        {topbar}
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
