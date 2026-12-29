/**
 * What a request to fix something means: whether it says what is wrong, and if not, which known bug of its
 * conversation it speaks of. Word rules for English and Hebrew, no model. In doubt a bug is not known, because
 * a wrong "clear" costs more than a missed one.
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
  /** False when older missions are missing here. Then "the only bug" cannot be known. */
  whole: boolean;
}

const BUG = "bug|issue|problem|defect|error|glitch|fault";
const BUG_HE = "באג|בעיה|תקלה|שגיאה";
export const ASKS_FIX = new RegExp(String.raw`\b(?:fix|repair|correct|resolve|solve)\b|${he("(?:ל|ת)?תקן")}`, "i");

// What went wrong, as somebody saw it. "wrong" and "broken" alone tell nothing.
const BREAKS = "crash(?:es|ed|ing)?|throws?|threw|fail(?:s|ed)?|breaks|broke|hangs?|freezes?|los(?:es?|t)|drops?|skips?|ignores?|duplicates?|truncates?|corrupts?|miscounts?|leaks?";
const BREAKS_HE = "קורסת?|קרסה?|נכשלת?|נכשלה|נתקעת?|זורקת?|מאבדת?|מדלגת?|מתעלמת?|מכפילה?";
const ACTS = "returns?|gives?|shows?|prints?|displays?|sends?|rounds?|counts?";
const ACTS_HE = "מחזירה?|נותנת?|מציגה?|מדפיסה?|שולחת?|מעגלת?|סופרת?";
const NOT = "does not|doesn['’]?t|cannot|can['’]?t|is not|isn['’]?t|no longer|never|not|without|didn['’]?t|did not";
const FAILURE = new RegExp(String.raw`\b(?:${BREAKS}|(?:wrong|incorrect|unexpected)\s+(?!and\b|so\b|but\b)\w+|instead of|rather than|(?:does not|doesn['’]?t|cannot|can['’]?t)\s+(?!work|need|matter|yet)\w+)\b|${he(`${BREAKS_HE}|במקום|לא נכון|לא נכונה|[א-ת]{2,20}\\s+שגויה?`)}`, "i");
const HARD_STOP = new RegExp(String.raw`\b(?:crash|throw|fail)\w*\b|${he("קורסת?|זורקת?|נכשלת?")}`, "i");
const BEHAVES = new RegExp(String.raw`\b(?:${ACTS}|(?<!\b(?:i|we|you) )should\s+(?!work|be (?:fixed|done|ready|quick|easy|simple|fast)|(?:not )?take|pass)\w+)\b|${he(`${ACTS_HE}|ש[ית](?:חזיר|ציג|דפיס|עגל|ספור)|ש[ית]יתן|אמורה? ל[א-ת]{2,20}|צריכה? ל(?!עבוד)[א-ת]{2,20}`)}`, "i");
const ON_CONDITION = /\b(?:when|whenever)\s+\w+|(?<![א-ת])(?:כש[א-ת]{2,20}|כאשר)(?![א-ת])/i;

/** What should happen, what might, and what does not: none of them was seen to go wrong. */
const NOT_SEEN = [
  new RegExp(String.raw`\b(?:should|must|will|would|could|might|may|shall|expected to|supposed to|needs? to)\b[^]*|${he("אמורה?|צריכה?|עלולה?|עשויה?|יכולה?")}[^]*`, "i"),
  new RegExp(String.raw`\b(?:${NOT})\s+(?:\w+\s+)?(?:${BREAKS})\b|(?<![א-ת])(?:לא|אינה?|בלי ש)\s*(?:[א-ת]+\s+)?(?:${BREAKS_HE})(?![א-ת])`, "gi"),
  new RegExp(String.raw`\b(?:when|if|whenever|whether|unless|in case|until|how)\s+(?:[\w.'’()-]+\s+){0,3}?(?:${BREAKS})\b|(?<![א-ת])(?:האם|אם|כאשר|כש)[א-ת]*\s+(?:\S+\s+)?(?:${BREAKS_HE})(?![א-ת])`, "gi"),
];
const YES_OR_NO = /^(?:does|do|did|is|are|can|could|will|has|have|האם)(?![\wא-ת])/i;
/** "should return today but returns yesterday" was seen, and is one bug. */
const SHOULD_BUT = new RegExp(String.raw`\b(?:should|supposed to|expected to)\b[^.;\n]{0,200}?\b(?:but|yet)\s+(?:it\s+)?(?:actually\s+|currently\s+)?(?=(?:${ACTS}|${BREAKS})\b)|(?<![א-ת])(?:אמורה?|צריכה?)(?![א-ת])[^.;\n]{0,200}?(?<![א-ת])(?:אבל|אך)\s+(?:היא\s+|הוא\s+)?(?=(?:${ACTS_HE}|${BREAKS_HE})(?![א-ת]))`, "gi");
const seenToFail = (clause: string): boolean => FAILURE.test(NOT_SEEN.reduce((c, p) => c.replace(p, " "), clause));

