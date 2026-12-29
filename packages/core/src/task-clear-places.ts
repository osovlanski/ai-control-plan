/** The places that a request names, read from its words. Used by `task-clear.ts` and `task-clear-bugs.ts`. */

/** A whole Hebrew word, with its prefix letters. */
export const he = (words: string) => `(?:^|[^א-ת])[והלבמשכ]{0,3}(?:${words})(?![א-ת])`;

export const FILE = /(?<![\w./-])[\w@./-]{1,200}\.(?:tsx?|m?js|cjs|jsx|css|scss|html|py|go|rs|java|kt|rb|php|cs|sh|sql|md|json|ya?ml|toml|txt|vue|svelte|swift|cpp)\b/gi;
const ROUTE = /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/[\w:{}./-]{1,200}|(?<![\w./~-])\/api\/[\w:{}./-]{1,200}/g;
/** camelCase, snake_case, a call, or two joined capitals words. Product names that look like one do not count. */
const SYMBOL = /(?<![\w/.-])(?:[a-z][a-z0-9]{0,60}[A-Z]\w{0,60}|[A-Z][a-z0-9]{1,60}[A-Z]\w{0,60}|[A-Za-z0-9]{1,60}_\w{1,60}|[A-Za-z]\w{0,60}(?=\(\)))/g;
const PRODUCT = /^(?:git(?:hub|lab)|(?:type|java|coffee)script|(?:postgre|my|no)sql|sqlite|open(?:ai|router|api|telemetry)|oauth\d?|websockets?|web(?:view|gl|gpu)|iphone|ipad|ios|macos|youtube|linkedin|whatsapp|chatgpt|deepseek|claudecode|graphql|json|devops|node_modules)$/i;
/** An error as the person saw it: its class, its code, or its quoted words. */
export const EXACT_ERROR = /\b(?:[A-Z][a-z]{1,30}Error|E[A-Z]{4,20}|TS\d{4,5})\b|\b(?:error|fails? with|throws|says|message|שגיאה|נכשל עם|הודעה):?\s{1,3}["'`“][^"'`”\n]{6,200}["'`”]/;
/** A test is not here: "the auth test" says an area, not which test. A named test has a file or a name of its own. */
export const PART = "function|helper|method|class|hook|component|endpoint|route|module|file|script";
/** "the pagination helper": an existing part, by its name. "the new helper" and "a helper" name nothing. */
const NAMED_PART = new RegExp(String.raw`\bthe\s+(?:[\w-]{1,40}\s+){0,2}?(?!(?:the|a|an|new|old|same|other|first|last|main|whole|entire|failing|flaky|broken|unit|regression|missing|this|that)\s)[a-z][\w-]{1,40}\s+(?:${PART})\b`, "gi");
const NAMED_PART_HE = /(?:^|[^א-ת])[והלבמשכ]{0,3}(?:פונקציית|מתודת|מחלקת|רכיב|מודול|קובץ|סקריפט|נתיב)\s+(?!ה?(?:חדש|חדשה|אחר|אחרת|זה|זו|זאת)(?![א-ת])|את )(?:ה)?[א-ת\w-]{2,40}/g;

/** "sorting helper" in a list, where only the first one has a "the". */
const LISTED_PART = new RegExp(String.raw`\b(?!(?:the|an?|this|that|its|each|new|old|same|other|and|or|of|in|to)\s)([a-z][\w-]{1,40})\s+(?:${PART})\b`, "gi");
/** A test for the change is part of the change, not a second job. */
const ITS_TEST = /[,;.]?\s{0,3}(?:\b(?:and|then|also|plus)\s+){0,2}\b(?:add|write|update|extend)\s+(?:(?:an?|the|its|one|two|some)\s+)?(?:(?:unit|regression|matching|small|failing|new|missing)\s+){0,2}(?:tests?|test cases?)\b|(?:[,;.]\s{0,3}|\s)ו?(?:הוסף|תוסיף|כתוב|תכתוב)\s+(?:לזה\s+)?(?:בדיקה|בדיקות|טסט|טסטים)(?![א-ת])/gi;
export const first = (rules: ReadonlyArray<readonly [string, () => boolean]>): string | undefined => rules.find(([, holds]) => holds())?.[0];

/** The places a text names, and the first rule that finds one. `words` is the text without paths and "add a test". */
export function placesIn(text: string) {
  const files = new Set((text.match(FILE) ?? []).map((f) => f.toLowerCase()));
  const words = text.replace(FILE, " FILE ").replace(ITS_TEST, " ");
  const symbols = new Set((words.match(SYMBOL) ?? []).filter((s) => !PRODUCT.test(s)));
  const routes = new Set(words.match(ROUTE) ?? []);
  // Of a part, its own name: "pagination" in "the pagination helper".
  const plain = words.replace(/\bFILE\b/g, " ");
  const parts = new Set([
    ...[...plain.matchAll(NAMED_PART)].map(([m]) => m.split(/\s+/).at(-2)!.toLowerCase()),
    ...[...plain.matchAll(NAMED_PART_HE)].map(([m]) => m.trim().split(/\s+/).at(-1)!.toLowerCase().replace(/^ה(?=[א-ת]{3})/, "")),
  ].filter((p) => ![...symbols].some((s) => s.toLowerCase() === p)));
  const target = first([
    ["named-file", () => files.size > 0],
    ["named-route", () => routes.size > 0],
    ["exact-error", () => EXACT_ERROR.test(words)],
    ["named-symbol", () => symbols.size > 0],
    ["named-part", () => parts.size > 0],
  ]);
  const listed = [...plain.matchAll(LISTED_PART)].map(([, name]) => name!.toLowerCase()).filter((p) => ![...symbols].some((s) => s.toLowerCase() === p));
  /** How many different places are named beside files. */
  const count = routes.size + symbols.size + new Set([...parts, ...listed]).size;
  const names = [...[...files, ...symbols, ...routes].flatMap((n) => [n, n.split("/").at(-1)!]), ...parts].map((n) => n.toLowerCase()).filter((n) => n.length > 2);
  return { files, words, target, count, names };
}

/** Whether a text speaks of one of these places, by whole words. */
export const speaksOf = (text: string, names: readonly string[]): boolean => {
  const low = text.toLowerCase();
  return names.some((n) => new RegExp(String.raw`(?<![\w])(?<![א-ת])${/^[א-ת]/.test(n) ? "[והלבמשכ]{0,3}" : ""}${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\wא-ת])`).test(low));
};

/** The text with each named place as one word, `PLACE`. */
export const withoutPlaces = (words: string): string => words.replace(/\bFILE\b/g, " PLACE ").replace(NAMED_PART, " PLACE ").replace(NAMED_PART_HE, " PLACE ").replace(ROUTE, " PLACE ").replace(SYMBOL, " PLACE ");
