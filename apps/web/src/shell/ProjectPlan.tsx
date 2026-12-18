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

export function ProjectPlan({events}: {events: readonly TaskEvent[]}) {
  const event = [...events].reverse().find(e => e.type === "message");
  const plan = event && projectPlan(typeof event.payload?.text === "string" ? event.payload.text : event.summary);
  if (!plan) return null;
  return <article className="shell-result-summary" aria-label="Project plan">
    <span className="eyebrow">DIY · Project plan</span>
    <h3>{plan.title}</h3>
    <strong>Estimated materials · {money(plan.totalCents)}</strong>
    <ul>{plan.materials.map((m,i) => <li key={i}>{m.quantity} × {m.item} · {money(m.unitCents * m.quantity)}</li>)}</ul>
    <h4>Steps</h4>
    <ol>{plan.steps.map((step,i) => <li key={i}>{step}</li>)}</ol>
  </article>;
}