/** Clauses about when to do the work, or why it is wanted. They say nothing about the bug. */
const PLANNING = new RegExp([
  String.raw`\b(?:when|whenever|once|if|as soon as|after|before|by|until|because|since|so)\b[^.,;:\n]{0,200}?\b(?:(?:you|we|i)(?:['’](?:re|m|ve|d|ll))?\s+(?:have|can|could|get|are|am|do|want|feel|like|find|wish|need|finish|may)|(?:have|has|is|be|got)\s+(?:\w+\s+){0,2}time|free|convenient|possible|able|needed|necessary|ready|later|chance|moment|trouble|urgent|busy|available|release|merged?|ship|deadline|meeting|tomorrow)\b[^.,;:\n]{0,200}`,
  "(?<![א-ת])(?:אם|כש[א-ת]*|כאשר|ברגע ש[א-ת]*|אחרי ש[א-ת]*|לפני ש[א-ת]*|כי|בגלל)(?![א-ת])[^.,;:\\n]{0,200}?(?<![א-ת])(?:זמן|פנוי|פנויה|אפשר|אפשרי|נוח|תוכלי?|יכולה?|צורך|דחוף|הזדמנות|רגע|מתאים|בא לך)(?![א-ת])[^.,;:\\n]{0,200}",
  "(?<![א-ת])כש(?:תוכלי?|נוכל|תתפנה|תתפני|תסיימי?|תרצה|תרצי|יתאפשר|אפשר|נוח)(?![א-ת])",
].join("|"), "gi");

