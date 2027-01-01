/**
 * Model split: the Operator's plan for one task that has not started, and its approval (API 2.47).
 *
 * The plan is told as `GET /api/tasks/:id/plan` serves it, and approving sends back only its digest, so the
 * plane creates exactly the parts shown here or none. Creating starts nothing. Once the parts exist the same
 * place lists them, with the start of the first one behind a confirmation that names the route and its billing.
 *
 * API 2.53: the plan also says who does what. When a second vendor is worth it, the same approval can attach the
 * review loop, and a mission that is not split gets that one choice on its own. A mission that needs neither shows nothing.
 */
import { goalTitle } from "./goal-title.js";
import { useCallback, useEffect, useState } from "react";
import { HeldPartOf } from "./HeldPart.js";
import { StartRound } from "./TaskReviews.js";
import { api, ApiError, failureText, type OperatorPlan, type OperatorPlanPart, type TaskSummary } from "./api.js";
import { startPolling } from "./board/poll.js";
import { FINISHED_STATES } from "./chat-send.js";
import { modelName } from "./model-why.js";
import { agentName } from "./agent-name.js";
import { Bead } from "./board/Bead.js";
import { Fold } from "./MissionPanels.js";
import { pulseGroup } from "./orbital.js";
import changePicture from "./assets/chapters/change.webp";
import checkPicture from "./assets/chapters/check.webp";
import lookPicture from "./assets/chapters/look.webp";
import { Button, MissionState } from "./ui.jsx";

/** The parts run one after another for minutes at a time, so their states are re-read slowly. */
const PARTS_POLL_MS = 10_000;

const PART_NAMES: Record<OperatorPlanPart["id"], string> = { code: "Code", tests: "Tests", review: "Review", docs: "Docs" };
const UNRANKED: Record<Exclude<OperatorPlanPart["modelStatus"], "ranked">, string> = {
  "no-clear-winner": "No clear winner between the models",
  "no-evidence": "No evidence to compare the models",
  "withheld-classification": "The kind of work is unclear, so no model was scored",
};

/** Why a part runs on the default model. Short on purpose: the model is what a person looks for here. */
const DEFAULTED: typeof UNRANKED = {
  "no-clear-winner": "default, too close to call",
  "no-evidence": "default, nothing to compare",
  "withheld-classification": "default, the kind of work is unclear",
};

/** Pure: the part's planned effort. It is a promise only while the plane hands it over at start (API 2.54). */
export function partEffort(effort: string | null, appliesEffort: boolean): string {
  return !effort ? "" : appliesEffort ? ` · ${effort} effort` : ` · suggested effort ${effort} (not applied)`;
}

/** Pure: which model runs a part, or why none is named yet. */
export function partModel(p: Pick<OperatorPlanPart, "modelStatus" | "proposal" | "expected">): string {
  if (p.proposal) return `${modelName(p.proposal.model)} on ${p.proposal.assistantId}`;
  if (p.expected && p.modelStatus !== "ranked") return `${modelName(p.expected.model)} on ${p.expected.assistantId} (${p.expected.because === "task-size" ? (p.expected.size ?? "small") === "small" ? "small, low-risk part" : `${p.expected.size} part` : DEFAULTED[p.modelStatus]})`;
  return `${p.modelStatus === "ranked" ? "No model named" : UNRANKED[p.modelStatus]}. Routed when it starts.`;
}

/** Pure: who does a part, in a few words. Why it is that one is in `partModel`, a press away. */
export function partAgent(p: Pick<OperatorPlanPart, "proposal" | "expected" | "effort">, appliesEffort: boolean): string {
  const who = p.proposal ?? p.expected;
  if (!who) return "Its agent is chosen when it starts";
  const effort = who.effort ?? p.effort;
  return `${agentName(who.assistantId)}, ${modelName(who.model)}${effort && appliesEffort ? `, ${effort} effort` : ""}`;
}

/** Pure: what a part waits for, said only where it is not simply the part above it. */
export function partAfter(parts: readonly Pick<OperatorPlanPart, "id" | "dependsOn">[], at: number): string {
  const { dependsOn } = parts[at]!, above = parts[at - 1]?.id;
  if (!dependsOn.length) return at ? "Waits for no other part" : "";
  return dependsOn.length === 1 && dependsOn[0] === above ? "" : `After ${dependsOn.map(d => PART_NAMES[d].toLowerCase()).join(" and ")}`;
}

const PART_PICTURES: Record<OperatorPlanPart["id"], string> = { code: changePicture, tests: checkPicture, review: lookPicture, docs: changePicture };
const Picture = ({ src }: { src: string }) => <img className="part-picture" src={src} alt="" draggable={false} />;
const BILLED: Readonly<Record<string, string>> = { subscription: "uses your subscription", api: "is billed by use", none: "costs nothing", unknown: "billing not known" };

