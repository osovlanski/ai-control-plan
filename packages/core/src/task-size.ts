/**
 * How big a task is (`task-size-v4`): small, normal or hard (itay, 2026-12-25). The size is read once and
 * knows no vendor. A table per harness (`size-tables/`) turns it into a model and an effort: small, low-risk
 * work runs on a lighter model, hard work at a higher effort, and unsure is always `normal`. Risk is not
 * difficulty: high-risk work is never small, and is hard only when it also says it is hard.
 *
 * The line follows the vendors' own guidance. Anthropic: Sonnet for "lighter, well-scoped tasks", a
 * larger model for subtle bugs, unfamiliar ground and architecture. So a task must SAY it is small:
 * precisely described edits, mechanical changes, text and plain questions. Unsure always means the
 * default model, because a wrong "small" costs quality and a wrong "default" costs only quota.
 *
 * Deterministic: no model is asked, nothing is measured. It reads English and Hebrew, and every answer
 * names its rule. It is not K13: it reads no score, price or benchmark, and needs none of its gates.
 *
 * Every pattern runs on text a person typed and stays linear: no unbounded quantifier is followed by
 * anything that can make it backtrack.
 */
import { classifyIntentRisk } from "./composer/intent.js";
import type { TaskIntent } from "./scheduler.js";
import type { TaskEffortLevel } from "./effort.js";
import { classifyTaskV1, classifyTaskV2 } from "./task-classifier.js";
import { SIZE_TABLES, sizeRow, TASK_SIZES, type SizeTableOverrides, type TaskSizeName } from "./size-tables/index.js";

export * from "./size-tables/index.js";

/** Bump on any change to a pattern, a limit or a table in `size-tables/`. */
export const TASK_SIZE_VERSION = "task-size-v4";

/** A longer request carries more than one small job, or context that shows it is not one. */
export const MAX_SMALL_TASK_CHARS = 400;

export type SmallTaskRule = "says-small" | "mechanical-edit" | "text-only" | "plain-question" | "one-named-file";
export type DefaultTaskRule =
  | "quality-profile" | "long-request" | "high-risk" | "sensitive-area" | "wide-or-hard" | "several-jobs" | "not-shown-small";
export type TaskSize = { small: true; rule: SmallTaskRule } | { small: false; rule: DefaultTaskRule };

/** What the task's own history shows, whatever its text says. Each one moves the task up one size. */
export type TaskHistory = "checks-failed" | "context-full" | "review-asked";
export interface SizedTask { size: TaskSizeName; rule: SmallTaskRule | DefaultTaskRule | "hard-work" | "review" | "judged" | "judged-high-stakes" | TaskHistory }

/** What a routing decision records when the chosen assistant's table names a model it offers. */
export interface TaskSizeDecision extends SizedTask {
  /**
   * The plane's checks refused earlier work only because required checks could not run (blocked or skipped).
   * That says nothing about how hard the task is, so it did not move the size.
   */
  notCounted?: "checks-could-not-run";
  version: typeof TASK_SIZE_VERSION;
  small: boolean;
  /** The model this size runs on. Absent: the assistant's default. */
  selector?: string;
  /** The level that belongs to `selector`, for an adapter that takes one with it (`harness.modelEffort`). */
  effort?: TaskEffortLevel;
}

/** The levels of the K20 `complexity` question, smallest first. */
export type JudgedLevel = "trivial" | "small" | "moderate" | "large" | "architectural";
/** What a judge that reads the meaning said about a request (`task-size-judge.ts`, API). */
export interface JudgedSize {
  level: JudgedLevel;
  /** The judge's own answer that a mistake here is hard to undo. Absent: it did not answer, and that is not a no. */
  highStakes?: boolean;
  /** The judge saw only part of what counts: the request has constraints, or continues a conversation ("yes, do it"). */
  partial?: true;
}

/**
 * The judge's level as a size. Its `trivial` covers every small job, also a typo fix or a one-line change; its `small`
 * already holds ordinary features (measured 2026-12-31 on `eval/task-size`), so only `trivial` is `small` here.
 */
