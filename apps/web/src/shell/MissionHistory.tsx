import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { describeIdeaStage, useMissionLists, type HistoryView } from "./missionLists.js";
import { MISSION_IDEAS_PATH, MISSION_SCHEDULED_PATH } from "./routes.js";
import { missionState, type Mission } from "../board/execution.js";
import { MissionStatus } from "../ui.js";
import { HISTORY_GROUP_LABELS, historyView, markSeen, neverStarted, setIds, unseenFinished, useHistoryPrefs, type HistoryRow } from "./historyPrefs.js";

const destination = (id: string) => `#/shell/${encodeURIComponent(id)}`;

type Announce = (message: string, undo?: () => void) => void;

/**
 * The Missions history, beside the page on a wide screen and over it on a phone: every mission from the board read, grouped by its effective state, with
 * a per-browser Pinned group on top and an Archive that hides finished rows. `workspace` is null until
 * the workspace name is read; the row menus appear once it is known, so a pin is never stored under
 * the wrong workspace.
 */
export function MissionHistory({ tasks, loading, error, taskId, workspace = null, view: listed = "conversations", ideaId, scheduleId, listsRevision = 0, open = true, sheet = false, onClose }: {
  tasks: Mission[];
  loading: boolean;
  error: string | null;
  taskId?: string;
  workspace?: string | null;
  /** Conversations, or the list of Ideas or Scheduled whose page is open beside it. */
  view?: HistoryView;
  ideaId?: string;
  scheduleId?: string;
  /** Bumped when an idea changed on the page, so the list beside it reads again. */
  listsRevision?: number;
  /** Closed, it stays mounted: opening a mission still marks it seen. */
  open?: boolean;
  /** Over the page, on a phone: Escape or going somewhere closes it. */
  sheet?: boolean;
  onClose?: () => void;
}) {
  const [prefs, update] = useHistoryPrefs(workspace);
  const [showArchived, setShowArchived] = useState(false);
  const [notice, setNotice] = useState<{ message: string; undo?: () => void } | null>(null);
  const announce: Announce = (message, undo) => setNotice({ message, undo });
  // A pin moves the row to another group (React remounts it) and an archive removes it: send focus
  // to the moved row, or to Undo, so a keyboard user is never dropped on the page body.
  const [focusTarget, setFocusTarget] = useState<{ id?: string } | null>(null);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focusTarget) return;
    const target = focusTarget.id
      ? root.current?.querySelector<HTMLElement>(`[data-mission-id="${CSS.escape(focusTarget.id)}"] > a`)
      : root.current?.querySelector<HTMLElement>(".shell-history-undo");
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest" });
    setFocusTarget(null);
  }, [focusTarget]);
  const editable = workspace !== null && !error;
  // Opening a mission marks it seen; while it stays open, a later update (it finishes in front of
  // you) is seen too, so the dot never lights for the mission you are looking at.
  const openUpdatedAt = tasks.find(t => t.id === taskId)?.updatedAt;
  useEffect(() => {
    if (workspace === null || !taskId || !openUpdatedAt || !prefs.since) return;
    const seen = prefs.seen[taskId];
    if (seen && Date.parse(seen) >= Date.parse(openUpdatedAt)) return;
    update(p => markSeen(p, taskId, openUpdatedAt));
  }, [workspace, taskId, openUpdatedAt, prefs.since, prefs.seen]);
  const unseen = new Set(unseenFinished(tasks, prefs).map(t => t.id));
  const view = historyView(tasks, prefs, showArchived);
  const pin = (row: HistoryRow) => {
    update(p => setIds(p, "pinned", [row.task.id], !row.pinned));
    announce(`${row.pinned ? "Unpinned" : "Pinned"}: ${row.task.goal}`);
    setFocusTarget({ id: row.task.id });
  };
  const archive = (row: HistoryRow) => {
    if (row.group !== "other") return;
    update(p => setIds(p, "archived", [row.task.id], !row.archived));
    announce(`${row.archived ? "Restored" : "Archived"}: ${row.task.goal}`, row.archived ? undefined : () => update(p => setIds(p, "archived", [row.task.id], false)));
    setFocusTarget(row.archived ? { id: row.task.id } : {});
  };
  const cleanUp = () => {
    const hide = view.cleanup;
    update(p => setIds(p, "archived", hide, true));
    announce(`Archived ${hide.length} ${hide.length === 1 ? "mission" : "missions"} that never started or were cancelled.`,
      () => update(p => setIds(p, "archived", hide, false)));
  };
  // A failed read keeps the last rows but cannot vouch for their state, so they stay ungrouped and unedited.
  const groups = !error ? view.groups
    : tasks.length ? [{ key: "earlier" as const, rows: tasks.map(task => ({ task, group: "other" as const, pinned: false, archived: false })) }] : [];
  const lists = useMissionLists(open ? listed : "conversations", listsRevision);
  return <aside ref={root} className="shell-history" aria-label="Mission history" hidden={!open}
    onKeyDown={e => { if (sheet && e.key === "Escape") onClose?.(); }}
    onClick={e => { if (sheet && (e.target as Element).closest("a")) onClose?.(); }}>
    <div className="shell-history-heading">
      {onClose && <button type="button" className="how-close shell-history-close" aria-label="Close history" onClick={onClose}>
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M4 5h16v14H4zM9.5 5v14" /></svg></button>}
      <a className="btn" href="#/shell">New mission</a></div>
    <nav className="mission-views" aria-label="Mission views">
      <a href="#/shell" aria-current={listed === "conversations" ? "page" : undefined}>Conversations</a>
      <a href={`#/${MISSION_IDEAS_PATH}`} aria-current={listed === "ideas" ? "page" : undefined}>Ideas</a>
      <a href={`#/${MISSION_SCHEDULED_PATH}`} aria-current={listed === "scheduled" ? "page" : undefined}>Scheduled</a>
    </nav>
    {listed === "conversations" ? <>
    {loading ? <p role="status">Reading history…</p> : error ? <p role="alert">{tasks.length ? `Showing the last successful read (${error}). States may be out of date.` : `History unavailable: ${error}.`}</p>
      : !tasks.length && <p>No missions recorded yet.</p>}
    <nav aria-label="Mission history">
      {groups.map(({ key, rows }) => <div key={key} role={error ? undefined : "group"}
        className={`shell-history-group shell-history-${key}`} aria-label={error ? undefined : HISTORY_GROUP_LABELS[key]}>
        {!error && <h3>{HISTORY_GROUP_LABELS[key]} <span className="shell-history-count">{rows.length}</span></h3>}
        {rows.map(row => <HistoryRowView key={row.task.id} row={row} current={row.task.id === taskId} error={!!error}
          editable={editable} unseen={!error && unseen.has(row.task.id)} onPin={() => pin(row)} onArchive={() => archive(row)} />)}
      </div>)}
    </nav>
    {editable && (view.cleanup.length > 0 || view.archivedCount > 0) && <div className="shell-history-tools">
      {view.cleanup.length > 0 && <button type="button" className="shell-history-tool" onClick={cleanUp}>
        Archive {view.cleanup.length} never started or cancelled</button>}
      {view.archivedCount > 0 && <button type="button" className="shell-history-tool" aria-pressed={showArchived}
        onClick={() => setShowArchived(v => !v)}>Show archived ({view.archivedCount})</button>}
    </div>}
    <p className="shell-history-notice" role="status" aria-live="polite">
      {notice && <>{notice.message}{notice.undo && <> <button type="button" className="shell-history-undo"
        onClick={() => { notice.undo!(); setNotice({ message: "Undone." }); }}>Undo</button></>}</>}
    </p>
    {editable && tasks.length > 0 && <p className="shell-history-hint">Pins and archive are saved in this browser only.</p>}
    </> : <MissionList view={listed} lists={lists} ideaId={ideaId} scheduleId={scheduleId} />}
  </aside>;
}

