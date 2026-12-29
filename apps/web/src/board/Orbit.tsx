import { goalTitle } from "../goal-title.js";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import still from "../assets/orbit/still.webp";
import turnLarge0 from "../assets/orbit/turn-large-0.webp";
import turnLarge1 from "../assets/orbit/turn-large-1.webp";
import turnSmall0 from "../assets/orbit/turn-small-0.webp";
import { describeState, isMoving, pulseGroup, ringOf, type PulseGroup } from "../orbital.js";
import { arcPath, arrange, GLOBE_TOP, GLOBE_WIDTH, globeFrame, nameBox, readable, ringAngles, ringPoint, SCENE_HEIGHT, shortest, VIEW, type Ring, type Seat } from "../orbit-scene.js";
import { Bead } from "./Bead.js";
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
const NEEDS_YOU = 1.4;
/** How fast missions make way for each other's names, and how often the way ahead is checked (seconds). */
const EASE = 5;
const PLAN_EVERY = 0.8;
const AHEAD = [0, 0.8, 1.6, 2.4];
const TRAIL = [0.55, 0.42, 0.3, 0.2, 0.11];
const RING_INDEXES: readonly Ring[] = [0, 1, 2];

const media = (query: string) => typeof matchMedia === "function" && matchMedia(query).matches;
const reduced = () => media("(prefers-reduced-motion: reduce)");
const savesData = () => (globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)?.connection?.saveData === true;
const cqw = (n: number) => `${(n * 100).toFixed(3)}cqw`;

interface Body { task: Mission; state: string; group: PulseGroup; bead: number; ring: Ring; angle: number; moving: boolean }
/** Where a mission is now: how far it stepped along its ring, and its name's offset from it in pixels. */
interface Place { shift: number; x: number; y: number }

