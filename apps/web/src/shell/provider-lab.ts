/**
 * What the Lab says, in plain words. It words what the Plane already publishes (`GET /api/provider-lab/status`)
 * and lists the other studies, whose results have no read route. Nothing here reads or computes Lab state.
 */
import type { ProviderLabDecision, ProviderLabStatus } from "../api.js";

const BRANDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^gemini-/i, "Gemini"],
  [/^claude-/i, "Claude"],
  [/^(gpt-|o\d)/i, "OpenAI"],
  [/(^|\/)ergo/i, "Ergo"],
  [/^qwen/i, "Qwen"],
];

/** The brand a model ID belongs to. The exact model ID stays secondary detail. */
export function providerBrand(model: string): string {
  return BRANDS.find(([pattern]) => pattern.test(model))?.[1] ?? "Other model";
}

/** The most tries the schedule gives one model: `maxWindowsPerModel` in the API's `provider-lab/autopilot.ts`. */
export const LAB_TRIES = 6;
/** The schedule saves its state every day. Older than this, it does not run. */
const QUIET_MS = 2 * 86_400_000;

export interface LabStudy {
  id: string;
  name: string;
  /** One or two words under the tube. */
  sub: string;
  state: "collecting" | "passed" | "ended" | "elsewhere";
  asks: string;
  says: string;
  models: string;
  tries?: { counted: number; putOff: number };
  /** The study is open and its schedule reported lately. */
  moving?: boolean;
  /** What blocks a recommendation, in the study's own words. */
  why?: readonly string[];
  /** Where the results are, for a study this Plane does not read. */
  at?: { label: string; href: string };
}

const DOCS = "https://github.com/osovlanski/ai-control-plan/blob/main/docs";
export const LAB_RUNBOOK = `${DOCS}/provider-lab.md`;

/** Studies whose results this Plane does not serve. Static text: it says where they are and claims nothing about them. */
export const LAB_ELSEWHERE: readonly LabStudy[] = [
  {
    id: "gemini-by-hand", name: "Gemini", sub: "By hand", state: "elsewhere",
    asks: "Can it tell what kind of work a mission is?", says: "These runs were started by hand, outside the schedule.",
    models: "gemini-3.5-flash-lite, gemini-3.6-flash", at: { label: "The evidence file on GitHub", href: `${DOCS}/provider-lab/evidence.md` },
  },
  {
    id: "ergo", name: "Ergo", sub: "Amazon", state: "elsewhere",
    asks: "Does it write code as well as Codex?", says: "It was compared with Codex on the same coding work.",
    models: "amazon/ergo-1.0 (OpenRouter), global.amazon.ergo-1.0 (Bedrock)", at: { label: "The Ergo report on GitHub", href: `${DOCS}/provider-lab/ergo-direct.md` },
  },
  {
    id: "ollama", name: "Ollama", sub: "On a Mac", state: "elsewhere",
    asks: "Can a small model on your own Mac sort missions, also in Hebrew?", says: "The results stay on the Mac that ran it.",
    models: "qwen3:4b", at: { label: "How to run it, on GitHub", href: `${LAB_RUNBOOK}#ollama-classification-benchmark-on-a-personal-mac` },
  },
  {
    id: "jev", name: "Jev", sub: "TypeSafe", state: "elsewhere",
    asks: "Can it judge which of an agent’s steps are risky?", says: "It judges single steps. It does not run missions.",
    models: "jev-1.16", at: { label: "The project log on GitHub", href: `${DOCS}/project-memory-log.md` },
  },
];

const many = (n: number, one: string) => `${n} ${n === 1 ? one : one === "try" ? "tries" : `${one}s`}`;

/** What came out of a scheduled study, from its saved counts alone. */
export function studySays({ status, attempts, evidenceCount: counted, deferredCount: putOff }: ProviderLabDecision): string {
  if (!attempts) return "No try yet.";
  if (status === "recommend") return `It passed, on ${many(counted, "try")} that counted.`;
  if (!counted) return `${attempts === 1 ? "The only try was" : `All ${attempts} tries were`} put off, so there is nothing to judge by${status === "eligible" ? " yet" : ""}.`;
  const sum = `${many(counted, "try")} counted${putOff ? `, ${putOff} put off` : ""}.`;
  return status === "concluded" ? `${sum} It did not pass.` : sum;
}

/** "Gemini 3.6 Flash" for gemini-3.6-flash, so that two models of one brand read apart. */
const fullName = (model: string) => model.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");

/** Every study on the rack: the scheduled ones in the Plane's order, then those kept elsewhere. */
export function labStudies(status: ProviderLabStatus | null, now = Date.now()): LabStudy[] {
  const decisions = status?.state === "available" ? status.decisions : [];
  const moving = !!status?.updatedAt && now - Date.parse(status.updatedAt) < QUIET_MS;
  const brands = decisions.map((d) => providerBrand(d.model));
  return [...decisions.map((d, i): LabStudy => {
    const state = d.status === "recommend" ? "passed" : d.status === "concluded" ? "ended" : "collecting";
    return {
      id: d.model, state, moving: state === "collecting" && moving,
      name: brands.filter((b) => b === brands[i]).length > 1 ? fullName(d.model) : brands[i]!,
      sub: state === "passed" ? "Passed" : state === "ended" ? "Ended" : moving ? `Try ${Math.min(d.attempts + 1, LAB_TRIES)} of ${LAB_TRIES}` : "Not moving",
      asks: "Can it tell what kind of work a mission is, within 6 seconds?",
      says: studySays(d), models: d.model, why: d.blockers, tries: { counted: d.evidenceCount, putOff: d.deferredCount },
    };
  }), ...LAB_ELSEWHERE];
}

/** The Lab's one sentence. A failed read never says that nothing is going on. */
export function labHeadline(status: ProviderLabStatus | null, failed: boolean, now = Date.now()): string {
  if (failed) return "The Lab can’t be read.";
  if (!status) return "Reading the Lab…";
  const studies = labStudies(status, now).filter((s) => s.state !== "elsewhere");
  if (!studies.length) return "No study is scheduled.";
  const say = (n: number, end: string) => `${n === 1 ? "One study" : `${n} studies`} ${end}.`;
  const passed = studies.filter((s) => s.state === "passed").length;
  const moving = studies.filter((s) => s.moving).length;
  const open = studies.filter((s) => s.state === "collecting").length;
  if (passed) return say(passed, "passed");
  if (moving) return say(moving, moving === 1 ? "is running" : "are running");
  if (open) return say(open, "stopped before the end");
  return say(studies.length, studies.some((s) => s.tries?.counted) ? "ended without a pass" : "ended without an answer");
}

/**
 * Where the liquid stands in the tube's picture, in percent from its top, for a share of the scale. The pictures are
 * 320 by 960, seen from 9 degrees above (`apps/web/orbit/tubes.py`); the scale takes 86% of the inside.
 */
export const tubeTop = (share: number) => 91.6 - 81.7 * .86 * Math.max(0, Math.min(1, share));

/** What a screen reader hears for one tube. */
export const tubeLabel = (s: LabStudy) => s.tries
  ? `${s.name}, ${s.sub}. ${s.tries.counted} of ${LAB_TRIES} tries counted, ${s.tries.putOff} put off`
  : `${s.name}, ${s.sub}. Its results are kept elsewhere`;
