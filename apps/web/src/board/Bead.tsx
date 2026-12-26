import done from "../assets/orbit/bead-done.webp";
import failed from "../assets/orbit/bead-failed.webp";
import needs from "../assets/orbit/bead-needs.webp";
import quiet from "../assets/orbit/bead-quiet.webp";
import running from "../assets/orbit/bead-running.webp";
import waiting from "../assets/orbit/bead-waiting.webp";
import type { PulseGroup } from "../orbital.js";

const PICTURE: Record<PulseGroup, string> = { attention: needs, running, waiting, done, failed, ready: quiet, cancelled: quiet, unknown: quiet };
/** A mark besides the colour, for what is over and for what nobody can tell. */
const MARK: Partial<Record<PulseGroup, string>> = {
  done: "M7.5 12.4l3 3 6-6.6", failed: "M8.4 8.4l7.2 7.2M15.6 8.4l-7.2 7.2", cancelled: "M7.6 12h8.8",
  unknown: "M9.6 9.7a2.5 2.5 0 1 1 3.5 2.3c-.8.4-1.1.8-1.1 1.6M12 16.4v.1",
};

/** A mission's glass bead. The scene and the filter chips draw the same one, so the chips explain the scene. */
export function Bead({ group }: { group: PulseGroup }) {
  const mark = MARK[group];
  return <span className={`bead group-${group}`} aria-hidden="true">
    <img src={PICTURE[group]} alt="" draggable={false} />
    {/* The grey and the red bead look the same in every theme; a clear one shows the page behind it. */}
    {mark && <svg viewBox="0 0 24 24" stroke={group === "failed" ? "#fff" : group === "done" ? "#1b222c" : "currentColor"}><path d={mark} /></svg>}
  </span>;
}
