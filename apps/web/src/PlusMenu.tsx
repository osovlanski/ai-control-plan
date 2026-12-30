import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { api, type InstalledApp } from "./api.js";
import { useBoard } from "./board/useBoard.js";
import { isChatRepo, repoChoices, repoLabel, type MentionTarget } from "./chat-send.js";
import { agentChoice, appLabel, appOff, lastMission, limitLines, profileName, PROFILES, type AskedApp } from "./plus-menu.js";
import { registryError } from "./shell/AppsTabs.js";

export type PlusLevel = "root" | "repository" | "path" | "app" | "agent" | "limits";

const ICONS = {
  repository: "M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z",
  app: "M12 3.500l7.500 4.200v8.600L12 20.500l-7.500-4.200V7.700zM4.700 7.900 12 12l7.300-4.100M12 12v8.300",
  agent: "M12 3.500l1.900 5.600 5.600 1.900-5.600 1.900L12 18.500l-1.900-5.600L4.500 11l5.600-1.900zM19 16.500v4M17 18.500h4",
  limits: "M12 3.500l7 2.600v5.400c0 4.300-2.900 7.300-7 9-4.100-1.700-7-4.700-7-9V6.100zM9 12l2.200 2.200L15.200 10",
  next: "m9 5 7 7-7 7", back: "m15 5-7 7 7 7", down: "m6 9 6 6 6-6", check: "m5 12.500 4.500 4.500L19 7.500", remove: "M6 6l12 12M18 6 6 18",
} as const;
export const PlusIcon = ({ name }: { name: keyof typeof ICONS }) => <svg aria-hidden="true" viewBox="0 0 24 24"><path d={ICONS[name]} /></svg>;

/** Something picked, beside the +: a press opens its place in the menu, the x takes it off. */
export function PlusChip({ icon, label, title, className, disabled, onOpen, onRemove }: {
  icon: keyof typeof ICONS; label: string; title?: string; className?: string; disabled: boolean; onOpen: () => void; onRemove?: () => void;
}) {
  return <span className={className ? `plus-chip ${className}` : "plus-chip"}>
    <button type="button" title={title} aria-haspopup="true" disabled={disabled} onClick={onOpen}><PlusIcon name={icon} /><span dir="auto">{label}</span></button>
    {onRemove && <button type="button" className="plus-chip-x" aria-label={`Remove ${label}`} disabled={disabled} onClick={onRemove}><PlusIcon name="remove" /></button>}
  </span>;
}

function Row({ name, about, checked, off, onPick }: { name: string; about?: string; checked: boolean; off?: boolean; onPick: () => void }) {
  return <button type="button" role="menuitemradio" className="plus-row" tabIndex={-1} aria-checked={checked} aria-disabled={off || undefined} onClick={off ? undefined : onPick}>
    <span className="plus-words"><strong dir="auto">{name}</strong>{about && <small>{about}</small>}</span>
    {checked && <PlusIcon name="check" />}
  </button>;
}

const BACK: Partial<Record<PlusLevel, PlusLevel>> = { path: "repository" };
const TITLES: Record<Exclude<PlusLevel, "root">, string> = { repository: "Repository", path: "Another path", app: "App", agent: "Agent", limits: "Limits" };

/**
 * The + menu of the box: what the next message works on, who does it and what it must keep. Each row says what it is
 * for and what is set. It is drawn in the browser's top layer, because the dock that holds the box scrolls and
 * would cut it: over the box on a wide screen, a sheet from the bottom on a phone.
 */
