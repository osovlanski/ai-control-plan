import { ProjectPlan } from "./ProjectPlan.js";
import type { FailureWhy } from "../failure-why.js";
import { FINISHED, agentName, answeringEvents, answeringRun, noSteps, askedQuestions, chatTurn, checksLabel, runDuration, runModel, takeover } from "./chat-turn.js";
import { ApprovalCard, RememberedApprovals } from "./ApprovalCard.js";
import { runModelWhy } from "../model-why.js";
import { LiveSteps } from "./LiveSteps.js";
import { Chapters } from "./Chapters.js";
import { chapterNow, missionChapters, splitLead } from "./chapters.js";
import { filesChanged, liveSteps } from "./live-steps.js";
import { useApprovals } from "./useApprovals.js";
import { DecisionCard } from "./DecisionCard.js";
import { missionDecision } from "./mission-decision.js";
import { useEffect, useRef } from "react";
import type { Snapshot } from "../board/Inspector.js";
import { missionState, type Mission } from "../board/execution.js";
import { describeState, latestRunVerification, observedModel, pausedLine } from "../orbital.js";
import { FoldedRequest, RichText } from "./RichText.js";

/** What the mission is doing, said as the next thing that happens. The full state reason stays on the badge tooltip. */
const NEXT_STEP: Record<string, string> = {
  CREATED: "Not started yet",
  ROUTING: "Choosing an agent",
  RUNNING: "Working on it",
  AWAITING_APPROVAL: "Waiting for your approval",
  WAITING_INPUT: "Waiting for your answer",
  LIMIT_PAUSED: "Paused at a usage limit",
  WAITING_RESOURCE: "Waiting for its turn",
  HANDING_OFF: "Handing off to another agent",
  RUNTIME_UNKNOWN: "Running · live status unavailable",
  COMPLETED: "Done",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};
export const nextStep = (state: string, fallback: string) => NEXT_STEP[state] ?? fallback;

