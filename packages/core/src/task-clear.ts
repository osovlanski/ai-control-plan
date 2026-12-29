/**
 * Whether a task is clear (`task-clear-v1`): it says what to change and where, it stays in the repository, and
 * a check will tell whether it worked. itay's idea (2026-12-28) is that a lighter model may try such a task
 * first. This file only labels. Nothing reads the label to choose a model: it is stored with the routing
 * decision, and `apps/api/src/bin/model-results-report.ts` counts by it.
 *
 * Clear is not small. A long, precise request for one change is clear, and so is one that touches a sensitive
 * area by a single word. A vague one-liner is small enough and still not clear.
 *
 * All six signals must hold, and each one names its rule. What the text does not show, and what the plane does
 * not know, counts as not clear. Deterministic, reads English and Hebrew, asks no model. Every pattern runs on
 * text a person typed and stays linear.
 */
import type { TaskEffortLevel } from "./effort.js";
import { CLEAR_TASK_ROWS } from "./size-tables/index.js";
import { classifyTaskV2 } from "./task-classifier.js";
import { isHighRisk, ownConstraints, saysHardWork, type SizedIntent } from "./task-size.js";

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

/** What a routing decision records. A shadow: `wouldChoose` ran nowhere because of this. */
export interface TaskClearShadow extends TaskClear {
  shadow: true;
  /** What the clear rule would have asked for on the chosen assistant. Absent when it would have changed nothing. */
  wouldChoose?: { selector: string; effort?: TaskEffortLevel };
}

/** A longer request is not read to its end, so it is not called clear. */
export const MAX_CLEAR_TASK_CHARS = 8_192;
/** "A few named places": more files than this is wide work. */
const MAX_NAMED_FILES = 3;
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
const PART = "function|helper|method|class|hook|component|endpoint|route|module|file|script|test";
/** "the pagination helper": an existing part, by its name. "the new helper" and "a helper" name nothing. */
const NAMED_PART = new RegExp(String.raw`\bthe\s+(?:[\w-]{1,40}\s+){0,2}?(?!(?:the|a|an|new|old|same|other|first|last|main|whole|entire|failing|flaky|broken|unit|regression|missing|this|that)\s)[a-z][\w-]{1,40}\s+(?:${PART})\b`, "i");
const NAMED_PART_HE = /(?:^|[^א-ת])[והלבמשכ]{0,3}(?:פונקציית|מתודת|מחלקת|רכיב|מודול|קובץ|סקריפט|בדיקת|נתיב)\s+(?!ה?(?:חדש|חדשה|אחר|אחרת|זה|זו|זאת)(?![א-ת])|את )(?:ה)?[א-ת\w-]{2,40}/;

