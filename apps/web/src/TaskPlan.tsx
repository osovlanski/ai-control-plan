/**
 * Model split: the Operator's plan for one task that has not started, and its approval (API 2.47).
 *
 * The plan is printed as `GET /api/tasks/:id/plan` serves it, and approving sends back only its digest, so the
 * plane creates exactly the parts shown here or none. Creating starts nothing. Once the parts exist the same
 * place lists them, with the start of the first one behind a confirmation that names the route and its billing.
 */
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, type OperatorPlan, type OperatorPlanPart, type TaskSummary } from "./api.js";
import { startPolling } from "./board/poll.js";
import { FINISHED_STATES } from "./chat-send.js";
import { Button, StateBadge } from "./ui.jsx";

/** The parts run one after another for minutes at a time, so their states are re-read slowly. */
const PARTS_POLL_MS = 10_000;

const PART_NAMES: Record<OperatorPlanPart["id"], string> = { code: "Code", tests: "Tests", review: "Review", docs: "Docs" };
const UNRANKED: Record<Exclude<OperatorPlanPart["modelStatus"], "ranked">, string> = {
  "no-clear-winner": "No clear winner between the models",
  "no-evidence": "No evidence to compare the models",
  "withheld-classification": "The kind of work is unclear, so no model was scored",
};

/** Pure: which model runs a part, or why none is named yet. */
export function partModel(p: Pick<OperatorPlanPart, "modelStatus" | "proposal">): string {
  if (p.proposal) return `${p.proposal.model} on ${p.proposal.assistantId}`;
  return `${p.modelStatus === "ranked" ? "No model named" : UNRANKED[p.modelStatus]}. Routed when it starts.`;
}

/** Pure: who would review the parts' work. A forecast: the plane picks from who really did the work. */
export function planReviewer(r: NonNullable<OperatorPlan["review"]>): string {
  switch (r.status) {
    case "expected": return `${r.reviewers.join(" or ")}, from a vendor that writes none of the parts`;
    case "undecided": return "An agent from a vendor that did none of the work. Known once every part has its model.";
    case "no-eligible-reviewer": return "No agent can review this independently now. Another vendor's agent has to be available first.";
    case "no_repository": return "Not available: this mission has no repository, so there is no commit to review.";
    case "agent_lane_unsupported": return "Not available yet for missions that run as the agent user.";
    case "composer_revision_required": return "Not available while every run needs a composed profile.";
  }
}
const canReview = (r: NonNullable<OperatorPlan["review"]>) => r.status === "expected" || r.status === "undecided" || r.status === "no-eligible-reviewer";

/** Pure: what a refused approval means for the person. Nothing was created in any of these cases. */
export function planRefusal(reason: string | undefined, message: string): string {
  switch (reason) {
    case "plan_changed": return "The plan changed since you read it, so nothing was created. Review the new plan below.";
    case "already_split": return "This mission already has its parts. Nothing new was created.";
    case "parent_started": return "This mission has already started, so it can't be split. Nothing was created.";
    case "repo_not_allowed": return "This mission's repository is not in the workspace allowlist. Nothing was created.";
    default: return `The parts were not confirmed as created: ${message}. Approving again is safe; it never creates them twice.`;
  }
}

