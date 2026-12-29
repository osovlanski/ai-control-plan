/**
 * What a request to fix something means: whether it says what is wrong, and if not, which known bug of its
 * conversation it speaks of. Word rules for English and Hebrew, no model.
 *
 * One idea decides every doubt: only positive evidence counts. A bug is known when somebody stated that they saw
 * it, exactly one candidate is left, and nothing said later may have changed it. A question, a guess, a second
 * bug that nobody described, a fix that may have been of this one, and a conversation that was cut all leave it
 * unknown. A wrong "clear" costs more than a missed one.
 */
import { EXACT_ERROR, he, PART, placesIn, speaksOf, withoutPlaces } from "./task-clear-places.js";

/** One earlier mission of the same conversation, as the digest that the agent also gets tells it. */
export interface EarlierMission {
  asked: string;
  /** The agent's last message. */
  said?: string;
  completed: boolean;
}
export interface EarlierConversation {
  missions: readonly EarlierMission[];
  /** False when something was left out or cut. Then no bug of the conversation can be known to be the only one. */
  whole: boolean;
}

const BUG = "bug|issue|problem|defect|error|glitch|fault";
const BUG_HE = "באג|בעיה|תקלה|שגיאה";
const ASKS_FIX = new RegExp(String.raw`\b(?:fix|repair|correct|resolve|solve)\b|${he("(?:ל|ת)?תקן")}`, "i");

// What went wrong, as somebody saw it. "wrong" and "broken" alone tell nothing.
const BREAKS = "crash(?:es|ed|ing)?|throws?|threw|fail(?:s|ed)?|breaks|broke|hangs?|freezes?|los(?:es?|t)|drop(?:s|ped)?|skip(?:s|ped)?|ignore[sd]?|duplicate[sd]?|truncate[sd]?|corrupt(?:s|ed)?|miscount(?:s|ed)?|leak(?:s|ed)?";
const BREAKS_HE = "קורסת?|קרסה?|נכשלת?|נכשלה|נתקעת?|זורקת?|מאבדת?|מדלגת?|מתעלמת?|מכפילה?";
const ACTS = "returns?|gives?(?! (?:me|us|you|time)\\b)|shows?|prints?|displays?|sends?|rounds?|counts?|produces?|yields?";
const ACTS_HE = "מחזירה?|נותנת?|מציגה?|מדפיסה?|שולחת?|מעגלת?|סופרת?";
const FAILURE = new RegExp(String.raw`\b(?:${BREAKS}|(?:wrong|incorrect|unexpected)\s+(?!and\b|so\b|but\b)\w+|instead of|rather than|(?:does not|doesn['’]?t|cannot|can['’]?t)\s+(?!work|need|matter|yet)\w+)\b|${he(`${BREAKS_HE}|במקום|לא נכון|לא נכונה|[א-ת]{2,20}\\s+שגויה?`)}`, "i");
const DOES = new RegExp(String.raw`\b(?:${ACTS})\b|${he(ACTS_HE)}`, "i");