export function PlusMenu({ id, level, onLevel, onClose, anchor, trigger, repos, repoPath, asksFreely, onRepo, app, onApp, agents, asked, profile, onAgent, limits, onLimits, dictation, help }: {
  id: string; level: PlusLevel; onLevel: (level: PlusLevel) => void;
  /** `picked`: a choice was made, so the next thing is the message. `left`: the focus is already elsewhere. */
  onClose: (why: "picked" | "dismissed" | "left") => void;
  /** What it stands over, and the + that opens and closes it. */
  anchor: RefObject<HTMLElement | null>; trigger: RefObject<HTMLElement | null>;
  repos: readonly string[]; repoPath: string; asksFreely: boolean; onRepo: (path: string) => void;
  app: AskedApp | null; onApp: (app: AskedApp | null) => void;
  agents: readonly MentionTarget[]; asked: string; profile: string; onAgent: (profile: string, asked: string) => void;
  limits: string; onLimits: (text: string) => void;
  dictation?: { language: string; disabled: boolean; onLanguage: (language: string) => void };
  help: ReactNode;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const came = useRef<PlusLevel>("root");
  const [helpOpen, setHelpOpen] = useState(false);
  const [apps, setApps] = useState<InstalledApp[]>();
  const [appsError, setAppsError] = useState("");
  // The shared read of the page behind it: no request of its own.
  const { tasks } = useBoard(0, true);
  const rows = () => Array.from(card.current?.querySelectorAll<HTMLElement>(".plus-row") ?? []);

  useLayoutEffect(() => {
    const el = layer.current!;
    // A browser without the top layer draws it in place.
    if (!el.matches("[data-shown]")) { el.setAttribute("data-shown", ""); el.showPopover?.(); }
    const place = () => {
      const box = anchor.current?.getBoundingClientRect();
      if (!box) return;
      const above = box.top, below = window.innerHeight - box.bottom;
      const up = above >= 420 || above >= below;
      el.dataset.side = up ? "up" : "down";
      el.style.setProperty("--plus-x", `${box.left}px`);
      el.style.setProperty("--plus-w", `${box.width}px`);
      el.style.setProperty("--plus-y", `${(up ? window.innerHeight - box.top : box.bottom) + 10}px`);
      el.style.setProperty("--plus-h", `${(up ? above : below) - 22}px`);
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, []);

  // Each level starts on what is chosen in it; going back lands on the row it was opened from.
  useEffect(() => {
    const from = came.current;
    came.current = level;
    const field = card.current?.querySelector<HTMLElement>(".plus-field");
    const target = field ?? card.current?.querySelector<HTMLElement>(`[data-level="${from}"]`) ?? rows().find(r => r.getAttribute("aria-checked") === "true") ?? rows()[0];
    (target ?? card.current)?.focus({ preventScroll: true });
  }, [level]);

  // Read when it is asked for: Cockpit may be off, and most messages need no app.
  useEffect(() => {
    if (level !== "app" || apps) return;
    let disposed = false;
    setAppsError("");
    api.installedAgents().then(list => { if (!disposed) setApps(list); }).catch((err: Error) => { if (!disposed) setAppsError(registryError(err)); });
    return () => { disposed = true; };
  }, [level]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const at = event.target as Node;
      if (!layer.current?.contains(at) && !trigger.current?.contains(at)) onClose("left");
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [onClose]);

  const back = () => onLevel(BACK[level] ?? "root");
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const { key } = event, at = event.target as HTMLElement;
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (level === "root") onClose("dismissed"); else back();
      return;
    }
    if (!at.classList.contains("plus-row")) return;
    if (key === "ArrowRight" && at.dataset.level) { event.preventDefault(); at.click(); return; }
    if (key === "ArrowLeft" && level !== "root") { event.preventDefault(); back(); return; }
    const list = rows(), i = list.indexOf(at);
    const next = key === "ArrowDown" ? i + 1 : key === "ArrowUp" ? i - 1 : key === "Home" ? 0 : key === "End" ? list.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    list[(next + list.length) % list.length]?.focus();
  };

  const picked = (change: () => void) => () => { change(); onClose("picked"); };
  const count = limitLines(limits).length;
  const enabled = agents.filter(a => a.enabled);
  const now = Date.now();

  const open = (to: Exclude<PlusLevel, "root" | "path">, about: string, value: string) =>
    <button type="button" role="menuitem" className="plus-row" tabIndex={-1} data-level={to} aria-haspopup="true" onClick={() => onLevel(to)}>
      <PlusIcon name={to} />
      <span className="plus-words"><strong>{TITLES[to]}</strong><small>{about}</small></span>
      {value && <span className="plus-value" dir="auto">{value}</span>}
      <PlusIcon name="next" />
    </button>;

  return <div ref={layer} id={id} className="plus-layer" popover="manual" onClick={event => { if (event.target === event.currentTarget) onClose("dismissed"); }}>
    <div ref={card} className="plus-menu" role="group" aria-label="Composer options" tabIndex={-1} onKeyDown={onKey}
      onBlur={event => { const to = event.relatedTarget as Node | null; if (to && !layer.current?.contains(to) && !trigger.current?.contains(to)) onClose("left"); }}>
      {level !== "root" && <button type="button" className="plus-back" aria-label={`Back from ${TITLES[level]}`} onClick={back}><PlusIcon name="back" />{TITLES[level]}</button>}

      {level === "root" && <div className="plus-list" role="menu" aria-label="Composer options">
        {open("repository", "Where the work happens", repoPath ? repoLabel(repoPath) : "None")}
        {open("app", "Bring in an app you installed", app ? appLabel(app) : "")}
        {open("agent", "Who does it, or what to save", asked ? agentChoice(asked, agents) : profileName(profile))}
        {open("limits", "What it must keep or avoid", count ? `${count} set` : "")}
      </div>}

      {level === "repository" && <div className="plus-list" role="menu" aria-label="Repository">
        {repoChoices(repos, repoPath).map(entry => <Row key={entry} name={repoLabel(entry)} about={lastMission(entry, tasks, now)}
          checked={entry === repoPath} onPick={picked(() => onRepo(entry))} />)}
        <Row name="No repository" about={asksFreely ? "Just a question" : undefined} checked={!repoPath || isChatRepo(repoPath)} onPick={picked(() => onRepo(""))} />
        <button type="button" role="menuitem" className="plus-row plus-quiet" tabIndex={-1} data-level="path" aria-haspopup="true" onClick={() => onLevel("path")}>
          <span className="plus-words"><strong>Another path</strong></span><PlusIcon name="next" /></button>
      </div>}

      {level === "path" && <div className="plus-form">
        <label>Repository path (must be in the workspace allowlist)
          <input className="plus-field" value={repoPath} onChange={e => onRepo(e.target.value)} placeholder="/path/to/your/repository"
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); onClose("picked"); } }} /></label>
        <button type="button" className="btn btn-primary" onClick={() => onClose("picked")}>Done</button>
      </div>}

      {level === "app" && (!apps
        ? <p className="plus-note" role={appsError ? "alert" : "status"}>{appsError || "Reading your apps…"}</p>
        : !apps.length ? <p className="plus-note">No app is installed yet. <a href="#/apps">Open Apps</a></p>
        : <div className="plus-list" role="menu" aria-label="App">
          {apps.map(a => { const off = appOff(a); return <Row key={a.id} name={appLabel(a)} about={off ?? undefined} off={!!off} checked={app?.id === a.id} onPick={picked(() => onApp(a))} />; })}
          <Row name="No app" about="One still joins when your words call for it" checked={!app} onPick={picked(() => onApp(null))} />
        </div>)}

      {level === "agent" && <div className="plus-list" role="menu" aria-label="Agent">
        <p className="plus-group" role="presentation">Let Agentic OS pick</p>
        {PROFILES.map(p => <Row key={p.id} name={p.name} about={p.about} checked={!asked && profile === p.id} onPick={picked(() => onAgent(p.id, ""))} />)}
        {enabled.length > 0 && <p className="plus-group" role="presentation">Ask for one</p>}
        {enabled.map(a => <Row key={a.id} name={agentChoice(a.id, agents)} about={`This message only, like writing @${a.id}`} checked={asked === a.id} onPick={picked(() => onAgent("auto", a.id))} />)}
      </div>}

      {level === "limits" && <div className="plus-form">
        <label>Constraints (one per line)
          <textarea className="plus-field" dir="auto" rows={4} value={limits} onChange={e => onLimits(e.target.value)} placeholder="Keep the public API compatible" /></label>
        <button type="button" className="btn btn-primary" onClick={() => onClose("picked")}>Done</button>
      </div>}

      {level === "root" && <>
        {helpOpen && <div id={`${id}-help`} className="plus-help">{help}</div>}
        <div className="plus-foot">
          {dictation && <label>Dictation language
            <select value={dictation.language} disabled={dictation.disabled} onChange={e => dictation.onLanguage(e.target.value)}>
              <option value="en-US">English</option><option value="he-IL">Hebrew / עברית</option>
            </select></label>}
          <button type="button" aria-label="Keyboard shortcuts and send behavior" aria-expanded={helpOpen} aria-controls={helpOpen ? `${id}-help` : undefined} onClick={() => setHelpOpen(!helpOpen)}>Shortcuts</button>
        </div>
      </>}
    </div>
  </div>;
}
