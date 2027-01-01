import type { Snapshot } from "../board/useMissionSnapshot.js";
import { runModelWhy } from "../model-why.js";
import { contextPercent, latestRunVerification, observedModel } from "../orbital.js";
import { agentName, answeringRun, takeover } from "./chat-turn.js";
import { agentWhy, decisionOf, howRows, modelLine, whyLine, type HowRow } from "./how-facts.js";
import type { HowAgent } from "./HowItGotHere.js";

/** Who worked on a mission and how it went, read from its snapshot: one reading for the chat's panel and for the Overview. */
export function missionHow({ detail, events, routing, context }: Snapshot): { agents: HowAgent[]; rows: HowRow[]; contextPercent?: number } {
  const last = answeringRun(detail.runs);
  const working = detail.runs.filter(r => !r.ended_at);
  const tookOver = last === detail.runs.at(-1) ? takeover(detail.runs) : null;
  const agents = (working.length ? working : last ? [last] : []).map((run): HowAgent => {
    const observed = observedModel(events, run.id), decision = decisionOf(run, routing);
    return { id: run.id, name: agentName(run.assistant_id), model: modelLine(run, observed), why: whyLine(runModelWhy(run, routing, observed)),
      chosen: tookOver && run === last ? tookOver : decision ? agentWhy(decision) : null };
  });
  const route = routing.at(-1);
  if (!agents.length && route) agents.push({ id: "route", name: route.chosen ? agentName(route.chosen) : "No agent", model: { text: "" }, why: null, chosen: agentWhy(route) });
  const seen = context?.status === "known" && context.observation?.effectiveWindowSource !== "unavailable" && context.observation
    ? contextPercent(context.observation) : undefined;
  const rows = howRows({ detail: { ...detail, runs: [...detail.runs.filter(r => r !== last), ...(last ? [last] : [])] }, events, finished: !working.length,
    verification: latestRunVerification(events, detail.verification ?? null, last?.id), ...(seen === undefined ? {} : { contextPercent: seen }) });
  return { agents, rows, ...(seen === undefined ? {} : { contextPercent: seen }) };
}
