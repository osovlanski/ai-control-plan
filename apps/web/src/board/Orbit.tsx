import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import beadDone from "../assets/orbit/bead-done.webp";
import beadFailed from "../assets/orbit/bead-failed.webp";
import beadNeeds from "../assets/orbit/bead-needs.webp";
import beadQuiet from "../assets/orbit/bead-quiet.webp";
import beadRunning from "../assets/orbit/bead-running.webp";
import beadWaiting from "../assets/orbit/bead-waiting.webp";
import still from "../assets/orbit/still.webp";
import turnLarge0 from "../assets/orbit/turn-large-0.webp";
import turnLarge1 from "../assets/orbit/turn-large-1.webp";
import turnSmall0 from "../assets/orbit/turn-small-0.webp";
import { describeState, isMoving, pulseGroup, ringOf } from "../orbital.js";
import { arcPath, GLOBE_TOP, GLOBE_WIDTH, globeFrame, placeLabels, ringAngles, ringPoint, SCENE_HEIGHT, VIEW, type Ring, type Side } from "../orbit-scene.js";
import { missionState, type Mission } from "./execution.js";

/** The globe's full turn, as sheets of frames. Phones get the small one. */
const TURNS = {
  large: { urls: [turnLarge0, turnLarge1], size: 512, columns: 6, rows: 4 },
  small: { urls: [turnSmall0], size: 288, columns: 8, rows: 6 },
};
/** Radians a second: missions in motion along their ring, and the globe while anything runs. */
const TRAVEL = 0.12;
const SPIN = 0.055;
const KEY_TURN = 0.17;
/** Bead radius in scene units. The bead needs 44 px to press, whatever it draws. */
const BEAD = 0.21;
const TRAIL = [0.55, 0.42, 0.3, 0.2, 0.11];
const RING_INDEXES: readonly Ring[] = [0, 1, 2];

function beadOf(state: string) {
  const group = pulseGroup(state);
  return group === "running" ? beadRunning : group === "attention" ? beadNeeds : group === "waiting" ? beadWaiting
    : state === "COMPLETED" ? beadDone : state === "FAILED" ? beadFailed : beadQuiet;
}
const media = (query: string) => typeof matchMedia === "function" && matchMedia(query).matches;
const reduced = () => media("(prefers-reduced-motion: reduce)");
const savesData = () => (globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)?.connection?.saveData === true;
const cqw = (n: number) => `${(n * 100).toFixed(3)}cqw`;

interface Body { task: Mission; state: string; ring: Ring; angle: number; moving: boolean }

/**
 * Orbit: a glass globe with this workspace's missions on three rings around it. Inner ring in motion,
 * middle held, outer settled. Drag it, or use the arrow keys, to turn it. The maths is in
 * orbit-scene.ts and matches the camera the globe was rendered with (apps/web/orbit).
 *
 * Only work in progress moves by itself, and nothing moves on a failed read. A mission shows its name
 * when it needs you, is selected, or is under the pointer or the keyboard.
 */
