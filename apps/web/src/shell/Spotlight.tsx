import { useEffect, useMemo, useRef, useState } from "react";
import { MISSION_IDEAS_PATH, NAVIGATION } from "./routes.js";

export type SpotlightDestination = { label: string; href: string; group: string; keywords: string };

const destinations: SpotlightDestination[] = [
  ...NAVIGATION.primary.map(item => ({ label: item.label, href: `#/${item.screen}`, group: "Daily work", keywords: "home" })),
  { label: "Mission ideas", href: `#/${MISSION_IDEAS_PATH}`, group: "Daily work", keywords: "ideas backlog" },
  ...NAVIGATION.system.map(item => ({ label: item.label, href: `#/${item.screen}`, group: "System", keywords: "" })),
];

export function Spotlight({ onClose, onNavigate, items = destinations }: {
  items?: readonly SpotlightDestination[];
  onClose: () => void;
  onNavigate: (destination: SpotlightDestination) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(true);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const results = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return items;
    return items.filter(item => `${item.label} ${item.group} ${item.keywords}`.toLowerCase().includes(normalized));
  }, [items, query]);

  useEffect(() => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    input.current?.focus();
    return () => {
      if (restoreFocus.current && opener.current?.isConnected) opener.current.focus();
    };
  }, []);

  useEffect(() => { setActiveIndex(0); }, [query]);

  const choose = (destination: SpotlightDestination) => {
    restoreFocus.current = false;
    onNavigate(destination);
  };

  return <dialog ref={dialog} className="os-spotlight" aria-label="Spotlight" onCancel={event => {
    event.preventDefault();
    onClose();
  }} onClose={onClose} onClick={event => {
    if (event.target === dialog.current) onClose();
  }}>
    <div className="os-spotlight-panel">
      <label className="os-spotlight-search">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 5 5" /></svg>
        <input ref={input} type="search" value={query} onChange={event => setQuery(event.target.value)}
          placeholder="Search destinations…" aria-label="Search destinations" aria-controls="os-spotlight-results"
          aria-activedescendant={results.length ? `os-spotlight-option-${activeIndex}` : undefined}
          onKeyDown={event => {
            if (event.key === "ArrowDown" && results.length) {
              event.preventDefault(); setActiveIndex(index => (index + 1) % results.length);
            } else if (event.key === "ArrowUp" && results.length) {
              event.preventDefault(); setActiveIndex(index => (index - 1 + results.length) % results.length);
            } else if (event.key === "Enter" && results[activeIndex]) {
              event.preventDefault(); choose(results[activeIndex]!);
            }
          }} />
        <kbd>ESC</kbd>
      </label>
      <ul id="os-spotlight-results" className="os-spotlight-results" role="listbox" aria-label="Destinations">
        {results.map((item, index) => <li key={item.href} role="presentation">
          <button id={`os-spotlight-option-${index}`} type="button" role="option" aria-selected={index === activeIndex}
            className={index === activeIndex ? "is-active" : ""} onMouseMove={() => setActiveIndex(index)}
            onClick={() => choose(item)}>
            <span>{item.label}</span><small>{item.group}</small>
          </button>
        </li>)}
        {!results.length && <li className="os-spotlight-empty" role="option" aria-selected="false">No destinations match your search.</li>}
      </ul>
      <p className="os-spotlight-hint">Move with ↑ ↓ · Open with Enter · Close with Esc</p>
    </div>
  </dialog>;
}