const SIZE_OF_LEVEL: Readonly<Record<JudgedLevel, TaskSizeName>> = Object.freeze({
  trivial: "small", small: "normal", moderate: "normal", large: "hard", architectural: "hard",
});

/** Hebrew has no `\b` in JS. A word may carry up to three prefix letters (and, the, to, in...). */
const he = (words: string) => `(?:^|[^א-ת])[והלבמשכ]{0,3}(?:${words})`;
const HE_END = "(?![א-ת])";

/** Areas where a small edit can do a lot of harm: access, stored data, money, releases, the agents' own rules. */
const SENSITIVE = new RegExp([
  String.raw`\b(?:migrat\w*|schemas?|databases?|permissions?|auth\w*|oauth|sign-?in|log-?in|passwords?|credentials?|secrets?|tokens?|security|vulnerabilit\w*|encrypt\w*|payments?|billing|prod|production|deploy\w*|rollbacks?|backups?|restor\w*|delet\w*|drop\w*|truncate|wipe|publish\w*|push|merge\w*|sudo|firewall|api contracts?|scheduler|ci|workflows?|pipelines?|dependenc\w*|agents\.md|claude\.md)\b`,
  he("מיגרצי|סכמ[הת]|מסד|בסיס (?:ה)?נתונים|הרשא|אימות|התחברות|סיסמ|סוד|טוקן|אבטח|הצפנ|תשלום|חיוב|ייצור|פרודקשן|פריס|פרוס|גיבוי|שחזור|מחק|מחיק|למזג|מזג|מיזוג|חוזה|תזמון|תלויות"),
].join("|"), "i");

/** Work the vendors send to the larger model: open questions, subtle bugs, design, or many places at once. */
const WIDE = new RegExp([
  String.raw`\b(?:refactor\w*|rewrit\w*|re-?design\w*|design|architect\w*|investigat\w*|debug\w*|diagnos\w*|root cause|why|race|races|deadlocks?|concurren\w*|flaky|intermittent\w*|sometimes|crash\w*|performance|optimi[sz]\w*|leaks?|across|everywhere|every|all|entire|end-to-end|e2e|multiple|several|integrat\w*|features?|review\w*|audit\w*|critique|compar\w*|research\w*|should|recommend\w*|strateg\w*|trade-?offs?|plan|complex|complicated|difficult|large|big)\b`,
  String.raw`\bwhole (?:app|application|code ?base|file|module|project|repo|repository|site|system)\b`,
  String.raw`\b(?:not|never|isn['’]?t|no)\s+(?:an?\s+)?(?:small|tiny|minor|quick|simple|trivial)\b`,
  he("רפקטור|שכתב|שכתוב|לשכתב|עיצוב מחדש|ארכיטקטור|חקור|תחקור|חקיר|דבג|למה|מדוע|מרוץ|לפעמים|קורס|קריסה|ביצועים|אופטימיזצ|דליפ|בכל|כל ה|כל הקבצים|כמה מקומות|אינטגרצי|פיצ['׳]?ר|סקור|סקירה|ביקורת|השוו|השווה|מחקר|כדאי|המלצ|תמליץ|אסטרטגי|תכנן|תוכנית|מורכב|מסובך|גדול|לא (?:קטן|קטנה|פשוט|פשוטה)"),
].join("|"), "i");

/**
 * The part of wide work that needs more thinking, not only more edits: design, unknown causes, timing,
 * speed, or a change across the whole system. A plain refactor is wide, and still normal.
 */
const HARD = new RegExp([
  String.raw`\b(?:re-?design\w*|architect\w*|investigat\w*|debug\w*|diagnos\w*|root cause|race conditions?|races?|deadlocks?|concurren\w*|flaky|intermittent\w*|sometimes|performance|slow\w*|optimi[sz]\w*|leaks?|vulnerabilit\w*|across|everywhere|end-to-end|complex|complicated|difficult|strateg\w*|trade-?offs?)\b`,
  String.raw`^(?:please\s+)?design\s`,
  he("עיצוב מחדש|ארכיטקטור|חקור|תחקור|לחקור|חקיר|דבג|מרוץ|לפעמים|ביצועים|איטי|לאט|אופטימיזצ|דליפ|בכל המערכת|בכל הקוד|מורכב|מסובך|אסטרטגי|תכנן"),
].join("|"), "i");
/** Whether a text says its work needs more thinking, by the same words that make a task `hard`. Reads all of it. */
export const saysHardWork = (text: string): boolean => HARD.test(text);
/** Whether a text names a high-risk act in Hebrew. Reads all of it. */
export const saysHighRiskHebrew = (text: string): boolean => HIGH_RISK_HE.test(text);
/** The start of a request says what it is. The rest of a long one is not read for this. */
const HARD_READS_CHARS = 4_096;

