import { useEffect, useId, useState } from "react";
import type { VerificationView } from "../api.js";
import { VerificationChecks } from "../VerificationChecks.js";
import askPicture from "../assets/chapters/ask.webp";
import changePicture from "../assets/chapters/change.webp";
import checkPicture from "../assets/chapters/check.webp";
import failPicture from "../assets/chapters/fail.webp";
import lookPicture from "../assets/chapters/look.webp";
import runPicture from "../assets/chapters/run.webp";
import { Code, Row } from "./LiveSteps.js";
import { commandOf, pathParts, type Chapter, type ChapterId } from "./chapters.js";
import type { LiveStep } from "./live-steps.js";

export const PICTURE: Record<ChapterId, string> = { looked: lookPicture, changed: changePicture, ran: runPicture, checked: checkPicture, asked: askPicture, wrong: failPicture };
/** Rows drawn in one chapter; "Show steps" and Mission details hold the full record. */
const SHOWN = 40;

const More = ({ n }: { n: number }) => n > 0 ? <p className="chapter-more">{n} more in Show steps</p> : null;

function Looked({ chapter }: { chapter: Chapter }) {
  const read = chapter.read ?? [];
  const searches = chapter.steps.filter(s => s.kind === "search");
  // Some agents say that they read and not what.
  if (!read.length && !searches.length) return <Rows steps={chapter.steps} label="What it read" />;
  return <>
    {read.length > 0 && <ul className="chapter-files" aria-label="Files it read">{read.slice(0, SHOWN).map(path => {
      const { name, folder } = pathParts(path);
      return <li key={path} title={path}><bdi>{name}</bdi><small dir="ltr">{folder}</small></li>;
    })}</ul>}
    <More n={read.length - SHOWN} />
    {searches.length > 0 && <ul className="chapter-files" aria-label="Searches">{searches.slice(-SHOWN).map(s => <li key={s.id}><bdi>{s.title}</bdi></li>)}</ul>}
  </>;
}

/** Every changed file as two bars, lines added and lines removed, and the code of the one chosen. */
function Changed({ chapter }: { chapter: Chapter }) {
  const files = chapter.files ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const newest = chapter.steps.filter(s => s.path && s.state !== "failed").at(-1)?.path;
  const chosen = files.find(f => f.path === (picked ?? newest)) ?? files.at(-1);
  const most = Math.max(1, ...files.map(f => f.added + f.removed));
  const width = (n: number) => ({ width: `${(n / most) * 100}%` });
  const failed = chapter.steps.filter(s => s.state === "failed");
  return <>
    {files.length > 0 && <div className="chapter-bars" role="group" aria-label="Changed files">{files.slice(-SHOWN).map(f => {
      const { name } = pathParts(f.path);
      const made = f.steps.some(s => s.state === "done");
      // An agent can say that a file changed and not by how many lines.
      const counted = f.steps.some(s => s.added !== undefined);
      return <button key={f.path} type="button" aria-pressed={f === chosen} title={f.path} aria-label={!made ? `${name}, being edited` : counted ? `${name}, ${f.added} lines added, ${f.removed} removed` : `${name}, changed`} onClick={() => setPicked(f.path)}>
        <bdi>{name}</bdi>
        <span className="chapter-bar" aria-hidden="true"><i style={width(f.added)} /><u style={width(f.removed)} /></span>
        <small>{!made ? "Editing…" : counted ? `+${f.added} −${f.removed}` : ""}</small>
      </button>;
    })}</div>}
    {chosen?.steps.filter(s => s.block).slice(-5).reverse().map(s => <Code key={s.id} block={s.block!} />)}
    {failed.map(s => <p key={s.id} className="live-error" dir="auto">{s.title}{s.text ? `: ${s.text}` : ""}</p>)}
  </>;
}

/** A row's own words, or the command's first line where the agent gave none. */
export const named = (step: LiveStep): LiveStep => step.title === "Ran a command" && step.block ? { ...step, title: commandOf(step).split("\n")[0]! } : step;

/** Commands, checks and tools as rows; the newest one that has something to show is open. */
function Rows({ steps, label }: { steps: readonly LiveStep[]; label: string }) {
  const [flips, setFlips] = useState<Readonly<Record<string, boolean>>>({});
  const newest = steps.filter(s => s.block || s.text).at(-1)?.id;
  if (!steps.length) return null;
  return <>
    <ol className="chapter-rows" aria-label={label}>{steps.slice(-SHOWN).map(s => {
      const open = flips[s.id] ?? s.id === newest;
      return <Row key={s.id} step={named(s)} open={open} onFlip={() => setFlips(f => ({ ...f, [s.id]: !open }))} />;
    })}</ol>
    <More n={steps.length - SHOWN} />
  </>;
}

