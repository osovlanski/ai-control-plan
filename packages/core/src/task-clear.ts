/**
 * Whether a task is clear (`task-clear-v1`): it says what to change and where, it stays in the repository, and
 * a check will tell whether it worked. itay's idea (2026-12-28) is that a lighter model may try such a task
 * first. This file only labels. Nothing reads the label to choose a model: it is stored with the routing
 * decision, and `apps/api/src/bin/model-results-report.ts` counts by it.
 *
 * Clear is not small. A long, precise request for one change is clear, and so is one that touches a sensitive
 * area by a single word. A vague one-liner is small enough and still not clear.
 *
 * The place must be named by what the request asks to change. A file it says to leave alone names nothing.
 *
 * A fix must say what is wrong. "Fix the bug in the login function" is clear only when the bug is described:
 * in the request, earlier in the same conversation, or as the only bug that conversation speaks of.
 *
 * All six signals must hold, and each one names its rule. What the text does not show, and what the plane does
 * not know, counts as not clear. Deterministic, reads English and Hebrew, asks no model. Every pattern runs on
 * text a person typed and stays linear.
 */
import type { TaskEffortLevel } from "./effort.js";
import { CLEAR_TASK_ROWS } from "./size-tables/index.js";
import { classifyTaskV2, highStakesIn } from "./task-classifier.js";
import { isHighRisk, ownConstraints, saysHardWork, saysHighRiskHebrew, type SizedIntent } from "./task-size.js";

/** Bump on any change to a pattern or a limit here, or to a row in `CLEAR_TASK_ROWS`. */
export const TASK_CLEAR_VERSION = "task-clear-v1";

export type ClearSignalName = "target" | "scope" | "checks" | "thinking" | "environment" | "risk";
export interface ClearSignal { ok: boolean; rule: string }

export interface TaskClear {
  version: typeof TASK_CLEAR_VERSION;
  /** True only when every signal holds. */
  clear: boolean;
  signals: Record<ClearSignalName, ClearSignal>;
}

/** The project's own checks as the plane forecasts them for a run of this task. */
export interface ProjectChecks {
  /** `tests`, `typecheck`, `lint`: what the project declares. */
  kinds: readonly string[];
  /** Set when a declared check is not known to be able to run: the rule that says why. */
  held?: "checks-blocked-last-time" | "checks-not-proven-to-run";
}

/** One earlier mission of the same conversation, as the digest that the agent also gets tells it. */
export interface EarlierMission {
  asked: string;
  /** The agent's last message. */
  said?: string;
  completed: boolean;
}
export interface EarlierConversation {
  missions: readonly EarlierMission[];
  /** False when older missions are missing here. Then "the only bug" cannot be known. */
  whole: boolean;
}

/** What a routing decision records. A shadow: `wouldChoose` ran nowhere because of this. */
export interface TaskClearShadow extends TaskClear {
  shadow: true;
  /** What the clear rule would have asked for on the chosen assistant. Absent when it would have changed nothing. */
  wouldChoose?: { selector: string; effort?: TaskEffortLevel };
}

/** A longer request is not read to its end, so it is not called clear. */
export const MAX_CLEAR_TASK_CHARS = 8_192;
/** "A few named places": more files, or without a file more names, than this is wide work. */
const MAX_NAMED_PLACES = 3;
/** A list this long is a plan with steps, not one change. */
const MAX_LIST_ITEMS = 3;

const he = (words: string) => `(?:^|[^א-ת])[והלבמשכ]{0,3}(?:${words})(?![א-ת])`;

