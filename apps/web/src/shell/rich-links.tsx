import type { ReactNode } from "react";

/** Where a link in an answer may lead: another site over https, or a page of this app. Nothing else becomes a link. */
export function safeAddress(target: string): { href: string; host?: string } | null {
  if (/^\/?#\/[\w/.%-]*$/.test(target)) return { href: target.replace(/^\//, "") };
  // The browser quietly drops control characters and turns "\" into "/", so an address with one is not what it seems.
  if (!/^https:\/\//i.test(target) || /[\\\s\p{Cc}\p{Cf}]/u.test(target)) return null;
  let url: URL;
  try { url = new URL(target); } catch { return null; }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
  return { href: url.href, host: url.host };
}

const bareHost = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** The words read as an address of another site, or the address only looks like a known one: then the real host is said. */
export function misleads(words: string, host: string): boolean {
  if (/(?:^|\.)xn--/.test(host)) return true;
  const plain = words.normalize("NFKC").replace(/\p{Cf}/gu, "");
  return [...plain.matchAll(/(?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]*(?::\d+)?/gu)].some(([shown], i) => {
    // Only the first name is the site when the words are a whole address; the rest is its path.
    if (i > 0 && /^\s*https?:\/\//i.test(plain)) return false;
    try { return bareHost(new URL(`https://${shown}`).host) !== bareHost(host); } catch { return true; }
  });
}

/** A link opens in a new tab, and the page it opens learns nothing about this one. */
export function AnswerLink({ target, words, children }: { target: string; words: string; children: ReactNode }) {
  const to = safeAddress(target);
  if (!to) return <>{children}</>;
  return <><a className="rich-link" href={to.href} target="_blank" rel="noopener noreferrer" dir="auto">{children}</a>
    {to.host && misleads(words, to.host) && <span className="rich-host" dir="ltr"> ({to.host})</span>}</>;
}

/** A bare address ends before the punctuation of its sentence, and before a bracket that it did not open. */
export function trimAddress(address: string): string {
  for (;;) {
    const last = address.at(-1)!;
    const opened = (open: string, close: string) => address.split(open).length >= address.split(close).length;
    if (/[.,;:!?'*_~…]/.test(last) || (last === ")" && !opened("(", ")")) || (last === "]" && !opened("[", "]"))) address = address.slice(0, -1);
    else return address;
  }
}
