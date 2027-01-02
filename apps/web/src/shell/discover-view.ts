/** What the Discover page says about the tools Cockpit's search found. It repeats what the search wrote and vouches for none of it. */
import type { CockpitFinds } from "../api.js";
import { cockpitDown, cockpitTrouble, NUMBER, things } from "./health-view.js";
import { SHELVES } from "./tool-shelf.js";
import { dayName } from "./usage-view.js";

export type Find = CockpitFinds["finds"][number];
export const FULL_SCORE = 15;
/** The drops on the first look. The rest open with a press, so a long list does not bury the best ones. */
export const FIRST_LOOK = 8;
const QUIET_DAYS = 7;

const ASSISTANT: Record<Find["assistant"], string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", copilot: "Copilot" };
export const findKind = (find: Find): string => `${SHELVES.find(s => s.kind === find.kind)?.one} for ${ASSISTANT[find.assistant]}`;

export function findsHeadline(view: CockpitFinds | undefined, error: Error | undefined): string {
  if (error) return cockpitDown(error) ?? "The finds can’t be read.";
  if (!view) return "Asking Cockpit";
  const n = view.finds.length + view.more;
  return n ? `${NUMBER[n] ?? n} ${n === 1 ? "tool" : "tools"} may fit you.` : "Nothing new to try.";
}
export const findsTrouble = (error: Error): string | null => cockpitTrouble(error, "registry.read", "the finds");

/** The day on this computer, as the search writes its own. */
export const localDay = (now: number): string => { const d = new Date(now); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, "0")).join("-"); };
/** When the newest find came, and whether that is long enough ago to ask if the search still runs. */
export function newest(finds: readonly Find[], today: string): { text: string; quiet: boolean } | null {
  const last = finds.reduce((day, f) => f.foundOn > day ? f.foundOn : day, "");
  if (!last) return null;
  const days = Math.round((Date.parse(today) - Date.parse(last)) / 86_400_000);
  return { text: days <= 0 ? "The newest came today." : days === 1 ? "The newest came yesterday." : `The newest came on ${dayName(last, today)}.`, quiet: days > QUIET_DAYS };
}

export const fitsWord = (find: Find, word: string): boolean => `${find.name.replace(/[-_]/g, " ")} ${find.name} ${findKind(find)}`.toLowerCase().includes(word.trim().toLowerCase());
export const scoreWords = (find: Find): string => find.score === null ? "No score" : `${find.score} of ${FULL_SCORE}`;
export const starWords = (n: number): string => n >= 10_000 ? `${Math.round(n / 1000)}k stars` : things(n, "star");
export const hostOf = (url: string): string => new URL(url).host.replace(/^www\./, "");
/** What stands between a find and its use. The search did not check it, and nothing here says that it is safe. */
export const nextStep = (find: Find, canChange: boolean): string => find.kind === "plugin"
  ? "Not checked for safety. A plugin is installed from its assistant, not from here."
  : canChange ? "Not checked for safety. Only a skill can be installed from here. Its page says how to add this one."
    : "Not checked for safety. Cockpit checks it when you install it there.";
/** Cockpit's find is a note about a tool. What is installed is the skill on its page, so a find with no page has none. */
export const canLook = (find: Find): boolean => find.kind === "skill" && find.assistant === "claude" && !!find.url;