const FILE = /(?<![\w./-])[\w@./-]{1,200}\.(?:tsx?|m?js|cjs|jsx|css|scss|html|py|go|rs|java|kt|rb|php|cs|sh|sql|md|json|ya?ml|toml|txt|vue|svelte|swift|cpp)\b/gi;
const ROUTE = /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/[\w:{}./-]{1,200}|(?<![\w./~-])\/api\/[\w:{}./-]{1,200}/;
/** camelCase, snake_case, a call, or two joined capitals words. Product names that look like one do not count. */
const SYMBOL = /(?<![\w/.-])(?:[a-z][a-z0-9]{0,60}[A-Z]\w{0,60}|[A-Z][a-z0-9]{1,60}[A-Z]\w{0,60}|[A-Za-z0-9]{1,60}_\w{1,60}|[A-Za-z]\w{0,60}(?=\(\)))/g;
const PRODUCT = /^(?:git(?:hub|lab)|(?:type|java|coffee)script|(?:postgre|my|no)sql|sqlite|open(?:ai|router|api|telemetry)|oauth\d?|websockets?|web(?:view|gl|gpu)|iphone|ipad|ios|macos|youtube|linkedin|whatsapp|chatgpt|deepseek|claudecode|graphql|json|devops|node_modules)$/i;
/** An error as the person saw it: its class, its code, or its quoted words. */
const EXACT_ERROR = /\b(?:[A-Z][a-z]{1,30}Error|E[A-Z]{4,20}|TS\d{4,5})\b|\b(?:error|fails? with|throws|says|message|שגיאה|נכשל עם|הודעה):?\s{1,3}["'`“][^"'`”\n]{6,200}["'`”]/;
/** A test is not here: "the auth test" says an area, not which test. A named test has a file or a name of its own. */
const PART = "function|helper|method|class|hook|component|endpoint|route|module|file|script";
/** "the pagination helper": an existing part, by its name. "the new helper" and "a helper" name nothing. */
const NAMED_PART = new RegExp(String.raw`\bthe\s+(?:[\w-]{1,40}\s+){0,2}?(?!(?:the|a|an|new|old|same|other|first|last|main|whole|entire|failing|flaky|broken|unit|regression|missing|this|that)\s)[a-z][\w-]{1,40}\s+(?:${PART})\b`, "i");
const NAMED_PART_HE = /(?:^|[^א-ת])[והלבמשכ]{0,3}(?:פונקציית|מתודת|מחלקת|רכיב|מודול|קובץ|סקריפט|נתיב)\s+(?!ה?(?:חדש|חדשה|אחר|אחרת|זה|זו|זאת)(?![א-ת])|את )(?:ה)?[א-ת\w-]{2,40}/;

const VERB_EN = "add|allow|build|change|convert|correct|create|delete|develop|disable|drop|enable|expose|extract|fix|handle|hide|implement|improve|make|migrate|modify|move|port|refactor|remove|rename|repair|replace|return|rewrite|show|simplify|sort|split|support|update|use|validate|write";
const VERB_HE = "(?:ת|ל)?הוסיף|הוסף|(?:ת)?בנה|לבנות|(?:ת)?שנה|לשנות|צור|תיצור|ליצור|(?:ל|ת)?תקן|(?:ל|ת)?ממש|(?:ל|ת)?שפר|העבר|(?:ת|ל)?העביר|הסר|(?:ת|ל)?הסיר|תסיר|תוסיף|תחליף|תעביר|תעדכן|תכתוב|תחזיר|החלף|(?:ל)?החליף|עדכן|לעדכן|כתוב|לכתוב|הפוך|תהפוך|החזר";
/** The request asks to change something. A question or a report runs no project check. */
const ASKS_FOR_CHANGE = new RegExp(String.raw`(?:^|[.;:,\n]\s{0,5}|\b(?:please|to|and|then|you|must|should)\s+)(?:${VERB_EN})\b|${he(VERB_HE)}`, "i");
const READS_ONLY = /\b(?:read[- ]only|(?:do not|don['’]?t|without) (?:change|modify|edit|touch|fix)\w*(?: any| the)? ?(?:files?|code|anything)|no (?:changes|edits))\b|בלי לשנות (?:קבצים|כלום|דבר|קוד)|אל תשנה (?:קבצים|כלום|דבר|קוד)|בלי לתקן/i;

/** A test for the change is part of the change, not a second job. */
const ITS_TEST = /[,;.]?\s{0,3}(?:\b(?:and|then|also|plus)\s+){0,2}\b(?:add|write|update|extend)\s+(?:(?:an?|the|its|one|two|some)\s+)?(?:(?:unit|regression|matching|small|failing|new|missing)\s+){0,2}(?:tests?|test cases?)\b|(?:[,;.]\s{0,3}|\s)ו?(?:הוסף|תוסיף|כתוב|תכתוב)\s+(?:לזה\s+)?(?:בדיקה|בדיקות|טסט|טסטים)(?![א-ת])/gi;
/** Another job in the same breath: "and build", "then update". */
const NEXT_JOB = new RegExp(String.raw`(?:\b(?:and|then|also|plus)|,)\s+(?:(?:and|then|also)\s+){0,2}(?:${VERB_EN}|test|run|deploy|publish|review|check)\b|(?:[,;.\n]\s{0,5}|\s)ו(?:אז |גם )?(?:${VERB_HE})(?![א-ת])`, "i");
const AFTERWARDS = new RegExp(String.raw`\b(?:after that|afterwards)\b|${he("לאחר מכן|אחר כך|אחרי זה")}`, "i");
/** Verbs that start something of its own. The others can also give a detail of the change that was just asked for. */
const STARTS_A_JOB = new RegExp(String.raw`^(?:build|create|develop|implement|migrate|port|refactor|rewrite|write)\b|^(?:(?:ת)?בנה|לבנות|צור|תיצור|ליצור|(?:ל|ת)?ממש|תכתוב|כתוב|לכתוב)(?![א-ת])`, "i");
const LEAD_IN = String.raw`(?:[-*•]\s+|\d{1,2}[.)]\s+)?(?:(?:please|also|next|finally|now|you|we|i|should|must|need to|want to|have to|want you to),?\s+){0,3}`;
const INSTRUCTION = new RegExp(String.raw`^${LEAD_IN}((?:${VERB_EN}|test|run|deploy|publish|review|check)\b[^]*|(?:${VERB_HE})(?![א-ת])[^]*)`, "i");
const POINTS_BACK = /\b(?:it|its|this|that|these|those|same|instead)\b|(?<![א-ת])(?:אותו|אותה|זה|זו|זאת|במקום|שלו|שלה)(?![א-ת])/i;
/** A request to change how a part is built, with no single result to check. */
const OPEN_ENDED = new RegExp(String.raw`\b(?:refactor|rewrite|re-?design|rework|improve|clean ?up|simplify|moderni[sz]e)\b|${he("(?:ל|ת)?שפר|(?:ל|ת)?שכתב|רפקטור|לפשט|תפשט|תסדר|לסדר")}`, "i");
/** Many places or a long run of work. "all" and "every" alone say nothing: "return all rows" is one change. */
const EVERYWHERE = new RegExp([
  String.raw`\b(?:everywhere|across|end[- ]to[- ]end|throughout|one by one|page by page|file by file|over the next \w+|each day|step by step)\b`,
  String.raw`\b(?:all|every|each)\s+(?:of\s+)?(?:the\s+|our\s+)?(?:[\w-]{1,40}\s+)?(?:files?|usages?|callers?|places?|modules?|packages?|components?|pages?|screens?|tests?|routes?|endpoints?|repos?|repositories)\b`,
  String.raw`\b(?:whole|entire)\s+(?:app|application|code ?base|project|repo|repository|site|system|ui|suite)\b`,
  he("בכל (?:ה)?(?:קבצים|מקום|מקומות|המערכת|הקוד|מערכת|קוד|פרויקט|דפים|מסכים|מודולים)|כל (?:ה)?(?:קבצים|מקומות|דפים|מסכים|מודולים|בדיקות|קוד)|לאורך (?:ה)?(?:שבוע|פרויקט)|שלב אחר שלב|מקצה לקצה"),
].join("|"), "i");
const LIST_ITEM = /^[ \t]{0,8}(?:[-*•]|\d{1,2}[.)])\s/gm;

/** Changing stored data can lose it, and no test shows that. */
const DATA_DESIGN = new RegExp([
  String.raw`\b(?:migrations?|migrat(?:e|es|ing)|backfill\w*|backups?|restor(?:e|es|ing)|data[- ]loss|(?:alter|drop) table|schema (?:change|design))\b`,
  he("מיגרצי(?:ה|ות|ית)|גיבוי|גיבויים|שחזור|אובדן (?:ה)?(?:מידע|נתונים)|סכמ(?:ה|ת)"),
].join("|"), "i");
/** Changing how access or money works is design. Fixing or rewording something there is not. */
const MECHANISM = new RegExp(String.raw`\b(?:auth\w*|oauth|jwt|sso|sign-?in|log-?in|permissions?|encrypt\w*|payments?|billing)\b|${he("אימות|התחברות|הרשא(?:ה|ות)|הצפנה|תשלום|תשלומים|חיוב")}`, "i");
const STRUCTURAL = new RegExp(String.raw`\b(?:refactor|rewrite|re-?design|rework|replace|switch|convert|implement|move|port|support|use)\b|${he("(?:ל|ת)?שכתב|רפקטור|(?:ל|ת)?החליף|תחליף|החלף|(?:ל|ת)?ממש|העבר|תעביר|שיעבוד עם|שתעבוד עם|תמיכה")}`, "i");
const COSMETIC = new RegExp(String.raw`\b(?:labels?|text|typos?|wording|titles?|tooltips?|icons?|colou?rs?|spacing|padding|comments?|log messages?)\b|${he("טקסט|כיתוב|כותרת|ניסוח|צבע|סמל|רווח|הערה|הערות|שגיאת כתיב")}`, "i");
const UNKNOWN_CAUSE = new RegExp([
  String.raw`\b(?:why|find out|figure out|look into|not sure|no idea|for some reason|somehow|whatever (?:breaks|is broken)|unknown cause|the cause|or something|maybe)\b`,
  he("למה|מדוע|לא (?:ברור|ידוע|יודע|יודעת|בטוח|בטוחה)|משום מה|תבדוק מה|מה הסיבה|את הסיבה|אולי"),
].join("|"), "i");

/** Work that leaves the repository, or that no local check can show. */
const OUTSIDE = new RegExp([
  String.raw`https?:\/\/(?!localhost\b|127\.0\.0\.1\b)|\bssh\b|\bsudo\b|\bterraform\b|\bkubectl\b|\bsystemctl\b`,
  String.raw`\b(?:live|remote|running|production|prod|staging)\s+(?:[\w-]{1,40}\s+)?(?:server|box|machine|host|database|db|environment|site|system|service|workspace)\b|\bon (?:the )?(?:server|box|prod|production|staging)\b`,
  String.raw`\b(?:api|access|refresh|auth|bearer|session)[- ](?:keys?|tokens?)\b|\bpasswords?\b|\bcredentials?\b|\bsecrets?\b|\.env\b`,
  String.raw`\b(?:pull requests?|PRs?\s+#?\d{1,6}|CI (?:job|run)|release tag|github (?:release|issue|actions?|repo\w*))\b|\b(?:push|merge|rebase|squash|tag|cherry-pick)\s+(?:it|this|the|to|directly|pr|branch|onto|origin)\b|\bpublish\w*\b`,
  String.raw`\b(?:install|upgrade|bump)\s|\b(?:send|post|email)\s+(?:it|them|this|the|an?)\b`,
  he("שרת חי|השרת החי|בשרת|בענן|סיסמ(?:ה|ת|אות)|מפתח(?:ות)? API|טוקן|טוקנים|דחוף|תדחוף|לדחוף|התקן|תתקין|להתקין|שדרג|תשדרג|שלח|תשלח|לשלוח|בסטייג['׳]?ינג|מזג|תמזג|למזג"),
].join("|"), "i");