/** The short list beside the Ideas or the Scheduled page. The page itself holds everything else. */
function MissionList({ view, lists, ideaId, scheduleId }: { view: "ideas" | "scheduled"; lists: ReturnType<typeof useMissionLists>; ideaId?: string; scheduleId?: string }) {
  if (lists.error) return <p role="status" className="shell-history-empty">This list can't be read: {lists.error}.</p>;
  if (view === "ideas") return !lists.ideas ? <p role="status" className="shell-history-empty">Reading ideas…</p>
    : !lists.ideas.length ? <p className="shell-history-empty">No ideas yet.</p>
    : <nav aria-label="Ideas list">{lists.ideas.map(idea => <div key={idea.id} className="shell-history-row">
      <a href={`#/${MISSION_IDEAS_PATH}/${idea.id}`} title={idea.title} aria-current={idea.id === ideaId ? "page" : undefined}>
        <strong dir="auto"><span>{idea.title}</span></strong><span className="shell-history-sub">{describeIdeaStage(idea.stage)}</span></a></div>)}</nav>;
  return !lists.schedules ? <p role="status" className="shell-history-empty">Reading schedules…</p>
    : !lists.schedules.length ? <p className="shell-history-empty">Nothing is scheduled.</p>
    : <nav aria-label="Schedules list">{lists.schedules.map(s => <div key={s.key} className="shell-history-row">
      <a href={`#/${MISSION_SCHEDULED_PATH}/${encodeURIComponent(s.id)}`} title={s.goal} aria-current={s.id === scheduleId ? "page" : undefined}>
        <strong dir="auto"><span>{s.goal}</span></strong><span className="shell-history-sub">{s.when}</span></a></div>)}</nav>;
}

