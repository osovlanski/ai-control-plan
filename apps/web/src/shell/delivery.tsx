/**
 * The delivery vocabulary shared by every surface that shows a session-addressed
 * message: the Shell transcript, the Shell composer and the Operator recovery
 * list.
 *
 * One rule governs all of it — the wording never runs ahead of the plane.
 * `queued` is not "sent", an unknown outcome is not "delivered", provider
 * receipt is claimed only where the plane recorded one, and
 * `manual_recovery_required` is named as the distinct thing it is rather than
 * being softened into "could not be confirmed". A message in that state is not
 * merely unconfirmed: the plane has decided it will not resend on its own,
 * which is a fact an operator has to act on.
 */
import { canCancelInput, canRetryInput } from "@agent-plane/core";
import { useState } from "react";
import { api, type SessionInput } from "../api.js";

/**
 * The plane refused to reconcile without a human. Set (as the row's `reason`)
 * when an attempt's outcome is unknown and the adapter declares neither receipt
 * lookup nor idempotent send, so a blind resend could deliver twice.
 *
 * Every other unresolved row carries its attempt's own diagnostic as `reason`
 * instead, which is why this is an equality test and not "has a reason".
 */
export function needsManualRecovery(input: SessionInput): boolean {
  return input.deliveryUnknown && input.reason === "manual_recovery_required";
}

/** Why a message waits or was refused, for the reasons a person actually meets. Anything else is shown as recorded. */
const PLAIN_REASON: Record<string, string> = {
  approval_pending: "until you answer the approval",
  quota_paused: "until the usage limit clears",
  session_completed: "the agent had already finished",
  session_failed: "the agent had already stopped",
  session_cancelled: "the mission was cancelled",
  provider_session_unavailable: "the agent had already finished",
  provider_session_ended_undelivered: "the agent finished before reading it",
  adapter_input_unsupported: "this agent can't take messages while it works",
};
// `session_completed:COMPLETED`: the part after the colon is the session state it was refused in.
const plainReason = (reason: string) => PLAIN_REASON[reason.split(":")[0]!] ?? reason;

/** The only truthful phrasing for each record the plane can return. */
export function deliveryLabel(input: SessionInput): string {
  switch (input.state) {
    case "queued":
      return input.reason ? `Waiting to send: ${plainReason(input.reason)}` : "Waiting to send";
    case "accepted":
      if (needsManualRecovery(input)) return "Can't confirm the agent got this";
      return input.deliveryUnknown ? "Sent. The agent hasn't confirmed it yet" : "Sending…";
    case "delivered":
      return "The agent got it";
    case "rejected":
      return `Not delivered: ${plainReason(input.reason ?? "refused")}`;
    case "expired":
      return "Not delivered: it waited too long";
  }
}

/** Existing Orbital state tones, reused so uncertainty never reads as success. */
export function deliveryTone(input: SessionInput): string {
  if (input.state === "delivered") return "tone-complete";
  if (input.state === "rejected" || input.state === "expired") return "tone-failed";
  if (needsManualRecovery(input)) return "tone-human";
  // Ordinary while the agent is inside a long step: neither a success nor an alarm.
  return input.state === "queued" || input.deliveryUnknown ? "tone-resource" : "tone-active";
}

/**
 * What an operator can do about it, in the plane's own terms. Only the manual
 * recovery case gets guidance, because it is the only one where doing nothing
 * leaves the record stuck for ever.
 */
export function deliveryGuidance(input: SessionInput): string | null {
  if (!needsManualRecovery(input)) return null;
  return "It isn't sent again on its own, because the agent could then get it twice.";
}

/**
 * The two explicit commands, mirroring the plane's own rules so the UI does not
 * offer a button the plane will refuse. A message with a live attempt offers
 * neither: its outcome is not yet known, and both commands would be a lie.
 */
/** The plane's own command rules (`@agent-plane/core`), so a button is never offered for a refusal. */
export function canCommandRetry(input: SessionInput): boolean {
  return canRetryInput(input.state, input.deliveryUnknown).allowed;
}

export function canCommandCancel(input: SessionInput): boolean {
  return canCancelInput(input.state).allowed;
}

/**
 * Runs one explicit command and reports whatever the plane now says is true.
 * A 409 carries the record's own reason for the refusal and is shown as-is,
 * never retried: it is a fact about the record, not a blip.
 */
export function useDeliveryCommand(onSettled: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (command: () => Promise<SessionInput>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await command();
      onSettled();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run: (command: () => Promise<SessionInput>) => void run(command) };
}

/** The state line, its tone and its recovery guidance. No layout of its own. */
export function DeliveryStatus({ input }: { input: SessionInput }) {
  const guidance = deliveryGuidance(input);
  return <>
    <p role="status" className={`delivery-state ${deliveryTone(input)}`}>{deliveryLabel(input)}</p>
    {guidance && <p className="delivery-guidance">{guidance}</p>}
  </>;
}

/** Exactly the commands the plane will accept for this record, and no others. */
export function DeliveryCommands({ input, busy, run }: {
  input: SessionInput; busy: boolean; run: (command: () => Promise<SessionInput>) => void;
}) {
  return <>
    {canCommandRetry(input) && <button className="btn" type="button" disabled={busy}
      onClick={() => run(() => api.retrySessionInput(input.id, input.version))}>{input.state === "rejected" ? "Send again" : "Check again"}</button>}
    {canCommandCancel(input) && <button className="btn" type="button" disabled={busy}
      onClick={() => run(() => api.cancelSessionInput(input.id, input.version))}>Cancel</button>}
  </>;
}