/** A path that leaves the repository, or may: a parent step, an absolute path, a home, a Windows or network path. */
const OUTSIDE_PATH = new RegExp([
  String.raw`(?:^|[^\w.])\.\.[\\/]|[\w.-][\\/]\.\.[\\/]`,
  String.raw`(?:^|[\s"'\x60(=:,\[-])\/(?!api\/)[\w@.-]{1,100}(?:\/[\w@.-]{1,100}){0,30}\.[a-z]\w{0,9}\b`,
  String.raw`(?:^|[\s"'\x60(=:,\[-])\/(?:tmp|etc|var|usr|home|users|opt|root|mnt|srv|dev|proc|private|volumes)(?![\w-])`,
  String.raw`(?:^|[^\w])[a-z]:[\\/]|\\\\[\w.-]|(?:^|[^\w])~[\\/]|\$(?:HOME|\{HOME\}|TMPDIR)\b|%[a-z]{3,20}%[\\/]|\bfile:\/\/`,
].join("|"), "i");

/** What the request says to leave alone. Its words name no target and count as no place. */
const LEAVE_ALONE = /(?:\b(?:do not|don['’]?t|never|without|except(?: for)?|avoid|leave|other than|not in)\b|(?<![א-ת])(?:אל|בלי|ללא|חוץ מ|מלבד|למעט)(?![א-ת]))(?:[^.;\n]|\.(?=\w)){0,400}/gi;

const FORBIDS = String.raw`(?:do not|don['’]?t|never|without|skip|no need to)\s+(?:(?:run|running|execute|executing|the|any|project)\s+){0,3}`;
const FORBIDS_HE = "(?:(?:אל|בלי|ללא|לא צריך)\\s+(?:ש)?(?:ל|ת)?(?:הריץ|הרצת|ריץ|הפעיל|פעיל)?\\s{0,3}(?:את\\s+)?(?:ה)?)";
/** A request that forbids a check cannot be judged by it, even though the plane may still run it. */
const FORBIDDEN_CHECKS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [new RegExp(String.raw`\b${FORBIDS}(?:unit\s+)?tests?\b|${FORBIDS_HE}(?:בדיקות|טסטים)(?![א-ת])`, "i"), ["tests"]],
  [new RegExp(String.raw`\b${FORBIDS}lint\w*\b|${FORBIDS_HE}lint`, "i"), ["lint"]],
  [new RegExp(String.raw`\b${FORBIDS}type-?\s?check\w*\b|${FORBIDS_HE}type-?check`, "i"), ["typecheck"]],
  [new RegExp(String.raw`\b${FORBIDS}(?:checks|verification)\b`, "i"), ["tests", "lint", "typecheck"]],
];

const A_VERB = new RegExp(`^(?:${VERB_EN})$`);
const COMMON_WORDS = new Set("with that from should when then into must have will only also there where which what their file make change update".split(" "));
/** Word stems, so that "the rounding" points back to "it rounds". */
const stems = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z][\w-]{3,40}|[א-ת]{3,40}/g) ?? [])
  .filter((w) => !COMMON_WORDS.has(w) && !A_VERB.test(w))
  .map((w) => (/[א-ת]/.test(w) ? w.replace(/^[והלבמשכ](?=[א-ת]{3})/, "").slice(0, 4) : w.slice(0, 5))));