/**
 * Orbit: a glass globe with this workspace's missions on three rings around it. Inner ring in motion,
 * middle held, outer settled. Drag it, or use the arrow keys, to turn it. The maths is in
 * orbit-scene.ts and matches the camera the globe was rendered with (apps/web/orbit).
 *
 * Every mission shows its name. Missions step aside along their own ring, and names change side, so
 * that no name covers another one (`arrange`). Apart from that only work in progress moves by itself.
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
  const bodies: Body[] = tasks.map((task, i) => {
    const group = pulseGroup(states[i]!);
    return { task, state: states[i]!, group, bead: group === "attention" ? BEAD * NEEDS_YOU : BEAD, ring: rings[i]!, angle: angles[i]!, moving: readAvailable && isMoving(states[i]!) };
  });
  const running = bodies.some(b => b.moving);

  /** Everything that changes between two frames. React renders the missions; `paint` only moves them. */
  const engine = useRef({
    turn: 0, travel: 0, spin: 0, push: 0, drag: null as number | null,
    width: 0, height: 0, blocked: null as { x: number; y: number; w: number; h: number } | null,
    ringsAt: NaN, globe: "", seats: new Map<string, Seat>(), places: new Map<string, Place>(), was: new Map<string, number>(), sizes: new Map<string, { w: number; h: number }>(),
    sheets: [] as HTMLImageElement[], turnKind: null as keyof typeof TURNS | null, rest: null as HTMLImageElement | null,
    /** Time to the next look ahead, and whether missions are still on their way to their seats. */
    plan: 0, settling: false,
  });
  const latest = useRef({ bodies, pointed, selectedId });
  latest.current = { bodies, pointed, selectedId };
  // A mission you point at or reach with the keyboard holds still, so you can press it.
  const travelling = (body: Body) => body.moving && latest.current.pointed === null;

  const own = (body: Body) => body.angle + (body.moving ? engine.current.travel : 0);
  const angleOf = (body: Body) => own(body) + (engine.current.places.get(body.task.id)?.shift ?? 0);
  const place = (body: Body) => ringPoint(body.ring, angleOf(body), engine.current.turn);
  const styleOf = (body: Body): CSSProperties => {
    const p = place(body);
    return { transform: `translate(${cqw(p.x)}, ${cqw(p.y)}) translate(-50%, -50%)`, zIndex: p.front ? 4 : 1, "--bead": cqw(2 * body.bead * p.unit) } as CSSProperties;
  };
  /** Most important first: what you point at, what is selected, then the list's own order. */
  const ordered = () => {
    const { bodies: list, pointed: at, selectedId: chosen } = latest.current;
    const score = (b: Body) => (b.task.id === at ? 2 : 0) + (b.task.id === chosen ? 1 : 0);
    return [...list].sort((a, b) => score(b) - score(a));
  };

  /** Gives every mission its seat. `ease` lets them walk there; without it they are there at once. */
  const plan = (ahead: readonly number[], ease: boolean) => {
    const e = engine.current;
    if (!e.width) return;
    const list = ordered().flatMap(body => {
      const el = labels.current.get(body.task.id);
      if (!el) return [];
      let size = e.sizes.get(body.task.id);
      if (!size) { size = { w: el.offsetWidth, h: el.offsetHeight }; e.sizes.set(body.task.id, size); }
      const held = body.task.id === latest.current.pointed;
      const at = e.places.get(body.task.id);
      const seat = e.seats.get(body.task.id);
      return [{ id: body.task.id, ring: body.ring, angle: own(body), speed: travelling(body) ? TRAVEL : 0, bead: body.bead, ...size,
        first: body.group === "attention", held: held && !!at, seat: held && at ? { shift: at.shift, side: seat?.side ?? "right" } : seat }];
    });
    e.seats = arrange(list, { w: e.width, h: e.height }, e.turn, e.blocked ? [e.blocked] : [], ahead);
    e.plan = PLAN_EVERY;
    e.settling = true;
    walk(ease ? 0 : Infinity);
  };

  /** Moves every mission and its name towards its seat. */
  const walk = (dt: number) => {
    const e = engine.current;
    const k = 1 - Math.exp(-EASE * dt);
    let far = 0;
    for (const body of latest.current.bodies) {
      const seat = e.seats.get(body.task.id);
      const size = e.sizes.get(body.task.id);
      if (!seat || !size) continue;
      const old = e.places.get(body.task.id);
      const dShift = shortest(seat.shift - (old?.shift ?? 0));
      const shift = old ? old.shift + dShift * k : seat.shift;
      const p = ringPoint(body.ring, own(body) + shift, e.turn);
      const to = nameBox(seat.side, body.bead * p.unit * e.width, size.w, size.h);
      e.places.set(body.task.id, old ? { shift, x: old.x + (to.x - old.x) * k, y: old.y + (to.y - old.y) * k } : { shift, x: to.x, y: to.y });
      if (old && k < 1) far = Math.max(far, Math.abs(dShift) * 200, Math.abs(to.x - old.x), Math.abs(to.y - old.y));
    }
    e.settling = far > 0.4;
  };

  const paint = useRef(() => {});
  paint.current = () => {
    const e = engine.current;
    const root = scene.current;
    if (!root) return;
    for (const body of latest.current.bodies) {
      const el = buttons.current.get(body.task.id);
      if (!el) continue;
      e.was.set(body.task.id, angleOf(body));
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
      const head = angleOf(body);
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
    const names = ordered().flatMap(body => {
      const at = e.places.get(body.task.id);
      const size = e.sizes.get(body.task.id);
      if (!at || !size) return [];
      const p = place(body);
      return [[body.task.id, { x: p.x * e.width + at.x, y: p.y * e.width + at.y, ...size }]] as const;
    });
    // While two of them pass each other, the less important name waits.
    const shown = readable(names, { w: e.width, h: e.height }, e.blocked ? [e.blocked] : []);
    for (const [id, box] of names) {
      const el = labels.current.get(id);
      if (!el) continue;
      el.classList.toggle("no-room", !shown.has(id));
      el.style.transform = `translate(${box.x.toFixed(1)}px, ${box.y.toFixed(1)}px)`;
    }
  };

  const wake = useRef(() => {});
  /** The missions, their names, the selection or the size of the scene may be new: seat them again. */
  const seat = useRef(() => {});
  seat.current = () => {
    const e = engine.current;
    e.sizes.clear();
    // One whose own place changed starts from where it was, and walks from there.
    for (const body of bodies) {
      const was = e.was.get(body.task.id);
      const at = e.places.get(body.task.id);
      if (was === undefined || !at) continue;
      const shift = shortest(was - own(body));
      if (Math.abs(shortest(shift - at.shift)) < 1e-6) continue;
      e.places.set(body.task.id, { ...at, shift });
      e.seats.delete(body.task.id);
    }
    for (const id of [...e.places.keys()]) if (!bodies.some(b => b.task.id === id)) { e.places.delete(id); e.seats.delete(id); e.was.delete(id); }
    plan(running && !reduced() ? AHEAD : [0], !reduced());
    paint.current();
    wake.current();
  };
  const layout = `${pointed} ${selectedId} ${bodies.map(b => `${b.task.id} ${b.state} ${b.angle} ${b.moving} ${b.task.goal}`).join("|")}`;
  useLayoutEffect(() => { seat.current(); }, [layout]);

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
      const side = Math.min(640, Math.round(box.width * GLOBE_WIDTH * Math.min(devicePixelRatio || 1, 2)));
      if (canvas.current && side && canvas.current.width !== side) canvas.current.width = canvas.current.height = side;
      e.places.clear();
      seat.current();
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
        if (running) { e.spin += dt * SPIN; if (latest.current.pointed === null) e.travel += dt * TRAVEL; }
        e.turn += e.push;
        e.push = Math.abs(e.push) > 0.0004 ? e.push * Math.exp(-3.6 * dt) : 0;
      } else e.push *= 0.8; // held still before letting go: no throw
      e.plan -= dt * (turning || e.push ? 6 : 1);
      if (e.plan <= 0 && (running || turning || e.push)) plan(running && !turning && !e.push ? AHEAD : [0], true);
      walk(dt);
      paint.current();
      raf = busy() ? requestAnimationFrame(tick) : 0;
    };
    const busy = () => running || turning || e.settling || e.push !== 0;
    const start = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      last = 0;
      if (visible && !reduced() && busy()) raf = requestAnimationFrame(tick);
    };
    wake.current = () => { if (!raf) start(); };
    const seen = new IntersectionObserver(([entry]) => { visible = entry!.isIntersecting; start(); });
    seen.observe(scene.current!);
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    // Turned on halfway through a move: everyone is at their seat at once.
    const changed = () => { seat.current(); start(); };
    motion.addEventListener("change", changed);
    start();
    return () => { cancelAnimationFrame(raf); seen.disconnect(); motion.removeEventListener("change", changed); };
  }, [running, turning]);

  const turnBy = (amount: number) => {
    loadTurn.current();
    engine.current.turn += amount;
    // Dragging draws every frame by itself; a key press, or reduced motion, seats them here.
    if (!turning || reduced()) plan([0], !reduced());
    paint.current();
    wake.current();
  };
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
      const { task, state, group, moving } = body;
      const s = describeState(state);
      return <button key={task.id} type="button" ref={el => { if (el) buttons.current.set(task.id, el); else buttons.current.delete(task.id); }}
        className={`orbital-body group-${group} state-${state}${moving ? " moving" : ""}${selectedId === task.id ? " selected" : ""}`}
        style={styleOf(body)} aria-label={`Select task: ${task.goal} · ${s.label}`} aria-pressed={selectedId === task.id}
        onClick={() => onSelect(task.id)} onPointerEnter={point(task.id)} onPointerLeave={point(null)} onFocus={point(task.id)} onBlur={point(null)}>
        <Bead group={group} />
      </button>;
    })}
    {bodies.map(({ task, group }) => <span key={task.id} aria-hidden="true" dir="auto"
      ref={el => { if (el) labels.current.set(task.id, el); else labels.current.delete(task.id); }}
      className={`body-label no-room group-${group}${selectedId === task.id ? " selected" : ""}`}>{goalTitle(task.goal)}</span>)}
  </div>;
}
