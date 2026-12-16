/// <reference types="vite/client" />
/**
 * Installable app (PWA) wiring for the Web shell: registers `public/sw.js` and announces a new
 * deploy with "New version · Reload". It never reloads on its own.
 *
 * A new version is a new build stamp: the page carries `<meta name="agent-plane-build">` (written
 * by build-stamp.ts) and the plane serves the deployed one at `build.json`, a static file that is
 * not a plane read, so it does not count against the private link's read budget. The check runs
 * when the page loads, when the tab is shown again and every ten minutes while it is visible.
 *
 * Dev builds (vite dev) have no stamp and register no worker, so HMR is untouched. The public
 * read-only build registers nothing either.
 */

/** Same as BUILD_META_NAME in build-stamp.ts (a Node module, so not imported here; a test pins it). */
export const BUILD_META = "agent-plane-build";
export const VERSION_CHECK_MS = 10 * 60_000;
const BANNER_ID = "aos-update-banner";

/** The deployed build differs from the one this page runs. Unknown on either side is not "new". */
export function isNewBuild(pageCommit: string | null | undefined, served: unknown): boolean {
  if (!pageCommit || pageCommit === "unknown") return false;
  if (!served || typeof served !== "object") return false;
  const commit = (served as { commit?: unknown }).commit;
  return typeof commit === "string" && commit !== "" && commit !== "unknown" && commit !== pageCommit;
}

/** Worker script URL and scope for an app base such as "/" or "/web/". */
export function workerLocation(base: string): { script: string; scope: string } {
  const scope = base.endsWith("/") ? base : `${base}/`;
  return { script: `${scope}sw.js`, scope };
}

function pageCommit(): string | null {
  return document.querySelector<HTMLMetaElement>(`meta[name="${BUILD_META}"]`)?.content ?? null;
}

function showBanner(): void {
  if (document.getElementById(BANNER_ID)) return;
  const bar = document.createElement("div");
  bar.id = BANNER_ID;
  bar.className = "aos-update-banner";
  bar.setAttribute("role", "status");
  const text = document.createElement("span");
  text.textContent = "New version";
  const dot = document.createElement("span");
  dot.setAttribute("aria-hidden", "true");
  dot.textContent = "·";
  const reload = document.createElement("button");
  reload.type = "button";
  reload.textContent = "Reload";
  reload.addEventListener("click", () => window.location.reload());
  bar.append(text, dot, reload);
  document.body.append(bar);
}

async function checkVersion(base: string): Promise<void> {
  const commit = pageCommit();
  if (!commit || document.visibilityState === "hidden") return;
  try {
    const res = await fetch(`${workerLocation(base).scope}build.json`, { cache: "no-store", credentials: "omit" });
    if (!res.ok) return;
    if (isNewBuild(commit, await res.json())) showBanner();
  } catch { /* offline or no stamp: say nothing */ }
}

export function registerAppShell(opts: { base?: string; enabled?: boolean } = {}): void {
  const base = opts.base ?? import.meta.env.BASE_URL;
  const enabled = opts.enabled ?? import.meta.env.PROD;
  if (!enabled || typeof window === "undefined" || !("serviceWorker" in navigator) || !window.isSecureContext) return;
  const start = () => {
    const { script, scope } = workerLocation(base);
    navigator.serviceWorker.register(script, { scope, updateViaCache: "none" }).catch(() => { /* the app works without it */ });
    void checkVersion(base);
    setInterval(() => void checkVersion(base), VERSION_CHECK_MS);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void checkVersion(base); });
  };
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });
}