type Forecast = Pick<NonNullable<OperatorPlan["review"]>, "status" | "reviewers">;

/** Pure: who would review the parts' work. A forecast: the plane picks from who really did the work. */
export function planReviewer(r: Forecast): string {
  switch (r.status) {
    case "expected": return `${r.reviewers.map(agentName).join(" or ")}, from another vendor`;
    case "undecided": return "An agent from a vendor that did none of the work, chosen when the work is done.";
    case "no-eligible-reviewer": return "No agent can review this independently now. Another vendor's agent has to be available first.";
    case "no_repository": return "Not available: this mission has no repository, so there is no commit to review.";
    case "agent_lane_unsupported": return "Not available yet for missions that run as the agent user.";
  }
}
const BECAUSE: Record<NonNullable<OperatorPlan["team"]>["because"][number], string> = {
  review_requested: "you asked for a review",
  high_stakes: "it names an action that is hard to undo",
  sensitive_area: "it touches an area where checks alone miss problems",
};

/** Pure: whether the loop is proposed. Only when the plane would accept it and somebody could review. */
export function proposesLoop(team: OperatorPlan["team"]): boolean {
  return !!team && team.tier === "pair" && team.loop.blockedBy === null && team.loop.taskId === null && team.review.status !== "no-eligible-reviewer";
}
const canReview = (r: Forecast) => r.status === "expected" || r.status === "undecided" || r.status === "no-eligible-reviewer";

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
    void work().catch((e: unknown) => setError(failureText(e))).finally(() => setBusy(false));
  };
  const ask = () => run(async () => {
    const { estimate } = await api.estimate(task.id);
    const s = estimate.subject;
    setRoute(s.assistantId ? `${agentName(s.assistantId)}, ${s.model ? modelName(s.model) : "its usual model"}, ${BILLED[estimate.spend.billing] ?? estimate.spend.billing}` : "No agent can take it now");
  });
  // Also after a refusal: the mission may have started elsewhere, and then this button has to go.
  const start = () => run(async () => { try { await api.start(task.id); setRoute(null); } finally { onStarted(); } });
  return <div className="task-plan-actions" role="group" aria-label="Start the first part">
    {route === null
      ? <Button disabled={busy} onClick={ask}>Start the first part</Button>
      : <>
        <span className="part-route"><b>{route}.</b> The other parts follow by themselves.</span>
        <Button disabled={busy} onClick={start}>Confirm start</Button>
        <Button variant="secondary" disabled={busy} onClick={() => setRoute(null)}>Not now</Button>
      </>}
    {error && <p role="alert" className="error">{error}</p>}
  </div>;
}

/** A mission that is only previewed: the plan the preview answered, and the create that has to come before any approval. */
export interface PlanDraft { plan: OperatorPlan; create: () => Promise<unknown> }

