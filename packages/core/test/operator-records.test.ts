import { describe, expect, it } from "vitest";
import {
  isOperatorTarget, isOperatorObservation, isOperatorTrial, isOperatorProposal, operatorEvidence,
} from "../src/operator-records.js";
import { fakeOperatorRecords } from "./fixtures/operator-records.js";

const { target, verified, advertised, blocked, denied, trial, proposal } = fakeOperatorRecords();
const now = Date.parse(verified.observedAt);

describe("Operator V2 internal records", () => {
  it("round trips sanitized records and rejects unexpected fields", () => {
    for (const [validate, record] of [
      [isOperatorTarget, target], [isOperatorObservation, verified], [isOperatorObservation, advertised],
      [isOperatorObservation, blocked], [isOperatorObservation, denied], [isOperatorTrial, trial],
      [isOperatorProposal, proposal],
    ] as const) {
      const copy = JSON.parse(JSON.stringify(record));
      expect(copy).toEqual(record);
      expect(validate(copy)).toBe(true);
      expect(validate({ ...copy, token: "FAKE-key-not-real" })).toBe(false);
      expect(validate({ ...copy, version: 2 })).toBe(false);
      expect(validate(null)).toBe(false);
    }
    expect(isOperatorObservation({ ...verified, target: { ...target, email: "x@example.org" } })).toBe(false);
    expect(isOperatorTarget({ ...target, loginRevision: "Bearer FAKE-key-not-real" })).toBe(false);
  });

  it("distinguishes advertised access from a blocked launch", () => {
    expect(operatorEvidence(advertised.target, [advertised, blocked], now, null)).toBe("unknown");
    expect(operatorEvidence(blocked.target, [advertised, blocked], now, null)).toBe("blocked");
    for (const source of ["cli-cache", "manifest", "catalog"]) {
      expect(isOperatorObservation({ ...verified, source })).toBe(false);
    }
    expect(isOperatorObservation({ ...blocked, blockers: [] })).toBe(false);
    expect(isOperatorObservation({ ...verified, blockers: ["auth"] })).toBe(false);
  });

  it.each(Object.keys(target))("invalidates evidence after a change to %s", key => {
    const changes = { ...target, version: 2, workspace: "other", provider: "openai", assistantId: "second",
      accountGroup: "group-b", accountKind: "api", runAs: "plane", selector: "sonnet",
      loginRevision: "login-2", runtimeRevision: "2.1.335" };
    const other = { ...target, [key]: changes[key as keyof typeof changes] };
    expect(operatorEvidence(target, [{ ...verified, target: other }], now, null)).toBe("unknown");
  });

  it("enforces a half-open freshness interval and rejects invalid clocks", () => {
    expect(operatorEvidence(target, [verified], now, null)).toBe("verified");
    for (const clock of [now - 1, Date.parse(verified.expiresAt), NaN]) {
      expect(operatorEvidence(target, [verified], clock, null)).toBe("unknown");
    }
    for (const expiresAt of ["invalid", verified.observedAt, "2026-02-30T12:00:00.000Z"]) {
      expect(isOperatorObservation({ ...verified, expiresAt })).toBe(false);
    }
  });

  it("honors current denials and blocks regardless of order or other accounts", () => {
    for (const rows of [[verified, denied], [denied, verified]]) {
      expect(operatorEvidence(target, rows, now, null)).toBe("denied");
    }
    const other = { ...target, accountGroup: "group-b" };
    const rows = [verified, { ...denied, target: other }];
    expect(operatorEvidence(target, rows, now, null)).toBe("verified");
    expect(operatorEvidence(other, rows, now, null)).toBe("denied");
    expect(operatorEvidence(target, [verified, { ...blocked, target }], now, null)).toBe("blocked");
  });

  it("requires explicit runtime evidence for a non-default effort", () => {
    const row = { ...verified, supportedEfforts: ["high"], effortSource: "runtime" };
    expect(operatorEvidence(target, [verified], now, "high")).toBe("effort-unverified");
    expect(operatorEvidence(target, [{ ...row, effortSource: "advertised" }], now, "high")).toBe("effort-unverified");
    expect(operatorEvidence(target, [row], now, "high")).toBe("verified");
    expect(operatorEvidence(target, [row], now, "medium")).toBe("effort-unverified");
  });

  it("preserves missing measurements and distinguishes reported effort", () => {
    expect(isOperatorTrial({ ...trial, requestedEffort: "medium", reportedEffort: null })).toBe(true);
    expect(isOperatorTrial({ ...trial, costUsd: { value: 0, provenance: "reported" } })).toBe(true);
    for (const change of [{ tokens: -1 }, { latencyMs: Infinity }, { costUsd: 0 },
      { quotaUsedPercent: { value: 101, provenance: "measured" } }, { verification: "unknown" }]) {
      expect(isOperatorTrial({ ...trial, ...change })).toBe(false);
    }
    for (const outcome of ["failed", "denied", "skipped", "timed-out"]) {
      expect(isOperatorTrial({ ...trial, outcome, verification: "unknown" })).toBe(true);
    }
  });

  it("requires approval references and keeps alternatives in scope", () => {
    expect(isOperatorProposal({ ...proposal, state: "approved" })).toBe(false);
    expect(isOperatorProposal({ ...proposal, state: "approved", approvalRef: "approval-1" })).toBe(true);
    expect(isOperatorProposal({ ...proposal, evidenceIds: [] })).toBe(false);
    expect(isOperatorProposal({ ...proposal, alternatives: [{ target: advertised.target, effort: null }] })).toBe(false);
  });
});

it("scopes extended context to exact Claude targets without widening resolved IDs", () => {
  const extended = { ...target, provider: "anthropic", selector: "fable[1m]" };
  expect(isOperatorTarget(extended)).toBe(true);
  expect(isOperatorTarget({ ...extended, provider: "openai" })).toBe(false);
  for (const selector of ["fable[1m][1m]", "haiku[1m]", "gpt-6[1m]", "default[1m]", "opus[1m]/other"]) {
    expect(isOperatorTarget({ ...extended, selector })).toBe(false);
  }
  expect(isOperatorTrial({ ...trial, target: extended, resolvedModel: "fable[1m]" })).toBe(false);
  expect(operatorEvidence(extended, [{ ...verified, target: { ...extended, selector: "fable" } }], now, null))
    .toBe("unknown");
});
