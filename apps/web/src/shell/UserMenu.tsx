import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useRemoteSession } from "../auth/remote-session.js";
import { isRemoteMode } from "../auth/remote.js";

/** Where this browser reaches the Plane. The menu says it; it never changes it. */
export function accessLabel(publicMode: boolean, remote: boolean): string {
  if (publicMode) return "Public read-only access";
  return remote ? "Private link" : "Local workspace";
}

/** One letter for the avatar: the workspace's first letter, or a dot while it is unknown. */
export function avatarLetter(name: string | null | undefined): string {
  const letter = name?.trim().match(/\p{L}|\p{N}/u)?.[0];
  return letter ? letter.toUpperCase() : "·";
}

/**
 * The account block: bottom-left of the rail on desktop, an avatar at the end of the top bar on
 * phones (`compact`). It opens a small menu with Settings, About and, over the private link, Sign out.
 * Sign out also stays on the Settings page. Auth itself is untouched: the item calls the remote
 * session's own `signOut`.
 */
export function UserMenu({ workspace, publicMode = false, compact = false }: {
  workspace: string | null;
  publicMode?: boolean;
  compact?: boolean;
}) {
  const remote = useRemoteSession();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const name = publicMode ? "Public view" : workspace ?? "Workspace";
  const access = accessLabel(publicMode, isRemoteMode());

  const items = () => Array.from(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
  const close = (focusTrigger: boolean) => {
    setOpen(false);
    if (focusTrigger) trigger.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  const onMenuKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Escape") { event.preventDefault(); close(true); return; }
    if (event.key === "Tab") { setOpen(false); return; }
    const next = event.key === "ArrowDown" ? at + 1 : event.key === "ArrowUp" ? at - 1
      : event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : null;
    if (next === null || list.length === 0) return;
    event.preventDefault();
    list[(next + list.length) % list.length]?.focus();
  };

  const avatar = <span className="os-user-avatar" aria-hidden="true">{publicMode ? "·" : avatarLetter(workspace)}</span>;

  // The public read-only app has no Settings to open, so its block stays a plain label.
  if (publicMode && compact) return null;
  if (publicMode) {
    return <div className={compact ? "os-user-menu is-compact" : "os-user-menu os-rail-foot"}>
      <div className="os-user-static">{avatar}<span className="os-user-text"><strong>{name}</strong><span>{access}</span></span></div>
    </div>;
  }

  return <div ref={root} className={compact ? "os-user-menu is-compact" : "os-user-menu os-rail-foot"}>
    <button ref={trigger} type="button" className="os-user-menu-trigger" aria-haspopup="menu" aria-expanded={open}
      aria-controls={open ? menuId : undefined} aria-label={`Account: ${name}, ${access}`}
      onClick={() => setOpen(value => !value)}
      onKeyDown={event => { if (event.key === "ArrowUp" || event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }}>
      {avatar}
      {!compact && <span className="os-user-text"><strong>{name}</strong><span>{access}</span></span>}
      {!compact && <svg className="os-user-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>}
    </button>
    {open && <div id={menuId} role="menu" aria-label="Account" className="os-user-menu-list" onKeyDown={onMenuKey}>
      <div className="os-user-menu-head" aria-hidden="true"><strong>{name}</strong><span>{access}. You stay in command.</span></div>
      <a role="menuitem" tabIndex={-1} href="#/settings" onClick={() => close(false)}>Settings</a>
      <a role="menuitem" tabIndex={-1} href="#/about" onClick={() => close(false)}>About Agentic OS</a>
      <p className="os-user-menu-note">Colours follow your device's light or dark setting.</p>
      {remote && <button role="menuitem" tabIndex={-1} type="button" className="os-user-signout"
        onClick={() => { setOpen(false); remote.signOut(); }}>Sign out</button>}
    </div>}
  </div>;
}
