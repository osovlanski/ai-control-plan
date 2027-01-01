import type { ReactNode } from "react";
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
  return <article className="project-plan" aria-label="Project plan">
    <header dir="auto">
      <h3 dir="auto">{plan.title}</h3>
      <p dir="ltr"><b>{money(plan.totalCents)}</b><small>Estimated, for the materials</small></p>
    </header>
    <div>
      <section aria-label="Materials"><h4>Materials</h4>
        <Longer items={plan.materials} name="materials">{materials => <ul dir="auto">{materials.map((m, i) => <li key={i}>
          <span dir="auto">{m.item}</span>{m.quantity > 1 && <small dir="ltr">× {m.quantity}</small>}<b dir="ltr">{money(m.unitCents * m.quantity)}</b></li>)}</ul>}</Longer>
      </section>
      <section aria-label="Steps"><h4>Steps</h4>
        <Longer items={plan.steps} name="steps">{(steps, from) => <ol dir="auto" start={from + 1}>{steps.map((step, i) => <li key={i}><i aria-hidden="true">{from + i + 1}</i><span dir="auto">{step}</span></li>)}</ol>}</Longer>
      </section>
    </div>
  </article>;
}

const SHOWN = 6;
/** The first few of a long list, and the rest one press away. One item is never folded alone. */
function Longer<T>({ items, name, children }: { items: readonly T[]; name: string; children: (part: readonly T[], from: number) => ReactNode }) {
  if (items.length <= SHOWN + 1) return <>{children(items, 0)}</>;
  return <>{children(items.slice(0, SHOWN), 0)}
    <details className="task-fold"><summary>{items.length - SHOWN} more {name}</summary>{children(items.slice(SHOWN), SHOWN)}</details></>;
}