const WORK_EN = "add|build|change|create|develop|fix|implement|improve|make|modify|move|remove|rename|replace|update|write";
const WORK_HE = "הוסף|תוסיף|בנה|תבנה|שנה|תשנה|צור|תיצור|תקן|תתקן|ממש|תממש|שפר|תשפר|העבר|תעביר|הסר|תסיר|החלף|תחליף|עדכן|תעדכן|כתוב|תכתוב";
/** A second instruction after a conjunction, a comma or a full stop. */
const SEVERAL = new RegExp(String.raw`(?:\b(?:and|then|also|plus)|[,;.\n])\s+(?:(?:and|then|also)\s+){0,2}(?:${WORK_EN}|test)\b|(?:[,;.\n]\s*|\s)ו(?:אז |גם )?(?:${WORK_HE})${HE_END}|[,;.\n]\s*(?:${WORK_HE})${HE_END}`, "i");

const THING_EN = "additions?|adjustments?|bug|change|check|cleanup|correction|edit|fix|function|helper|improvement|note|question|script|task|test|tweak|update|utility";
const SAYS_SMALL = new RegExp([
  String.raw`\b(?:small|tiny|minor|quick|simple|trivial|one[- ]line)\s+(?:[\w-]{1,40}\s+){0,2}(?:${THING_EN})\b|\bone-liner\b`,
  he(`(?:תיקון|שינוי|עריכה|משימה|שאלה|עדכון|פונקציה|תוספת|בדיקה|סקריפט)\\s+(?:קטן|קטנה|קטנטן|קטנטנה|פשוט|פשוטה|קצר|קצרה|קל|קלה|מהיר|מהירה)${HE_END}`),
].join("|"), "i");

const MECHANICAL = new RegExp([
  String.raw`^(?:please\s+)?(?:fix|correct)\b[^\n]{0,60}?\b(?:typos?|spelling|wording|grammar|formatting|whitespace|indentation|lint)\b`,
  String.raw`^(?:please\s+)?(?:rename|reword|reformat|capitali[sz]e)\s`,
  String.raw`^(?:please\s+)?remove\s+(?:the\s+|an?\s+)?unused\s+(?:imports?|variables?)\b`,
  String.raw`^(?:תקן|תתקן|לתקן)\s[^\n]{0,60}?(?:שגיאת כתיב|שגיאות כתיב|טעות הקלדה|טעויות הקלדה|ניסוח|רווחים)`,
  String.raw`^(?:שנה|תשנה|לשנות)\s(?:את\s)?(?:ה)?(?:שם|טקסט|כיתוב|כותרת)${HE_END}`,
].join("|"), "i");

const TEXT_ONLY = new RegExp([
  String.raw`^(?:please\s+)?(?:write|update|draft|fix|add|edit)\s[^\n]{0,40}?\b(?:readme|docs?|documentation|changelog|release notes?|docstrings?|jsdoc|code comments?)\b`,
  String.raw`^(?:כתוב|תכתוב|עדכן|תעדכן|לכתוב|לעדכן)\s(?:את\s)?(?:ה)?(?:תיעוד|הער(?:ת|ות) שחרור|readme)`,
].join("|"), "i");

const QUESTION = new RegExp([
  String.raw`^(?:please\s+)?(?:what|which|who|when|where|how|is|are|does|do|can|explain|summari[sz]e|list|define|translate)\b`,
  String.raw`^(?:מה|מי|איזה|איזו|אילו|איך|האם|מתי|איפה|היכן|כמה|הסבר|תסביר|סכם|תסכם|תרגם)${HE_END}`,
].join("|"), "i");
const ASKS_FOR_WORK = new RegExp(String.raw`\b(?:${WORK_EN})\b|${he(`${WORK_HE}|לבנות|להוסיף|לתקן|ליצור|לשנות|לממש`)}${HE_END}`, "i");