/** `onSplit` runs once the parts exist; without it the created parts are listed in place. */
export function TaskPlan({ taskId, refreshKey = "", onSplit, draft }: { taskId: string; refreshKey?: string; onSplit?: () => void; draft?: PlanDraft }) {
  const [plan, setPlan] = useState<OperatorPlan | null>(null);
  const [children, setChildren] = useState<TaskSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [declined, setDeclined] = useState(false);
  const [appliesEffort, setAppliesEffort] = useState(false);
  const [revision, setRevision] = useState(0);
  const reread = useCallback(() => setRevision(r => r + 1), []);

  const drafted = draft?.plan;
  useEffect(() => {
    let active = true;
    // Unread keeps the cautious wording: the level is then only a suggestion.
    void api.workspace().then(w => { if (active) setAppliesEffort(w.routing?.appliesEffort === true); }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      // Until something is approved there is no stored mission to ask about.
      const next = drafted && revision === 0 ? drafted : await api.taskPlan(taskId);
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
  }, [taskId, refreshKey, revision, drafted]);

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
      await draft?.create();
      await api.approveTaskPlan(taskId, plan.planDigest, proposesLoop(plan.team) && !declined);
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
  const { team } = plan;
  if (plan.subtaskIds.length > 0) {
    const first = children.find(c => c.id === plan.subtaskIds[0]);
    const done = children.filter(c => c.state === "COMPLETED").length;
    return <section className="task-plan" aria-label="Mission parts">
      <h3>This mission is split into {count(plan.subtaskIds.length)}{done > 0 && <small>{done} of {plan.subtaskIds.length} done</small>}</h3>
      {notice && <p role="status" className="fine-print">{notice}</p>}
      <ol className="mission-parts">{plan.subtaskIds.map(id => {
        const child = children.find(c => c.id === id);
        return <li key={id}>
          <Bead group={child ? pulseGroup(child.state) : "unknown"} />
          <div>
            <a href={`#/missions/${encodeURIComponent(id)}`} dir="auto" title={child?.goal}>{child ? goalTitle(child.goal) : id}</a>
            {child?.state === "WAITING_INPUT" && <HeldPartOf taskId={id} onStarted={reread} />}
          </div>
          {child && <MissionState state={child.state} />}
        </li>;
      })}</ol>
      {team?.loop.taskId && <p className="fine-print">When the parts are done, another vendor's agent reviews them, and the last part's agent fixes what it finds, up to {team.loop.maxRounds} reviews. <a href={`#/missions/${encodeURIComponent(team.loop.taskId)}`}>Follow or stop it on the last part</a>.</p>}
      {plan.review && !team?.loop.taskId && <p className="fine-print">{canReview(plan.review)
        ? "The review does not start by itself. Ask for it on the last part's page once that part has finished."
        : `Review: ${planReviewer(plan.review)}`}</p>}
      {first?.state === "CREATED" && <StartFirst task={first} onStarted={reread} />}
    </section>;
  }
  if (plan.blockedBy === "not_splittable" && team && (team.loop.taskId || proposesLoop(team))) return <section className="task-plan" aria-label="Suggested team">
    <div className="part-team"><Picture src={lookPicture} /><div>
    <h3>{team.loop.taskId ? "A second agent will review this" : "A second agent should review this"}</h3>
    <p>{team.loop.taskId
      ? `It starts when the work is done, and the first agent fixes what it finds, up to ${team.loop.maxRounds} reviews.`
      : `Suggested because ${team.because.map(b => BECAUSE[b]).join(" and ")}. ${planReviewer(team.review)}`}</p>
    {!team.loop.taskId && <StartRound label="Add the review" confirm="Confirm" onStarted={reread} run={async () => { await draft?.create(); return api.startReviewLoop(taskId); }}
      note={`Nothing starts now. When the work is done, another vendor's agent reviews it and the first agent fixes what it finds, up to ${team.loop.maxRounds} reviews. It uses both agents' quota and merges nothing.`} />}
    </div></div>
  </section>;
  if (plan.blockedBy === "required_app") return <p role="status" className="fine-print">
    This mission needs the selected app. Run it as one mission so the app stays attached.
  </p>;
  if (plan.blockedBy) return notice ? <p role="status" className="fine-print">{notice}</p> : null;
  const review = plan.review ?? (proposesLoop(team) ? { goal: `Suggested because ${team!.because.map(b => BECAUSE[b]).join(" and ")}`, after: plan.parts.map(p => p.id), ...team!.review } : null);
  const looped = proposesLoop(team) && !declined;
  return <section className="task-plan task-plan-suggested" aria-label="Suggested split">
    <h3>This can be split into {count(plan.parts.length)}{review ? " and an independent review" : ""}</h3>
    {notice && <p role="alert" className="shell-drift">{notice}</p>}
    <ol className="mission-parts">{plan.parts.map((p, i) => <li key={p.id}>
      <Picture src={PART_PICTURES[p.id]} />
      <div>
        <p><strong>{PART_NAMES[p.id]}</strong> <span dir="auto">{p.goal}</span></p>
        <small>{[partAgent(p, appliesEffort), p.readOnly ? "only reads" : "", partAfter(plan.parts, i)].filter(Boolean).join(" · ")}</small>
      </div>
    </li>)}
      {review && <li>
        <Picture src={lookPicture} />
        <div>
          <p><strong>Independent review</strong> {plan.review && <span dir="auto">{review.goal}</span>}</p>
          <small>{planReviewer(review)}{canReview(review) && ` · ${looped ? "starts by itself when the work is done" : "you ask for it when the work is done"}`}</small>
        </div>
      </li>}
    </ol>
    {proposesLoop(team) && <label className="task-plan-loop">
      <input type="checkbox" checked={!declined} disabled={busy} onChange={e => setDeclined(!e.target.checked)} />
      <span>Review and fix until it passes, up to {team!.loop.maxRounds} reviews<small>It uses both agents' quota and merges nothing.</small></span>
    </label>}
    <div className="task-plan-actions">
      <Button disabled={busy} onClick={() => void approve()}>{busy ? "Creating…" : plan.parts.length === 1 ? "Create this part" : `Create these ${plan.parts.length} parts`}</Button>
      <span className="fine-print">This starts nothing yet.</span>
    </div>
    <Fold title="Why these agents">
      <ul className="tile-lines">{plan.parts.map(p => <li key={p.id}><b>{PART_NAMES[p.id]}</b>: {partModel(p)}{partEffort(p.proposal?.effort ?? p.expected?.effort ?? p.effort, appliesEffort)}</li>)}
        {review && !plan.review && <li><b>Independent review</b>: {review.goal}</li>}</ul>
      {plan.evidenceAsOf && <p className="fine-print">The models were compared on <time dateTime={plan.evidenceAsOf}>{new Date(plan.evidenceAsOf).toLocaleDateString()}</time></p>}
    </Fold>
  </section>;
}
