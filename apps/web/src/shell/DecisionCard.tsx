import { useId, useState, type ReactNode } from "react";
import { ApiError, api, failureText, type TaskDetail } from "../api.js";
import { startAnyway } from "../HeldPart.js";
import { agentName } from "./chat-turn.js";
import { composerKey } from "../chat-send.js";
import type { FinishedResult, Pause } from "./mission-decision.js";

/** What the plane said, or that this device was never allowed to decide. */
const refusal = (error: unknown) => error instanceof ApiError && error.status === 403 ? "this device may not decide here. Open the mission on your computer." : failureText(error);

/**
 * A finished result that came back to you, at the end of its chat: why, what the agent said, and your two answers.
 * Accept closes the mission as it is; a fix goes back to the same work. The record keeps both, and the checks stay failed.
 */
export function DecisionCard({ taskId, result, reply, onChanged }: { taskId: string; result: FinishedResult; reply: ReactNode; onChanged: () => void }) {
  const [note, setNote] = useState("");
  const [sent, setSent] = useState<"accept" | "fix" | null>(null);
  const [error, setError] = useState("");
  const id = useId();
  const who = agentName(result.assistantId);
  const send = async (kind: "accept" | "fix") => {
    setSent(kind); setError("");
    // It stays sent after a yes: the mission's own state then takes this card away.
    try { await (kind === "accept" ? api.acceptResult(taskId, result.runId) : api.fixResult(taskId, result.runId, note.trim())); onChanged(); }
    catch (e) { setSent(null); setError(`Nothing changed: ${refusal(e)}`); onChanged(); }
  };
  const ready = !!note.trim() && !sent;
  return <section className="decision shell-approval" role="group" aria-label="Your decision">
    <strong className="ask-title">{result.title}</strong>
    {result.checks.length > 0 && <ul className="decision-checks" aria-label="Checks that did not pass">{result.checks.map((c, i) =>
      <li key={i}><b dir="auto">{c.name}</b>{c.said && c.said !== c.name && <span dir="auto">{c.said}</span>}</li>)}</ul>}
    {reply && <div className="decision-reply" role="group" tabIndex={0} aria-label={`What ${who} said`}>{reply}</div>}
    <form onSubmit={e => { e.preventDefault(); if (ready) void send("fix"); }}>
      <label htmlFor={id}>Something to fix?</label>
      <textarea id={id} dir="auto" rows={1} value={note} disabled={!!sent} maxLength={5_000} placeholder={`Tell ${who} what to change`} onChange={e => setNote(e.target.value)}
        onKeyDown={e => { if (composerKey({ key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing }) === "send") { e.preventDefault(); if (ready) void send("fix"); } }} />
      <div className="ask-actions">
        <button type="button" className={note.trim() ? "btn" : "btn btn-primary"} disabled={!!sent} onClick={() => void send("accept")}>{sent === "accept" ? "Accepting…" : "Accept"}</button>
        <button type="submit" className={note.trim() ? "btn btn-primary" : "btn"} disabled={!ready}>{sent === "fix" ? "Sending…" : "Ask for a fix"}</button>
      </div>
    </form>
    <p className="ask-hint">Accept marks it done and keeps a note that its checks did not pass. A fix continues the same work and uses quota.</p>
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}

const STEP: Record<"retry" | "again" | "restart" | "handoff", [label: string, busy: string]> = {
  retry: ["Try again", "Starting…"],
  again: ["Try again", "Starting…"], restart: ["Restart it", "Restarting…"], handoff: ["Continue with another agent", "Starting…"],
};

/** A mission that stopped with no result to decide on: why, and the one step that moves it on. */
export function PauseNote({ task, pause, href, onChanged }: { task: Pick<TaskDetail, "id" | "runs">; pause: Pause; href: string; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { step } = pause;
  const go = async (what: keyof typeof STEP) => {
    setBusy(true); setError("");
    try { await (what === "retry" ? api.start(task.id) : what === "again" ? startAnyway(task.id) : what === "restart" ? api.restart(task.id) : api.handoff(task.id)); onChanged(); }
    catch (e) { setBusy(false); setError(`Not started: ${refusal(e)}`); onChanged(); }
  };
  // A part that never ran has nobody to hand over from.
  const [label, working] = step && step in STEP ? step === "handoff" && !task.runs.length ? ["Start it anyway", "Starting…"] : STEP[step as keyof typeof STEP] : [];
  return <div className="shell-chat-paused tone-human" role="group" aria-label="Why it stopped">
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 7v6M12 17h.01M21 12a9 9 0 1 1-18 0a9 9 0 0 1 18 0" /></svg>
    <div><p role="status"><b>{pause.lead}</b> {pause.rest}</p>
      <div className="ask-actions">
        {label && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void go(step as keyof typeof STEP)}>{busy ? working : label}</button>}
        {(step === "compare" || step === "details") && <a className="btn btn-primary" href={href}>{step === "compare" ? "Compare the results" : "See the budget"}</a>}
      </div>
      {error && <p className="error" role="alert">{error}</p>}</div>
  </div>;
}
