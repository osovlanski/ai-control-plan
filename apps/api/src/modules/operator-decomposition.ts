import { DEFAULT_MAX_SUBTASKS } from "./subtasks.js";

const order = { code: 0, tests: 1, review: 2, docs: 3 };
type Phase = keyof typeof order;
interface Step {
  id: Phase;
  goal: string;
  dependsOn: Phase[];
  verification: string;
  readOnly: boolean;
}

const checks = {
  code: "Typecheck the change and verify the requested behavior",
  tests: "Run the focused regression tests",
  review: "Report findings against the diff without making edits",
  docs: "Check the text names the change and matches the diff",
};

/**
 * The routing profile each phase is scored under (D2 default, 2026-12-23). One profile for every
 * part made the K13 weights almost identical, so the model choice was close to a coin toss.
 */
export const PHASE_PROFILES = {
  code: "best-quality", tests: "auto", review: "auto", docs: "lowest-tokens",
} as const satisfies Record<Phase, string>;

function phase(clause: string): Phase | null {
  if (/^(?:(?:add|write|create) (?:regression |unit |integration )?tests?\b|(?:הוסף|כתוב|צור) (?:בדיקות|טסטים)(?: |$))/i.test(clause)) return "tests";
  if (/^(?:review |סקור |בצע סקירה |בצע ריוויו )\S/i.test(clause)) return "review";
  if (/^(?:(?:write|update|draft) (?:a |an |the )?(?:short |brief )?(?:release notes?|changelog(?: entry)?|docs|documentation|readme)\b|(?:כתוב|עדכן) (?:הערת שחרור|הערות שחרור|תיעוד|את התיעוד)(?: |$))/i.test(clause)) return "docs";
  if (/^(?:implement|build|improve|fix|refactor|שפר|תקן|ממש|בנה) \S/i.test(clause)) return "code";
  return null;
}

/** Only a forward sequence of explicit imperatives. Never infer paths or authorization from prose. */
export function decomposePrompt(prompt: string, cap = DEFAULT_MAX_SUBTASKS) {
  if (!Number.isInteger(cap) || cap < 1 || cap > 100) throw new Error("Invalid child cap");
  const summary = prompt.trim();
  const single = (reason: string) => ({ summary, steps: [] as Step[], reason });
  if (!summary) throw new Error("Expected a prompt");
  if (summary.length > 4096 || !/^[a-zA-Zא-ת0-9 ,;.-]+$/.test(summary) ||
      /\b(?:not|never|without|except|if|unless|or|before|after|until|skip|avoid)\b|(?:^| )ו?(?:לא|אל|בלי|ללא|אם|או|לפני|אחרי|למעט)(?: |$)/i.test(summary)) {
    return single("unsupported");
  }
  const clauses = summary.replace(/\.$/, "").replace(/ +/g, " ").split(/[,;.] ?| (?:and (?:then )?|then |ואז |ו(?=[א-ת]))/i);
  const steps: Step[] = [];
  for (const raw of clauses) {
    const goal = raw.trim().replace(/^(?:and |then |ואז |ו(?=[א-ת]))/i, "");
    const id = phase(goal);
    if (!id) return single("unsupported");
    const previous = steps.at(-1);
    if (previous?.id === "code" && id === "code") {
      previous.goal += ", " + goal;
      continue;
    }
    if (previous && order[id] <= order[previous.id]) {
      return single("ambiguous-order");
    }
    steps.push({ id, goal, verification: checks[id], dependsOn: previous ? [previous.id] : [], readOnly: id === "review" });
  }
  if (steps.length > cap) return single("child-cap");
  if (steps.length < 2) return single("single-phase");
  return { summary, steps, reason: "ordered-phases" };
}

/** Supply the recognized imperative to the English task-kind classifier. Preserve
 * the actual user goal for display and leave the parent and checklist unchanged. */
export function phaseIntent(id: Phase, goal: string) {
  return ({ code: "Implement ", tests: "Add tests ", review: "Review ", docs: "Write docs " })[id] + goal;
}
