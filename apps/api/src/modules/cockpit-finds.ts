/**
 * What Cockpit's search for new tools found and nobody decided on, for the Discover page (API 2.75). Read only, from Cockpit on
 * loopback. The list says what a find is and how well it fits. Its words come one find at a time: Cockpit's agent wrote them
 * from pages on the web, so they go out as short plain text, with a folder cut to its last name.
 */
import { askCockpit, count, record, rows } from "./cockpit-health.js";

const KINDS = { skills: "skill", plugins: "plugin", agents: "agent", hooks: "hook", rules: "rule" } as const;
const ASSISTANTS = ["claude", "codex", "cursor", "copilot"] as const;
/** Cockpit's search gives every find a score out of this. */
const FULL_SCORE = 15, MOST_FINDS = 200, LONGEST = 420;

export interface Find {
  id: string;
  name: string;
  kind: typeof KINDS[keyof typeof KINDS];
  assistant: typeof ASSISTANTS[number];
  /** How well it fits, from 0 to 15. Null when the search gave none. */
  score: number | null;
  stars: number | null;
  /** The day of the search that found it. */
  foundOn: string;
  url: string | null;
}
export interface CockpitFinds { checkedAt: string; finds: Find[]; more: number; }
export interface FindWords { what: string | null; why: string | null; watch: string | null }

/** Cockpit's own name for a find: the day, the kind and one file or folder name. Nothing else is asked for by name. */
const ID = /^(\d{4}-\d{2}-\d{2}):(claude|codex|cursor|copilot)-(skills|plugins|agents|hooks|rules):([\w@+-][\w.@+-]{0,150})$/;
export const isFindId = (id: string): boolean => ID.test(id);

function pageOf(value: unknown): string | null {
  try {
    const url = new URL(String(value));
    return url.protocol === "https:" && !url.username && !url.password ? url.origin + url.pathname : null;
  } catch { return null; }
}

/** The finds that wait for a decision, the best fit first. One that the search brought twice is there once, with its newest day. */
export function readFinds(answer: unknown): Pick<CockpitFinds, "finds" | "more"> | null {
  const list = rows(record(answer)?.proposals);
  if (!list) return null;
  const finds = new Map<string, Find>();
  for (const p of list) {
    const id = typeof p.id === "string" ? ID.exec(p.id) : null;
    if (!id || p.status !== "pending" || p.hasInstalled === true) continue;
    const [, foundOn, assistant, kind, file] = id as unknown as [string, string, Find["assistant"], keyof typeof KINDS, string];
    const name = file.replace(/\.mdc?$/, ""), key = `${assistant}:${kind}:${name.toLowerCase()}`, score = count(p.score);
    const known = finds.get(key);
    if (known && known.foundOn >= foundOn) continue;
    finds.set(key, { id: id[0], name, kind: KINDS[kind], assistant, score: score !== null && score <= FULL_SCORE ? score : null, stars: count(p.stars), foundOn, url: pageOf(p.sourceUrl) });
  }
  const sorted = [...finds.values()].sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.foundOn.localeCompare(a.foundOn) || a.name.localeCompare(b.name));
  return { finds: sorted.slice(0, MOST_FINDS), more: Math.max(0, sorted.length - MOST_FINDS) };
}

/** Markdown as one line of plain words, cut at the end of a sentence where there is one. */
export function plainWords(markdown: string): string | null {
  const text = markdown.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/https?:\/\/([^\s/)>]+)[^\s)>]*/g, "$1")
    .replace(/(?:~|\/(?:home|Users|root|srv|mnt|tmp|opt))(?:\/[\w.@+-]+)*\/([\w.@+-]+)\/?/g, "$1")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim()
    // "The claims:" with its list left out says nothing.
    .replace(/(^|[.?!] )[^.?!]*:$/, "$1").trim();
  if (text.length <= LONGEST) return text || null;
  const cut = text.slice(0, LONGEST), end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  return end > LONGEST / 3 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(" ")).replace(/[\s,;:–—-]+$/, "")}…`;
}

export function readFindWords(answer: unknown): FindWords | null {
  const content = record(answer)?.candidateContent;
  if (typeof content !== "string") return null;
  const lines = content.split(/\r?\n/);
  /** The first paragraph under the first heading that fits, or the first points of its list. */
  const under = (heading: RegExp): string | null => {
    const at = lines.findIndex(l => /^#{1,4}\s/.test(l) && heading.test(l.replace(/^#+\s*/, "")));
    if (at < 0) return null;
    const rest = lines.slice(at + 1), from = rest.findIndex(l => l.trim());
    if (from < 0 || /^(#|```|\|)/.test(rest[from]!)) return null;
    const to = rest.findIndex((l, i) => i > from && (!l.trim() || /^(#|```)/.test(l)));
    return plainWords(rest.slice(from, to < 0 ? undefined : to).join("\n"));
  };
  const why = lines.findIndex(l => /^\**Rationale:/i.test(l));
  const end = lines.findIndex((l, i) => i > why && (!l.trim() || /^(#|```|\**[A-Z][a-z]+:)/.test(l)));
  const about = /^---\r?\n[\s\S]*?^description:\s*["']?(.+?)["']?\s*$[\s\S]*?^---/m.exec(content)?.[1];
  return {
    what: under(/^what (it|this) (is|does)/i) ?? (about ? plainWords(about) : null),
    why: why < 0 ? null : plainWords(lines.slice(why, end < 0 ? undefined : end).join("\n").replace(/^\**Rationale:\**/i, "")),
    watch: under(/^(risks?|costs?|caveats?|before (installing|you install|accepting)|verify before|overlap)\b/i),
  };
}

export async function readCockpitFinds(baseUrl: string, now: Date): Promise<CockpitFinds | null> {
  const finds = readFinds(await askCockpit(baseUrl, "/api/proposals"));
  return finds && { checkedAt: now.toISOString(), ...finds };
}
/** Null for a find Cockpit no longer has, and for one it did not answer about. */
export const readCockpitFind = async (baseUrl: string, id: string): Promise<FindWords | null> =>
  isFindId(id) ? readFindWords(await askCockpit(baseUrl, `/api/proposals/${encodeURIComponent(id)}`)) : null;