/**
 * Whether a later sentence asks for another job. An instruction is a detail of the first change when it points
 * back to it or speaks of the same things. One that starts something new, or speaks of nothing said before, is a job.
 */
function anotherJob(text: string): boolean {
  let before = new Set<string>();
  let asked = false;
  for (const raw of text.split(/[.;!?](?=\s|$)|\n/)) {
    const sentence = raw.trim();
    if (!sentence) continue;
    const words = stems(sentence);
    const instruction = INSTRUCTION.exec(sentence)?.[1];
    if (instruction && asked && (STARTS_A_JOB.test(instruction) || !(POINTS_BACK.test(instruction) || [...words].some((w) => before.has(w))))) return true;
    asked ||= instruction !== undefined;
    before = new Set([...before, ...words]);
  }
  return false;
}

const BUG = String.raw`(?:bug|issue|problem|defect|error|glitch|fault)s?`;
const BUG_HE = "(?:באג|בעיה|תקלה|שגיאה)";
const FIX = new RegExp(String.raw`\b(?:fix|repair|correct|resolve|solve)\b|${he("(?:ל|ת)?תקן")}`, "i");
/** "the bug", with no word on which. "the rounding bug" says which. */
const BARE_BUG = new RegExp(String.raw`\b(?:fix|repair|correct|resolve|solve)\s+(?:(?:the|an?|this|that|any|some|one|last|remaining|known|same|small|minor|annoying)\s+){0,3}${BUG}\b|(?<![א-ת])(?:ל|ת)?תקן\s+(?:את\s+)?(?:ה${BUG_HE}(?![א-ת])|${BUG_HE}(?=\s+ב|\s*(?:$|[.,;:])))`, "i");
/** Words that sound like a description and tell nothing. */
const SAYS_NOTHING = new RegExp(String.raw`\b(?:so (?:that )?it works(?: again)?|if (?:possible|needed|you can)|(?:does not|doesn['’]?t|is not|isn['’]?t) work(?:ing)?|when you can|as it should|there is an? ${BUG}|quickly|urgently|asap|properly|again|please|now)\b|${he("(?:כך )?ש(?:זה )?יעבוד|לא עובדת?|אם אפשר|כמו שצריך|יש שם באג|יש באג|מהר|בדחיפות|בבקשה|עכשיו|שוב")}`, "gi");
/** Behaviour: what happens, when, or what should happen instead. */
const BEHAVIOUR = new RegExp(String.raw`\b(?:when|whenever|where|if|so|should|instead|because|returns?|gives?|shows?|throws?|crash(?:es|ed)?|fails?|expected|currently|rounds?|drops?|skips?|ignores?|loses?|duplicates?|missing|wrong|incorrect|cannot|can['’]?t|(?:does not|doesn['’]?t|is not|isn['’]?t)\s+\w+)\b|${he("כש[א-ת]{2,20}|כאשר|אם|כך ש[א-ת]{2,20}|במקום|מחזירה?|נותנת?|מציגה?|קורסת?|נכשלת?|צריכה?|אמורה?|שגויה?|חסרה?|מתעלמת?|מדלגת?|מאבדת?")}`, "i");
/** A sentence speaks of something wrong, and not only of how a thing works. */
const WRONG = new RegExp(String.raw`\b(?:${BUG}|wrong|incorrect|broken|instead|crash(?:es|ed)?|fails?|throws?|should|expected|loses?|drops?)\b|${he("(?:ה|ב|ש)?(?:באג|באגים|בעיה|תקלה|שגיאה)|שגויה?|במקום|קורסת?|נכשלת?|אמורה?|צריכה? ל[א-ת]{2,20}")}`, "i");
/** "two bugs", "several issues": more than one, whatever the sentences say. */
const MANY_BUGS = new RegExp(String.raw`\b(?:bugs|issues|problems|defects|errors)\b|${he("(?:ה)?(?:באגים|בעיות|תקלות|שגיאות)")}`, "i");

