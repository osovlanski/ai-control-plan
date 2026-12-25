/**
 * The small-task rule (`task-size-v1`): small, low-risk work runs on a lighter model, and everything
 * else stays on the assistant's default (itay, 2026-12-25).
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
import { classifyTaskV1, classifyTaskV2 } from "./task-classifier.js";

/** Bump on any change to a pattern, a limit or the model table below. */
export const TASK_SIZE_VERSION = "task-size-v1";

/**
 * The selector each harness runs small tasks on. A harness that is absent keeps its default: Codex is
 * left out until its account's models are configured, and no level here is comparable across vendors.
 */
export const SMALL_TASK_MODELS: Readonly<Record<string, string>> = Object.freeze({ "claude-code": "sonnet" });

/** A longer request carries more than one small job, or context that shows it is not one. */
export const MAX_SMALL_TASK_CHARS = 400;

export type SmallTaskRule = "says-small" | "mechanical-edit" | "text-only" | "plain-question" | "one-named-file";
export type DefaultTaskRule =
  | "quality-profile" | "long-request" | "high-risk" | "sensitive-area" | "wide-or-hard" | "several-jobs" | "not-shown-small";
export type TaskSize = { small: true; rule: SmallTaskRule } | { small: false; rule: DefaultTaskRule };

/** What a routing decision records when the chosen assistant offers a small-task model. */
export type TaskSizeDecision = { version: typeof TASK_SIZE_VERSION } & (
  | { small: true; rule: SmallTaskRule; selector: string }
  /** `checks-failed` and `context-full`: the text reads as small, but the work already showed that it is not. */
  | { small: false; rule: DefaultTaskRule | "checks-failed" | "context-full" }
);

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
  if (classifyIntentRisk(goal, constraints, classifyTaskV1(goal)).risk === "high" || classifyTaskV2({ goal }).highStakes) return no("high-risk");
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

/**
 * The rule applied to one assistant. Undefined when it changes nothing there: the harness has no
 * small-task model, or this assistant does not offer it.
 */
export function decideTaskSize(input: {
  intent: Parameters<typeof readTaskSize>[0];
  harness: string | undefined;
  /** The selectors the assistant offers this task now, its default first. */
  offered: readonly string[];
  /** What the task's own history shows, whatever its text says. */
  history?: "checks-failed" | "context-full";
}): TaskSizeDecision | undefined {
  const selector = input.harness !== undefined && Object.hasOwn(SMALL_TASK_MODELS, input.harness) ? SMALL_TASK_MODELS[input.harness] : undefined;
  if (!selector || !input.offered.includes(selector)) return undefined;
  const size = readTaskSize(input.intent);
  if (!size.small) return { version: TASK_SIZE_VERSION, ...size };
  if (input.history) return { version: TASK_SIZE_VERSION, small: false, rule: input.history };
  return { version: TASK_SIZE_VERSION, ...size, selector };
}