const FILE = /[\w./-]{1,200}\.(?:tsx?|m?js|cjs|jsx|css|html|py|go|rs|java|rb|sh|md|json|ya?ml|toml)\b/gi;
/** One named file is a small job only when the request is a sentence, not a specification. */
const MAX_ONE_FILE_CHARS = 200;

/**
 * Whether a request is small and low-risk. Risk reads the goal and the constraints. Width reads the
 * goal, and the constraints too unless the plane wrote them itself (`planPart`: one of them quotes the
 * whole request, which is never small).
 */
export function readTaskSize(intent: Pick<TaskIntent, "goal" | "constraints" | "profile" | "planPart">): TaskSize {
  const no = (rule: DefaultTaskRule): TaskSize => ({ small: false, rule });
  const goal = intent.goal.trim();
  if (intent.profile === "best-quality") return no("quality-profile");
  // First, so that no pattern below ever reads a long text.
  if (goal.length > MAX_SMALL_TASK_CHARS) return no("long-request");
  const constraints = intent.constraints ?? [];
  const everything = [goal, ...constraints].join("\n");
  if (isHighRisk(goal, constraints)) return no("high-risk");
  if (SENSITIVE.test(everything)) return no("sensitive-area");
  if (WIDE.test(intent.planPart ? goal : everything)) return no("wide-or-hard");
  if (SEVERAL.test(goal)) return no("several-jobs");

  if (MECHANICAL.test(goal)) return { small: true, rule: "mechanical-edit" };
  if (TEXT_ONLY.test(goal)) return { small: true, rule: "text-only" };
  if (SAYS_SMALL.test(goal)) return { small: true, rule: "says-small" };
  if ((QUESTION.test(goal) || goal.endsWith("?")) && !ASKS_FOR_WORK.test(goal)) return { small: true, rule: "plain-question" };
  const files = new Set((goal.match(FILE) ?? []).map((f) => f.toLowerCase()));
  if (files.size === 1 && goal.length <= MAX_ONE_FILE_CHARS) return { small: true, rule: "one-named-file" };
  return no("not-shown-small");
}

/** `judged` is added when a decision is made and is never stored with the task. Absent: the words decide. */
export type SizedIntent = Parameters<typeof readTaskSize>[0] & { judged?: JudgedSize };

/**
 * The high-risk words of `classifyIntentRisk` in Hebrew, which it does not read. For the model and effort only:
 * the risk that approvals read is not changed here.
 */
const HIGH_RISK_HE = new RegExp(
  he("(?:ת|נ)?פרוס|פריס(?:ה|ת)|פרודקשן|(?:סביבת |שרת |מסד )(?:ה)?ייצור|(?:ת|נ)?מחק|מחוק|מוחק|מחיק(?:ה|ת)|מיגרציית (?:ה)?נתונים|דחיפה בכוח|(?:ת)?דחוף בכוח|סוד(?:ות)?|(?:פרטי|אישורי) (?:ה)?גישה") + HE_END, "i");
/** A high-risk word or a high-stakes act in the request, in English or Hebrew. */
export const isHighRisk = (goal: string, constraints: readonly string[]): boolean =>
  classifyIntentRisk(goal, [...constraints], classifyTaskV1(goal)).risk === "high" || classifyTaskV2({ goal }).highStakes !== undefined
  || HIGH_RISK_HE.test([goal, ...constraints].join("\n").slice(0, HARD_READS_CHARS));
/** A plan's part is read by its goal alone: its constraints quote the whole request. */
export const ownConstraints = (intent: SizedIntent): string[] => (intent.planPart ? [] : (intent.constraints ?? []));

/**
 * The size of a task. Hard work is `hard`; a task that shows it is small is `small`; the rest is `normal`,
 * high-risk work too: risk asks for approvals and a stronger review, not for a stronger writer. Work that was already tried and fell short moves up one size. A plan's part is read by
 * its goal alone, so that it starts at the size its plan showed.
 */