const describes = (text: string): boolean => EXACT_ERROR.test(text) || BEHAVIOUR.test(text.replace(SAYS_NOTHING, " "));

/** Whether a request asks to fix something and does not say what is wrong. `words` has no paths and no "add a test". */
function fixesUnsaid(goal: string, words: string): boolean {
  if (!FIX.test(words) || EXACT_ERROR.test(goal) || describes(words)) return false;
  if (BARE_BUG.test(words)) return true;
  // "Fix parseDate in src/date.ts": when nothing is left but the place, nothing was said about it.
  const left = words.replace(SAYS_NOTHING, " ").replace(/\bFILE\b/g, " ").replace(new RegExp(NAMED_PART, "gi"), " ").replace(new RegExp(NAMED_PART_HE, "g"), " ").replace(/(?<![א-ת])של\s+[א-ת]{2,40}/g, " ")
    .replace(new RegExp(ROUTE, "g"), " ").replace(new RegExp(SYMBOL, "g"), " ").replace(new RegExp(FIX, "gi"), " ")
    .replace(new RegExp(String.raw`\b(?:the|an?|in|of|at|on|for|and|it|this|that|with|to|there|is|${BUG}|${PART})\b|(?<![א-ת])(?:את|של|זה|זאת|שם|יש|ו|ב|ה?${BUG_HE})(?![א-ת])`, "gi"), " ");
  return !/[a-z\d]{2}|[א-ת]{2}/i.test(left);
}