const EMPTY_WORDS = new Set(`PLACE the a an this that it its any some one last remaining known same small minor annoying nasty weird strange important critical urgent other new old big quickly properly again ${BUG.replaceAll("|", " ")} bugs issues problems errors ${PART.replaceAll("|", " ")} את זה זאת ${BUG_HE.replaceAll("|", " ")}`.split(/\s+/).map((w) => w.toLowerCase()));
const PHRASE_ENDS = /^(?:in|of|on|at|for|from|to|by|before|after|when|whenever|if|so|because|and|or|but|please|today|tomorrow|now|later|soon|asap|with|without|as|once|while|until|there|מחר|היום|עכשיו|בבקשה|מהר|דחוף|בדחיפות|שוב|אם|כאשר|לפני|עד|אחרי|של|על|או|גם|וגם|כש.*|ב-?[א-ת]{3,}|ב)$/i;
/** What the fix is of: "the typo", "the rounding bug", "שגיאת הכתיב". Not the place, and not just "the bug". */
function namesTheFault(words: string): boolean {
  for (const [, after] of withoutPlaces(words).matchAll(/(?:\b(?:fix|repair|correct|resolve|solve)|(?<![א-ת])[לת]?תקן)\s+((?:[\wא-ת'’׳"-]+[ \t]*){1,6})/gi)) {
    for (const word of after!.toLowerCase().trim().split(/\s+/)) {
      if (new RegExp(`^ה(?:${BUG_HE})$`).test(word)) break;
      if (EMPTY_WORDS.has(word)) continue;
      if (PHRASE_ENDS.test(word)) break;
      return true;
    }
  }
  return false;
}

/** Whether a request asks to fix something and does not say what is wrong. `words` has no paths and no "add a test". */
export function fixesUnsaid(goal: string, words: string): boolean {
  if (!ASKS_FIX.test(words) || EXACT_ERROR.test(goal)) return false;
  const told = words.replace(PLANNING, " ");
  return !(FAILURE.test(told) || BEHAVES.test(told) || ON_CONDITION.test(told) || namesTheFault(told));
}

/** One bug that the conversation told. `doubtful` when it may be gone, or may be more than one. */
interface KnownBug { clause: string; sentence: string; source: string; names: string[]; doubtful: boolean }

const MANY = new RegExp(String.raw`\b(?:${BUG})s\b|${he("(?:ה)?(?:באגים|בעיות|תקלות|שגיאות)")}`, "i");
const NO_BUGS = new RegExp(String.raw`\b(?:no|without|any)\s+(?:\w+\s+)?(?:${BUG})s?\b|(?<![א-ת])(?:אין|בלי|ללא|לא מצאתי)\s+(?:שום\s+)?(?:${BUG_HE}|באגים|בעיות)`, "gi");
const ALL_WELL = /\b(?:everything|all|it)\s+(?:works|is (?:fine|ok|okay|correct)|looks (?:good|fine|correct))\b|\bas (?:specified|expected|designed|intended)\b|\b(?:no|not an?y?)\s+(?:bugs?|issues?|problems?)\b|(?<![א-ת])(?:הכ[ו]?ל (?:תקין|עובד|בסדר)|אין (?:שום )?(?:באג|בעיה)|לא מצאתי (?:שום )?(?:באג|בעיה))/i;
const SAID_FIXED = /(?<!\b(?:not|be|to|never) )\b(?:fixed|resolved|solved|corrected|repaired)\b|\bworks now\b|(?<![א-ת])(?:תוקנה?|תיקנתי|נפתרה?|פתרתי|סידרתי)(?![א-ת])/i;
const NOT_DONE = /\b(?:not|could ?n['’]?t|can['’]?t|did ?n['’]?t|unable|still|partly|partially)\b|(?<![א-ת])(?:לא|עדיין|חלקית)(?![א-ת])/i;
const ONE_UNTOLD = new RegExp(String.raw`\b(?:an?|another|one)\s+(?:\w+\s+)?(?:${BUG})\b|(?<![א-ת])(?:יש|מצאתי|קיימת?)\s+(?:שם\s+)?(?:עוד\s+)?(?:${BUG_HE})(?![א-ת])`, "i");

const SENTENCE_END = /[.;!?](?=\s|$)|\n|\s(?:[-*•]|\d{1,2}[.)])\s/;
const GOES_ON = new RegExp(String.raw`^(?:(?:also|and|additionally|גם|וגם),?\s+)?(?:it|this|that|because|${ACTS}|${BREAKS}|הוא|היא|זה|זאת|כי|${ACTS_HE}|${BREAKS_HE})(?![\wא-ת])`, "i");
const CLAUSE_END = new RegExp(String.raw`[,:()–—]|\b(?:and|or|but|while|also|plus|then|as well as|along with|besides)\b|(?<![א-ת])(?:אבל|וגם|גם|או)(?![א-ת])|\sו(?=(?:${ACTS_HE}|${BREAKS_HE}|לא)(?![א-ת]))`, "i");

/** Each thing that a text says went wrong. Two failures in one sentence are two bugs, unless the second only tells how it failed. */
function bugsIn(text: string): KnownBug[] {
  const units: string[][] = [];
  for (const raw of text.replace(SHOULD_BUT, " instead of that ").split(SENTENCE_END)) {
    const sentence = raw.trim();
    if (!sentence || YES_OR_NO.test(sentence)) continue;
    if (units.length > 0 && GOES_ON.test(sentence)) units.at(-1)!.push(sentence); else units.push([sentence]);
  }
  const doubtful = ALL_WELL.test(text) || SAID_FIXED.test(text) || MANY.test(text.replace(NO_BUGS, " "));
  return units.flatMap((unit) => {
    const sentence = unit.join(". ");
    const clauses = unit.flatMap((s) => s.split(CLAUSE_END)).map((c) => c.trim()).filter(Boolean);
    if (!clauses.some(seenToFail)) return [];
    const found: KnownBug[] = [];
    for (const clause of clauses) {
      // Beside a failure, any other behaviour that is told may be a second one.
      if (!seenToFail(clause) && !(new RegExp(String.raw`\b(?:${ACTS})\b|${he(ACTS_HE)}`, "i").test(clause) && !NOT_SEEN[0]!.test(clause))) continue;
      const how = HARD_STOP.test(clause) && found.some((b) => HARD_STOP.test(b.clause)) && !/\b(?:when|on|if|for|at|in)\b|(?<![א-ת])כש/i.test(clause);
      const own = placesIn(clause).names;
      if (!how) found.push({ clause, sentence, source: text, names: own.length > 0 ? own : placesIn(sentence).names, doubtful });
    }
    return found;
  });
}

const FILLER = new Set("the and why does when with for that this its because instead has was are not but from than into some היא הוא את של כי למה במקום".split(" "));
const stemsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z]\w{2,40}|\d+|[א-ת]{3,40}/g) ?? []).filter((w) => !FILLER.has(w))
  .map((w) => (/[א-ת]/.test(w) ? w.replace(/^[והלבמשכ](?=[א-ת]{3})/, "").slice(0, 4) : w.slice(0, 5))));
/** The same bug told twice: one telling holds every word of the other. Anything less counts as two. */
function sameBug(a: KnownBug, b: KnownBug): boolean {
  if (a.names.length > 0 && b.names.length > 0 && !a.names.some((n) => b.names.includes(n))) return false;
  const [small, large] = [stemsOf(a.clause), stemsOf(b.clause)].sort((x, y) => x.size - y.size) as [Set<string>, Set<string>];
  return small.size > 1 && [...small].every((w) => large.has(w));
}

/** Goes through the missions in order: what each one told is known, and what a completed fix was about is gone. */
function openBugs(earlier: EarlierConversation, asksForChange: (text: string) => boolean): { bugs: KnownBug[]; untold: boolean } {
  let bugs: KnownBug[] = [];
  /** Somebody spoke of a bug without telling it, so the known ones may not be all. */
  let untold = false;
  const learn = (found: KnownBug[]) => {
    for (const bug of found) {
      const known = bugs.find((b) => sameBug(b, bug));
      bugs = [...bugs.filter((b) => b !== known), known && known.source !== bug.source ? { ...bug, names: [...new Set([...known.names, ...bug.names])] } : bug];
    }
  };
  const doubt = (which: (b: KnownBug) => boolean) => { bugs = bugs.map((b) => (which(b) ? { ...b, doubtful: true } : b)); };

  for (const { asked, said = "", completed } of earlier.missions) {
    const { names, words } = placesIn(asked);
    const [told, answered] = [bugsIn(asked), bugsIn(said)];
    const here = bugs.filter((b) => speaksOf(b.clause, names) || b.names.some((n) => names.includes(n)));
    if (ASKS_FIX.test(asked)) {
      const vague = fixesUnsaid(asked, words);
      const all = MANY.test(asked);
      const meant = told.length > 0 ? bugs.filter((b) => told.some((t) => sameBug(t, b))) : all ? (here.length > 0 ? here : bugs) : vague ? (here.length > 0 ? here : bugs.length === 1 ? bugs : []) : [];
      if (!completed) {
        learn(told);
        untold ||= vague && meant.length === 0;
      } else {
        // One bug, or all of them: gone. One of several, the only known one but at another place, or a fix that
        // says it is not done: nobody knows, so it is in doubt.
        const sure = told.length > 0 || all || (meant.length === 1 && (here.length > 0 || names.length === 0));
        if (sure && !NOT_DONE.test(said)) bugs = bugs.filter((b) => !meant.includes(b));
        doubt((b) => meant.includes(b) || here.includes(b));
        learn(answered.filter((b) => !speaksOf(b.sentence, names) && ![...meant, ...told].some((m) => sameBug(m, b))).map((b) => ({ ...b, doubtful: true })));
      }
      continue;
    }
    const changed = completed && asksForChange(asked);
    if (changed || SAID_FIXED.test(said)) doubt((b) => here.includes(b));
    if (ALL_WELL.test(said)) doubt((b) => names.length === 0 || here.includes(b));
    learn(told.map((b) => ({ ...b, doubtful: b.doubtful || changed || ALL_WELL.test(said) || SAID_FIXED.test(said) })));
    learn(answered);
    const all = `${asked}\n${said}`.replace(NO_BUGS, " ");
    untold ||= MANY.test(all) || (ONE_UNTOLD.test(all) && told.length + answered.length === 0);
  }
  return { bugs, untold };
}

/**
 * The known bug that a request means: the one at the place it names, or the only one that is open, wherever it
 * is (itay, 2026-12-29). Undefined when there is none, or when it cannot be told which.
 */
export function knownBug(earlier: EarlierConversation | undefined, names: readonly string[], asksForChange: (text: string) => boolean): { rule: string; sentence: string; source: string } | undefined {
  if (!earlier) return undefined;
  const { bugs, untold } = openBugs(earlier, asksForChange);
  const here = bugs.filter((b) => b.names.some((n) => names.includes(n)) || speaksOf(b.clause, names));
  const [meant] = here.length > 0 ? here : bugs;
  if (!meant || meant.doubtful || (here.length > 0 ? here : bugs).length > 1) return undefined;
  if (here.length === 0 && (untold || !earlier.whole)) return undefined;
  return { rule: here.length > 0 ? "bug-described-earlier" : "only-bug-in-conversation", sentence: meant.sentence, source: meant.source };
}