function HistoryRowView({ row, current, error, editable, unseen, onPin, onArchive }: {
  row: HistoryRow; current: boolean; error: boolean; editable: boolean; unseen: boolean; onPin: () => void; onArchive: () => void;
}) {
  const { task } = row;
  const canArchive = row.group === "other";
  // P and A act on the focused row only, with no modifier: Spotlight's shortcuts all use Alt, and
  // typing in a text box never reaches a row link.
  const onKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
    if (!editable || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === "p") onPin();
    else if (key === "a" && canArchive) onArchive();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return <div className={`shell-history-row${row.pinned ? " is-pinned" : ""}`} data-mission-id={task.id}>
    <a href={destination(task.id)} title={task.goal} aria-current={current ? "page" : undefined}
      aria-keyshortcuts={editable ? (canArchive ? "P A" : "P") : undefined} onKeyDown={onKeyDown}>
      <strong dir="auto"><span>{task.goal}</span>{unseen && <i className="shell-history-unseen" role="img" aria-label="Finished, not opened yet" title="Finished, not opened yet" />}</strong>
      {/* Done and never started are the quiet cases: the day or the group heading already says it. */}
      {(error || !(task.state === "COMPLETED" || neverStarted(task))) && <MissionStatus state={missionState(task)} label={error ? "State unavailable" : undefined}>
        {row.pinned && row.group === "needs-you" && <span className="shell-history-id">· Pinned</span>}
      </MissionStatus>}
    </a>
    {editable && <RowMenu goal={task.goal} pinned={row.pinned} archived={row.archived} canArchive={canArchive} onPin={onPin} onArchive={onArchive} />}
  </div>;
}

function RowMenu({ goal, pinned, archived, canArchive, onPin, onArchive }: {
  goal: string; pinned: boolean; archived: boolean; canArchive: boolean; onPin: () => void; onArchive: () => void;
}) {
  const [open, setOpen] = useState(false);
  // Fixed to the viewport so the history's own scroll box never clips the menu; flips above near the bottom.
  const [place, setPlace] = useState<{ top?: number; bottom?: number; right: number }>({ right: 0 });
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not([disabled])") ?? [])];
  const close = (focusTrigger: boolean) => { setOpen(false); if (focusTrigger) trigger.current?.focus(); };
  const placeMenu = () => {
    if (!trigger.current) return;
    const box = trigger.current.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - box.right);
    setPlace(window.innerHeight - box.bottom < 120 ? { bottom: window.innerHeight - box.top + 4, right } : { top: box.bottom + 4, right });
  };
  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const outside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false);
    };
    // A scroll or resize moves the trigger: keep the menu beside it.
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", placeMenu);
    document.addEventListener("scroll", placeMenu, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", placeMenu);
      document.removeEventListener("scroll", placeMenu, true);
    };
  }, [open]);
  const toggle = () => {
    if (!open) placeMenu();
    setOpen(v => !v);
  };
  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items(), at = list.indexOf(document.activeElement as HTMLButtonElement);
    const move = (to: number) => { event.preventDefault(); list[(to + list.length) % list.length]?.focus(); };
    if (event.key === "ArrowDown") move(at + 1);
    else if (event.key === "ArrowUp") move(at - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(list.length - 1);
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === "Tab") close(false);
  };
  const pick = (action: () => void) => { action(); close(true); };
  return <div className="shell-history-menu">
    <button ref={trigger} type="button" className="shell-history-more" aria-label={`Options for ${goal}`}
      aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="3" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="13" cy="8" r="1.4" /></svg>
    </button>
    {open && <div ref={menu} role="menu" aria-label={`Options for ${goal}`} className="shell-history-popup" style={place} onKeyDown={onMenuKey}>
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => pick(onPin)}>
        <span>{pinned ? "Unpin" : "Pin to top"}</span><kbd>P</kbd></button>
      <button type="button" role="menuitem" tabIndex={-1} disabled={!canArchive} onClick={() => pick(onArchive)}
        title={canArchive ? undefined : "Only finished, cancelled or unstarted missions can be archived"}>
        <span>{archived ? "Unarchive" : canArchive ? "Archive" : "Archive when finished"}</span><kbd>A</kbd></button>
    </div>}
  </div>;
}