/** The descriptions of something wrong in one text. "It ..." goes on about the sentence before it. */
function wrongs(text: string): string[] {
  const units: string[] = [];
  for (const raw of text.split(/[.;!?](?=\s|$)|\n|\s(?:[-*•]|\d{1,2}[.)])\s/)) {
    const sentence = raw.trim();
    if (!sentence) continue;
    if (units.length > 0 && /^(?:it|this|that|because|הוא|היא|זה|זאת|כי)(?![\wא-ת])/i.test(sentence)) units[units.length - 1] += `. ${sentence}`;
    else units.push(sentence);
  }
  return units.filter((u) => WRONG.test(u) && describes(u));
}

/**
 * The earlier description of the bug that a request speaks of: the one about the same place, or the only one in
 * the conversation. Undefined when there is none, or when it cannot be told which.
 */
function describedEarlier(earlier: EarlierConversation | undefined, places: readonly string[]): { rule: string; text: string } | undefined {
  if (!earlier) return undefined;
  // A mission that already fixed its bug describes one that is gone.
  const open = earlier.missions.filter((m) => !(m.completed && FIX.test(m.asked)));
  // The answer speaks of the same thing as its question, so only one of them counts.
  const found = open.flatMap((m) => { const said = wrongs(m.said ?? ""); return said.length > 0 ? said : wrongs(m.asked); });
  const here = found.filter((u) => { const low = u.toLowerCase(); return places.some((p) => low.includes(p)); });
  if (here.length === 1 && !MANY_BUGS.test(here[0]!)) return { rule: "bug-described-earlier", text: here[0]! };
  const several = found.length !== 1 || open.some((m) => MANY_BUGS.test(`${m.asked}\n${m.said ?? ""}`));
  return several || !earlier.whole ? undefined : { rule: "only-bug-in-conversation", text: found[0]! };
}