/** A state of a value or an input, which only a program meets. */
const STATE = String.raw`empty|blank|null|undefined|missing|absent|zero|negative|invalid|malformed|nan|duplicated?`;
const STATE_HE = "ריקה?|ריקים|ריקות|חסרה?|חסרים|שלילית?|אפס|null|undefined";
/** What it should do: a program's own verb, or a value. "It should be easy" says nothing about it. */
const EXPECTED = new RegExp(String.raw`(?<!\b(?:i|we|you) )\b(?:should|must)\s+(?:not\s+)?(?:(?:${ACTS})\b|(?:${BREAKS})\b|(?:accept|reject|equal|keep|include)\b|(?:be|become)\s+(?:${STATE}|["'\d]))|${he(`ש[ית](?:חזיר|ציג|דפיס|עגל|ספור)|ש[ית]יתן|(?:אמורה?|צריכה?|אמורים|צריכים) ל(?:החזיר|הציג|הדפיס|עגל|ספור|תת|היות (?:${STATE_HE}|\\d))`)}`, "i");
/** "when the input is empty": a condition that a value or an action in the program meets, not a time in somebody's day. */
const CONDITION = new RegExp([
  String.raw`\b(?:when|whenever|if)\s+(?!(?:i|we|you|my|our|your)\b)(?:[\w.()'"-]+\s+){1,4}?(?:${STATE})\b`,
  String.raw`\b(?:when|whenever|if)\s+(?:the|an?)\s+(?!time|clock|hour|date\b)[\w-]+\s+(?:is|equals|has|contains)\s+["'\d]`,
  String.raw`(?<![א-ת])(?:כש[א-ת]{2,20}|(?:כאשר|אם)\s+[א-ת\w]{2,20})\s+(?:הוא |היא )?(?:${STATE_HE})(?![\wא-ת])`,
].join("|"), "i");
/** Any other "when", "after" or "if": when to do the work, or something that cannot be told from it. */
const SOME_TIME = /(?:\b(?:when|whenever|once|if|as soon as|after|before|until)\b|(?<![א-ת])(?:כש[א-ת]*|כאשר|אם|אחרי|לפני|ברגע|עד)(?![א-ת]))[^.,;:\n]{0,300}/gi;

