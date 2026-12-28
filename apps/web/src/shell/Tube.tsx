import { useRef, useState, type KeyboardEvent } from "react";
import thinkPicture from "../assets/chapters/think.webp";
import { duration } from "../mission-tiles.js";
import { Row } from "./LiveSteps.js";
import { PICTURE, named } from "./Chapters.js";
import { chapterOf, stepTimes } from "./chapters.js";
import type { LiveStep } from "./live-steps.js";

const KEYS: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/**
 * Every step in the exact order it happened, as one glass tube: a piece for a step, as long as the step took. A short
 * step keeps a width that a finger can meet, so a long mission is wider than the page and the tube scrolls. The
 * chosen step is told below it. One Tab stop: the arrow keys go along it, like the buttons do.
 */
export function Tube({ steps, end }: { steps: readonly LiveStep[]; end: string | number }) {
  const [picked, setPicked] = useState<string | null>(null);
  const line = useRef<HTMLDivElement>(null);
  if (!steps.length) return null;
  const times = stepTimes(steps, end);
  const at = steps.findIndex(s => s.id === picked), chosen = steps[at];
  const total = times.reduce((sum, t) => sum + t.ms, 0);
  const go = (to: number, focus: boolean) => {
    const step = steps[Math.max(0, Math.min(steps.length - 1, to))]!;
    setPicked(step.id);
    const piece = line.current?.children[steps.indexOf(step)] as HTMLElement | undefined;
    piece?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (focus) piece?.focus({ preventScroll: true });
  };
  const onKey = (e: KeyboardEvent) => {
    const to = e.key === "Home" ? 0 : e.key === "End" ? steps.length - 1 : KEYS[e.key] ? Math.max(0, at) + KEYS[e.key]! : null;
    if (to === null) return;
    e.preventDefault();
    go(to, true);
  };
  return <section className="tube" aria-label="Every step in order">
    <div ref={line} className="tube-line" role="group" aria-label="Steps" onKeyDown={onKey}>{times.map(({ step, ms }, i) => {
      const chapter = chapterOf(step), look = step.state === "failed" ? "wrong" : chapter ?? "thought";
      return <button key={step.id} type="button" className={`tube-step is-${look}${step.state === "working" ? " is-working" : ""}`} style={{ flexGrow: Math.max(1, ms) }}
        tabIndex={i === Math.max(0, at) ? 0 : -1} aria-pressed={step === chosen}
        aria-label={`Step ${i + 1} of ${steps.length}: ${named(step).title}${ms ? `, ${duration(ms)}` : ""}`}
        onClick={() => setPicked(step === chosen ? null : step.id)}>
        <img src={look === "thought" ? thinkPicture : PICTURE[look]} alt="" draggable={false} /><i /></button>;
    })}</div>
    <div className="tube-said">
      <p className="tube-where">{chosen ? `Step ${at + 1} of ${steps.length}${times[at]!.ms ? ` · ${duration(times[at]!.ms)}` : ""}` : `${steps.length} ${steps.length === 1 ? "step" : "steps"}${total ? ` in ${duration(total)}` : ""}`}</p>
      <div className="tube-go">
        <button type="button" className="btn" disabled={at <= 0} onClick={() => go(at - 1, false)}>Previous</button>
        <button type="button" className="btn" disabled={at === steps.length - 1} onClick={() => go(at + 1, false)}>{chosen ? "Next" : "Go through them"}</button>
      </div>
      {chosen && <ol className="chapter-rows" aria-label="The chosen step"><Row step={named(chosen)} open onFlip={() => setPicked(null)} /></ol>}
    </div>
  </section>;
}