export function sizeOf(intent: SizedIntent, history?: TaskHistory): SizedTask {
  // A plan's part keeps the size its owner approved, which the words gave it.
  if (intent.judged && !intent.planPart) return judgedSizeOf(intent, intent.judged, history);
  const read = readTaskSize(intent);
  const small = read.small;
  if (small && !history) return { size: "small", rule: read.rule };
  if (small) return { size: "normal", rule: history! };
  const goal = intent.goal.trim();
  const text = [goal, ...ownConstraints(intent)].join("\n").slice(0, HARD_READS_CHARS);
  if (HARD.test(text)) return { size: "hard", rule: "hard-work" };
  return history ? { size: "hard", rule: history } : { size: "normal", rule: read.rule };
}

/**
 * The size by meaning. The words are not read, so no single word moves it. Only two things hold a small one back:
 * best quality was asked for, or the judge did not say that a mistake is easy to undo. When the judge saw only
 * part of the request, the larger of its size and the words' size counts.
 */
function judgedSizeOf(intent: SizedIntent, judged: JudgedSize, history?: TaskHistory): SizedTask {
  const size = SIZE_OF_LEVEL[judged.level];
  const read: SizedTask = size !== "small" ? { size, rule: "judged" }
    : intent.profile === "best-quality" ? { size: "normal", rule: "quality-profile" }
    : judged.highStakes !== false ? { size: "normal", rule: "judged-high-stakes" }
    : { size, rule: "judged" };
  const words = judged.partial ? sizeOf({ ...intent, judged: undefined }) : read;
  const sized = TASK_SIZES.indexOf(words.size) > TASK_SIZES.indexOf(read.size) ? words : read;
  if (!history) return sized;
  return sized.size === "small" ? { size: "normal", rule: history } : sized.size === "hard" ? sized : { size: "hard", rule: history };
}

/**
 * The size of a review of this work: `hard` for hard or high-risk work, `normal` for all the rest. A review
 * is never `small`: the lightest model does not judge another model's work.
 */
export function sizeOfReview(work: SizedIntent): SizedTask {
  const read = sizeOf(work);
  if (read.size === "hard") return read;
  return isHighRisk(work.goal.trim(), ownConstraints(work)) ? { size: "hard", rule: "high-risk" } : { size: "normal", rule: "review" };
}

/**
 * The model the size names on one assistant. Undefined when it can change nothing there: the harness has no
 * table, or the assistant offers none of the models its table names.
 */
export function decideTaskSize(input: {
  intent: SizedIntent;
  harness: string | undefined;
  /** The selectors the assistant offers this task now, its default first. */
  offered: readonly string[];
  history?: TaskHistory;
  /** Earlier checks that could not run. Kept in the answer, and never moves the size. */
  notCounted?: TaskSizeDecision["notCounted"];
  /** Set for a review: the work it reads. The size comes from that work, because a review's own goal names only a commit. */
  reviewed?: SizedIntent;
  /** The operator's own rows for this assistant. */
  own?: SizeTableOverrides;
  /** Set only for an adapter that takes an effort with the model: the level the profile rule picked. */
  level?: TaskEffortLevel;
}): TaskSizeDecision | undefined {
  if (input.harness === undefined || !Object.hasOwn(SIZE_TABLES, input.harness)) return undefined;
  const offers = (size: TaskSizeName) => {
    const model = sizeRow(input.harness, size, input.own).model;
    return model !== undefined && input.offered.includes(model) ? model : undefined;
  };
  if (!TASK_SIZES.some(offers)) return undefined;
  const sized = input.reviewed ? sizeOfReview(input.reviewed) : sizeOf(input.intent, input.history);
  const selector = offers(sized.size);
  // Like `ownEffort`: another profile, and a request for speed or low cost, says the level directly.
  const effort = input.level && (input.intent.profile !== "auto" || input.level === "low" ? input.level : sizeRow(input.harness, sized.size, input.own).effort);
  return { version: TASK_SIZE_VERSION, ...sized, small: sized.size === "small", ...(input.notCounted ? { notCounted: input.notCounted } : {}), ...(selector ? { selector, ...(effort ? { effort } : {}) } : {}) };
}