export function Orbit({ tasks, selectedId, onSelect, readAvailable, avoid }: {
  tasks: Mission[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  readAvailable: boolean;
  /** Drawn over the scene; no label is placed under it. */
  avoid?: RefObject<HTMLElement | null>;
}) {
  const scene = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const labels = useRef(new Map<string, HTMLSpanElement>());
  const [pointed, setPointed] = useState<string | null>(null);
  const [turning, setTurning] = useState(false);

  const states = tasks.map(missionState);
  const rings = states.map(ringOf);
  const angles = ringAngles(rings);
  const bodies: Body[] = tasks.map((task, i) => ({ task, state: states[i]!, ring: rings[i]!, angle: angles[i]!, moving: readAvailable && isMoving(states[i]!) }));
  const running = bodies.some(b => b.moving);
  // Most important first: a label that finds no room is the one that is left out.
  const named = [...bodies].filter(b => b.task.id === pointed || b.task.id === selectedId || pulseGroup(b.state) === "attention")
    .sort((a, b) => Number(b.task.id === pointed) - Number(a.task.id === pointed) || Number(b.task.id === selectedId) - Number(a.task.id === selectedId));

  /** Everything that changes between two frames. React renders the missions; `paint` only moves them. */
  const engine = useRef({
    turn: 0, travel: 0, spin: 0, push: 0, drag: null as number | null,
    width: 0, height: 0, blocked: null as { x: number; y: number; w: number; h: number } | null,
    ringsAt: NaN, globe: "", sides: new Map<string, Side>(), sizes: new Map<string, { w: number; h: number }>(),
    sheets: [] as HTMLImageElement[], turnKind: null as keyof typeof TURNS | null, rest: null as HTMLImageElement | null,
  });
  const latest = useRef({ bodies, named, held: false });
  // A mission you point at or reach with the keyboard holds still, so you can press it.
  latest.current = { bodies, named, held: pointed !== null };

  const place = (body: Body) => ringPoint(body.ring, body.angle + (body.moving ? engine.current.travel : 0), engine.current.turn);
  const styleOf = (body: Body): CSSProperties => {
    const p = place(body);
    const size = 2 * BEAD * p.unit * (pulseGroup(body.state) === "attention" ? 1.4 : 1);
    return { transform: `translate(${cqw(p.x)}, ${cqw(p.y)}) translate(-50%, -50%)`, zIndex: p.front ? 4 : 1, "--bead": cqw(size) } as CSSProperties;
  };

  const paint = useRef(() => {});
  paint.current = () => {
    const e = engine.current;
    const root = scene.current;
    if (!root) return;
    for (const body of latest.current.bodies) {
      const el = buttons.current.get(body.task.id);
      if (!el) continue;
      const s = styleOf(body) as Record<string, string | number>;
      el.style.transform = String(s["transform"]);
      el.style.zIndex = String(s["zIndex"]);
      el.style.setProperty("--bead", String(s["--bead"]));
    }
    if (e.ringsAt !== e.turn) {
      e.ringsAt = e.turn;
      for (const ring of RING_INDEXES) {
        const d = arcPath(ring, 0, 2 * Math.PI, e.turn);
        root.querySelector(`.orbit-back .orbit-ring-${ring}`)?.setAttribute("d", d.back);
        root.querySelector(`.orbit-front .orbit-ring-${ring}`)?.setAttribute("d", d.front);
      }
    }
    trailPaths(latest.current.bodies).forEach((d, i) => {
      root.querySelector(`.orbit-back .orbit-trail-${i}`)?.setAttribute("d", d.back);
      root.querySelector(`.orbit-front .orbit-trail-${i}`)?.setAttribute("d", d.front);
    });
    drawGlobe();
    drawLabels();
  };

  const trailPaths = (list: Body[]) => TRAIL.map((length, i) => {
    const out = { back: "", front: "" };
    for (const body of list) if (body.moving) {
      const head = body.angle + engine.current.travel;
      const d = arcPath(body.ring, head - length, head - (TRAIL[i + 1] ?? 0), engine.current.turn, 10);
      out.back += d.back; out.front += d.front;
    }
    return out;
  });

  const drawGlobe = () => {
    const e = engine.current;
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx || !e.width) return;
    const angle = e.turn + e.spin;
    const kind = e.turnKind ? TURNS[e.turnKind] : null;
    const ready = kind && e.sheets.length === kind.urls.length;
    const { frame, next, mix } = globeFrame(angle);
    const blend = Math.round(mix * 32) / 32;
    const key = ready ? `${frame} ${blend} ${el.width}` : `still ${el.width}`;
    if (key === e.globe) return;
    if (!ready && !e.rest) return;
    e.globe = key;
    ctx.clearRect(0, 0, el.width, el.height);
    if (!ready) { ctx.drawImage(e.rest!, 0, 0, el.width, el.height); return; }
    const per = kind.columns * kind.rows;
    // The two nearest pictures added in proportion, so a slow turn is a dissolve and not a step.
    for (const [index, alpha] of [[frame, 1 - blend], [next, blend]] as const) {
      if (!alpha) continue;
      ctx.globalAlpha = alpha;
      ctx.globalCompositeOperation = "lighter";
      const cell = index % per;
      ctx.drawImage(e.sheets[Math.floor(index / per)]!, (cell % kind.columns) * kind.size, Math.floor(cell / kind.columns) * kind.size,
        kind.size, kind.size, 0, 0, el.width, el.height);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  };

  const drawLabels = () => {
    const e = engine.current;
    if (!e.width) return;
    const beads = latest.current.bodies.map(b => {
      const p = place(b);
      const r = BEAD * p.unit * e.width * (pulseGroup(b.state) === "attention" ? 1.4 : 1);
      return { id: b.task.id, cx: p.x * e.width, cy: p.y * e.width, r };
    });
    const requests = latest.current.named.flatMap(({ task }) => {
      const el = labels.current.get(task.id);
      const bead = beads.find(b => b.id === task.id);
      if (!el || !bead) return [];
      let size = e.sizes.get(task.id);
      if (!size) { size = { w: el.offsetWidth, h: el.offsetHeight }; e.sizes.set(task.id, size); }
      return [{ id: task.id, x: bead.cx, y: bead.cy, r: bead.r, ...size, side: e.sides.get(task.id) }];
    });
    const placed = placeLabels(requests, { w: e.width, h: e.height },
      beads.map(b => ({ x: b.cx - b.r, y: b.cy - b.r, w: 2 * b.r, h: 2 * b.r })), e.blocked ? [e.blocked] : []);
    for (const { id } of requests) {
      const el = labels.current.get(id)!;
      const box = placed.get(id);
      el.classList.toggle("no-room", !box);
      if (!box) continue;
      e.sides.set(id, box.side);
      el.style.transform = `translate(${box.x.toFixed(1)}px, ${box.y.toFixed(1)}px)`;
    }
  };

  // After every render: the missions, their names or the selection may be new.
  useLayoutEffect(() => { engine.current.sizes.clear(); paint.current(); });

  /** Fetches the turn once, when it is first of use. Data saver keeps the still picture. */
  const loadTurn = useRef(() => {});
  loadTurn.current = () => {
    const e = engine.current;
    if (e.turnKind || savesData()) return;
    e.turnKind = e.width * GLOBE_WIDTH * Math.min(devicePixelRatio || 1, 2) > 480 ? "large" : "small";
    const pictures = TURNS[e.turnKind].urls.map(src => Object.assign(new Image(), { src }));
    // Left on the still picture when it cannot be read; the rings and missions still turn.
    void Promise.all(pictures.map(p => p.decode())).then(() => { e.sheets = pictures; paint.current(); }, () => { e.turnKind = null; });
  };

  useEffect(() => {
    const e = engine.current;
    const root = scene.current!;
    const measure = () => {
      const box = root.getBoundingClientRect();
      e.width = box.width;
      e.height = box.height;
      const over = avoid?.current?.getBoundingClientRect();
      e.blocked = over && over.left < box.right && over.top < box.bottom && over.bottom > box.top
        ? { x: over.left - box.left, y: over.top - box.top, w: over.width, h: over.height } : null;
      e.sizes.clear();
      const side = Math.min(640, Math.round(box.width * GLOBE_WIDTH * Math.min(devicePixelRatio || 1, 2)));
      if (canvas.current && side && canvas.current.width !== side) canvas.current.width = canvas.current.height = side;
      paint.current();
    };
    const sizes = new ResizeObserver(measure);
    sizes.observe(root);
    if (avoid?.current) sizes.observe(avoid.current);
    const rest = Object.assign(new Image(), { src: still });
    rest.decode().then(() => { e.rest = rest; paint.current(); }, () => {});
    void document.fonts?.ready.then(measure);
    // The turn waits until the page is idle. With reduced motion it waits for the first drag.
    let idle = 0;
    if (!reduced()) idle = window.setTimeout(() => loadTurn.current(), 1200);
    return () => { sizes.disconnect(); window.clearTimeout(idle); };
  }, [avoid]);

  useEffect(() => {
    const e = engine.current;
    let raf = 0;
    let last = 0;
    let visible = true;
    const tick = (now: number) => {
      const dt = Math.min(0.05, last ? (now - last) / 1000 : 0);
      last = now;
      if (e.drag === null) {
        if (running) { e.spin += dt * SPIN; if (!latest.current.held) e.travel += dt * TRAVEL; }
        e.turn += e.push;
        e.push = Math.abs(e.push) > 0.0004 ? e.push * Math.exp(-3.6 * dt) : 0;
      } else e.push *= 0.8; // held still before letting go: no throw
      paint.current();
      raf = running || turning || e.push ? requestAnimationFrame(tick) : 0;
    };
    const start = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      last = 0;
      if (visible && !reduced() && (running || turning || e.push)) raf = requestAnimationFrame(tick);
    };
    const seen = new IntersectionObserver(([entry]) => { visible = entry!.isIntersecting; start(); });
    seen.observe(scene.current!);
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    motion.addEventListener("change", start);
    start();
    return () => { cancelAnimationFrame(raf); seen.disconnect(); motion.removeEventListener("change", start); };
  }, [running, turning]);

  const turnBy = (amount: number) => { loadTurn.current(); engine.current.turn += amount; paint.current(); };
  const release = () => { engine.current.drag = null; setTurning(false); };
  const point = (id: string | null) => () => setPointed(id);

  const strokes = (side: "back" | "front") => <svg className={`orbit-lines orbit-${side}`} viewBox={`0 0 ${VIEW} ${SCENE_HEIGHT * VIEW}`} aria-hidden="true">
    {RING_INDEXES.map(ring => <path key={ring} className={`orbit-ring orbit-ring-${ring}`} d={arcPath(ring, 0, 2 * Math.PI, engine.current.turn)[side]} />)}
    {trailPaths(bodies).map((d, i) => <path key={i} className={`orbit-trail orbit-trail-${i}`} d={d[side]} />)}
  </svg>;

  return <div ref={scene} className={`orbit-scene${running ? " is-running" : ""}`} role="group" tabIndex={0}
    aria-label="Orbit. Drag it, or use the left and right arrow keys, to turn it."
    onKeyDown={event => {
      if (event.target !== event.currentTarget || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      event.preventDefault();
      turnBy(event.key === "ArrowRight" ? KEY_TURN : -KEY_TURN);
    }}
    onPointerDown={event => {
      if (event.button !== 0 || (event.target as Element).closest("button")) return;
      engine.current.drag = event.clientX;
      engine.current.push = 0;
      event.currentTarget.setPointerCapture(event.pointerId);
      loadTurn.current();
      setTurning(true);
    }}
    onPointerMove={event => {
      const e = engine.current;
      if (e.drag === null) return;
      const amount = ((event.clientX - e.drag) / Math.max(e.width, 1)) * 5;
      e.drag = event.clientX;
      e.push = reduced() ? 0 : amount;
      turnBy(amount);
    }}
    onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}>
    <span className="orbit-glow" aria-hidden="true" />
    {strokes("back")}
    <canvas ref={canvas} className="orbit-globe" aria-hidden="true" width={512} height={512}
      style={{ left: `${(50 - GLOBE_WIDTH * 50).toFixed(2)}%`, top: cqw(GLOBE_TOP), width: `${(GLOBE_WIDTH * 100).toFixed(2)}%` }} />
    {strokes("front")}
    {bodies.map(body => {
      const { task, state, moving } = body;
      const s = describeState(state);
      return <button key={task.id} type="button" ref={el => { if (el) buttons.current.set(task.id, el); else buttons.current.delete(task.id); }}
        className={`orbital-body tone-${s.tone} state-${state}${moving ? " moving" : ""}${selectedId === task.id ? " selected" : ""}`}
        style={styleOf(body)} aria-label={`Select task: ${task.goal} · ${s.label}`} aria-pressed={selectedId === task.id}
        onClick={() => onSelect(task.id)} onPointerEnter={point(task.id)} onPointerLeave={point(null)} onFocus={point(task.id)} onBlur={point(null)}>
        <img src={beadOf(state)} alt="" draggable={false} />
      </button>;
    })}
    {named.map(({ task, state }) => <span key={task.id} aria-hidden="true" dir="auto"
      ref={el => { if (el) labels.current.set(task.id, el); else labels.current.delete(task.id); }}
      className={`body-label no-room tone-${describeState(state).tone}${selectedId === task.id ? " selected" : ""}`}>{task.goal}</span>)}
  </div>;
}
