import { useId, useState } from "react";
import type { TaskEvent } from "../api.js";
import { agentName, approvalAsk, askedQuestions, type AskedQuestion } from "./chat-turn.js";
import { RichText } from "./RichText.js";

/** What a person sends back: yes or no, the reply to a question, or yes from now on in this run. */
export interface ApprovalAnswer {
  approved: boolean;
  answers?: string[];
  remember?: boolean;
}

export type Rememberable = "command" | "edits" | null | undefined;

interface Props {
  event: Pick<TaskEvent, "summary" | "payload"> | undefined;
  assistantId: string | null | undefined;
  /** What the plane says "always" would cover here. Nothing: no such button. */
  rememberable?: Rememberable;
  busy: boolean;
  onAnswer: (answer: ApprovalAnswer) => void;
}

/** What the agent waits for: a question to answer, or one action to allow. Never raw tool data. */
export function ApprovalCard({ event, assistantId, rememberable, busy, onAnswer }: Props) {
  const questions = askedQuestions(event);
  if (questions) return <QuestionCard who={agentName(assistantId)} questions={questions} busy={busy} onAnswer={onAnswer} />;
  const ask = approvalAsk(event, assistantId);
  const who = agentName(assistantId);
  return <>
    <strong className="ask-title">{ask.title}</strong>
    {ask.note && <p className="ask-note" dir="auto">{ask.note}</p>}
    {ask.plan && <div className="ask-plan"><RichText text={ask.plan} /></div>}
    {ask.subject && <pre className="shell-approval-subject" dir="ltr"><code>{ask.subject}</code></pre>}
    <div className="ask-actions">
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => onAnswer({ approved: true })}>Approve</button>
      {rememberable && <button type="button" className="btn" disabled={busy} onClick={() => onAnswer({ approved: true, remember: true })}>
        {rememberable === "edits" ? "Always allow file edits" : "Always allow this command"}</button>}
      <button type="button" className="btn btn-danger" disabled={busy} onClick={() => onAnswer({ approved: false })}>Deny</button>
    </div>
    <p className="ask-hint">{rememberable && "“Always” lasts until this run ends. "}If you deny, {who} is told no.</p>
  </>;
}

interface Draft { picked: string[]; own: string }

function QuestionCard({ who, questions, busy, onAnswer }: { who: string; questions: AskedQuestion[]; busy: boolean; onAnswer: Props["onAnswer"] }) {
  const [drafts, setDrafts] = useState<Draft[]>(() => questions.map(() => ({ picked: [], own: "" })));
  const answers = drafts.map(answerText);
  const ready = answers.every(Boolean);
  const change = (i: number, next: Draft) => setDrafts(rows => rows.map((row, at) => (at === i ? next : row)));
  return <form className="ask-questions" onSubmit={e => { e.preventDefault(); if (ready && !busy) onAnswer({ approved: true, answers }); }}>
    <strong className="ask-title">{questions.length === 1 ? `${who} has a question for you` : `${who} has ${questions.length} questions for you`}</strong>
    {questions.map((q, i) => <Question key={i} question={q} draft={drafts[i]!} busy={busy} onChange={next => change(i, next)} />)}
    <div className="ask-actions">
      <button type="submit" className="btn btn-primary" disabled={busy || !ready}>{questions.length === 1 ? "Send answer" : "Send answers"}</button>
      <button type="button" className="btn" disabled={busy} onClick={() => onAnswer({ approved: false })}>Skip</button>
    </div>
    <p className="ask-hint">If you skip, {who} is told that you did not answer.</p>
  </form>;
}

/** Several choices read as the CLI writes them: "Unit tests, Browser tests". */
const answerText = (d: Draft) => [...d.picked, d.own.trim()].filter(Boolean).join(", ");

function Question({ question, draft, busy, onChange }: { question: AskedQuestion; draft: Draft; busy: boolean; onChange: (next: Draft) => void }) {
  const id = useId();
  const { multiSelect } = question;
  const pick = (label: string) => onChange(multiSelect
    ? { ...draft, picked: question.options.map(o => o.label).filter(l => (l === label) !== draft.picked.includes(l)) }
    : { picked: [label], own: "" });
  return <fieldset className="ask-question" disabled={busy}>
    <legend dir="auto">{question.question}</legend>
    {multiSelect && <p className="ask-hint">You can choose more than one.</p>}
    {question.options.map((o, n) => {
      const picked = draft.picked.includes(o.label);
      return <label key={n} className={picked ? "ask-option is-picked" : "ask-option"}>
        <input type={multiSelect ? "checkbox" : "radio"} name={id} checked={picked} onChange={() => pick(o.label)} />
        <span dir="auto"><b>{o.label}</b>{o.description && <small>{o.description}</small>}
          {picked && o.preview && <pre className="shell-approval-subject" dir="auto">{o.preview}</pre>}</span>
      </label>;
    })}
    <textarea dir="auto" rows={1} maxLength={3_000} value={draft.own} aria-label={`Your own answer: ${question.question}`} placeholder={multiSelect ? "Add your own answer" : "Or write your own answer"}
      onChange={e => onChange({ picked: multiSelect ? draft.picked : [], own: e.target.value })} />
  </fieldset>;
}

export interface RememberedApproval { requestId: string; kind: Rememberable; event: Props["event"] }

/** What runs without asking now, and the way back. Nothing on screen while there is nothing to take back. */
export function RememberedApprovals({ items, busy, onForget }: { items: RememberedApproval[]; busy: boolean; onForget: (requestId: string) => void }) {
  if (items.length === 0) return null;
  return <ul className="ask-remembered" aria-label="Always allowed in this run">
    {items.map(({ requestId, kind, event }) => {
      const what = kind === "edits" ? "File edits" : approvalAsk(event, null).subject ?? "One command";
      return <li key={requestId}><span>Always allowed in this run: {kind === "edits" ? what : <code dir="ltr">{what}</code>}</span>
        <button type="button" disabled={busy} aria-label={`Ask me again: ${what}`} onClick={() => onForget(requestId)}>Ask me again</button></li>;
    })}
  </ul>;
}
