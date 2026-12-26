import liquidLow from "../assets/agents/liquid-low.webp";
import liquidOk from "../assets/agents/liquid-ok.webp";
import surfaceLow from "../assets/agents/surface-low.webp";
import surfaceOk from "../assets/agents/surface-ok.webp";
import { runningLow, type Room } from "./agent-room.js";

/** The pictures are 480 by 640, seen from 12 degrees above (`apps/web/orbit/vessel.py`). This is where a level sits in them. */
export const levelTop = (left: number) => ((570.4 - 4.897 * left) / 640) * 100;

/**
 * One agent's glass, filled by what its tightest limit has left; the other limits are marks on the wall. With no
 * reading the glass is frosted and carries a question mark, or a pause while the agent rests: nobody knows the level.
 */
export function Vessel({ room, resting = false, off = false }: { room: Room; resting?: boolean; off?: boolean }) {
  const left = room.tightest?.left ?? null;
  const low = left !== null && runningLow(left);
  const top = levelTop(left ?? 0);
  return <span className={`vessel${left === null ? " is-unread" : ""}${off ? " is-off" : ""}${room.old ? " is-old" : ""}`} aria-hidden="true">
    {!!left && <>
      <span className="vessel-fill" style={{ top: `${top}%` }}><img src={low ? liquidLow : liquidOk} alt="" draggable={false} /></span>
      <img className="vessel-surface" src={low ? surfaceLow : surfaceOk} alt="" draggable={false} style={{ top: `${top - 5.5}%` }} />
    </>}
    {/* A stylesheet picture, because light and dark themes have their own. */}
    <span className="vessel-glass" />
    {room.windows.map((w) => w !== room.tightest && w.left !== null &&
      <i key={w.id} className="vessel-mark" style={{ top: `${levelTop(w.left)}%` }} />)}
    {left === null && <b>{resting ? <span className="vessel-pause" /> : "?"}</b>}
  </span>;
}