/** The places a text names, and the first rule that finds one. `words` is the text without paths and "add a test". */
function placesIn(text: string) {
  const files = new Set((text.match(FILE) ?? []).map((f) => f.toLowerCase()));
  const words = text.replace(FILE, " FILE ").replace(ITS_TEST, " ");
  const symbols = new Set((words.match(SYMBOL) ?? []).filter((s) => !PRODUCT.test(s)));
  const routes = new Set(words.match(new RegExp(ROUTE.source, "g")) ?? []);
  const target = first([
    ["named-file", () => files.size > 0],
    ["named-route", () => routes.size > 0],
    ["exact-error", () => EXACT_ERROR.test(words)],
    ["named-symbol", () => symbols.size > 0],
    ["named-part", () => NAMED_PART.test(words) || NAMED_PART_HE.test(words)],
  ]);
  return { files, words, symbols, routes, target };
}

/** The names a request gives for its place, in lower case, to look for in earlier text. */
const placeNames = (names: Iterable<string>, words: string): string[] => [
  ...[...names].flatMap((n) => [n, n.split("/").at(-1)!]),
  ...[...words.matchAll(new RegExp(NAMED_PART, "gi")), ...words.matchAll(new RegExp(NAMED_PART_HE, "g"))]
    .map(([m]) => m.trim().split(/\s+/)).map((w) => (/[א-ת]/.test(w.at(-1)!) ? w.at(-1)!.replace(/^ה(?=[א-ת]{3})/, "") : w.at(-2)!)),
].map((n) => n.toLowerCase()).filter((n) => n.length > 2);

const first = (rules: ReadonlyArray<readonly [string, () => boolean]>): string | undefined => rules.find(([, holds]) => holds())?.[0];

/**
 * Reads the six signals. `projectChecks` is undefined when the plane could not look, `earlier` when the task
 * follows no other mission. Earlier text is read only to learn which
 * bug a request to fix one means, and where it is when the request itself does not say.
 */