const VERB_EN = "add|allow|build|change|convert|correct|create|delete|develop|disable|drop|enable|expose|extract|fix|handle|hide|implement|improve|make|migrate|modify|move|port|refactor|remove|rename|repair|replace|return|rewrite|show|simplify|sort|split|support|update|use|validate|write";
const VERB_HE = "(?:ת|ל)?הוסיף|הוסף|(?:ת)?בנה|לבנות|(?:ת)?שנה|לשנות|צור|תיצור|ליצור|(?:ל|ת)?תקן|(?:ל|ת)?ממש|(?:ל|ת)?שפר|העבר|(?:ת|ל)?העביר|הסר|(?:ת|ל)?הסיר|תסיר|תוסיף|תחליף|תעביר|תעדכן|תכתוב|תחזיר|החלף|(?:ל)?החליף|עדכן|לעדכן|כתוב|לכתוב|הפוך|תהפוך|החזר";
/** The request asks to change something. A question or a report runs no project check. */
const ASKS_FOR_CHANGE = new RegExp(String.raw`(?:^|[.;:,\n]\s{0,5}|\b(?:please|to|and|then|you|must|should)\s+)(?:${VERB_EN})\b|${he(VERB_HE)}`, "i");
const READS_ONLY = /\b(?:read[- ]only|(?:do not|don['’]?t|without) (?:change|modify|edit|touch|fix)\w*(?: any| the)? ?(?:files?|code|anything)|no (?:changes|edits))\b|בלי לשנות (?:קבצים|כלום|דבר|קוד)|אל תשנה (?:קבצים|כלום|דבר|קוד)|בלי לתקן/i;

/** A test for the change is part of the change, not a second job. */
const ITS_TEST = /[,;.]?\s{0,3}(?:\b(?:and|then|also|plus)\s+){0,2}\b(?:add|write|update|extend)\s+(?:(?:an?|the|its|one|two|some)\s+)?(?:(?:unit|regression|matching|small|failing|new|missing)\s+){0,2}(?:tests?|test cases?)\b|(?:[,;.]\s{0,3}|\s)ו?(?:הוסף|תוסיף|כתוב|תכתוב)\s+(?:לזה\s+)?(?:בדיקה|בדיקות|טסט|טסטים)(?![א-ת])/gi;
/** Another job in the same breath: "and build", "then update". */
const NEXT_JOB = new RegExp(String.raw`(?:\b(?:and|then|also|plus)|,)\s+(?:(?:and|then|also)\s+){0,2}(?:${VERB_EN}|test|run|deploy|publish|review|check)\b|(?:[,;.\n]\s{0,5}|\s)ו(?:אז |גם )?(?:${VERB_HE})(?![א-ת])`, "i");
/** A new sentence that starts with an instruction. Normal in a precise request about one place. */
const NEXT_SENTENCE = new RegExp(String.raw`[.;\n]\s{1,5}(?:${VERB_EN})\b|[.;\n]\s{1,5}(?:${VERB_HE})(?![א-ת])`, "i");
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
const UNKNOWN_CAUSE = new RegExp([
  String.raw`\b(?:why|find out|figure out|look into|not sure|no idea|for some reason|somehow|whatever (?:breaks|is broken)|unknown cause|the cause|or something|maybe)\b`,
  he("למה|מדוע|לא (?:ברור|ידוע|יודע|יודעת|בטוח|בטוחה)|משום מה|תבדוק מה|מה הסיבה|את הסיבה|אולי"),
].join("|"), "i");

/** Work that leaves the repository, or that no local check can show. */
const OUTSIDE = new RegExp([
  String.raw`https?:\/\/(?!localhost\b|127\.0\.0\.1\b)|(?<![\w/])~\/|\bssh\b|\bsudo\b|\bterraform\b|\bkubectl\b|\bsystemctl\b`,
  String.raw`\b(?:live|remote|running|production|prod|staging)\s+(?:[\w-]{1,40}\s+)?(?:server|box|machine|host|database|db|environment|site|system|service|workspace)\b|\bon (?:the )?(?:server|box|prod|production|staging)\b`,
  String.raw`\b(?:api|access|refresh|auth|bearer|session)[- ](?:keys?|tokens?)\b|\bpasswords?\b|\bcredentials?\b|\bsecrets?\b|\.env\b`,
  String.raw`\b(?:pull requests?|PRs?\s+#?\d{1,6}|CI (?:job|run)|release tag|github (?:release|issue|actions?|repo\w*))\b|\b(?:push|merge|rebase|squash|tag|cherry-pick)\s+(?:it|this|the|to|directly|pr|branch|onto|origin)\b|\bpublish\w*\b`,
  String.raw`\b(?:install|upgrade|bump)\s|\b(?:send|post|email)\s+(?:it|them|this|the|an?)\b`,
  he("שרת חי|השרת החי|בשרת|בענן|סיסמ(?:ה|ת|אות)|מפתח(?:ות)? API|טוקן|טוקנים|דחוף|תדחוף|לדחוף|התקן|תתקין|להתקין|שדרג|תשדרג|שלח|תשלח|לשלוח|בסטייג['׳]?ינג|מזג|תמזג|למזג"),
].join("|"), "i");

const first = (rules: ReadonlyArray<readonly [string, () => boolean]>): string | undefined => rules.find(([, holds]) => holds())?.[0];

/**
 * Reads the six signals. `projectChecks` are the project's own test, type and lint checks that a run of this
 * task gets, as the plane found them; undefined when it could not look.
 */
export function readTaskClear(intent: SizedIntent, projectChecks: readonly string[] | undefined): TaskClear {
  const goal = intent.goal.trim();
  const constraints = ownConstraints(intent);
  const text = [goal, ...constraints].join("\n");
  const answer = (signals: Record<ClearSignalName, ClearSignal>): TaskClear =>
    ({ version: TASK_CLEAR_VERSION, clear: Object.values(signals).every((s) => s.ok), signals });
  if (text.length > MAX_CLEAR_TASK_CHARS) {
    const unread: ClearSignal = { ok: false, rule: "too-long-to-read" };
    return answer({ target: unread, scope: unread, checks: unread, thinking: unread, environment: unread, risk: unread });
  }
  const files = new Set((text.match(FILE) ?? []).map((f) => f.toLowerCase()));
  // A path is a name, not a description: `src/restore.ts` does not say that data is restored.
  const words = text.replace(FILE, " FILE ");
  const goalWords = goal.replace(FILE, " FILE ").replace(ITS_TEST, " ");
  const symbols = new Set((words.match(SYMBOL) ?? []).filter((s) => !PRODUCT.test(s)));

  const target = first([
    ["named-file", () => files.size > 0],
    ["named-route", () => ROUTE.test(words)],
    ["exact-error", () => EXACT_ERROR.test(words)],
    ["named-symbol", () => symbols.size > 0],
    ["named-part", () => NAMED_PART.test(goalWords) || NAMED_PART_HE.test(goalWords)],
  ]);
  const wide = first([
    ["everywhere", () => EVERYWHERE.test(words)],
    ["many-files", () => files.size > MAX_NAMED_FILES],
    ["many-steps", () => (text.match(LIST_ITEM) ?? []).length > MAX_LIST_ITEMS],
    ["several-jobs", () => NEXT_JOB.test(goalWords) || (files.size > 1 && NEXT_SENTENCE.test(goalWords))],
  ]);
  const kind = classifyTaskV2({ goal, constraints });
  const noCheck = first([
    ["no-change-asked", () => kind.readOnly || READS_ONLY.test(text) || kind.kind === "review" || kind.kind === "research" || !ASKS_FOR_CHANGE.test(goal)],
    ["checks-unknown", () => projectChecks === undefined],
    ["no-project-check", () => projectChecks!.length === 0],
  ]);
  const thought = first([
    ["hard-work", () => saysHardWork(words)],
    ["stored-data", () => DATA_DESIGN.test(words)],
    ["unknown-cause", () => UNKNOWN_CAUSE.test(words)],
  ]);
  return answer({
    target: { ok: target !== undefined, rule: target ?? "no-named-place" },
    scope: { ok: wide === undefined, rule: wide ?? (files.size > 1 ? "few-named-places" : "one-change") },
    checks: { ok: noCheck === undefined, rule: noCheck ?? `project-${projectChecks!.join("-")}` },
    thinking: { ok: thought === undefined, rule: thought ?? "no-hard-work" },
    environment: OUTSIDE.test(words) ? { ok: false, rule: "outside-the-repository" } : { ok: true, rule: "inside-the-repository" },
    risk: isHighRisk(goal, constraints) ? { ok: false, rule: "high-risk" } : { ok: true, rule: "no-high-risk" },
  });
}

/**
 * The label as a routing decision stores it. `free` is false where the clear rule would step aside: a person
 * picked the model, or an earlier try of this task fell short.
 */
export function shadowTaskClear(input: {
  intent: SizedIntent;
  projectChecks: readonly string[] | undefined;
  harness: string | undefined;
  offered: readonly string[];
  free: boolean;
}): TaskClearShadow {
  const read = readTaskClear(input.intent, input.projectChecks);
  const row = input.harness !== undefined && Object.hasOwn(CLEAR_TASK_ROWS, input.harness) ? CLEAR_TASK_ROWS[input.harness] : undefined;
  const applies = read.clear && input.free && input.intent.profile !== "best-quality" && row?.model !== undefined && input.offered.includes(row.model);
  return { ...read, shadow: true, ...(applies ? { wouldChoose: { selector: row.model!, ...(row.effort ? { effort: row.effort } : {}) } } : {}) };
}
