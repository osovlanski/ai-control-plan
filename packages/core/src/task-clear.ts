/**
 * Whether a task is clear (`task-clear-v1`): it says what to change and where, it stays in the repository, and
 * a check will tell whether it worked. itay's idea (2026-12-28) is that a lighter model may try such a task
 * first. The label is stored with the routing decision, and `apps/api/src/bin/model-results-report.ts` counts by
 * it. It chooses a model only while an operator has `models.clearTaskRule` on, which is off by default.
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
import { fixesUnsaid, knownBug, type EarlierConversation } from "./task-clear-bugs.js";
import { FILE, first, he, placesIn } from "./task-clear-places.js";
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

/** Why a clear task keeps the model it has today although the clear rule is on. */
export type ClearHold = "rule-stopped" | "small-task-rule" | "hard-task" | "own-size-row" | "low-effort-asked" | "plan-part" | "next-model-not-offered"
  // The workspace could not keep the rule's promise: the next try would not start by itself, or not at the row's effort.
  | "no-automatic-next-try" | "effort-not-applied";

/**
 * `models.clearTaskRule`: `true` starts only a clear task on the lighter model. `with-checks` starts any normal task
 * there whose project has checks that will judge it (itay, 2026-12-31).
 */
export type ClearRuleScope = true | "with-checks";

/** What the clear rule chose: the lighter model first, or the one that takes over after the checks failed. */
export interface ClearChoice {
  /** The task is not clear: it starts on the lighter model because the project's checks will judge the work. */
  basis?: "project-checks";
  step: "first" | "after-failed-checks";
  selector: string;
  effort: TaskEffortLevel;
  /** On the first step: what runs next if the plane's checks fail. */
  next?: { selector: string; effort: TaskEffortLevel };
}

/** What a routing decision records. A shadow unless it carries a `choice`: `wouldChoose` ran nowhere because of this. */
export interface TaskClearShadow extends TaskClear {
  shadow: boolean;
  /** Only with `models.clearTaskRule` on. A pinned model and an applied K13 choice still outrank it. */
  choice?: ClearChoice;
  /** Only with the rule on: a task that it covers and left alone, and why. */
  held?: ClearHold;
  /** What the clear rule would have asked for on the chosen assistant. Absent when it would have changed nothing. */
  wouldChoose?: { selector: string; effort?: TaskEffortLevel };
}

/** What still keeps a task off the lighter model when a check alone is enough: work that is hard or spread over the project, or where a mistake passes the checks. */
const NOT_FOR_CHECKS_ALONE: ReadonlySet<string> = new Set(["too-long-to-read", "everywhere", "many-steps", "hard-work", "stored-data", "sensitive-mechanism"]);
/** Whether the project's checks can judge this task although it is not clear: a change inside the repository, without high risk. */
export const checksCanJudge = ({ signals: { checks, environment, risk, scope, thinking } }: TaskClear): boolean =>
  checks.ok && environment.ok && risk.ok && ![scope, thinking].some((s) => NOT_FOR_CHECKS_ALONE.has(s.rule));

/** A longer request is not read to its end, so it is not called clear. */
export const MAX_CLEAR_TASK_CHARS = 8_192;
/** "A few named places": more files, or without a file more names, than this is wide work. */
const MAX_NAMED_PLACES = 3;
/** A list this long is a plan with steps, not one change. */
const MAX_LIST_ITEMS = 3;

