import type { RoutingExplanation } from "../api.js";

/**
 * Which agent the plane routed this mission to, and why, read from the routing decision the mission
 * snapshot already holds. No extra read and no recomputation: the rule, tie-breaker and candidate
 * filters are the plane's own words. A one-candidate route says so, because "automatic" with a
 * single eligible agent is not a choice between agents.
 */
export function RouteChip({ route }: { route: { chosen: string | null; explanation: RoutingExplanation } | undefined }) {
  if (!route) return null;
  const { explanation } = route;
  const eligible = explanation.candidates.filter(c => c.passedFilters).length;
  const label = route.chosen ? `${route.chosen} · ${explanation.ruleFired}` : "No eligible agent";
  return <details className="shell-route-chip" aria-label="Route">
    <summary title="Why this agent?">● {label}</summary>
    <p>{explanation.ruleFired}{explanation.tieBreaker ? `. Tie broken by ${explanation.tieBreaker}` : ""}{explanation.userOverride ? `. You asked for ${explanation.userOverride}` : ""}.</p>
    <p className="fine-print">{eligible === 1 ? "Only one agent passed every filter, so there was no choice to make." : `${eligible} of ${explanation.candidates.length} agents passed every filter.`}</p>
    <ul>{explanation.candidates.map(c => <li key={c.assistantId} className={c.passedFilters ? undefined : "fail"}>
      {c.assistantId}{c.assistantId === route.chosen ? " (chosen)" : ""}: {c.passedFilters ? "passed every filter" : c.filterFailures.join("; ")}
    </li>)}</ul>
  </details>;
}