function Body({ chapter, verification }: { chapter: Chapter; verification: VerificationView | null }) {
  if (chapter.id === "looked") return <Looked chapter={chapter} />;
  if (chapter.id === "changed") return <Changed chapter={chapter} />;
  if (chapter.id === "asked") return <ul className="chapter-asked">{chapter.asked?.map(a => <li key={a.id}>
    <div className="chapter-ask"><p dir="auto">{a.title}</p>{a.answer && <span className={`chapter-answer is-${a.answer.tone}`}>{a.answer.label}</span>}</div>{a.note && <small dir="auto">{a.note}</small>}{a.subject && <pre className="shell-approval-subject" dir="ltr"><code>{a.subject}</code></pre>}
    {a.answer?.reply && <p className="chapter-reply" dir="auto">{a.answer.reply}</p>}</li>)}</ul>;
  return <>
    {chapter.id === "checked" && verification && <VerificationChecks verification={verification} />}
    <Rows steps={chapter.steps} label={chapter.name} />
  </>;
}

/** Every chapter at once, for the page that holds everything. */
export function OpenChapters({ chapters, verification }: { chapters: readonly Chapter[]; verification: VerificationView | null }) {
  if (!chapters.length) return null;
  return <div className="chapter-cards">{chapters.map(c => <section key={c.id} className={`chapter-card${c.bad ? " is-bad" : ""}`} aria-label={c.name}>
    <header><img src={c.id === "checked" && c.bad ? failPicture : PICTURE[c.id]} alt="" draggable={false} /><div><h2>{c.name}</h2><p>{c.sub}</p></div></header>
    <Body chapter={c} verification={verification} />
  </section>)}</div>;
}

/**
 * The work of a mission in a few glass chapters, one open at a time. While it runs that is the one being worked on,
 * and after it failed the one that says what went wrong; once it finished, or while it waits for you, all are folded,
 * so the answer or the question comes first. What you press stays open until you press it again, or until the
 * mission starts to wait for you or finishes.
 */
export function Chapters({ chapters, now, finished, pending, verification, onAsk }: {
  chapters: readonly Chapter[];
  /** The chapter to open unasked. */
  now: { id: ChapterId; live: string | null } | null;
  finished: boolean; pending: boolean; verification: VerificationView | null;
  /** "Needs you" goes to the request itself, which is never inside a chapter that could be folded away. */
  onAsk: () => void;
}) {
  const [picked, setPicked] = useState<ChapterId | "none" | null>(null);
  const id = useId();
  useEffect(() => setPicked(null), [finished, pending]);
  if (!chapters.length) return null;
  const working = pending ? null : now;
  const open = picked ?? working?.id ?? null;
  return <div className="chapters-box"><div className={chapters.some(c => c.id === open) ? "chapters has-open" : "chapters"} role="group" aria-label="What it did">
    {chapters.map(c => {
      const asks = c.id === "asked" && pending, isOpen = c.id === open && !asks, isNow = asks || c.id === working?.id;
      const sub = c.id === working?.id && working.live ? `${working.live}…` : c.sub;
      return <section key={c.id} className={`chapter${isOpen ? " is-open" : ""}${isNow ? " is-now" : ""}${c.bad ? " is-bad" : ""}`}>
        <button type="button" className="chapter-head" {...(asks ? {} : { "aria-expanded": isOpen, "aria-controls": isOpen ? `${id}-${c.id}` : undefined })}
          onClick={() => asks ? onAsk() : setPicked(isOpen ? "none" : c.id)}>
          <img src={c.id === "checked" && c.bad ? failPicture : PICTURE[c.id]} alt="" draggable={false} />
          <span><b>{c.name}</b> <small>{sub}</small></span>
        </button>
        {isOpen && <div className="chapter-body" id={`${id}-${c.id}`} role="region" aria-label={c.name}>
          <p className="chapter-sub" aria-hidden="true">{sub}</p>
          <Body chapter={c} verification={verification} />
        </div>}
      </section>;
    })}
  </div></div>;
}
