/**
 * Replying to the agent while it works. It looks and types like the chat composer; what differs is where the
 * message goes: to the running session, through the plane's durable input ledger.
 *
 *  1. With the capability off (the default) or no session to reply to, no input is drawn. One line says when
 *     the person can write again.
 *  2. The box empties as soon as the plane holds the message, not when the agent confirms it, which can take
 *     minutes. From then on the message and its delivery belong to the list above, which reads the plane.
 *  3. Until the plane is known to hold it, the text stays and a second press sends the SAME client message
 *     id, so a lost answer can never produce a second message.
 *  4. While the mission runs and the box is empty, Send is Stop. It ends the whole mission, so it asks for a
 *     second press; that also makes a double click on Send harmless, since Stop takes its place.
 */
import { useEffect, useId, useState } from "react";
import { api, failureText, type SessionInput } from "../api.js";
import { composerKey } from "../chat-send.js";

const newClientMessageId = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `cmid-${Date.now()}-${Math.random().toString(36).slice(2)}`;

interface Draft { id: string; text: string; phase: "editing" | "sending"; error?: string }
const empty = (): Draft => ({ id: newClientMessageId(), text: "", phase: "editing" });

/** How long the first press on Stop waits for the second. */
const STOP_CONFIRM_MS = 4_000;

function StopButton({ taskId, onStopped }: { taskId: string; onStopped?: () => void }) {
  const [phase, setPhase] = useState<"idle" | "confirm" | "stopping">("idle");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (phase !== "confirm") return;
    const timer = setTimeout(() => setPhase("idle"), STOP_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [phase]);
  const press = async () => {
    setError(null);
    if (phase === "idle") { setPhase("confirm"); return; }
    setPhase("stopping");
    // It stays "stopping" after a yes: the mission's own state then takes this button away.
    try { await api.cancel(taskId); onStopped?.(); } catch (err) { setError(failureText(err)); setPhase("idle"); }
  };
  const label = phase === "confirm" ? "Press again to stop" : phase === "stopping" ? "Stopping…" : "Stop";
  return <>
    {error && <span className="error shell-stop-text" role="alert">Not stopped: {error}</span>}
    {phase !== "idle" && <span className="shell-stop-text" role="status">{label}</span>}
    <button className="shell-composer-icon shell-stop" type="button" aria-label={label} title={phase === "idle" ? "Stop the mission" : label}
      data-confirm={phase === "confirm" || undefined} disabled={phase === "stopping"} onClick={() => void press()}>
      <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="1.5" /></svg>
    </button>
  </>;
}

export function FollowUpComposer({ enabled, sessionId, stopTaskId, inputs = [], onSent, onStopped }: {
  enabled: boolean; sessionId?: string; inputs?: readonly SessionInput[]; onSent?: () => void;
  /** The mission Stop ends, while there is something to stop. */
  stopTaskId?: string; onStopped?: () => void;
}) {
  const [draft, setDraft] = useState(empty);
  const inputId = useId();
  // The plane has this one: its answer to the send may still be minutes away, but the next message can start.
  const recorded = inputs.some(row => row.clientMessageId === draft.id);
  useEffect(() => { if (recorded) setDraft(empty()); }, [recorded]);

  if (!enabled || !sessionId) {
    return <div className="shell-followup-off fine-print"><p role="note">You can write again when the agent finishes.</p>
      {stopTaskId && <StopButton taskId={stopTaskId} onStopped={onStopped} />}</div>;
  }

  const sending = draft.phase === "sending";
  const submit = async () => {
    const { id, text } = draft;
    if (!text.trim() || sending) return;
    setDraft({ id, text, phase: "sending" });
    // An answer only speaks for the message it belongs to; the box may already hold the next one.
    const settle = (next: () => Draft) => setDraft(now => now.id === id ? next() : now);
    try {
      await api.sendSessionInput(sessionId, { clientMessageId: id, text });
      settle(empty);
      onSent?.();
    } catch (err) {
      settle(() => ({ id, text, phase: "editing", error: failureText(err) }));
    }
  };

  return <div className="shell-dock shell-thread-dock"><form className="shell-composer shell-composer-thread" aria-label="Reply to the agent"
    onSubmit={e => { e.preventDefault(); void submit(); }}>
    <label className="shell-goal-label" htmlFor={inputId}>Reply to the agent</label>
    <div className="shell-composer-pill">
      <textarea dir="auto" id={inputId} rows={1} value={draft.text} disabled={sending} placeholder="Reply while it works…"
        // An edit after a failed send is a different message: the plane refuses one id with two texts.
        onChange={e => { const text = e.currentTarget.value; setDraft(now => ({ id: now.error ? newClientMessageId() : now.id, text, phase: "editing" })); }}
        onKeyDown={e => {
          const action = composerKey({ key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing });
          if (action === "send") { e.preventDefault(); void submit(); }
        }} />
      <div className="shell-composer-tools"><span className="shell-auto">Goes to the running agent</span>
      {stopTaskId && !draft.text.trim() ? <StopButton taskId={stopTaskId} onStopped={onStopped} />
        : <button className="shell-composer-icon shell-send" type="submit" aria-label="Send" title="Send (Enter)" disabled={sending || !draft.text.trim()}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 19V5m-6 6 6-6 6 6" /></svg>
        </button>}</div>
    </div>
    {draft.error && <p className="error" role="alert">Not confirmed: {draft.error} Press Send again; it can't arrive twice.</p>}
  </form></div>;
}
