/**
 * The Orbit scene: where the rings and the missions are on screen. Pure functions; board/Orbit.tsx
 * only draws what they return. The camera is the one the globe was rendered with
 * (orbit/globe.py), so a mission always sits on its ring and passes behind the glass correctly.
 *
 * Lengths are in the scene's own units (the globe's radius is 1.36). A point on screen is a
 * fraction of the scene's width in both directions: x is 0..1 and y is 0..SCENE_HEIGHT.
 */
export type Ring = 0 | 1 | 2;
type Point = [number, number, number];

const RAD = Math.PI / 180;
const CAMERA = { distance: 9.2, elevation: 24 * RAD, fov: 37 * RAD };
/** The rendered picture is .72 of its width; this much of it is empty sky above the rings. */
const SKY = 0.112;
const FOCAL = 0.5 / Math.tan(CAMERA.fov / 2);
export const SCENE_HEIGHT = 0.612;

/** The globe's picture: a square, this wide, around the middle of the scene. */
const GLOBE_RADIUS = 1.36;
const GLOBE_MARGIN = 1.03;
export const GLOBE_FRAMES = 48;
export const GLOBE_WIDTH = (2 * GLOBE_RADIUS * GLOBE_MARGIN * FOCAL) / CAMERA.distance;
export const GLOBE_TOP = 0.36 - SKY - GLOBE_WIDTH / 2;

/** Radius and tilt (degrees around x and y). In motion, held, settled. */
export const RINGS: ReadonlyArray<readonly [number, number, number]> = [[1.78, 9, 0], [2.2, -6, 11], [2.66, 4, -9]];

export interface Placed {
  x: number;
  y: number;
  /** Screen size of one scene unit at this depth. */
  unit: number;
  /** In front of the globe's middle (true) or behind it. */
  front: boolean;
}

function project([x, y, z]: Point): Placed {
  const near = -y * Math.cos(CAMERA.elevation) + z * Math.sin(CAMERA.elevation);
  const up = y * Math.sin(CAMERA.elevation) + z * Math.cos(CAMERA.elevation);
  const unit = FOCAL / (CAMERA.distance - near);
  return { x: 0.5 + x * unit, y: 0.36 - SKY - up * unit, unit, front: near > 0 };
}

/** The point at angle `a` on a ring, after the whole scene was turned by `turn`. */
export function ringPoint(ring: Ring, a: number, turn = 0): Placed {
  const [radius, tiltX, tiltY] = RINGS[ring]!;
  const [cx, sx, cy, sy] = [Math.cos(tiltX * RAD), Math.sin(tiltX * RAD), Math.cos(tiltY * RAD), Math.sin(tiltY * RAD)];
  const x = radius * Math.cos(a);
  const y = radius * Math.sin(a);
  const [px, py, pz] = [x * cy + y * sx * sy, y * cx, -x * sy + y * sx * cy];
  return project([px * Math.cos(turn) - py * Math.sin(turn), px * Math.sin(turn) + py * Math.cos(turn), pz]);
}

/** SVG viewBox units per scene width. */
export const VIEW = 1000;
const at = (p: Placed) => `${(p.x * VIEW).toFixed(1)} ${(p.y * VIEW).toFixed(1)}`;

/** An arc of a ring, split into what passes behind the globe and what passes in front of it. */
export function arcPath(ring: Ring, from: number, to: number, turn = 0, steps = 96): { back: string; front: string } {
  const out = { back: "", front: "" };
  let previous = ringPoint(ring, from, turn);
  let last = "";
  for (let i = 1; i <= steps; i++) {
    const next = ringPoint(ring, from + ((to - from) * i) / steps, turn);
    const side = previous.front ? "front" : "back";
    out[side] += `${last === side ? "" : `M${at(previous)}`}L${at(next)}`;
    last = side;
    previous = next;
  }
  return out;
}

/** Which globe picture shows at an angle, the next one, and how far between the two (0..1). */
export function globeFrame(angle: number): { frame: number; next: number; mix: number } {
  const full = ((angle / (2 * Math.PI)) % 1 + 1) % 1 * GLOBE_FRAMES;
  const frame = Math.floor(full) % GLOBE_FRAMES;
  return { frame, next: (frame + 1) % GLOBE_FRAMES, mix: full - Math.floor(full) };
}

/** The angle nearest the viewer, where the first held or settled mission of a ring goes, and the step between them. */
const FRONT = [4.1, 5.2, 4.05] as const;
const STEP = [Infinity, 0.62, 0.4] as const;

