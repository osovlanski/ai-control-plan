import { describe, expect, it } from "vitest";
import { arcPath, arrange, GLOBE_FRAMES, GLOBE_TOP, GLOBE_WIDTH, globeFrame, nameBox, overlaps, readable, ringAngles, ringPoint, RINGS, SCENE_HEIGHT, shortest, type Box, type Ring, type Seat, type Sitter } from "./orbit-scene.js";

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
  const TRAVEL = 0.12;
  const sizes = [["wide desktop", 1400, 200], ["desktop", 1070, 200], ["tablet", 745, 200], ["phone", 390, 112]] as const;
  const crowds = [
    ["a full mix", [1, 0, 0, 1, 2, 2, 2, 2], 1], ["eight held", [1, 1, 1, 1, 1, 1, 1, 1], 0], ["eight finished", [2, 2, 2, 2, 2, 2, 2, 2], 0],
    ["eight running", [0, 0, 0, 0, 0, 0, 0, 0], 0], ["three that need you", [1, 1, 1, 0, 0, 0, 2, 2], 3],
  ] as const;
  const crowd = (rings: readonly Ring[], first: number, w: number, travel = 0): Sitter[] => {
    const angles = ringAngles(rings);
    return rings.map((ring, i) => ({ id: `m${i}`, ring, angle: angles[i]! + (ring === 0 ? travel : 0), speed: ring === 0 ? TRAVEL : 0,
      bead: i < first ? 0.294 : 0.21, w: w - (i % 3) * 20, h: w > 120 ? 26 : 20, first: i < first }));
  };
  const drawn = (s: Sitter, seat: Seat, scene: { w: number }, turn = 0) => {
    const p = ringPoint(s.ring, s.angle + seat.shift, turn);
    const r = s.bead * p.unit * scene.w;
    const n = nameBox(seat.side, r, s.w, s.h);
    return { front: p.front, bead: { x: p.x * scene.w - r, y: p.y * scene.w - r, w: 2 * r, h: 2 * r }, name: { ...n, x: p.x * scene.w + n.x, y: p.y * scene.w + n.y } };
  };
  const card = (scene: { w: number; h: number }): Box[] => scene.w === 1070 ? [{ x: scene.w - 110, y: scene.h * 0.3, w: 320, h: 200 }] : [];

  for (const [device, w, name] of sizes) it.each(crowds)(`all eight show at once, clear of each other and of every mission, on a ${device}: %s`, (_, rings, first) => {
    const scene = { w, h: w * SCENE_HEIGHT };
    // Wherever the scene was turned to, not only where it starts.
    for (const turn of [0, 0.9, 2.2, 3.6, 5.1]) {
      const list = crowd(rings, first, name);
      const seats = arrange(list, scene, turn, card(scene));
      const all = list.map(s => drawn(s, seats.get(s.id)!, scene, turn));
      expect(readable(all.map((d, i) => [`m${i}`, d.name] as const), scene, card(scene)).size).toBe(8);
      for (const [i, a] of all.entries()) for (const [j, b] of all.entries()) if (i !== j) expect(overlaps(a.name, b.bead), `name ${i} over mission ${j} at ${turn}`).toBe(false);
      // Making way never sends what needs you behind the globe.
      for (const d of all.slice(0, first)) expect(d.front).toBe(true);
    }
  });

  it.each(sizes)("stay readable while missions travel, on a %s", (_, w, name) => {
    const scene = { w, h: w * SCENE_HEIGHT };
    for (const [label, rings, first] of crowds) {
      if (!rings.some(ring => ring === 0)) continue;
      let seats = new Map<string, Seat>();
      const shifts = new Map<string, number>();
      let missing = 0;
      const frames = 600; // a minute, ten a second, as board/Orbit.tsx walks and looks ahead
      for (let f = 0; f < frames; f++) {
        const list = crowd(rings, first, name, (f / 10) * TRAVEL).map(s => ({ ...s, seat: seats.get(s.id) }));
        if (f % 8 === 0) seats = arrange(list, scene, 0, card(scene), [0, 0.8, 1.6, 2.4]);
        const names = list.map(s => {
          const to = seats.get(s.id)!;
          const now = shifts.get(s.id) ?? to.shift;
          const shift = now + shortest(to.shift - now) * (1 - Math.exp(-0.5));
          shifts.set(s.id, shift);
          return [s.id, drawn(s, { ...to, shift }, scene).name] as const;
        });
        missing += 8 - readable(names, scene, card(scene)).size;
      }
      expect(missing / (frames * 8), label).toBeLessThan(0.02);
    }
  });

  it("keep their seats while nothing is in the way, so nothing moves without a reason", () => {
    const scene = { w: 1070, h: 1070 * SCENE_HEIGHT };
    const list = crowd([1, 1, 2, 2], 1, 170);
    const seats = arrange(list, scene);
    const again = arrange(list.map(s => ({ ...s, seat: seats.get(s.id) })), scene);
    expect([...again]).toEqual([...seats]);
    // The one under the pointer keeps its place whatever the others do.
    const held = { ...list[0]!, held: true, seat: { shift: 0.3, side: "left" as const } };
    expect(arrange([held, ...list.slice(1)], scene).get("m0")!.shift).toBe(0.3);
  });

  it("never draw over each other: with no room at all the most important one stays", () => {
    const same = (id: string): [string, Box] => [id, { x: 100, y: 100, w: 80, h: 20 }];
    expect([...readable([same("first"), same("second")], { w: 400, h: 300 })]).toEqual(["first"]);
    expect(readable([["out", { x: 390, y: 100, w: 80, h: 20 }]], { w: 400, h: 300 }).size).toBe(0);
  });
});
