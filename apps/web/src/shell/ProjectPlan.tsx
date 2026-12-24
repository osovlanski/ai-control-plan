import type { TaskEvent } from "../api.js";

interface Material { item: string; quantity: number; unitCents: number }
interface Plan { title: string; materials: Material[]; steps: string[]; totalCents: number; currency: "USD" }
const label = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 240;
const money = (cents: number) => (cents / 100).toLocaleString("en-US", { style:"currency", currency:"USD" });

export function projectPlan(text: string): Plan | undefined {
  if (text.length > 32768) return;
  const block = /```project-plan\s+([\s\S]*?)```/.exec(text);
  try {
    const card = JSON.parse(block?.[1] ?? text);
    const p: Plan = card?.data;
    if (card?.type !== "project-plan" || !p || !label(p.title) || p.currency !== "USD" ||
        !Array.isArray(p.steps) || !p.steps.length || p.steps.length > 50 || !p.steps.every(label) ||
        !Array.isArray(p.materials) || !p.materials.length || p.materials.length > 50 ||
        !p.materials.every(m => m && label(m.item) && Number.isInteger(m.quantity) && m.quantity > 0 &&
          m.quantity <= 10000 && Number.isInteger(m.unitCents) && m.unitCents >= 0 && m.unitCents <= 10000000) ||
        p.totalCents !== p.materials.reduce((sum, m) => sum + m.quantity * m.unitCents, 0)) return;
    return p;
  } catch { return; }
}

/** The full message. `summary` is cut to 200 characters. */
export const messageText = (e: TaskEvent) => typeof e.payload?.text === "string" ? e.payload.text : e.summary;
/** The provider's own thinking or reasoning summary (`kind: "reasoning"`): a step, never the reply. */
export const isReasoning = (e: TaskEvent) => e.type === "message" && e.payload?.kind === "reasoning";
/** A message the agent wrote as an answer, not its thinking. */
export const isReply = (e: TaskEvent) => e.type === "message" && !isReasoning(e);

/** A reply as the chat shows it: a valid plan block is drawn as the card, so its JSON is left out here. */
export function replyText(text: string): string {
  if (!projectPlan(text)) return text;
  return /```project-plan\s/.test(text) ? text.replace(/```project-plan\s+[\s\S]*?```/, "").trim() : "";
}

/** A completed `plan_project` call's input, checked as a card. The model may not repeat it in a message. */
function toolPlan(e: TaskEvent, events: readonly TaskEvent[]): Plan | undefined {
  const p = e.payload as {tool?: unknown; toolUseId?: unknown; input?: Partial<Plan>} | null | undefined;
  if (e.type !== "tool.started" || p?.tool !== "mcp__installed_diy_server__diy_plan_project" || !p.toolUseId ||
      !Array.isArray(p.input?.materials) ||
      !events.some(d => d.type === "tool.completed" && (d.payload as {toolUseId?: unknown} | null)?.toolUseId === p.toolUseId)) return;
  const totalCents = p.input.materials.reduce((sum, m) => sum + m?.quantity * m?.unitCents, 0);
  return projectPlan(JSON.stringify({type:"project-plan", data:{...p.input, currency:"USD", totalCents}}));
}

export function ProjectPlan({events}: {events: readonly TaskEvent[]}) {
  // Latest run only: a plan from an earlier attempt may rest on other assumptions.
  const reversed = [...events].reverse();
  const run = reversed.find(isReply)?.run_id;
  const newest = reversed.filter(e => e.run_id === run);
  const find = (read: (e: TaskEvent) => Plan | undefined) => {
    for (const e of newest) { const found = read(e); if (found) return found; }
  };
  const plan = find(e => isReply(e) ? projectPlan(messageText(e)) : undefined) ?? find(e => toolPlan(e, events));
  if (!plan) return null;
  return <article className="shell-result-summary" aria-label="Project plan">
    <span className="eyebrow">DIY · Project plan</span>
    <h3 dir="auto">{plan.title}</h3>
    <strong>Estimated materials · {money(plan.totalCents)}</strong>
    <ul>{plan.materials.map((m,i) => <li key={i} dir="auto">{m.quantity} × {m.item} · {money(m.unitCents * m.quantity)}</li>)}</ul>
    <h4>Steps</h4>
    <ol>{plan.steps.map((step,i) => <li key={i} dir="auto">{step}</li>)}</ol>
  </article>;
}
