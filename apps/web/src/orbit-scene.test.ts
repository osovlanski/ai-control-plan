import { describe, expect, it } from "vitest";
import { arcPath, GLOBE_FRAMES, GLOBE_TOP, GLOBE_WIDTH, globeFrame, overlaps, placeLabels, RINGS, ringAngles, ringPoint, SCENE_HEIGHT, type LabelRequest, type Ring } from "./orbit-scene.js";

const around = Array.from({ length: 72 }, (_, i) => (i * Math.PI) / 36);
const rings = RINGS.map((_, i) => i as Ring);

describe("the Orbit scene", () => {
  it("keeps every ring and the missions on it inside the scene, however far it is turned", () => {
    for (const ring of rings) for (const turn of around) for (const a of around) {
      const p = ringPoint(ring, a, turn);
      // A mission that needs a person is drawn larger, and those wait on the middle ring.
      const bead = 0.21 * p.unit * (ring === 1 ? 1.4 : 1);
      expect(p.x - bead).toBeGreaterThan(0);
      expect(p.x + bead).toBeLessThan(1);
      expect(p.y - bead).toBeGreaterThan(0);
      expect(p.y + bead).toBeLessThan(SCENE_HEIGHT);
    }
  });

  it("never lets a ring cut through the globe: what is behind it is behind, what is in front is in front", () => {
    const middle = [0.5, GLOBE_TOP + GLOBE_WIDTH / 2] as const;
    for (const ring of rings) for (const a of around) {
      const p = ringPoint(ring, a);
      // Level with the middle of the globe, where a point changes side, a ring is already clear of the glass.
      if (Math.abs(p.unit - ringPoint(0, 0).unit) < 0.002) expect(Math.hypot(p.x - middle[0], p.y - middle[1])).toBeGreaterThan(GLOBE_WIDTH / 2);
    }
  });

  it("turns the scene as one piece: a full turn ends where it began", () => {
    for (const ring of rings) {
      const [a, b] = [ringPoint(ring, 1), ringPoint(ring, 1, 2 * Math.PI)];
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(1e-9);
      expect(ringPoint(ring, 1, 1).x).not.toBeCloseTo(a.x, 2);
    }
  });

  it("draws each ring in two parts that meet, one behind the globe and one in front", () => {
    for (const ring of rings) {
      const { back, front } = arcPath(ring, 0, 2 * Math.PI);
      expect(back).toMatch(/^M[\d.]+ [\d.]+L/);
      expect(front).toMatch(/^M[\d.]+ [\d.]+L/);
      expect(back.split("L").length + front.split("L").length).toBeGreaterThanOrEqual(98);
    }
  });

  it("shows the two nearest pictures of the globe, and wraps at both ends of the turn", () => {
    expect(globeFrame(0)).toEqual({ frame: 0, next: 1, mix: 0 });
    const half = globeFrame((Math.PI / GLOBE_FRAMES) * 3);
    expect(half.frame).toBe(1);
    expect(half.mix).toBeCloseTo(0.5, 6);
    expect(globeFrame(-0.01)).toMatchObject({ frame: GLOBE_FRAMES - 1, next: 0 });
  });
});

describe("where missions sit", () => {
  const bead = 0.21;
  it.each([
    ["eight held", [1, 1, 1, 1, 1, 1, 1, 1]],
    ["eight finished", [2, 2, 2, 2, 2, 2, 2, 2]],
    ["a mix", [1, 1, 0, 0, 1, 2, 2, 2]],
    ["mostly history", [1, 0, 2, 2, 2, 2, 2, 2]],
  ] as const)("still missions never cover each other: %s", (_, list) => {
    const angles = ringAngles(list);
    const still = list.flatMap((ring, i) => (ring === 0 ? [] : [ringPoint(ring, angles[i]!)]));
    for (const [i, a] of still.entries()) for (const b of still.slice(i + 1))
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(bead * (a.unit + b.unit));
  });

  it("puts the first held missions, the ones that need you, in front of the globe", () => {
    const list: Ring[] = [1, 1, 1, 0, 2];
    const angles = ringAngles(list);
    const held = angles.slice(0, 3).map(a => ringPoint(1, a));
    for (const p of held) expect(p.front).toBe(true);
    expect(ringAngles(list)).toEqual(angles); // an index, not a moment: the same list gives the same places
  });

  it("spreads work in motion evenly, so two of them never meet", () => {
    const angles = ringAngles([0, 0, 0]);
    expect(angles[1]! - angles[0]!).toBeCloseTo((2 * Math.PI) / 3, 9);
    expect(angles[2]! - angles[1]!).toBeCloseTo((2 * Math.PI) / 3, 9);
  });
});

describe("mission names on the scene", () => {
  const scene = { w: 900, h: 520 };
  const label = (id: string, x: number, y: number, over: Partial<LabelRequest> = {}): LabelRequest => ({ id, x, y, r: 16, w: 160, h: 26, ...over });

  it("never overlap, wherever the missions are; the first ones in the list win", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const at = (n: number) => ((Math.sin(seed * 12.9898 + n * 78.233) * 43758.5453) % 1 + 1) % 1;
      const wanted = Array.from({ length: 8 }, (_, i) => label(`m${i}`, at(i) * scene.w, at(i + 20) * scene.h));
      const boxes = [...placeLabels(wanted, scene).values()];
      for (const [i, a] of boxes.entries()) {
        expect(a.x >= 0 && a.y >= 0 && a.x + a.w <= scene.w && a.y + a.h <= scene.h).toBe(true);
        for (const b of boxes.slice(i + 1)) expect(overlaps(a, b)).toBe(false);
      }
    }
    const crowded = placeLabels(["first", "second", "third", "fourth", "fifth", "sixth"].map(id => label(id, 450, 260)), scene);
    expect(crowded.has("first")).toBe(true);
    expect(crowded.has("sixth")).toBe(false);
  });

  it("stay clear of the card, and of other missions where there is room", () => {
    const card = { x: 480, y: 0, w: 420, h: 520 };
    expect(placeLabels([label("a", 440, 260)], scene, [], [card]).get("a")!.side).toBe("left");
    const bead = { x: 330, y: 240, w: 40, h: 40 };
    expect(placeLabels([label("a", 300, 260)], scene, [bead]).get("a")!.side).toBe("left");
  });

  it("keep their side while it still fits, so a moving name does not jump", () => {
    expect(placeLabels([label("a", 400, 260, { side: "below" })], scene).get("a")!.side).toBe("below");
    expect(placeLabels([label("a", 400, 496, { side: "below" })], scene).get("a")!.side).toBe("right");
  });
});
