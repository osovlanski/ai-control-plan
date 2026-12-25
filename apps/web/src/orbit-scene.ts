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

export type Side = "right" | "left" | "below" | "above";
export interface Box { x: number; y: number; w: number; h: number }
export interface LabelRequest {
  id: string;
  /** Middle of the mission's bead, in pixels, and the bead's radius. */
  x: number; y: number; r: number;
  /** Size of the label itself. */
  w: number; h: number;
  /** Where it was before; kept while it still fits, so a moving label does not jump. */
  side?: Side | undefined;
}
const SIDES: readonly Side[] = ["right", "left", "below", "above"];
const GAP = 6;
export const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function labelBox(l: LabelRequest, side: Side): Box {
  if (side === "right") return { x: l.x + l.r + GAP, y: l.y - l.h / 2, w: l.w, h: l.h };
  if (side === "left") return { x: l.x - l.r - GAP - l.w, y: l.y - l.h / 2, w: l.w, h: l.h };
  return { x: l.x - l.w / 2, y: side === "below" ? l.y + l.r + GAP : l.y - l.r - GAP - l.h, w: l.w, h: l.h };
}

/**
 * Places labels in the order given (most important first). A label stays inside the scene and never
 * covers another label or a `blocked` box; it avoids the beads where it can. One with no room left is
 * not drawn: the mission itself stays, with its full name for the keyboard and a screen reader.
 */
export function placeLabels(labels: readonly LabelRequest[], scene: { w: number; h: number }, beads: readonly Box[] = [], blocked: readonly Box[] = []): Map<string, Box & { side: Side }> {
  const placed = new Map<string, Box & { side: Side }>();
  for (const label of labels) {
    const order = label.side ? [label.side, ...SIDES.filter(s => s !== label.side)] : SIDES;
    const free = order.map(side => ({ side, ...labelBox(label, side) })).filter(b =>
      b.x >= 0 && b.y >= 0 && b.x + b.w <= scene.w && b.y + b.h <= scene.h &&
      ![...placed.values(), ...blocked].some(other => overlaps(b, other)));
    const best = free.find(b => !beads.some(bead => overlaps(b, bead))) ?? free[0];
    if (best) placed.set(label.id, best);
  }
  return placed;
}