/** "2:20 PM" today, "Dec 14, 2:20 PM" on another day; nothing when the record has no usable time. */
export function askedAt(iso: string, now = new Date()): string {
  const at = new Date(iso);
  if (!iso || Number.isNaN(at.getTime())) return "";
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === now.toDateString() ? time : `${at.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/** One quiet line under a reply: what the mission is doing, which agent, when; and a way into it. */
export function StatusLine({ state, assistantId, at, href, label, extra }: {
  state: string; assistantId?: string | null; at?: string; href?: string; label?: string; extra?: string;
}) {
  const view = describeState(state);
  const parts = [nextStep(state, view.label), assistantId ? agentName(assistantId) : "", at ? askedAt(at) : "", extra].filter(Boolean);
  return <p className="chat-status">
    <span className={`chat-status-dot tone-${view.tone}`} aria-hidden="true" />
    <span>{parts.join(" · ")}</span>
    {href && <a href={href} aria-label={label}>Open</a>}
  </p>;
}

/**
 * Shows the end of a turn above the composer, or its start when it is longer than the screen. What waits for
 * your answer is the last thing in the turn, so it is what must be on screen.
 */
export function showTurn(turn: HTMLElement) {
  const el = turn.querySelector<HTMLElement>(".shell-approval") ?? turn;
  el.scrollIntoView({ block: el.offsetHeight > window.innerHeight * 0.6 ? "start" : "end" });
}
/** You are reading the end of the chat. `added` is the height of what was just put there. */
export const atChatEnd = (added = 0) => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - added - 240;

/**
 * One mission as a chat turn: what you asked, its work in a few chapters, one line that says how it stands
 * (LiveSteps), then its answer. The steps in order and their code are one press away.
 */
export function MissionConversation({ task, snapshot, failure, onChanged, detailsOpen, onToggleDetails }: {
  task: Mission; snapshot: Snapshot | null; failure: FailureWhy | null; onChanged: () => void; detailsOpen: boolean; onToggleDetails: () => void;
}) {
  const { pending, requestOf, remembered, respond, forget, busy, loading, error, notice, setNotice, sent } = useApprovals(task.id, snapshot, onChanged);
  const effective = missionState(task);
  const state = describeState(effective);
  const asked = askedAt(task.createdAt);
  // A new ask comes into view, unless you scrolled away to read. What was said about the previous one is over.
  const turn = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const asking = snapshot ? pending[0]?.id : undefined;
  useEffect(() => {
    if (loading || !snapshot) return;
    const card = turn.current?.querySelector<HTMLElement>(".shell-approval");
    if (asking !== undefined && turn.current && card) {
      setNotice("");
      if (!opened.current || atChatEnd(card.offsetHeight)) showTurn(turn.current);
    }
    opened.current = true;
  }, [asking, loading, !snapshot]);
  const route = snapshot?.routing.at(-1);
  const noAssistant = route?.explanation.ruleFired === "no-eligible-candidate";
  const attachedApps = snapshot?.detail.attachedApps ?? [];
  const matchingApps = snapshot?.detail.matchingApps ?? [];
  // The card waits for the request itself: before that it could only say that something asks for something.
  const approvals = pending.map(a => <div key={a.id} className="shell-approval" role="group" aria-label="Mission approval">
    {snapshot ? <ApprovalCard event={requestOf(a.providerRequestId)} assistantId={a.assistantId} rememberable={a.rememberable} busy={busy}
      onAnswer={answer => void respond(a.providerRequestId, answer)} /> : <p>Reading what the agent asks…</p>}
  </div>);
  const asksQuestion = pending.length > 0 && pending.every(a => askedQuestions(requestOf(a.providerRequestId)));
  const runs = snapshot?.detail.runs ?? [];
  const run = answeringRun(runs);
  const events = answeringEvents(snapshot?.events ?? [], runs);
  const summary = snapshot?.detail.verification ?? null;
  const verification = snapshot ? latestRunVerification(events, summary, run?.id) : null;
  const waits = snapshot && !pending.length ? missionDecision(snapshot.detail, verification) : null;
  const result = waits?.kind === "result" ? waits : null;
  // The agent is through with a result that waits for you, so it is told as finished work: folded, with its checks and its answer.
  const finished = FINISHED.has(effective) || !!result;
  const { reply } = chatTurn(events, finished);
  const next = result ? "Waiting for your decision" : waits ? "Waiting for you" : asksQuestion && effective === "AWAITING_APPROVAL" ? "Waiting for your answer"
    : snapshot && pausedLine({ ...snapshot.detail, state: effective, pauseKind: snapshot.detail.pause_kind }) ? "Paused" : nextStep(effective, state.label);
  const assistant = run?.assistant_id ?? route?.chosen ?? null;
  const checks = checksLabel(verification, summary);
  const accepted = effective === "COMPLETED" ? snapshot?.detail.resultDecisions?.find(d => d.kind === "accepted" && d.runId === run?.id) : undefined;
  // Two results side by side are not a takeover, whichever was kept.
  const switched = run === runs.at(-1) ? takeover(runs) : null;
  // The model and effort stay beside the agent, while it works and after.
  const agent = [assistant ? agentName(assistant) : "", ...(run ? runModel(run.modelIdentity, observedModel(events, run.id)) : [])].filter(Boolean);
  const steps = liveSteps(events, finished);
  const chapters = missionChapters({ steps, events, verification: finished ? verification : null, summary: finished ? summary : null, pending: pending.length, answers: snapshot?.detail.approvalAnswers });
  const now = effective === "RUNNING" ? chapterNow(steps) : effective === "FAILED" ? { id: "wrong" as const, live: null } : null;
  // The chapters say how many files changed and how the checks went, so the line does not say it again.
  const facts = [next, runDuration(run), ...(chapters.length ? [] : [filesChanged(events), checks === "nothing to check" ? "" : checks ?? ""])].filter(Boolean);
  return <div ref={turn} className="mission-conversation is-chat">
    {attachedApps.length > 0 && <span className="badge">Uses: {attachedApps.join(", ")}</span>}
    {noAssistant && matchingApps.length > 0 && <div className="status-line" role="status">
      <strong>No eligible assistant</strong>
      {matchingApps.map(name => <p key={name}>{name} needs a runtime with skill + MCP support. None is available now.</p>)}
    </div>}
    {loading && <p role="status" className="sr-only">Checking for approvals…</p>}
    {error && <p role="alert" className="error">Couldn't check for approvals: {error}</p>}
    <div className="chat-turn chat-turn-user shell-user-goal">
      <strong className="sr-only">{asked ? `You asked · ${asked}` : "You asked"}</strong>
      <FoldedRequest text={task.goal} />
    </div>
    {snapshot?.detail.resultDecisions?.map(d => d.note && <div key={d.at} className="chat-turn chat-turn-user">
      <strong className="sr-only">You asked for a fix · {askedAt(d.at)}</strong>
      <FoldedRequest text={d.note} />
    </div>)}
    <Chapters chapters={chapters} now={now} finished={finished} pending={pending.length > 0} verification={finished ? verification : null}
      onAsk={() => {
        const card = turn.current?.querySelector<HTMLElement>(".shell-approval");
        card?.scrollIntoView({ block: "nearest" });
        card?.querySelector<HTMLElement>("button, input, textarea")?.focus({ preventScroll: true });
      }} />
    <div className="chat-turn chat-turn-agent">
      <div className="chat-turn-body">
        {switched && <p className="chat-takeover">{switched}</p>}
        {snapshot && !snapshot.unavailable.includes("Events") && <section className="chat-result" aria-label="Mission result and verification">
          <LiveSteps events={events} finished={finished} running={effective === "RUNNING"} waiting={next}
            shownAbove={!!now?.live} since={run?.started_at} facts={facts} agent={agent} why={finished || effective === "RUNNING" ? runModelWhy(run, snapshot.routing, observedModel(events, run?.id))?.short : undefined} reason={state.reason} noSteps={noSteps(effective)} detailsOpen={detailsOpen} onDetails={onToggleDetails} />
        </section>}
        {/* What the agent said about a result that waits stands in its card, beside the buttons. */}
        {!result && <div className="shell-messages chat-messages" aria-label="Mission transcript">
          {!snapshot ? <p className="chat-waiting">Reading mission messages…</p> : snapshot.unavailable.includes("Events") ? <p className="chat-waiting">Mission messages unavailable.</p>
            : reply || failure ? <>{reply && <Reply text={reply.text} />}{failure && <p className="chat-failure">{failure.short}</p>}</>
            : finished && effective !== "FAILED" && <p className="chat-waiting">No agent reply recorded.</p>}
        </div>}
        {snapshot && <ProjectPlan events={events} />}
        {accepted && <p className="chat-accepted">You accepted this result {accepted.checks === "blocked" ? "although its checks could not run" : "although its checks did not pass"} · {askedAt(accepted.at)}</p>}
      </div>
    </div>
    <RememberedApprovals items={remembered} busy={busy} onForget={id => void forget(id)} />
    {approvals}
    {result && <DecisionCard key={result.runId} taskId={task.id} result={result} reply={reply ? <Reply text={reply.text} /> : null} onChanged={onChanged} />}
    <p className="shell-notice" role="status">{finished ? "" : notice || (pending.length ? "" : sent)}</p>
  </div>;
}

/** A one-line answer, or the short first sentence of a longer one, is set larger: it is the answer, not a caption. */
function Reply({ text }: { text: string }) {
  if (text.length <= 80 && !text.includes("\n")) return <RichText text={text} className="chat-reply is-short" />;
  const split = splitLead(text);
  if (!split) return <RichText text={text} className="chat-reply" />;
  return <div className="chat-reply has-lead"><p className="chat-lead" dir="auto">{split.lead}</p><RichText text={split.rest} /></div>;
}
