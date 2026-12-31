import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { describeIdeaStage, useMissionLists, type HistoryView } from "./missionLists.js";
import { MISSION_IDEAS_PATH, MISSION_SCHEDULED_PATH } from "./routes.js";
import { missionState, type Mission } from "../board/execution.js";
import { MissionStatus } from "../ui.js";
import { pausedLine } from "../orbital.js";
import { HISTORY_GROUP_LABELS, historyView, neverStarted, unseenFinished, type HistoryRow } from "./historyPrefs.js";
import { useMissionPlaces } from "./missionPlaces.js";
import { cleanUpPick, matchesMission, picksOf } from "./missionMenu.js";
import { MissionPicker } from "./MissionPicker.js";

const destination = (id: string) => `#/shell/${encodeURIComponent(id)}`;

type Announce = (message: string, undo?: () => void) => void;

/**
 * The Missions history, beside the page on a wide screen and over it on a phone: every mission from the board read, grouped by its effective state, with
 * a Pinned group on top and an Archive that hides finished rows. Search narrows the list, and Select or Clean up
 * turns its rows into tick boxes, so that you see what goes before it goes. Nothing here deletes a mission. `workspace` is null until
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
  const { prefs, writable, pin: savePin, archive: saveDone, see, offer, bring, decline } = useMissionPlaces(workspace, tasks);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [query, setQuery] = useState("");
  /** The ticked missions while rows are being picked; null the rest of the time. */
  const [picked, setPicked] = useState<readonly string[] | null>(null);
  const [notice, setNotice] = useState<{ message: string; undo?: () => void } | null>(null);
  const announce: Announce = (message, undo) => setNotice({ message, undo });
  // A pin moves the row to another group (React remounts it), an archive removes it, and Select swaps the foot of the menu:
  // send focus to the moved row, to Undo or to what took the place, so a keyboard user is never dropped on the page body.
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focusTarget) return;
    const target = root.current?.querySelector<HTMLElement>(focusTarget);
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest" });
    setFocusTarget(null);
  }, [focusTarget]);
  const focusRow = (id: string) => setFocusTarget(`[data-mission-id="${CSS.escape(id)}"] > a`);
  const focusUndo = () => setFocusTarget(".shell-history-undo");
  // A closed menu, or another list in it, opens clean the next time.
  useEffect(() => { setPicked(null); setQuery(""); setArchiveOpen(false); }, [open, listed]);
  const editable = workspace !== null && !error && writable;
  // Opening a mission marks it seen; while it stays open, a later update (it finishes in front of
  // you) is seen too, so the dot never lights for the mission you are looking at.
  const openUpdatedAt = tasks.find(t => t.id === taskId)?.updatedAt;
  useEffect(() => {
    if (workspace === null || !taskId || !openUpdatedAt || !prefs.since) return;
    const seen = prefs.seen[taskId];
    if (seen && Date.parse(seen) >= Date.parse(openUpdatedAt)) return;
    see(taskId, openUpdatedAt);
  }, [workspace, taskId, openUpdatedAt, prefs.since, prefs.seen]);
  const unseen = new Set(unseenFinished(tasks, prefs).map(t => t.id));
  const searching = query.trim() !== "";
  const found = searching ? tasks.filter(t => matchesMission(t, query)) : tasks;
  // The archive closes by itself when its last mission leaves it.
  const inArchive = archiveOpen && editable && historyView(tasks, prefs, true).archivedCount > 0;
  useEffect(() => { if (archiveOpen && editable && !inArchive) setArchiveOpen(false); }, [archiveOpen, editable, inArchive]);
  const view = historyView(found, prefs, inArchive);
  const picks = picksOf(view.groups.flatMap(g => g.rows));
  const cleanUp = inArchive ? undefined : cleanUpPick(picks);
  // A ticked mission that started again since, or left this list, is no longer ticked. One that the search hides still is.
  const canPick = new Set(historyView(tasks, prefs, inArchive).groups.flatMap(g => g.rows.filter(r => r.group === "other").map(r => r.task.id)));
  const ticked = picked && editable && listed === "conversations" ? picked.filter(id => canPick.has(id)) : null;
  /** The change shows at once; when the plane did not save it, the list goes back and says so. */
  const saved = (result: Promise<string | null>) => void result.then(failed => { if (failed) announce(`Not saved. ${failed}.`); });
  const pin = (row: HistoryRow) => {
    saved(savePin(row.task.id, !row.pinned));
    announce(`${row.pinned ? "Unpinned" : "Pinned"}: ${row.task.goal}`);
    focusRow(row.task.id);
  };
  const put = (ids: readonly string[], away: boolean, what: string) => {
    saved(saveDone(ids, away));
    announce(`${away ? "Archived" : "Restored"}: ${what}`, () => saved(saveDone(ids, !away)));
    setPicked(null);
    focusUndo();
  };
  const archive = (row: HistoryRow) => { if (row.group === "other") put([row.task.id], !row.archived, row.task.goal); };
  // One press can tick rows far down the list: bring the first of them into view, so that you see what is ticked.
  const [showTicked, setShowTicked] = useState(false);
  useEffect(() => {
    if (!showTicked) return;
    root.current?.querySelector(".mission-pick input:checked")?.scrollIntoView?.({ block: "center" });
    setShowTicked(false);
  }, [showTicked]);
  const pickMany = (ids: readonly string[]) => { setPicked(ids); setShowTicked(true); };
  const startPicking = (ids: readonly string[]) => { pickMany(ids); setNotice(null); setFocusTarget(".mission-picker"); };
  const stopPicking = () => { setPicked(null); setFocusTarget(".shell-history-select"); };
  const tick = (id: string) => setPicked(now => now && (now.includes(id) ? now.filter(x => x !== id) : [...now, id]));
  // A failed read keeps the last rows but cannot vouch for their state, so they stay ungrouped and unedited.
  const groups = !error ? view.groups
    : found.length ? [{ key: "earlier" as const, rows: found.map(task => ({ task, group: "other" as const, pinned: false, archived: false })) }] : [];
  const lists = useMissionLists(open ? listed : "conversations", listsRevision);
  return <aside ref={root} className="shell-history" aria-label="Mission history" hidden={!open}
    onKeyDown={e => {
      if (e.key !== "Escape") return;
      // One step back at a time: out of picking, out of the search, and only then out of the menu.
      if (ticked) stopPicking(); else if (searching) setQuery(""); else { if (sheet) onClose?.(); return; }
      e.preventDefault();
    }}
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
    {tasks.length > 0 && <label className="mission-search">
      <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></svg>
      <input type="search" dir="auto" value={query} onChange={e => setQuery(e.target.value)} autoComplete="off" enterKeyHint="search"
        aria-label={inArchive ? "Find in the archive" : "Find a mission"} placeholder={inArchive ? "Find in the archive" : "Find a mission"} /></label>}
    {offer && editable && !searching && <BringOver offer={offer} onBring={() => bring().then(failed => { if (!failed) announce("This list is now the same on every device."); return failed; })} onDecline={decline} />}
    <nav aria-label="Mission history">
      {groups.map(({ key, rows }) => <div key={key} role={error ? undefined : "group"}
        className={`shell-history-group shell-history-${key}`} aria-label={error ? undefined : HISTORY_GROUP_LABELS[key]}>
        {!error && <h3>{HISTORY_GROUP_LABELS[key]} <span className="shell-history-count">{rows.length}</span></h3>}
        {rows.map(row => <HistoryRowView key={row.task.id} row={row} current={row.task.id === taskId} error={!!error}
          editable={editable} unseen={!error && unseen.has(row.task.id)} onPin={() => pin(row)} onArchive={() => archive(row)}
          onSelect={() => startPicking([row.task.id])} ticked={ticked ? ticked.includes(row.task.id) : undefined} onTick={() => tick(row.task.id)} />)}
      </div>)}
      {searching && !groups.length && <p className="shell-history-empty">{view.archivedCount ? "Nothing here matches. The archive has a match." : "Nothing matches."}</p>}
    </nav>
    {inArchive && !ticked && !notice && <p className="mission-picker-note">Hidden from the list on every device. Nothing was deleted.</p>}
    <p className="sr-only" role="status">{searching ? `${groups.reduce((n, g) => n + g.rows.length, 0)} found` : ""}</p>
    <p className="shell-history-notice" role="status" aria-live="polite">
      {notice && <><span dir="auto">{notice.message}</span>{notice.undo && <button type="button" className="shell-history-undo"
        onClick={() => { notice.undo!(); setNotice({ message: "Undone." }); }}>Undo</button>}</>}
    </p>
    {ticked ? <MissionPicker ticked={ticked} picks={picks} inArchive={inArchive} onPick={pickMany} onCancel={stopPicking}
      onDone={() => put(ticked, !inArchive, `${ticked.length} ${ticked.length === 1 ? "mission" : "missions"}`)} />
      : editable && tasks.length > 0 && <div className="mission-tools" role="group" aria-label="Missions menu">
        {canPick.size > 0 && <button type="button" className="shell-history-select" onClick={() => startPicking([])}>Select</button>}
        {cleanUp && <button type="button" onClick={() => startPicking(cleanUp.ids)}>Clean up</button>}
        {inArchive ? <button type="button" className="mission-archive" onClick={() => { setArchiveOpen(false); setFocusTarget(".mission-archive"); }}>Back to missions</button>
          : view.archivedCount > 0 && <button type="button" className="mission-archive" onClick={() => { setArchiveOpen(true); setNotice(null); setFocusTarget(".mission-archive"); }}>Archived {view.archivedCount}</button>}
      </div>}
    </> : <MissionList view={listed} lists={lists} ideaId={ideaId} scheduleId={scheduleId} />}
  </aside>;
}

