import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useRemoteSession } from "../auth/remote-session.js";
import { useInstalledVersion, versionView } from "./installed-version.js";

/** One letter for the avatar: the workspace's first letter, or a dot while it is unknown. */
export function avatarLetter(name: string | null | undefined): string {
  const letter = name?.trim().match(/\p{L}|\p{N}/u)?.[0];
  return letter ? letter.toUpperCase() : "·";
}

/**
 * The account block: bottom-left of the rail on desktop, an avatar at the end of the top bar on
 * phones (`compact`). It opens a small menu with the installed version, Settings, About and, over the
 * private link, Sign out, which is only here. Auth itself is untouched: the item calls the remote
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
  const version = versionView(useInstalledVersion(!publicMode && (open || !compact)), Date.now());
  const versionId = useId();
  const dot = version?.dot && <i className={`status-dot status-${version.dot}`} aria-hidden="true" />;
  const name = publicMode ? "Public view" : workspace ?? "Workspace";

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
      <div className="os-user-static">{avatar}<span className="os-user-text"><strong>{name}</strong><span>Public read-only access</span></span></div>
    </div>;
  }

  return <div ref={root} className={compact ? "os-user-menu is-compact" : "os-user-menu os-rail-foot"}>
    <button ref={trigger} type="button" className="os-user-menu-trigger" aria-haspopup="menu" aria-expanded={open}
      aria-controls={open ? menuId : undefined} aria-label={`Account: ${name}`} aria-describedby={!compact && version ? versionId : undefined}
      onClick={() => setOpen(value => !value)}
      onKeyDown={event => { if (event.key === "ArrowUp" || event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }}>
      {avatar}
      {!compact && <span className="os-user-text"><strong>{name}</strong>
        {version && <span id={versionId} className="os-user-version">{dot}Version {version.name}</span>}</span>}
      {!compact && <svg className="os-user-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>}
    </button>
    {open && <div id={menuId} role="menu" aria-label="Account" className="os-user-menu-list" onKeyDown={onMenuKey}>
      {version && <a role="menuitem" tabIndex={-1} href="#/settings" className="os-user-installed" onClick={() => close(false)}>
        <strong>{dot}Version {version.name}</strong>
        {version.installed && <span>{version.installed}</span>}
        {version.update && <span>{version.update.title}</span>}
      </a>}
      <a role="menuitem" tabIndex={-1} href="#/settings" onClick={() => close(false)}>Settings</a>
      <a role="menuitem" tabIndex={-1} href="#/about" onClick={() => close(false)}>About Agentic OS</a>
      {remote && <button role="menuitem" tabIndex={-1} type="button" className="os-user-signout"
        onClick={() => { setOpen(false); remote.signOut(); }}>Sign out</button>}
    </div>}
  </div>;
}