/**
 * Angles for the missions of each ring, in list order. An angle is an index, never a forecast.
 * Missions in motion are spread evenly and travel; the others stay where they are put, from the
 * front outwards, so what needs you is never behind the globe.
 */
export function ringAngles(rings: readonly Ring[]): number[] {
  const seen = [0, 0, 0];
  return rings.map(ring => {
    const i = seen[ring]!++;
    const total = rings.filter(r => r === ring).length;
    if (ring === 0) return FRONT[0] + (i * 2 * Math.PI) / total;
    const step = Math.min(STEP[ring], (2 * Math.PI) / total);
    return FRONT[ring] + (i % 2 ? -1 : 1) * Math.ceil(i / 2) * step;
  });
}

/** Where a name stands beside its mission. "below-right" hangs below, starting at the bead and going right. */
export type Side = "right" | "left" | "below" | "above" | "below-right" | "below-left" | "above-right" | "above-left";
export interface Box { x: number; y: number; w: number; h: number }
/** How far along its ring a mission stepped aside, in radians, and where its name stands. */
export interface Seat { shift: number; side: Side }
export interface Sitter {
  id: string;
  ring: Ring;
  /** Its own place on the ring, and how fast it travels from there (radians a second). */
  angle: number;
  speed: number;
  /** Radius of the bead in scene units, and size of the name in pixels. */
  bead: number;
  w: number; h: number;
  /** Must stay in front of the globe. */
  first?: boolean;
  /** Under the pointer or the keyboard: only its name may change side. */
  held?: boolean;
  /** Where it sits now. */
  seat?: Seat | undefined;
}
const SIDES: readonly Side[] = ["right", "left", "below", "above", "below-right", "below-left", "above-right", "above-left"];
const GAP = 5;
export const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** The name's box for a bead with its middle at 0,0 and radius `r`. */
export function nameBox(side: Side, r: number, w: number, h: number): Box {
  if (side === "right") return { x: r + GAP, y: -h / 2, w, h };
  if (side === "left") return { x: -r - GAP - w, y: -h / 2, w, h };
  const x = side.endsWith("-right") ? -r : side.endsWith("-left") ? r - w : -w / 2;
  return { x, y: side.startsWith("below") ? r + GAP : -r - GAP - h, w, h };
}

const TURN = 2 * Math.PI;
/** An angle as the shortest way round, -PI..PI. */
export const shortest = (a: number) => a - TURN * Math.round(a / TURN);
const SHIFTS = Array.from({ length: 49 }, (_, i) => ((i - 24) * Math.PI) / 24);
/** Room kept between two names, in pixels. */
const ROOM = 4;
const covered = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const outside = (a: Box, scene: { w: number; h: number }, edge = 0) => { const out = a.w * a.h - covered(a, { x: edge, y: edge, w: scene.w - 2 * edge, h: scene.h - 2 * edge }); return out < 0.5 ? 0 : out; };

/**
 * Seats every mission so that no name covers another name, a mission or the card. A mission moves
 * along its own ring only, as little as it can, and stays where it is while that still works. Names
 * of missions on the move are checked ahead at `times` (seconds), so others make way in time.
 * The first in the list matter most. Cost first, then distance: with no perfect answer it returns the
 * least covered one.
 */
