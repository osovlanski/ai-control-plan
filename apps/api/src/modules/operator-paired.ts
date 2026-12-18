import type { CaseResult } from "@agent-plane/core";

// One observation per independent case. A case succeeds if every scheduled
// repeat in the matched complete windows produced a mandatory pass.
export function pairedDelivery(left: readonly CaseResult[], right: readonly CaseResult[], margin: number) {
  if (!Number.isFinite(margin) || margin <= 0 || margin >= 1) throw new Error("Invalid paired margin");
  function clusters(rows: readonly CaseResult[]) {
    const map = new Map<string, Map<string, boolean>>();
    for (const r of rows) {
      const windows = map.get(r.caseId) ?? new Map<string, boolean>();
      if (windows.has(r.windowId)) throw new Error("Duplicate paired slot");
      windows.set(r.windowId, r.outcome === "answered" && r.mandatoryPass === true);
      map.set(r.caseId, windows);
    }
    return map;
  }
  const a = clusters(left), b = clusters(right);
  const n = a.size;
  if (!n || n !== b.size) return null;
  let wins = 0, losses = 0;
  for (const [id, windows] of a) {
    const other = b.get(id);
    if (!other || windows.size !== other.size || [...windows.keys()].some(k=>!other.has(k))) return null;
    const l = [...windows.values()].every(Boolean), r = [...other.values()].every(Boolean);
    if (l && !r) wins++;
    if (r && !l) losses++;
  }
  const delta = (wins-losses)/n;
  // Split 5% error between a two-sided Hoeffding bound for paired differences
  // in [-1,1] and a zero-event upper bound on any discordance.
  const radius = Math.sqrt(2*Math.log(2/0.025)/n);
  const limit = wins+losses === 0 ? 1 - 0.025 ** (1/n) : 1;
  const lower = Math.max(-limit,delta-radius), upper = Math.min(limit,delta+radius);
  const verdict = lower > margin ? "left-better" : upper < -margin ? "right-better"
    : lower > -margin && upper < margin ? "equivalent" : "insufficient-evidence";
  return { n, wins, losses, delta, lower, upper, margin, verdict };
}