/** Asked once: what this browser kept before the plane did. The browser's copy goes only after the plane has it. */
function BringOver({ offer, onBring, onDecline }: { offer: { pinned: number; archived: number }; onBring: () => Promise<string | null>; onDecline: () => void }) {
  const [state, setState] = useState<"ask" | "sending" | { failed: string }>("ask");
  const what = [offer.pinned ? `${offer.pinned} pinned` : "", offer.archived ? `${offer.archived} archived` : ""].filter(Boolean).join(" and ");
  return <section className="mission-bring" aria-label="Bring this list to every device">
    <p>Only this browser knows about {what}. Show {offer.pinned + offer.archived === 1 ? "it" : "them"} on every device?</p>
    {typeof state === "object" && <p role="alert">Not saved. {state.failed}. This browser still has the list.</p>}
    <div><button type="button" className="btn btn-primary" disabled={state === "sending"} onClick={() => {
      setState("sending");
      void onBring().then(failed => { if (failed) setState({ failed }); });
    }}>{state === "sending" ? "Saving…" : "Bring over"}</button>
      <button type="button" className="btn" disabled={state === "sending"} onClick={onDecline}>Not now</button></div>
  </section>;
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

function HistoryRowView({ row, current, error, editable, unseen, onPin, onArchive, onSelect, ticked, onTick }: {
  row: HistoryRow; current: boolean; error: boolean; editable: boolean; unseen: boolean; onPin: () => void; onArchive: () => void; onSelect: () => void;
  /** Undefined while the row is a link; a tick box otherwise. */
  ticked?: boolean; onTick: () => void;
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
  const words: ReactNode = <>
      <strong dir="auto"><span>{task.goal}</span>{unseen && <i className="shell-history-unseen" role="img" aria-label="Finished, not opened yet" title="Finished, not opened yet" />}</strong>
      {/* Done and never started are the quiet cases: the day or the group heading already says it. */}
      {(error || !(task.state === "COMPLETED" || neverStarted(task))) && <MissionStatus state={missionState(task)} label={error ? "State unavailable" : pausedLine(task)?.row}>
        {row.pinned && row.group === "needs-you" && <span className="shell-history-id">· Pinned</span>}
      </MissionStatus>}
    </>;
  if (ticked !== undefined) return <label className="mission-pick" data-mission-id={task.id} title={canArchive ? task.goal : `${task.goal}\nStill open, so it stays in the list`}>
    <input type="checkbox" checked={ticked} disabled={!canArchive} onChange={onTick} /><span>{words}</span></label>;
  return <div className={`shell-history-row${row.pinned ? " is-pinned" : ""}`} data-mission-id={task.id}>
    <a href={destination(task.id)} title={task.goal} aria-current={current ? "page" : undefined}
      aria-keyshortcuts={editable ? (canArchive ? "P A" : "P") : undefined} onKeyDown={onKeyDown}>{words}</a>
    {editable && <RowMenu goal={task.goal} pinned={row.pinned} archived={row.archived} canArchive={canArchive} onPin={onPin} onArchive={onArchive} onSelect={onSelect} />}
  </div>;
}

function RowMenu({ goal, pinned, archived, canArchive, onPin, onArchive, onSelect }: {
  goal: string; pinned: boolean; archived: boolean; canArchive: boolean; onPin: () => void; onArchive: () => void; onSelect: () => void;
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
    setPlace(window.innerHeight - box.bottom < 160 ? { bottom: window.innerHeight - box.top + 4, right } : { top: box.bottom + 4, right });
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
        title={canArchive ? "Hides it from the list" : "Only finished, cancelled or unstarted missions can be archived"}>
        <span>{archived ? "Restore" : canArchive ? "Archive" : "Archive when finished"}</span><kbd>A</kbd></button>
      {canArchive && <button type="button" role="menuitem" tabIndex={-1} onClick={() => pick(onSelect)}><span>Select</span></button>}
    </div>}
  </div>;
}