export function readTaskClear(intent: SizedIntent, projectChecks: ProjectChecks | undefined, earlier?: EarlierConversation): TaskClear {
  const goal = intent.goal.trim();
  // Risk reads every constraint, as the size does. The rest leaves out what the plane wrote for a plan's part.
  const allConstraints = intent.constraints ?? [];
  const constraints = ownConstraints(intent);
  const own = [goal, ...constraints].join("\n");
  const answer = (signals: Record<ClearSignalName, ClearSignal>): TaskClear =>
    ({ version: TASK_CLEAR_VERSION, clear: Object.values(signals).every((s) => s.ok), signals });
  if ([goal, ...allConstraints].join("\n").length > MAX_CLEAR_TASK_CHARS) {
    const unread: ClearSignal = { ok: false, rule: "too-long-to-read" };
    return answer({ target: unread, scope: unread, checks: unread, thinking: unread, environment: unread, risk: unread });
  }
  // Only what the goal asks to change names a place.
  const asked = goal.replace(LEAVE_ALONE, " ");
  const here = placesIn(asked);
  const askedWords = here.words;
  const unsaid = fixesUnsaid(goal, [askedWords, ...constraints.map((c) => c.replace(LEAVE_ALONE, " ").replace(FILE, " FILE "))].join("\n"));
  const described = unsaid ? describedEarlier(earlier, placeNames([...here.files, ...here.symbols, ...here.routes], askedWords.replace(/\bFILE\b/g, " "))) : undefined;
  // What was said earlier about the bug is part of the request, so its risk and difficulty count too.
  const text = described ? `${own}\n${described.text}` : own;
  const riskText = [goal, ...allConstraints, ...(described ? [described.text] : [])].join("\n");
  // A path is a name, not a description: `src/restore.ts` does not say that data is restored.
  const words = text.replace(FILE, " FILE ");

  // "Fix the bug" after one known bug: the place is where that bug was said to be.
  const { files, symbols, routes, target } = here.target === undefined && described ? placesIn(described.text) : here;
  const wide = first([
    ["everywhere", () => EVERYWHERE.test(words)],
    // Inside named files the other names are details. Without a file they are the places.
    ["many-places", () => (files.size > 0 ? files.size : routes.size + symbols.size) > MAX_NAMED_PLACES],
    ["many-steps", () => (own.match(LIST_ITEM) ?? []).length > MAX_LIST_ITEMS],
    ["several-jobs", () => NEXT_JOB.test(askedWords) || AFTERWARDS.test(askedWords) || anotherJob(askedWords)],
    ["open-ended", () => (target === "named-part" || target === undefined) && OPEN_ENDED.test(askedWords)],
  ]);
  const kind = classifyTaskV2({ goal, constraints });
  const forbidden = new Set(FORBIDDEN_CHECKS.flatMap(([pattern, kinds]) => (pattern.test(own) ? kinds : [])));
  const kinds = projectChecks?.kinds.filter((k) => !forbidden.has(k)) ?? [];
  const noCheck = first([
    ["no-change-asked", () => kind.readOnly || READS_ONLY.test(own) || kind.kind === "review" || kind.kind === "research" || !ASKS_FOR_CHANGE.test(goal)],
    ["checks-unknown", () => projectChecks === undefined],
    ["no-project-check", () => projectChecks!.kinds.length === 0],
    ["check-forbidden", () => kinds.length === 0],
    [projectChecks?.held ?? "", () => projectChecks?.held !== undefined],
  ]);
  const thought = first([
    ["hard-work", () => saysHardWork(words)],
    ["stored-data", () => DATA_DESIGN.test(words)],
    ["sensitive-mechanism", () => MECHANISM.test(words) && STRUCTURAL.test(words) && !COSMETIC.test(words)],
    ["unknown-cause", () => UNKNOWN_CAUSE.test(words)],
    ["bug-not-described", () => unsaid && !described],
  ]);
  const outside = OUTSIDE_PATH.test(text) ? "path-outside-the-repository" : OUTSIDE.test(words) ? "outside-the-repository" : undefined;
  const risky = isHighRisk(goal, described ? [...allConstraints, described.text] : allConstraints) || saysHighRiskHebrew(riskText) || highStakesIn(riskText) !== undefined;
  return answer({
    target: { ok: target !== undefined, rule: target ?? "no-named-place" },
    scope: { ok: wide === undefined, rule: wide ?? (files.size > 1 ? "few-named-places" : "one-change") },
    checks: { ok: noCheck === undefined, rule: noCheck ?? `project-${kinds.join("-")}` },
    thinking: { ok: thought === undefined, rule: thought ?? described?.rule ?? "no-hard-work" },
    environment: { ok: outside === undefined, rule: outside ?? "inside-the-repository" },
    risk: risky ? { ok: false, rule: "high-risk" } : { ok: true, rule: "no-high-risk" },
  });
}

/**
 * The label as a routing decision stores it. `free` is false where the clear rule would step aside: a person
 * picked the model, or an earlier try of this task fell short.
 */
export function shadowTaskClear(input: {
  intent: SizedIntent;
  projectChecks: ProjectChecks | undefined;
  earlier?: EarlierConversation;
  harness: string | undefined;
  offered: readonly string[];
  free: boolean;
}): TaskClearShadow {
  const read = readTaskClear(input.intent, input.projectChecks, input.earlier);
  const row = input.harness !== undefined && Object.hasOwn(CLEAR_TASK_ROWS, input.harness) ? CLEAR_TASK_ROWS[input.harness] : undefined;
  const applies = read.clear && input.free && input.intent.profile !== "best-quality" && row?.model !== undefined && input.offered.includes(row.model);
  return { ...read, shadow: true, ...(applies ? { wouldChoose: { selector: row.model!, ...(row.effort ? { effort: row.effort } : {}) } } : {}) };
}
