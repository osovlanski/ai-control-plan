import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Assistant } from "../api.js";
import { missionState, overviewGroup, type Mission } from "../board/execution.js";
import { useBoard } from "../board/useBoard.js";
import { MissionStatus } from "../ui.js";
import { agentStanding } from "./runtime-registry.js";
import { MISSION_IDEAS_PATH, MISSION_SCHEDULED_PATH, NAVIGATION, readRoute } from "./routes.js";

export type SpotlightDestination = { label: string; href: string; group: string; keywords: string };

/** One row. A row with `href` navigates through `onNavigate`; a row with `run` is an action that needs a second Enter. */
type SpotlightItem = SpotlightDestination & {
  id: string;
  detail?: string;
  shortcut?: Shortcut;
  state?: string;
  run?: { confirm: string; perform: () => Promise<unknown> };
};
type Shortcut = { code: string; label: string };

/** The rail's five destinations plus the pages that are off the rail, which Spotlight still opens. */
const destinations: SpotlightDestination[] = [
  ...NAVIGATION.primary.map(item => ({ label: item.label, href: `#/${item.screen}`, group: "Daily work", keywords: item.screen === "shell" ? "home" : "processes running" })),
  { label: "Mission ideas", href: `#/${MISSION_IDEAS_PATH}`, group: "Daily work", keywords: "ideas backlog" },
  { label: "Scheduled missions", href: `#/${MISSION_SCHEDULED_PATH}`, group: "Daily work", keywords: "schedules recurring cron autopilot windows" },
  ...NAVIGATION.system.map(item => ({ label: item.label, href: `#/${item.screen}`, group: "System", keywords: "" })),
  ...NAVIGATION.hidden.map(item => ({ label: item.label, href: `#/${item.screen}`, group: "System",
    keywords: item.screen === "tools" ? "apps cockpit skills plugins hooks mcp servers rules" : item.screen === "discover" ? "apps cockpit new tools search trends install" : item.screen === "instructions" ? "apps cockpit rules claude.md agents.md context" : item.screen === "memory" ? "settings cockpit notes inbox learned" : item.screen === "usage" ? "settings cockpit statistics sessions skills slow" : item.screen === "health" ? "settings cockpit status connected stopped" : "settings" })),
];

/** Shortcuts that work while Spotlight is open. Alt keeps them clear of typing into the search. */
export const SPOTLIGHT_SHORTCUTS = {
  newMission: { code: "KeyN", label: "Alt N" },
  approval: { code: "KeyA", label: "Alt A" },
  cancel: { code: "KeyC", label: "Alt C" },
} as const satisfies Record<string, Shortcut>;

const MISSIONS_WITHOUT_QUERY = 5;
const MISSIONS_WITH_QUERY = 20;
const TERMINAL = ["COMPLETED", "FAILED", "CANCELLED"];
const GROUP_ORDER = { "needs-you": 0, running: 1, other: 2 } as const;
const missionHref = (id: string) => `#/shell/${encodeURIComponent(id)}`;
const mention = (goal: string) => (goal.length > 60 ? `${goal.slice(0, 59)}…` : goal);

/** The mission a route shows, if any: `#/shell/:id` or `#/missions/:id`. */
function currentMissionId(): string | undefined {
  const route = readRoute();
  return route.screen === "shell" || route.screen === "mission" ? route.taskId : undefined;
}

/**
 * Actions, missions and agents from the board read. Nothing here classifies a mission:
 * the order is overviewGroup(), the status is missionState(), the agent label is agentStanding().
 */
export function liveItems(tasks: readonly Mission[], assistants: readonly Assistant[], currentId: string | undefined): SpotlightItem[] {
  const ordered = [...tasks].sort((a, b) => GROUP_ORDER[overviewGroup(a)] - GROUP_ORDER[overviewGroup(b)] || b.updatedAt.localeCompare(a.updatedAt));
  const items: SpotlightItem[] = [{
    id: "action:new-mission", label: "New mission", href: "#/shell", group: "Actions", keywords: "create start compose goal",
    detail: "Describe a goal", shortcut: SPOTLIGHT_SHORTCUTS.newMission,
  }];
  const approvals = ordered.filter(t => missionState(t) === "AWAITING_APPROVAL");
  if (approvals[0]) {
    // The decision is made where the request is shown, never blind from here.
    items.push({
      id: "action:approval", label: approvals.length > 1 ? `Approve pending (${approvals.length})` : "Approve pending",
      href: missionHref(approvals[0].id), group: "Actions", keywords: "approve approval review decide pending",
      detail: `Open the approval for “${mention(approvals[0].goal)}”`, shortcut: SPOTLIGHT_SHORTCUTS.approval,
    });
  }
  const current = currentId ? tasks.find(t => t.id === currentId) : undefined;
  if (current && !TERMINAL.includes(current.state)) {
    items.push({
      id: "action:cancel", label: "Cancel current mission", href: missionHref(current.id), group: "Actions", keywords: "cancel stop abort",
      detail: `“${mention(current.goal)}”`, shortcut: SPOTLIGHT_SHORTCUTS.cancel,
      run: { confirm: "Press Enter again to cancel this mission", perform: () => api.cancel(current.id) },
    });
  }
  for (const t of ordered) {
    items.push({ id: `mission:${t.id}`, label: t.goal, href: missionHref(t.id), group: "Missions", keywords: t.id, state: missionState(t) });
  }
  for (const a of assistants) {
    items.push({ id: `agent:${a.id}`, label: a.id, href: "#/agents", group: "Agents", keywords: `agent ${a.provider}`,
      detail: agentStanding(a.lifecycle, a.enabled).label });
  }
  return items;
}

