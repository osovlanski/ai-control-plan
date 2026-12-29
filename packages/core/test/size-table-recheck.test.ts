import { describe, expect, it } from "vitest";
import { recheckSizeTable, SIZE_TABLE_CHECK_DAYS, SIZE_TABLE_CHECKS, type SizeTableEvidence } from "../src/index.js";

const daysAfter = (harness: string, days: number) => new Date(Date.parse(`${SIZE_TABLE_CHECKS[harness]!.on}T00:00:00Z`) + days * 86_400_000);
const CLAUDE = SIZE_TABLE_CHECKS["claude-code"]!.models;
const CODEX = SIZE_TABLE_CHECKS.codex!.models;
const claude = (over: Partial<SizeTableEvidence> = {}): SizeTableEvidence => ({ listed: ["opus", "sonnet", "haiku"], accountList: false, latest: {}, served: [], ...over });
/** An account whose whole list is known, with every row seen running on its checked model. */
const codex = (over: Partial<SizeTableEvidence> = {}): SizeTableEvidence => ({
  listed: ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"], accountList: true,
  latest: { small: { served: CODEX.small }, normal: { served: CODEX.normal }, hard: { served: CODEX.hard } }, served: Object.values(CODEX), ...over,
});
const read = (harness: string, evidence: SizeTableEvidence[], days = 1) => {
  const rows = recheckSizeTable(harness, evidence, daysAfter(harness, days))!.rows;
  return Object.fromEntries(rows.map((r) => [r.size, { recheck: r.recheck.map((x) => (x.model ? `${x.reason}:${x.model}` : x.reason)), unknown: r.unknown }]));
};
const CLEAN = { recheck: [], unknown: [] };

describe("which rows of a size table need a new check", () => {
  it("marks nothing when nothing changed", () => {
    expect(read("codex", [codex()])).toEqual({ small: CLEAN, normal: CLEAN, hard: CLEAN });
  });

  it("marks a name that moved to another model, on its own row alone", () => {
    const got = read("claude-code", [claude({ latest: { small: { served: "claude-sonnet-5-7" }, normal: { served: CLAUDE.normal } }, served: ["claude-sonnet-5-7", CLAUDE.normal] })]);
    expect(got.small!.recheck).toEqual(["served-model-changed:claude-sonnet-5-7"]); // said once, not also as a newer version
    expect(got.normal).toEqual({ recheck: [], unknown: ["newer-version"] });
    expect(got.hard).toEqual({ recheck: [], unknown: ["served-model", "newer-version", "still-offered"] });
  });

  it("marks a move that only one of two assistants shows", () => {
    const got = read("claude-code", [claude({ latest: { small: { served: CLAUDE.small } } }), claude({ latest: { small: { served: "claude-sonnet-5-5" } } })]);
    expect(got.small!.recheck).toEqual(["served-model-changed:claude-sonnet-5-5"]);
  });

  it("does not call a release date or the long-context mark another model", () => {
    for (const served of [`${CLAUDE.small}-20261220`, `${CLAUDE.small}[1m]`, CLAUDE.small.toUpperCase()]) {
      expect(read("claude-code", [claude({ latest: { small: { served } }, served: [served] })]).small, served).toEqual({ recheck: [], unknown: ["newer-version"] });
    }
  });

  it("does not learn a model from an answer without a version", () => {
    for (const served of ["sonnet", "sonnet[1m]"]) {
      expect(read("claude-code", [claude({ latest: { small: { served } }, served: [served] })]).small, served).toEqual({ recheck: [], unknown: ["served-model", "newer-version"] });
    }
  });

  it("marks a newer version of the same line, also when only a run shows it", () => {
    const got = read("codex", [codex({ listed: ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-sol", "gpt-6.10-sol", "gpt-7-astra", "gpt-6.1-sol", "gpt-7-sol-mini"] })]);
    expect(got).toEqual({ small: CLEAN, normal: { recheck: ["newer-version-offered:gpt-6.10-sol"], unknown: [] }, hard: { recheck: ["newer-version-offered:gpt-6.10-sol"], unknown: [] } });
    expect(read("claude-code", [claude({ served: ["claude-opus-6-20270101"] })]).hard!.recheck).toEqual(["newer-version-offered:claude-opus-6"]);
  });

  it("says unknown when no list shows the account's models", () => {
    expect(read("codex", [codex({ accountList: false })]).normal).toEqual({ recheck: [], unknown: ["newer-version"] });
    expect(read("codex", [codex({ listed: ["default"], accountList: false, latest: {}, served: [] })]).normal).toEqual({ recheck: [], unknown: ["served-model", "newer-version", "still-offered"] });
    expect(read("codex", []).small).toEqual({ recheck: [], unknown: ["served-model", "newer-version", "still-offered"] });
  });

  it("marks a model that left the list, or that the account refused", () => {
    expect(read("codex", [codex({ listed: ["gpt-6.2-sol"] })])).toEqual({ small: { recheck: ["model-gone"], unknown: [] }, normal: CLEAN, hard: CLEAN });
    expect(read("codex", [codex({ listed: ["gpt-6.2-sol"] }), codex()]).small).toEqual(CLEAN); // another assistant still lists it
    expect(read("codex", [codex({ listed: [] })]).small!.recheck).toEqual(["model-gone"]); // an account that offers nothing
    expect(read("codex", [codex({ latest: { small: { refused: true } } })]).small).toEqual({ recheck: ["model-gone"], unknown: ["served-model"] });
  });

  it("marks every row of a check over 60 days old", () => {
    expect(read("codex", [codex()], SIZE_TABLE_CHECK_DAYS).small).toEqual(CLEAN);
    expect(read("codex", [codex()], SIZE_TABLE_CHECK_DAYS + 1)).toEqual(Object.fromEntries(["small", "normal", "hard"].map((s) => [s, { recheck: ["check-too-old"], unknown: [] }])));
  });

  it("has nothing to say about a harness without a table", () => {
    for (const harness of ["cursor", "constructor"]) expect(recheckSizeTable(harness, [], new Date())).toBeUndefined();
  });
});