const partsOf = async (plan: OperatorPlan) => (await api.tasks()).filter(t => plan.subtaskIds.includes(t.id));
const count = (n: number) => `${n} ${n === 1 ? "part" : "parts"}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function StartFirst({ task, onStarted }: { task: TaskSummary; onStarted: () => void }) {
  const [route, setRoute] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    void work().catch((e: unknown) => setError(message(e))).finally(() => setBusy(false));
  };
  const ask = () => run(async () => {
    const { estimate } = await api.estimate(task.id);
    const s = estimate.subject;
    setRoute(`${s.assistantId ?? "No eligible agent"}, model ${s.model ?? "decided at launch"}, billing: ${estimate.spend.billing}`);
  });
  const start = () => run(async () => { await api.start(task.id); setRoute(null); onStarted(); });
  return <div className="task-plan-actions" role="group" aria-label="Start the first part">
    {route === null
      ? <Button disabled={busy} onClick={ask}>Start the first part</Button>
      : <>
        <span className="fine-print">{route}. The other parts then run by themselves, one after another.</span>
        <Button disabled={busy} onClick={start}>Confirm start</Button>
        <Button variant="secondary" disabled={busy} onClick={() => setRoute(null)}>Not now</Button>
      </>}
    {error && <p role="alert" className="error">{error}</p>}
  </div>;
}

/** `onSplit` runs once the parts exist; without it the created parts are listed in place. */
export function TaskPlan({ taskId, refreshKey = "", onSplit }: { taskId: string; refreshKey?: string; onSplit?: () => void }) {
  const [plan, setPlan] = useState<OperatorPlan | null>(null);
  const [children, setChildren] = useState<TaskSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const reread = useCallback(() => setRevision(r => r + 1), []);

  useEffect(() => {
    let active = true;
    void (async () => {
      const next = await api.taskPlan(taskId);
      const made = next.subtaskIds.length ? await partsOf(next) : [];
      if (!active) return;
      setChildren(made);
      setPlan(next);
      setError(null);
    })().catch((e: unknown) => {
      // A plane older than 2.47 has no plan to show.
      if (active) setError(e instanceof ApiError && e.status === 404 ? null : message(e));
    });
    return () => { active = false; };
  }, [taskId, refreshKey, revision]);

  // Only while started parts are still moving; the mission itself stays CREATED, so nothing else re-reads them.
  const moving = children.some(c => !FINISHED_STATES.has(c.state)) && children.find(c => c.id === plan?.subtaskIds[0])?.state !== "CREATED";
  useEffect(() => {
    if (!plan || !moving) return;
    let active = true;
    const poller = startPolling(async () => { const next = await partsOf(plan); if (active) setChildren(next); }, PARTS_POLL_MS, { firstIn: PARTS_POLL_MS });
    return () => { active = false; poller.stop(); };
  }, [plan, moving]);

  const approve = async () => {
    if (!plan || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.approveTaskPlan(taskId, plan.planDigest);
      if (onSplit) onSplit(); else reread();
    } catch (e) {
      setNotice(planRefusal(e instanceof ApiError ? e.reason : undefined, message(e)));
      // The refusal carries the current plan. Showing it with the notice means the next approval is of what is on screen.
      const current = e instanceof ApiError ? (e.body as { plan?: OperatorPlan }).plan : undefined;
      if (current) setPlan(current);
      reread();
    } finally {
      setBusy(false);
    }
  };

  if (error) return <p role="status" className="fine-print">Plan unavailable: {error}</p>;
  if (!plan) return null;
  if (plan.subtaskIds.length > 0) {
    const first = children.find(c => c.id === plan.subtaskIds[0]);
    return <section className="task-plan" aria-label="Mission parts">
      <h3>This mission is split into {count(plan.subtaskIds.length)}</h3>
      {notice && <p role="status" className="fine-print">{notice}</p>}
      <ol>{plan.subtaskIds.map(id => {
        const child = children.find(c => c.id === id);
        return <li key={id}>
          <a href={`#/missions/${encodeURIComponent(id)}`} dir="auto">{child?.goal ?? id}</a>
          {child && <StateBadge state={child.state} />}
        </li>;
      })}</ol>
      {plan.review && <p className="fine-print">{canReview(plan.review)
        ? "The review is not one of the parts and does not start by itself. Ask for it on the last part's page once that part has finished. It covers every part that one was built on."
        : `Review: ${planReviewer(plan.review)}`}</p>}
      {first?.state === "CREATED" && <StartFirst task={first} onStarted={reread} />}
    </section>;
  }
  if (plan.blockedBy) return notice ? <p role="status" className="fine-print">{notice}</p> : null;
  return <section className="task-plan" aria-label="Suggested split">
    <h3>This can be split into {count(plan.parts.length)}{plan.review ? " and an independent review" : ""}</h3>
    <p className="fine-print">Each part can run on a different model. Creating the parts starts nothing.</p>
    {notice && <p role="alert" className="shell-drift">{notice}</p>}
    <ol>{plan.parts.map(p => <li key={p.id}>
      <strong>{PART_NAMES[p.id]}</strong>
      <span dir="auto">{p.goal}</span>
      <span className="task-plan-model">{partModel(p)}</span>
      <span className="fine-print">
        {p.dependsOn.length ? `After ${p.dependsOn.map(d => PART_NAMES[d]).join(" and ")}` : "First"}
        {p.readOnly ? " · read only" : ""}
        {p.effort ? ` · suggested effort ${p.effort} (not applied)` : ""}
      </span>
    </li>)}
      {plan.review && <li>
        <strong>Independent review</strong>
        <span dir="auto">{plan.review.goal}</span>
        <span className="task-plan-model">{planReviewer(plan.review)}</span>
        <span className="fine-print">After {plan.review.after.map(d => PART_NAMES[d]).join(" and ")} · read only · you ask for it when the work is done</span>
      </li>}
    </ol>
    <div className="task-plan-actions">
      <Button disabled={busy} onClick={() => void approve()}>{busy ? "Creating…" : plan.parts.length === 1 ? "Create this part" : `Create these ${plan.parts.length} parts`}</Button>
      {plan.evidenceAsOf && <span className="fine-print">Model evidence from <time dateTime={plan.evidenceAsOf}>{new Date(plan.evidenceAsOf).toLocaleDateString()}</time></span>}
    </div>
  </section>;
}
