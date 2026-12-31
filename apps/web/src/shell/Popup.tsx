import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { laterChoices, nextHour, pickedTime, returnsAt } from "./later.js";

/**
 * A button and the small box it opens. The box sits on the page itself, so neither the list's own scroll nor a glass card
 * clips it; it flips above the button near the bottom of the screen.
 */
export function Popup({ role, label, className, title, icon, children }: {
  role: "menu" | "dialog"; label: string; className: string; title?: string; icon: ReactNode; children: (pick: (action: () => void) => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top?: number; bottom?: number; right: number }>({ right: 0 });
  const trigger = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const items = () => [...(box.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input") ?? [])];
  const close = (focusTrigger: boolean) => { setOpen(false); if (focusTrigger) trigger.current?.focus(); };
  const placeBox = () => {
    if (!trigger.current) return;
    const at = trigger.current.getBoundingClientRect(), width = role === "menu" ? 200 : 300, height = role === "menu" ? 130 : 290;
    const right = Math.min(Math.max(8, window.innerWidth - at.right), window.innerWidth - width - 8);
    const below = window.innerHeight - at.bottom;
    setPlace(below < height && at.top > below ? { bottom: window.innerHeight - at.top + 4, right } : { top: at.bottom + 4, right });
  };
  useEffect(() => {
    if (!open) return;
    items()[0]?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false);
    };
    // A scroll or resize moves the trigger: keep the box beside it.
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", placeBox);
    document.addEventListener("scroll", placeBox, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", placeBox);
      document.removeEventListener("scroll", placeBox, true);
    };
  }, [open]);
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items(), at = list.indexOf(document.activeElement as HTMLElement);
    const move = (to: number) => { event.preventDefault(); list[(to + list.length) % list.length]?.focus(); };
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); return; }
    // The time field uses the arrows itself.
    const field = event.target instanceof HTMLInputElement;
    if (event.key === "Tab") { if (role === "menu") close(true); else if (!field) move(at + (event.shiftKey ? -1 : 1)); }
    else if (field) return;
    else if (event.key === "ArrowDown") move(at + 1);
    else if (event.key === "ArrowUp") move(at - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(list.length - 1);
  };
  return <>
    <button ref={trigger} type="button" className={className} aria-label={label} title={title} aria-haspopup={role} aria-expanded={open}
      onClick={() => { if (!open) placeBox(); setOpen(v => !v); }}>{icon}</button>
    {open && createPortal(<div ref={box} role={role} aria-label={label} className="shell-history-popup" style={place} onKeyDown={onKey}>
      {children(action => { close(true); action(); })}</div>, document.body)}
  </>;
}

const CLOCK = <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0" /></svg>;

/** Later, on a row of the list and on the Home card: when it should come back. */
export function LaterButton({ what, onLater, words = false }: { what: string; onLater: (until: string) => void; words?: boolean }) {
  return <Popup role="dialog" label={`Later: ${what}`} title={words ? undefined : "Later (L)"} className={words ? "btn" : "shell-history-more shell-history-later"} icon={words ? "Later" : CLOCK}>
    {pick => <LaterTimes onPick={at => pick(() => onLater(at))} />}</Popup>;
}

function LaterTimes({ onPick }: { onPick: (until: string) => void }) {
  const [now] = useState(() => new Date());
  const [picked, setPicked] = useState(() => nextHour(now));
  const at = pickedTime(picked);
  return <>
    {laterChoices(now).map(c => <button key={c.label} type="button" onClick={() => onPick(c.at)}><span>{c.label}</span><small>{returnsAt(c.at, now)}</small></button>)}
    <form className="later-pick" onSubmit={e => { e.preventDefault(); if (at) onPick(at); }}>
      <label><span>Or pick a time in Israel</span><input type="datetime-local" value={picked} onChange={e => setPicked(e.target.value)} /></label>
      <button type="submit" className="btn" disabled={!at}>Set</button></form>
  </>;
}