const EMPTY_WORDS = new Set(`PLACE the a an any some one last remaining known same small minor annoying nasty weird strange important critical urgent other new old big quickly properly again ${PART.replaceAll("|", " ")} את זה זאת ${BUG_HE.replaceAll("|", " ")}`.split(/\s+/).map((w) => w.toLowerCase()));
/** "the bug" and what follows it name no fault. "the rounding bug" has named it before. */
const NAMES_NOTHING = new RegExp(`^(?:it|this|that|its|everything|(?:${BUG})s?|ה(?:${BUG_HE}))$`);
const PHRASE_ENDS = /^(?:in|of|on|at|for|from|to|by|so|because|and|or|but|please|today|tonight|tomorrow|now|later|soon|asap|first|next|with|without|as|while|over|during|there|מחר|היום|הלילה|עכשיו|בבקשה|מהר|דחוף|בדחיפות|שוב|קודם|של|על|או|גם|וגם|ב-?[א-ת]{3,}|ב)$/i;
/** What the fix is of: "the typo", "the rounding bug", "שגיאת הכתיב". Not the place, and not just "the bug". */
function namesTheFault(words: string): boolean {
  for (const [, after] of withoutPlaces(words).matchAll(/(?:\b(?:fix|repair|correct|resolve|solve)|(?<![א-ת])[לת]?תקן)\s+((?:[\wא-ת'’׳"-]+[ \t]*){1,6})/gi)) {
    for (const word of after!.toLowerCase().trim().split(/\s+/)) {
      if (NAMES_NOTHING.test(word) || PHRASE_ENDS.test(word)) {
        if (/^(?:this|that)$/.test(word)) continue;
        break;
      }
      if (!EMPTY_WORDS.has(word)) return true;
    }
  }
  return false;
}

/** Whether a request asks to fix something and does not say what is wrong. `words` has no paths and no "add a test". */
export function fixesUnsaid(goal: string, words: string): boolean {
  if (!ASKS_FIX.test(words) || EXACT_ERROR.test(goal) || CONDITION.test(words)) return false;
  const told = words.replace(SOME_TIME, " ");
  return !(FAILURE.test(told) || DOES.test(told) || EXPECTED.test(told) || namesTheFault(told));
}

/** One bug that the conversation told. */
interface KnownBug {
  sentence: string;
  /** The whole message that told it. */
  source: string;
  names: string[];
  stems: Set<string>;
  /** Somebody stated it, and nothing since may have changed it. Otherwise it only stands in the way of being sure. */
  sure: boolean;
}

/** A request to look at something. It changes nothing, and what it asks about was not seen yet. */
const LOOKS = /^(?:(?:please|now|then|and|also|can you|could you),?\s+){0,3}(?:check|look|see|inspect|investigate|examine|review|verify|test|analy[sz]e|explain|describe|find|show|tell|list|read|diagnose|debug|reproduce|confirm|why|what|where|which|who|how|does|do|did|is|are|was|has|have)\b|^(?:(?:אנא|בבקשה|עכשיו)\s+)?(?:ת?בדוק|ת?בדקי|תסתכלי?|הסתכל|ת?חקור|למה|מדוע|מה|איפה|איך|האם|הסבר|תסביר|מצא|תמצא|ודא|תוודא|תראה|קרא|תקרא|נתח)(?![א-ת])/i;
/** A question, a guess, a wish, or a failure that does not happen. */
const NOT_STATED = new RegExp([
  String.raw`\?\s*$|\b(?:whether|should|must|will|would|could|might|may|expected to|supposed to|maybe|perhaps|probably|possibly|apparently|suspect|think|guess|assume|seems?|suppose|not sure|unclear|unverified|said|says that|told|reported|reportedly|heard|claims?|no longer|never|stopped)\b`,
  String.raw`\b(?:not|didn['’]?t|doesn['’]?t|did not|does not)\s+(?:\w+\s+)?(?:${BREAKS})\b`,
  String.raw`(?<![א-ת])(?:האם|אולי|אמורה?|צריכה?|עלולה?|עשויה?|יכולה?|כנראה|ייתכן|נראה|חושבת?|מניחה?|חושדת?|לא בטוחה?|תבדוק אם|בדוק אם)(?![א-ת])|(?<![א-ת])(?:לא|אינה?|בלי ש|כבר לא)\s*(?:[א-ת]+\s+)?(?:${BREAKS_HE})(?![א-ת])`,
].join("|"), "i");
/** "should return today but returns yesterday" was seen, and is one bug. */
const SHOULD_BUT = new RegExp(String.raw`\b(?:should|supposed to|expected to)\b[^.;\n]{0,200}?\b(?:but|yet)\s+(?:it\s+)?(?:actually\s+|currently\s+)?(?=(?:${ACTS}|${BREAKS})\b)|(?<![א-ת])(?:אמורה?|צריכה?)(?![א-ת])[^.;\n]{0,200}?(?<![א-ת])(?:אבל|אך)\s+(?:היא\s+|הוא\s+)?(?=(?:${ACTS_HE}|${BREAKS_HE})(?![א-ת]))`, "gi");

/** The agent says it changed something. */
const CHANGED = /(?<!\b(?:not|be|to|never) )\b(?:fixed|resolved|solved|corrected|repaired|patched|changed|updated|removed|replaced|rewrote|rewritten|added|handled|adjusted|done|works now|now works)\b|(?<!לא )(?<![א-ת])(?:תוקנה?|תיקנתי|תיקנו|נפתרה?|פתרתי|סידרתי|שיניתי|עדכנתי|הוספתי|הסרתי|החלפתי|טיפלתי|טופלה?|בוצעה?|עובדת? עכשיו)(?![א-ת])/i;
const FIXED = /(?<!\b(?:not|be|to|never) )\b(?:fixed|resolved|solved|corrected|repaired|patched)\b|(?<!לא )(?<![א-ת])(?:תוקנה?|תיקנתי|תיקנו|נפתרה?|פתרתי)(?![א-ת])/i;
/** It says that nothing was fixed. The bug is as open as it was. */
const NOT_FIXED = /\b(?:could ?n['’]?t|could not|cannot|can['’]?t|did ?n['’]?t|did not|unable to|failed to)\s+(?:fix|repair|solve|resolve|correct)\b|\bnot (?:fixed|resolved|solved)\b|(?<![א-ת])לא (?:הצלחתי ל(?:תקן|פתור)|תוקנה?|תיקנתי|נפתרה?)(?![א-ת])/i;
/** It did not look, or did not see it: what was only told to it stays unconfirmed. */
const NOT_SEEN = /\b(?:not|\w+n['’]t|unable to|never)\s+(?:\w+\s+)?(?:check|checked|verify|verified|look|looked|reproduce|reproduced|confirm|confirmed|test|tested|see|find|found)\b|(?<![א-ת])לא (?:בדקתי|אימתתי|הסתכלתי|ראיתי|מצאתי|הצלחתי לשחזר|שחזרתי)(?![א-ת])/i;
const NOT_ALL = /\b(?:not|\w+n['’]t|unable|still|partly|partial(?:ly)?|most(?:ly)?|half|some|except|only|workaround|temporar(?:y|ily))\b|(?<![א-ת])(?:לא|עדיין|חלקית?|רוב|חוץ|רק|זמנית?)(?![א-ת])/i;
const ALL_WELL = /\b(?:everything|all|it)\s+(?:works|is (?:fine|ok|okay|correct)|looks (?:good|fine|correct))\b|\bas (?:specified|expected|designed|intended)\b|(?<![א-ת])הכ[ו]?ל (?:תקין|עובד|בסדר)(?![א-ת])/i;

const NO_BUGS = new RegExp(String.raw`\b(?:no|without|any)\s+(?:\w+\s+)?(?:${BUG})s?\b|(?<![א-ת])(?:אין|בלי|ללא|לא מצאתי)\s+(?:שום\s+)?(?:${BUG_HE}|באגים|בעיות)`, "gi");
/** More than one bug, or one beside those that were described. */
const MORE_BUGS = new RegExp([
  String.raw`\b(?:${BUG})s\b|\b(?:another|second|third|other|more|additional|further|different|separate|also an?)\s+(?:\w+\s+)?(?:${BUG})\b|\b(?:something|anything) else\b`,
  `(?<![א-ת])(?:ה)?(?:באגים|בעיות|תקלות|שגיאות)(?![א-ת])|(?<![א-ת])(?:עוד|גם)\\s+(?:${BUG_HE})(?![א-ת])|(?<![א-ת])(?:${BUG_HE})\\s+(?:נוספת?|אחרת?|שניי?ה?|שני)(?![א-ת])|משהו (?:אחר|נוסף)`,
].join("|"), "i");
/** A bug that is spoken of. It counts when its own sentence does not describe it. */
const A_BUG = new RegExp(String.raw`\b(?:an?|one)\s+(?:\w+\s+)?(?:${BUG})\b|\b(?:broken|(?:not|n['’]t) work(?:ing)?|(?:is|are|looks?|things?) (?:also )?(?:wrong|incorrect|bad))\b|(?<![א-ת])(?:יש|מצאתי|קיימת?)\s+(?:שם\s+)?(?:${BUG_HE})(?![א-ת])|(?<![א-ת])(?:שבורה?|לא עובדת?)(?![א-ת])`, "i");

const SENTENCE = /(?:[^.;!?\n]|[.;!?](?!\s|$))+[.;!?]?/g;
/** A sentence that speaks on of the place named before it: "It also returns…". */
const GOES_ON = new RegExp(String.raw`^(?:(?:also|and|additionally|גם|וגם),?\s+)?(?:it|this|that|because|${ACTS}|${BREAKS}|הוא|היא|זה|זאת|כי|${ACTS_HE}|${BREAKS_HE})(?![\wא-ת])|^(?:\S+\s+){1,3}(?:it|היא|הוא)\s`, "i");
const CLAUSE_END = new RegExp(String.raw`[,:()–—]|\s[-*•]\s|\b(?:and|or|but|while|also|plus|then|as well as|along with|besides)\b|(?<![א-ת])(?:אבל|וגם|גם|או)(?![א-ת])|\sו(?=(?:${ACTS_HE}|${BREAKS_HE}|לא)(?![א-ת]))`, "i");
/** "throws a TypeError", and nothing more: how the failure before it shows. Its own condition would make it another one. */
const ONLY_HOW = /^(?:(?:it|this|that|היא|הוא)\s+)?(?:throws?|threw|fails? with|crashes with|זורקת?|נכשלת? עם)\s+(?:an?\s+)?(?:\w*error|exception|שגיאה|\w*Error)\.?$/i;
const INSIDE = /(?:\b(?:in|inside|within)\s+|(?<![א-ת])ב[-־]?\s?(?=\w))([^]*)/i;
const OWN_CONDITION = /\S\s+(?:when|whenever|if|כש[א-ת]*|כאשר|אם)(?![\wא-ת])/i;

const FILLER = new Set("the and why does when with for that this its because instead has was are not but from than into some check whether please still היא הוא את של כי למה במקום אם תבדוק בדוק האם עדיין".split(" "));
const stemsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z]\w{2,40}|\d+|[א-ת]{2,40}/g) ?? []).filter((w) => !FILLER.has(w))
  .map((w) => (/[א-ת]/.test(w) ? w.replace(/^[והלבמשכ](?=[א-ת]{3})/, "").slice(0, 4) : w.slice(0, 5))));

/** Everything that a text says goes wrong, one entry for each failure. */
function bugsIn(text: string): KnownBug[] {
  const found: KnownBug[] = [];
  const anyFails = FAILURE.test(text);
  /** Behaviour told beside a failure. It may be a second bug, and is never known to be one. */
  const beside = new Set<KnownBug>();
  let context = { names: [] as string[], sentence: "", failed: false };
  for (const [raw] of text.replace(SHOULD_BUT, " instead of that ").matchAll(SENTENCE)) {
    const sentence = raw.trim();
    if (!sentence) continue;
    const own = placesIn(sentence).names;
    const goesOn = GOES_ON.test(sentence);
    context = goesOn ? { ...context, sentence: `${context.sentence} ${sentence}`.trim() } : { names: [], sentence, failed: false };
    const clauses = sentence.split(CLAUSE_END).map((c) => c.trim()).filter(Boolean);
    // The request "check it, it returns the wrong day" states what comes after the comma.
    let looking = false;
    for (const [i, clause] of clauses.entries()) {
      looking = i === 0 ? LOOKS.test(sentence) : looking && /\b(?:whether|if|that)\b|(?<![א-ת])(?:אם|ש[א-ת]+)(?![א-ת])/i.test(clauses[0]!);
      // In a message that tells a failure, another behaviour or another condition may be a second one.
      const fails = FAILURE.test(clause);
      // What fails is named before the verb, or after "in". Without either it is what the text spoke of last.
      const verb = Math.min(...[FAILURE, DOES].map((p) => p.exec(clause)?.index ?? Infinity));
      const subject = verb === Infinity && goesOn && i === 0 ? [] : placesIn(clause.slice(0, verb)).names;
      if (subject.length > 0) context.names = subject;
      if (!fails && !(anyFails && (DOES.test(clause) || OWN_CONDITION.test(clause)))) continue;
      if (context.failed && ONLY_HOW.test(clause)) continue;
      context.failed ||= fails;
      const inside = placesIn(INSIDE.exec(clause.slice(verb))?.[1] ?? "").names;
      const names = inside.length > 0 ? [...subject, ...inside] : context.names.length > 0 ? context.names : own;
      const bug: KnownBug = { sentence: context.sentence, source: text, names, stems: stemsOf(clause), sure: fails && !looking && !NOT_STATED.test(sentence) };
      found.push(bug);
      if (!fails) beside.add(bug);
    }
  }
  // What another place does, while this one fails, says nothing about a bug.
  const failing = new Set(found.filter((b) => !beside.has(b)).flatMap((b) => b.names));
  return found.filter((b) => !beside.has(b) || b.names.length === 0 || b.names.some((n) => failing.has(n)));
}

/** The same bug told twice: one telling holds every word of the other. Anything less counts as two. */
function sameBug(a: KnownBug, b: KnownBug): boolean {
  if (a.names.length > 0 && b.names.length > 0 && !a.names.some((n) => b.names.includes(n))) return false;
  const [small, large] = a.stems.size < b.stems.size ? [a.stems, b.stems] : [b.stems, a.stems];
  return small.size > 1 && [...small].every((w) => large.has(w));
}

/** Whether a bug is at one of these places. Its sentence is asked only when the failure names no place: it may name others that work. */
const isAt = (bug: KnownBug, names: readonly string[]): boolean => (bug.names.length > 0 ? bug.names.some((n) => names.includes(n)) : speaksOf(bug.sentence, names));

/** With more candidates than this nothing can be told apart, so the rest is not read. */
const MAX_BUGS = 12;

/** Goes through the missions in order. Undefined when somebody spoke of a bug that nobody described. */
function openBugs(missions: readonly EarlierMission[], asksForChange: (text: string) => boolean): KnownBug[] | undefined {
  let bugs: KnownBug[] = [];
  const learn = (told: KnownBug[]) => {
    for (const bug of told) {
      const known = bugs.find((b) => sameBug(b, bug));
      // Stated again after a fix: open again. Only asked about again: as it was.
      const now = known && !bug.sure ? known : known ? { ...bug, names: [...new Set([...known.names, ...bug.names])] } : bug;
      bugs = [...bugs.filter((b) => b !== known), now];
    }
  };
  const doubt = (which: readonly KnownBug[]) => { bugs = bugs.map((b) => (which.includes(b) ? { ...b, sure: false } : b)); };
  const unsure = (told: KnownBug[]) => told.map((b) => ({ ...b, sure: false }));

  for (const { asked, said = "", completed } of missions) {
    const place = placesIn(asked);
    const [told, answered] = [bugsIn(asked), bugsIn(said)];
    if (told.length + answered.length + bugs.length > MAX_BUGS) return undefined;
    const fixes = ASKS_FIX.test(asked);
    const vague = fixes && fixesUnsaid(asked, place.words);
    const names = [...place.names, ...placesIn(said).names];
    const here = bugs.filter((b) => isAt(b, names));

    const all = `${asked}\n${said}`.replace(NO_BUGS, " ");
    if (MORE_BUGS.test(all) || (all.match(SENTENCE) ?? []).some((s) => A_BUG.test(s) && !FAILURE.test(s))) return undefined;

    // Only a look, or a statement, is known to change nothing. Any other mission may have handled what was open.
    const onlyLooked = !fixes && !asksForChange(asked) && (LOOKS.test(asked.trim()) || told.length > 0);
    const acted = !NOT_FIXED.test(said) && (CHANGED.test(said) || (completed && !onlyLooked));
    if (!acted) {
      if (vague && here.length === 0 && bugs.length !== 1) return undefined;
      // A later look at the same place, or at nothing named, that does not state the bug again leaves it in doubt.
      if (completed && !NOT_FIXED.test(said)) doubt(here.length > 0 ? here : names.length === 0 && told.length + answered.length === 0 ? bugs : []);
      const well = ALL_WELL.test(said);
      learn(well || NOT_SEEN.test(said) ? unsure(told) : told);
      learn(well ? unsure(answered) : answered);
      continue;
    }
    // Which bugs it was about: those it described, those at its place, or, when it named nothing, any of them.
    const same = bugs.filter((b) => told.some((t) => sameBug(t, b)));
    const meant = same.length > 0 ? same : here.length > 0 ? here : names.length === 0 || vague ? bugs : [];
    const sure = completed && (fixes || FIXED.test(said)) && !NOT_ALL.test(said) && (same.length > 0 || (told.length === 0 && meant.length === 1 && (here.length > 0 || names.length === 0)));
    doubt([...meant, ...here]);
    if (sure) bugs = bugs.filter((b) => ![...same, ...told].some((t) => sameBug(t, b)) && !(meant.length === 1 && sameBug(b, meant[0]!)));
    else learn(unsure(told));
    learn(unsure(answered));
  }
  return bugs;
}

/**
 * The known bug that a request means: the one at the place it names, or the only one that is open, wherever it
 * is (itay, 2026-12-29). Undefined when there is none, or when it cannot be told which.
 */
export function knownBug(earlier: EarlierConversation | undefined, names: readonly string[], asksForChange: (text: string) => boolean): { rule: string; sentence: string; source: string } | undefined {
  if (!earlier?.whole) return undefined;
  const bugs = openBugs(earlier.missions, asksForChange) ?? [];
  const here = bugs.filter((b) => isAt(b, names));
  const candidates = here.length > 0 ? here : bugs;
  const [meant] = candidates;
  if (candidates.length !== 1 || !meant!.sure) return undefined;
  return { rule: here.length > 0 ? "bug-described-earlier" : "only-bug-in-conversation", sentence: meant!.sentence, source: meant!.source };
}
