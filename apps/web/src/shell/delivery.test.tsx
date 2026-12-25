/**
 * The delivery vocabulary and the composer that uses it.
 *
 * Two invariants: the composer is unchanged while the capability is off, and no
 * surface's wording ever claims more than the plane recorded — which is why
 * `manual_recovery_required` is named rather than softened.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionInput } from "../api.js";
import { FollowUpComposer } from "./FollowUpComposer.js";
import {
  canCommandCancel, canCommandRetry, deliveryGuidance, deliveryLabel, deliveryTone, needsManualRecovery,
} from "./delivery.js";

const input = (over: Partial<SessionInput> = {}): SessionInput => ({
  id: "msg_1", sessionId: "run_1", taskId: "AG-1", clientMessageId: "c1", text: "hi",
  state: "queued", reason: null, deliveryUnknown: false, generation: 1, version: 1,
  createdAt: "2026-09-20T09:00:00.000Z", updatedAt: "2026-09-20T09:00:00.000Z",
  providerReceipt: null, ...over,
});

describe("follow-up composer and delivery vocabulary", () => {
  it.each([["off", false, "run_1"], ["on with no session", true, undefined]] as const)(
    "draws one line and no input when the capability is %s", (_, enabled, sessionId) => {
      const html = renderToStaticMarkup(<FollowUpComposer enabled={enabled} sessionId={sessionId} />);
      expect(html).toContain("You can write again when the agent finishes.");
      expect(html).toContain("shell-followup-off");
      expect(html).not.toContain("<textarea");
      expect(html).not.toContain("Send");
    });

  it("offers the chat's own composer for the live session, and no internal ids", () => {
    const html = renderToStaticMarkup(<FollowUpComposer enabled sessionId="run_1" />);
    expect(html).toContain("Reply to the agent");
    expect(html).toContain('aria-label="Send"');
    expect(html).not.toContain("run_1");
  });

  it("shows no delivery state of its own — the list above owns it", () => {
    const html = renderToStaticMarkup(<FollowUpComposer enabled sessionId="run_1"
      inputs={[input({ state: "accepted", deliveryUnknown: true, reason: "manual_recovery_required" })]} />);
    expect(html).not.toContain("confirm");
    expect(html).not.toContain("Check again");
  });

  it("never renders an unconfirmed delivery as sent", () => {
    expect(deliveryLabel(input({ state: "queued", reason: "approval_pending" })))
      .toBe("Waiting to send: until you answer the approval");
    expect(deliveryLabel(input({ state: "accepted" }))).toBe("Sending…");
    expect(deliveryLabel(input({ state: "accepted", deliveryUnknown: true })))
      .toBe("Sent. The agent hasn't confirmed it yet");
    expect(deliveryLabel(input({ state: "rejected", reason: "session_completed:COMPLETED" })))
      .toBe("Not delivered: the agent had already finished");
    // A reason nobody translated is shown as recorded, never hidden.
    expect(deliveryLabel(input({ state: "rejected", reason: "something_new" }))).toBe("Not delivered: something_new");
    expect(deliveryLabel(input({ state: "expired" }))).toBe("Not delivered: it waited too long");
  });

  it("names manual recovery instead of softening it into an unconfirmed send", () => {
    const stuck = input({ state: "accepted", deliveryUnknown: true, reason: "manual_recovery_required" });
    expect(needsManualRecovery(stuck)).toBe(true);
    expect(deliveryLabel(stuck)).toBe("Can't confirm the agent got this");
    // The tone that means "a person is needed", not the one that means success.
    expect(deliveryTone(stuck)).toBe("tone-human");
    expect(deliveryGuidance(stuck)).toContain("isn't sent again on its own");
    // Every OTHER unresolved row carries its attempt's diagnostic as `reason`,
    // so the verdict is an equality test and never "has a reason".
    const unknown = input({ state: "accepted", deliveryUnknown: true, reason: "fake acknowledgement lost in transport" });
    expect(needsManualRecovery(unknown)).toBe(false);
    expect(deliveryGuidance(unknown)).toBeNull();
    expect(deliveryLabel(unknown)).toBe("Sent. The agent hasn't confirmed it yet");
  });

  it("never tones an unsettled record as delivered", () => {
    expect(deliveryTone(input({ state: "delivered" }))).toBe("tone-complete");
    expect(deliveryTone(input({ state: "rejected" }))).toBe("tone-failed");
    expect(deliveryTone(input({ state: "expired" }))).toBe("tone-failed");
    expect(deliveryTone(input({ state: "queued" }))).toBe("tone-resource");
    expect(deliveryTone(input({ state: "accepted" }))).toBe("tone-active");
    expect(deliveryTone(input({ state: "accepted", deliveryUnknown: true }))).toBe("tone-resource");
  });

  it("claims provider receipt only when the plane recorded one", () => {
    const delivered = input({
      state: "delivered",
      providerReceipt: { reference: "fake-receipt-1", ackLevel: "provider-accepted", at: "2026-09-20T09:00:01.000Z" },
    });
    expect(deliveryLabel(delivered)).toBe("The agent got it");
  });

  it("offers the explicit commands only where the plane accepts them", () => {
    // Mirrors the plane's own rules, so the UI never offers a button that will
    // come back 409. A live attempt offers neither: its outcome is unknown.
    expect(canCommandRetry(input({ state: "rejected" }))).toBe(true);
    expect(canCommandRetry(input({ state: "accepted", deliveryUnknown: true }))).toBe(true);
    expect(canCommandRetry(input({ state: "accepted" }))).toBe(false);
    expect(canCommandRetry(input({ state: "queued" }))).toBe(false);
    expect(canCommandCancel(input({ state: "queued" }))).toBe(true);
    for (const state of ["accepted", "delivered", "rejected", "expired"] as const) {
      expect(canCommandCancel(input({ state }))).toBe(false);
    }
  });
});
