/**
 * `price-normalization-v2` (model split slice 2c): the K13 cost prior is log-scaled between $0.10 and
 * $50 per Mtok at the 0.9/0.1 input/output mix, so models a price tier apart are told apart.
 */
import { describe, expect, it } from "vitest";
import { COST_FLOOR_USD_PER_MTOK, COST_REFERENCE_MIX, COST_SCALE_USD_PER_MTOK, PRICE_NORMALIZATION_VERSION, normalizePrice } from "../src/modules/model-selection.js";

const blended = (input: number, output: number) => COST_REFERENCE_MIX.input * input + COST_REFERENCE_MIX.output * output;

describe("price-normalization-v2", () => {
  it("is versioned and clamps at both ends", () => {
    expect(PRICE_NORMALIZATION_VERSION).toBe("price-normalization-v2");
    expect(normalizePrice(COST_FLOOR_USD_PER_MTOK)).toBe(1);
    expect(normalizePrice(0)).toBe(1);
    expect(normalizePrice(COST_SCALE_USD_PER_MTOK)).toBe(0);
    expect(normalizePrice(500)).toBe(0);
    expect(normalizePrice(-1)).toBeUndefined();
    expect(normalizePrice(Number.NaN)).toBeUndefined();
  });

  it("gives every halving of price the same step", () => {
    const step = normalizePrice(5)! - normalizePrice(10)!;
    expect(normalizePrice(1)! - normalizePrice(2)!).toBeCloseTo(step, 12);
  });

  it("separates the 2026-12 Claude list prices that v1 put within 0.11 of each other", () => {
    const opus = normalizePrice(blended(4, 20))!;
    const sonnet = normalizePrice(blended(2, 10))!;
    const haikuUpper = normalizePrice(blended(0.5, 2.5))!;
    const haikuLower = normalizePrice(blended(0.1, 0.5))!;
    expect(opus).toBeCloseTo(0.352, 3);
    expect(sonnet).toBeCloseTo(0.464, 3);
    expect(haikuUpper).toBeCloseTo(0.687, 3);
    expect(haikuLower).toBeCloseTo(0.946, 3);
    expect(haikuUpper - opus).toBeGreaterThan(0.3);
  });
});