export function Spotlight({ onClose, onNavigate, items }: {
  /** Fixed destinations only (public mode): no board read, no missions, actions or agents. */
  items?: readonly SpotlightDestination[];
  onClose: () => void;
  onNavigate: (destination: SpotlightDestination) => void;
}) {
  const live = items === undefined;
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(true);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const board = useBoard(0, live);
  const [currentId] = useState(currentMissionId);

  const all = useMemo<SpotlightItem[]>(() => {
    const fixed = (items ?? destinations).map(d => ({ ...d, id: `destination:${d.href}` }));
    return live ? [...liveItems(board.tasks, board.assistants, currentId), ...fixed] : fixed;
  }, [items, live, board.tasks, board.assistants, currentId]);
  const results = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const matching = normalized ? all.filter(item => `${item.label} ${item.group} ${item.keywords}`.toLowerCase().includes(normalized)) : all;
    const cap = normalized ? MISSIONS_WITH_QUERY : MISSIONS_WITHOUT_QUERY;
    let missions = 0;
    return matching.filter(item => item.group !== "Missions" || missions++ < cap);
  }, [all, query]);

  useEffect(() => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    input.current?.focus();
    return () => {
      if (restoreFocus.current && opener.current?.isConnected) opener.current.focus();
    };
  }, []);

  useEffect(() => { setActiveIndex(0); setArmed(null); }, [query]);

  const choose = (item: SpotlightItem) => {
    if (busy) return;
    if (item.run) {
      if (armed !== item.id) { setArmed(item.id); setStatus(item.run.confirm); return; }
      setBusy(true);
      setStatus(null);
      void item.run.perform().then(() => {
        restoreFocus.current = false;
        onNavigate(item);
      }, (error: unknown) => {
        setArmed(null);
        setStatus(`${item.label} failed: ${(error as Error).message}`);
      }).finally(() => setBusy(false));
      return;
    }
    restoreFocus.current = false;
    onNavigate(item);
  };
  const byShortcut = (code: string) => results.find(item => item.shortcut?.code === code);

  let lastGroup = "";
  return <dialog ref={dialog} className="os-spotlight" aria-label="Spotlight" onCancel={event => {
    event.preventDefault();
    onClose();
  }} onClose={onClose} onClick={event => {
    if (event.target === dialog.current) onClose();
  }}>
    <div className="os-spotlight-panel">
      <label className="os-spotlight-search">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 5 5" /></svg>
        <input dir="auto" ref={input} type="search" value={query} onChange={event => setQuery(event.target.value)}
          placeholder={live ? "Search missions, actions, agents and destinations…" : "Search destinations…"}
          aria-label="Search destinations" aria-controls="os-spotlight-results"
          aria-activedescendant={results.length ? `os-spotlight-option-${activeIndex}` : undefined}
          onKeyDown={event => {
            const shortcut = event.altKey && !event.ctrlKey && !event.metaKey ? byShortcut(event.code) : undefined;
            if (shortcut) {
              event.preventDefault(); setActiveIndex(results.indexOf(shortcut)); choose(shortcut);
            } else if (event.key === "ArrowDown" && results.length) {
              event.preventDefault(); setActiveIndex(index => (index + 1) % results.length); setArmed(null); setStatus(null);
            } else if (event.key === "ArrowUp" && results.length) {
              event.preventDefault(); setActiveIndex(index => (index - 1 + results.length) % results.length); setArmed(null); setStatus(null);
            } else if (event.key === "Enter" && results[activeIndex]) {
              event.preventDefault(); choose(results[activeIndex]!);
            }
          }} />
        <kbd>ESC</kbd>
      </label>
      <ul id="os-spotlight-results" className="os-spotlight-results" role="listbox" aria-label="Destinations" aria-busy={busy || undefined}>
        {results.map((item, index) => {
          const heading = live && item.group !== lastGroup ? item.group : null;
          lastGroup = item.group;
          return [
            heading && <li key={`group:${heading}`} role="presentation" aria-hidden="true" className="os-spotlight-group">{heading}</li>,
            <li key={item.id} role="presentation">
              <button id={`os-spotlight-option-${index}`} type="button" role="option" aria-selected={index === activeIndex}
                aria-keyshortcuts={item.shortcut ? `Alt+${item.shortcut.code.slice(3)}` : undefined}
                className={`${index === activeIndex ? "is-active" : ""}${armed === item.id ? " is-armed" : ""}`}
                onMouseMove={() => setActiveIndex(index)} onClick={() => choose(item)}>
                <span className="os-spotlight-label">
                  <span dir="auto">{item.label}</span>
                  {item.detail && <small className="os-spotlight-detail">{item.detail}</small>}
                </span>
                {item.state ? <MissionStatus state={item.state} />
                  : item.shortcut ? <kbd>{item.shortcut.label}</kbd>
                  : !live && <small>{item.group}</small>}
              </button>
            </li>,
          ];
        })}
        {!results.length && <li className="os-spotlight-empty" role="option" aria-selected="false">No destinations match your search.</li>}
      </ul>
      {live && board.loading && <p className="os-spotlight-note" role="status">Reading missions and agents…</p>}
      {live && !board.loading && board.error && <p className="os-spotlight-note" role="status">Missions unavailable: {board.error}</p>}
      {status && <p className={`os-spotlight-note${armed ? " is-armed" : ""}`} role="alert">{status}</p>}
      <p className="os-spotlight-hint">Move with ↑ ↓ · Open with Enter · Close with Esc</p>
    </div>
  </dialog>;
}