const VERB_EN = "add|allow|build|change|convert|correct|create|delete|develop|disable|drop|enable|expose|extract|fix|handle|hide|implement|improve|make|migrate|modify|move|port|refactor|remove|rename|repair|replace|return|rewrite|show|simplify|sort|split|support|update|use|validate|write";
const VERB_HE = "(?:ת|ל)?הוסיף|הוסף|(?:ת)?בנה|לבנות|(?:ת)?שנה|לשנות|צור|תיצור|ליצור|(?:ל|ת)?תקן|(?:ל|ת)?ממש|(?:ל|ת)?שפר|העבר|(?:ת|ל)?העביר|הסר|(?:ת|ל)?הסיר|תסיר|תוסיף|תחליף|תעביר|תעדכן|תכתוב|תחזיר|החלף|(?:ל)?החליף|עדכן|לעדכן|כתוב|לכתוב|הפוך|תהפוך|החזר";
/** The request asks to change something. A question or a report runs no project check. */
const ASKS_FOR_CHANGE = new RegExp(String.raw`(?:^|[.;:,\n]\s{0,5}|\b(?:please|to|and|then|you|must|should)\s+)(?:${VERB_EN})\b|${he(VERB_HE)}`, "i");
const READS_ONLY = /\b(?:read[- ]only|(?:do not|don['’]?t|without) (?:change|modify|edit|touch|fix)\w*(?: any| the)? ?(?:files?|code|anything)|no (?:changes|edits))\b|בלי לשנות (?:קבצים|כלום|דבר|קוד)|אל תשנה (?:קבצים|כלום|דבר|קוד)|בלי לתקן/i;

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
  // `/api/users` is a route, and `/api/config.ts` is a file on the disk, unless a method comes before it.
  String.raw`(?<![\w./])(?<!\b(?:GET|POST|PUT|PATCH|DELETE) )\/[\w@.-]{1,100}(?:\/[\w@.-]{1,100}){0,30}\.[a-z]\w{0,9}\b`,
  String.raw`(?:\b(?:file|folder|directory|path|disk)|(?<![א-ת])[והלבמשכ]{0,3}(?:קובץ|תיקייה|תיקיית|נתיב))\s+["'\x60]?\/[\w@.-]|(?<![\w./])\/[\w@./-]{1,200}["'\x60]?\s+(?:(?:file|folder|directory)\b|on (?:the )?disk\b|בדיסק)`,
  String.raw`(?<![\w./])\/(?:tmp|etc|var|usr|home|users|opt|root|mnt|srv|dev|proc|private|volumes)(?![\w-])`,
  String.raw`(?:^|[^\w])[a-z]:[\\/]|\\\\[\w.-]|(?:^|[^\w])~[\\/]|\$(?:HOME|\{HOME\}|TMPDIR)\b|%[a-z]{3,20}%[\\/]|\bfile:\/\/`,
].join("|"), "i");

/** What the request says to leave alone. Its words name no target and count as no place. */
const LEAVE_ALONE = /(?:\b(?:do not|don['’]?t|never|without|except(?: for)?|avoid|leave|other than|not in)\b|(?<![א-ת])(?:אל|בלי|ללא|חוץ מ|מלבד|למעט)(?![א-ת]))(?:[^.;\n]|\.(?=\w)){0,400}/gi;

/** The start of a clause that forbids running something. What it forbids is every check named up to its end. */
const FORBIDS = new RegExp([
  String.raw`\b(?:do not|don['’]?t|never|no need to|must not|should not|not to)\s+(?:re-?)?(?:run|execute|perform|start|launch|use)\b|\b(?:forbid\w*|prohibit\w*|refrain from)\s+(?:run|execut|us)\w*`,
  String.raw`\b(?:skip|omit|without|no|avoid|disable)\s+(?:(?:running|executing|run|the|any|all|every|other|shell|project|unit|automated|p?npm|yarn|npx)\s+){0,4}(?=tests?\b|lint|type|tsc|checks?\b|verif|validat|CI\b|commands?\b|פקוד)`,
  String.raw`\b(?:tests?|lint\w*|type-?\s?check\w*|checks?|commands?)\b[^.;\n]{0,60}?\b(?:not|never)\s+(?:be\s+)?(?=run\b|executed\b)`,
  "(?<![א-ת])(?:אל|לא|בלי|ללא|אין צורך|אסור)\\s+(?:ש)?(?:[לת]?הריץ|תריץ|תריצי|הרצת|מריצים|להפעיל|תפעילי?|לבצע|תבצעי?)(?![א-ת])",
  "(?<![א-ת])(?:בלי|ללא|אין צורך ב|(?:דלג|תדלג|לדלג)\\s+על)\\s*(?:כל\\s+)?(?:ה)?(?=בדיק|טסט|לינט|פקוד|lint|test|type|tsc|command)",
].map((p) => `(?:${p})`).join("|"), "gi");
const CHECK_KINDS: ReadonlyArray<readonly [string, RegExp]> = [["tests", /\b(?:unit\s+)?tests?\b|טסט/i], ["lint", /\blint\w*|לינט/i], ["typecheck", /\btype-?\s?check\w*|\btsc\b|\btypes\b/i]];
/** Every check, or every command: a check is a command too. */
const ANY_CHECK = /\b(?:checks?|verifications?|validations?|CI|them|these|those|anything|commands?|shell|terminal|(?:any|all)\s+(?:\w+\s+)?(?:scripts?|code|programs?|tools?))\b|בדיק|פקוד|טרמינל|שום דבר/i;
/** The checks that a request forbids. It cannot be judged by them, even though the plane may still run them. */
const forbiddenChecks = (text: string): Set<string> => new Set([...text.matchAll(FORBIDS)].flatMap((m) => {
  // From the start of the match, so that "tests must not be run" counts as well.
  const clause = m[0] + text.slice(m.index + m[0].length, m.index + m[0].length + 300).split(/[.;\n]|\b(?:but|except|only)\b|(?<![א-ת])(?:אבל|חוץ|רק)(?![א-ת])/)[0]!;
  const named = CHECK_KINDS.filter(([, p]) => p.test(clause)).map(([k]) => k);
  return ANY_CHECK.test(clause.replace(/type-?\s?check\w*/gi, " ")) ? CHECK_KINDS.map(([k]) => k) : named;
}));

/**
 * How many places the request names, beside files. Names inside a file that it changes are details of that file:
 * "rename a, b, c and d in src/user.ts". A file that is only a reference ("see README.md") contains nothing.
 */
const REFERS = /\b(?:see|follow\w*|like|as|match\w*|similar|pattern|style|examples?|per|according|based|described|documented|rules?)\b|(?<![א-ת])[והלבמשכ]{0,3}(?:ראה|ראי|כמו|לפי|בהתאם|מתוארת?|כפי|בדומה|דוגמה|מוסבר)(?![א-ת])/i;
const CHANGES_FILE = new RegExp(String.raw`(?<!\b(?:it|this|that|them|these|those|changes?) )\b(?:in|inside|within)\s+["'\x60]?FILE\b|\b(?:${VERB_EN})\s+(?:the\s+)?(?:file\s+)?["'\x60]?FILE\b|(?:\b(?:${VERB_EN})\s[^]{0,200}\s(?:of|from)\s+FILE\b)|(?<![א-ת])(?:ב|בתוך|בקובץ|את)[-־\s]{0,2}(?:הקובץ\s+)?["'\x60]?FILE\b`, "i");
function placesBeside(asked: string): number {
  const jobs: string[] = [], details: string[] = [];
  let anchored = false;
  for (const sentence of asked.split(/[.;!?](?=\s|$)|\n/)) {
    // A document holds no helper.
    if (CHANGES_FILE.test(sentence.replace(/[\w@./-]{1,200}\.(?:md|txt)\b/gi, " ").replace(FILE, " FILE ")) && !REFERS.test(sentence)) anchored = true;
    else (INSTRUCTION.test(sentence.trim()) ? jobs : details).push(sentence);
  }
  return placesIn([...jobs, ...(anchored ? [] : details)].join("\n")).count;
}

/** "Return null.": the result of the change that was asked for, when it is short and names no place. */
const ONLY_A_RESULT = /^(?:return|throw|respond with|החזר|תחזיר)(?:\s+\S+){1,5}$/i;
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
    if (instruction && asked && !(ONLY_A_RESULT.test(instruction) && placesIn(instruction).target === undefined) && (STARTS_A_JOB.test(instruction) || !(POINTS_BACK.test(instruction) || [...words].some((w) => before.has(w))))) return true;
    asked ||= instruction !== undefined;
    before = new Set([...before, ...words]);
  }
  return false;
}

/**
 * Reads the six signals. `projectChecks` is undefined when the plane could not look, `earlier` when the task
 * follows no other mission. Earlier text is read only to learn which bug a
 * request to fix one means, and where it is when the request itself does not say.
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
  const described = unsaid ? knownBug(earlier, here.names, (t) => ASKS_FOR_CHANGE.test(t)) : undefined;
  // What was said earlier about the bug is part of the request, so its risk and difficulty count too.
  const text = described ? `${own}\n${described.source}` : own;
  const riskText = [goal, ...allConstraints, ...(described ? [described.source] : [])].join("\n");
  // A path is a name, not a description: `src/restore.ts` does not say that data is restored.
  const words = text.replace(FILE, " FILE ");

  // "Fix the bug" after one known bug: the place is where that bug was said to be.
  const { files, count, target } = here.target === undefined && described ? placesIn(described.sentence) : here;
  const wide = first([
    ["everywhere", () => EVERYWHERE.test(words)],
    ["many-places", () => Math.max(files.size, files.size > 0 && count > MAX_NAMED_PLACES ? placesBeside(asked) : count) > MAX_NAMED_PLACES],
    ["many-steps", () => (own.match(LIST_ITEM) ?? []).length > MAX_LIST_ITEMS],
    ["several-jobs", () => NEXT_JOB.test(askedWords) || AFTERWARDS.test(askedWords) || anotherJob(askedWords)],
    ["open-ended", () => (target === "named-part" || target === undefined) && OPEN_ENDED.test(askedWords)],
  ]);
  const kind = classifyTaskV2({ goal, constraints });
  const forbidden = forbiddenChecks(own);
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
  const risky = isHighRisk(goal, described ? [...allConstraints, described.source] : allConstraints) || saysHighRiskHebrew(riskText) || highStakesIn(riskText) !== undefined;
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
  /** Present only while the operator has the rule on. */
  rule?: { scope?: ClearRuleScope; held?: (basis: ClearChoice["basis"]) => ClearHold | undefined; failedFirst?: boolean };
}): TaskClearShadow {
  const read = readTaskClear(input.intent, input.projectChecks, input.earlier);
  const row = input.harness !== undefined && Object.hasOwn(CLEAR_TASK_ROWS, input.harness) ? CLEAR_TASK_ROWS[input.harness] : undefined;
  if (row && input.rule?.failedFirst && input.offered.includes(row.next.model)) {
    return { ...read, shadow: false, choice: { step: "after-failed-checks", selector: row.next.model, effort: row.next.effort } };
  }
  const basis = !read.clear && input.rule?.scope === "with-checks" && checksCanJudge(read) ? "project-checks" as const : undefined;
  if (!row || !(read.clear || basis) || !input.free || input.intent.profile === "best-quality" || !input.offered.includes(row.first.model)) return { ...read, shadow: true };
  const first = { selector: row.first.model, effort: row.first.effort };
  if (!input.rule) return { ...read, shadow: true, wouldChoose: first };
  const held = input.rule.held?.(basis) ?? (input.offered.includes(row.next.model) ? undefined : "next-model-not-offered");
  return held ? { ...read, shadow: true, wouldChoose: first, held }
    : { ...read, shadow: false, choice: { ...(basis ? { basis } : {}), step: "first", ...first, next: { selector: row.next.model, effort: row.next.effort } } };
}