export function arrange(sitters: readonly Sitter[], scene: { w: number; h: number }, turn = 0, blocked: readonly Box[] = [], times: readonly number[] = [0]): Map<string, Seat> {
  type Spot = { bead: Box; name: Box; own: number };
  type Option = Seat & { spots: Spot[]; base: number; hidden: number };
  const optionsOf = (s: Sitter, stay = false): Option[] => {
    const from = s.seat?.shift ?? 0;
    const shifts = s.held || stay ? [from] : [from, ...SHIFTS.filter(x => Math.abs(shortest(x - from)) > 0.02)];
    return shifts.flatMap(shift => {
      const at = times.map(t => ringPoint(s.ring, s.angle + shift + s.speed * t, turn));
      const hidden = s.speed ? 0 : at[0]!.front ? 0 : s.first ? 4000 : 6;
      const beads = at.map(p => { const r = s.bead * p.unit * scene.w; return { x: p.x * scene.w - r, y: p.y * scene.w - r, w: 2 * r, h: 2 * r }; });
      const under = beads.reduce((n, b) => n + blocked.reduce((m, box) => m + covered(b, box), 0), 0);
      return SIDES.filter(side => !stay || side === s.seat?.side).map((side): Option => {
        const spots = beads.map(bead => {
          const box = nameBox(side, bead.w / 2, s.w, s.h);
          const name = { ...box, x: bead.x + bead.w / 2 + box.x, y: bead.y + bead.h / 2 + box.y };
          const own = 200 * Math.min(1, outside(name, scene, ROOM)) + outside(name, scene, ROOM) + blocked.reduce((n, b) => n + (overlaps(name, b) ? 200 + covered(name, b) : 0), 0);
          return { bead, name, own };
        });
        return {
          shift, side, spots, hidden: hidden + under,
          base: hidden + under + SIDES.indexOf(side) * 0.4 + 5 * Math.abs(shift) + (s.seat ? 6 * Math.abs(shortest(shift - from)) + (side === s.seat.side ? 0 : 4) : 0),
        };
      });
    });
  };
  const between = (a: Spot, b: Spot) => {
    const wide = { x: a.name.x - ROOM, y: a.name.y - ROOM, w: a.name.w + 2 * ROOM, h: a.name.h + 2 * ROOM };
    return (overlaps(wide, b.name) ? 300 + covered(wide, b.name) : 0) + (overlaps(a.name, b.bead) ? 150 + covered(a.name, b.bead) : 0)
      + (overlaps(b.name, a.bead) ? 150 + covered(b.name, a.bead) : 0) + (overlaps(a.bead, b.bead) ? 80 + covered(a.bead, b.bead) : 0);
  };
  // Nothing in the way of anything: everyone keeps their seat, and there is nothing to work out.
  if (sitters.every(s => s.seat)) {
    const now = sitters.map(s => optionsOf(s, true)[0]!);
    const clear = now.every((a, i) => a.hidden < 100 && a.spots.every((spot, t) => spot.own === 0 && now.every((b, j) => j <= i || between(spot, b.spots[t]!) === 0)));
    if (clear) return new Map(sitters.map(s => [s.id, s.seat!]));
  }
  const all = sitters.map(s => optionsOf(s));
  const chosen: Array<Option | undefined> = sitters.map((seated, i) => seated.seat && all[i]!.find(o => o.shift === seated.seat!.shift && o.side === seated.seat!.side));
  const costOf = (option: Option, i: number, limit: number) => {
    let cost = option.base;
    for (let t = 0; t < times.length && cost < limit; t++) {
      cost += option.spots[t]!.own;
      for (let j = 0; j < chosen.length && cost < limit; j++) if (j !== i && chosen[j]) cost += between(option.spots[t]!, chosen[j]!.spots[t]!);
    }
    return cost;
  };
  const last = sitters.map((_, i) => sitters.length - 1 - i);
  /** Moves one at a time to its best seat until nobody gains. After the first round what matters least makes way first. */
  const settle = (order: readonly number[]) => {
    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      for (const i of pass ? last : order) {
        let best = chosen[i];
        let least = best ? costOf(best, i, Infinity) : Infinity;
        for (const option of all[i]!) {
          const cost = costOf(option, i, least);
          if (cost < least - 0.01) { best = option; least = cost; }
        }
        if (best !== chosen[i]) { chosen[i] = best; changed = true; }
      }
      if (!changed) return;
    }
  };
  const crowded = () => chosen.reduce((n, option, i) => n + costOf(option!, i, Infinity), 0);
  settle(sitters.every(one => one.seat) ? last : [...last].reverse());
  // Still in each other's way: that was a corner. Seat them again from an empty scene, starting with another one.
  // Not while work travels: a small touch now is better than everyone changing places.
  let least = crowded();
  for (let start = 0; start < sitters.length && least > 150 && times.length === 1; start++) {
    const before = [...chosen];
    chosen.fill(undefined);
    settle(last.map((_, i) => last[(i + start) % last.length]!));
    const now = crowded();
    if (now < least) least = now;
    else before.forEach((option, i) => { chosen[i] = option; });
  }
  return new Map(sitters.map((one, i) => [one.id, { shift: chosen[i]!.shift, side: chosen[i]!.side }]));
}

/** The names, most important first, that cover none before them and stay inside the scene. */
export function readable(names: ReadonlyArray<readonly [string, Box]>, scene: { w: number; h: number }, blocked: readonly Box[] = []): Set<string> {
  const shown: Box[] = [];
  const ids = new Set<string>();
  for (const [id, box] of names) {
    if (outside(box, scene) > box.w * 0.5 || [...shown, ...blocked].some(other => overlaps(box, other))) continue;
    shown.push(box);
    ids.add(id);
  }
  return ids;
}
