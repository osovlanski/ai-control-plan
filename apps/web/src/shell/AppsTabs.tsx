import { ApiError } from "../api.js";

const PAGES = [["apps", "Apps"], ["tools", "Tools"], ["discover", "Discover"], ["instructions", "Instructions"]] as const;

/** The pages that show what Cockpit installed. Each is an address of its own, so these are links and not tabs of one page. */
export function AppsTabs({ current }: { current: typeof PAGES[number][0] }) {
  return <nav className="apps-tabs" aria-label="Apps pages">
    {PAGES.map(([screen, label]) => <a key={screen} href={`#/${screen}`} aria-current={screen === current ? "page" : undefined}>{label}</a>)}
  </nav>;
}

export function registryError(err: Error): string {
  const reason = err instanceof ApiError && err.status === 403 && err.message === "registry.read required"
    ? "missing registry.read grant" : err.message;
  return `Can't read the registry: ${reason}`;
}
