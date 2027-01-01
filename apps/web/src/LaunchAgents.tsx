import type { RoutingExplanation } from "./api.js";
import { cantRun } from "./launch-choice.js";
import { runningLow, type Room } from "./shell/agent-room.js";
import { agentName } from "./shell/chat-turn.js";
import { Vessel } from "./shell/Vessel.js";
import { Button } from "./ui.jsx";

type Candidate = RoutingExplanation["candidates"][number];

/** What the plane read for this decision. No reading is a frosted glass, never an empty or a full one. */
export function candidateRoom(candidate: Pick<Candidate, "quota"> | undefined): Room {
  const used = candidate?.quota?.usedPercent;
  if (used === undefined || !Number.isFinite(used)) return { windows: [], tightest: null, old: false };
  const left = used >= 100 ? 0 : Math.min(100, Math.max(1, Math.round(100 - used)));
  const tightest = { id: "limit", name: "Limit", left };
  return { windows: [tightest], tightest, old: false };
}

/** "62% of its limit left", or nothing when nobody read it. */
export function leftText(room: Room): string {
  const left = room.tightest?.left;
  return left === undefined || left === null ? "" : left === 0 ? "Nothing left of its limit" : `${left}% of its limit left`;
}

/**
 * Everyone the plane looked at for this mission: what each has left, why one can't take it, and a button that hands
 * the mission to another one. `switches` says that the button only changes who is shown above, and Start follows.
 */
export function LaunchAgents({ explanation, target, switches, busy, onPick, parallel }: {
  explanation: RoutingExplanation;
  /** The one chosen in place of the suggestion. */
  target?: string;
  switches: boolean;
  busy: boolean;
  onPick: (assistantId: string) => void;
  /** Set when several agents may do it at once. `setup` says what they start with. */
  parallel?: { setup: "own" | "none"; onStart: (mode: "compare" | "race") => void };
}) {
  const { candidates, chosen } = explanation;
  const now = target ?? chosen;
  const able = candidates.filter(c => c.passedFilters);
  return <div className="launch-agents">
    <ul>{[...candidates].sort((a, b) => Number(b.passedFilters) - Number(a.passedFilters)).map(c => {
      const room = candidateRoom(c);
      const name = agentName(c.assistantId);
      const low = room.tightest?.left != null && runningLow(room.tightest.left);
      const words = c.passedFilters
        ? [c.assistantId === chosen ? "Suggested" : "", leftText(room)].filter(Boolean).join(", ") || "Ready"
        : c.filterFailures.map(cantRun).filter((w, i, all) => all.indexOf(w) === i).join(". ") || "Can't take it";
      return <li key={c.assistantId} className={c.passedFilters ? undefined : "is-out"}>
        <Vessel room={room} off={!c.passedFilters} />
        <div><strong>{name}</strong>{name.toLowerCase() !== c.assistantId.toLowerCase() && <small>{c.assistantId}</small>}
          <p className={low && c.passedFilters ? "tone-limit" : undefined}>{words}</p></div>
        {c.assistantId === now ? <span className="launch-chosen">Chosen</span>
          : c.passedFilters && <Button variant="secondary" disabled={busy} onClick={() => onPick(c.assistantId)}
            aria-label={`${switches ? "Choose" : "Start with"} ${c.assistantId}`}>{switches ? "Choose" : "Start with it"}</Button>}
      </li>;
    })}</ul>
    {parallel && able.length > 1 && <section className="launch-together" aria-label="Several agents at once">
      <h3>{able.length === 2 ? "Or both at once" : `Or all ${able.length} at once`}</h3>
      <p>Each does the whole mission. In a comparison you choose the result; in a race the first one that passes its checks wins. {parallel.setup === "own"
        ? "Each gets its own setup and an equal share of the budget, so the setup shown here is not used."
        : "They start without added skills or tools."}</p>
      <div>
        <Button variant="secondary" disabled={busy} onClick={() => parallel.onStart("compare")}>Compare</Button>
        <Button variant="secondary" disabled={busy} onClick={() => parallel.onStart("race")}>Race</Button>
      </div>
    </section>}
  </div>;
}
