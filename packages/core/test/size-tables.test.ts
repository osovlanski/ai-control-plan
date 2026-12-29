import { describe, expect, it } from "vitest";
import { SIZE_TABLE_CHECKS, SIZE_TABLES, TASK_SIZES } from "../src/index.js";

describe("the check beside each size table", () => {
  it("covers every table, and names an exact model for every row", () => {
    expect(Object.keys(SIZE_TABLE_CHECKS)).toEqual(Object.keys(SIZE_TABLES));
    for (const [harness, check] of Object.entries(SIZE_TABLE_CHECKS)) {
      expect(new Date(`${check.on}T00:00:00Z`).toISOString().slice(0, 10)).toBe(check.on);
      expect(check.source).not.toBe("");
      for (const size of TASK_SIZES) {
        expect(check.models[size], `${harness} ${size}`).toMatch(/\d/); // an id with its version, never a moving alias
        const { model } = SIZE_TABLES[harness]![size];
        if (model && /\d/.test(model)) expect(check.models[size]).toBe(model);
      }
    }
  });
});
