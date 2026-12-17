/**
 * Needs-you count on the installed app's icon and in the tab title.
 *
 * Page side only: `navigator.setAppBadge` works while a page or the installed app is open. A badge
 * while the app is closed needs Web Push, which is later work, so the service worker is untouched.
 * This never asks for notification permission: where a browser wants one (iOS), the badge simply
 * does not show.
 */

interface BadgeNavigator {
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
}

const COUNT_PREFIX = /^\(\d+\) /;

/** Sets or clears the app icon badge. Unsupported browsers and refusals are silent. */
export function syncAttentionBadge(count: number, nav: BadgeNavigator = navigator as BadgeNavigator): void {
  try {
    const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    const call = n > 0 ? nav.setAppBadge?.(n) : nav.clearAppBadge?.();
    // A permission or unsupported-context refusal arrives as a rejected promise.
    void Promise.resolve(call).catch(() => undefined);
  } catch {
    // A throwing implementation is treated like an unsupported one.
  }
}

/** The title with `(n) ` in front for a positive count, and with no count prefix at zero. */
export function titleWithCount(title: string, count: number): string {
  const base = title.replace(COUNT_PREFIX, "");
  return count > 0 ? `(${Math.floor(count)}) ${base}` : base;
}

/**
 * Keeps the `(n) ` prefix on the page title. The shell rewrites the title on every route change, so
 * a title observer puts the prefix back. Returns the cleanup, which also removes the prefix.
 */
export function watchTitleCount(count: number, doc: Pick<Document, "title" | "querySelector"> = document): () => void {
  const apply = () => {
    const next = titleWithCount(doc.title, count);
    if (next !== doc.title) doc.title = next;
  };
  apply();
  const el = doc.querySelector("title");
  const observer = el && typeof MutationObserver !== "undefined" ? new MutationObserver(apply) : null;
  if (el && observer) observer.observe(el, { childList: true, characterData: true, subtree: true });
  return () => {
    observer?.disconnect();
    doc.title = titleWithCount(doc.title, 0);
  };
}
