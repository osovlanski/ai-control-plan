import { goalTitle } from "../goal-title.js";
import { useEffect, useRef, useState } from "react";
import globe from "../assets/orbit/horizon.webp";
import { missionState, type Mission } from "../board/execution.js";
import { useMissionSnapshot } from "../board/useMissionSnapshot.js";
import { describeState, listed, pausedLine } from "../orbital.js";
import { ApprovalCard } from "./ApprovalCard.js";
import { agentName, answeringEvents, answeringRun, chatTurn } from "./chat-turn.js";
import { unseenFinished } from "./historyPrefs.js";
import { useMissionPlaces, usePlaced } from "./missionPlaces.js";
import { turnLabel, turnLine } from "./follow.js";
import { returnsAt } from "./later.js";
import { LaterButton } from "./Popup.js";
import { askedAt, nextStep } from "./MissionShell.js";
import { needsYouCounts } from "./NeedsYouBadge.js";
import type { MissionFollowTurn } from "../api.js";
import { RichText } from "./RichText.js";
import { useApprovals } from "./useApprovals.js";
import { pullKey, pullsView, usePullLater, type PullsRead } from "./waiting-pulls.js";
import { WaitingPullCard } from "./WaitingPullCard.js";

const missionHref = (id: string) => `#/shell/${encodeURIComponent(id)}`;
const WORDS = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
const count = (n: number) => WORDS[n] ?? String(n);

const ATTENTION = new Set(["AWAITING_APPROVAL", "WAITING_INPUT", "LIMIT_PAUSED"]);
/** The plane's stage says it needs you; say what for only when the state names it, never a running label. */
const waitingFor = (state: string) => ATTENTION.has(state) ? nextStep(state, "Needs you") : "Needs you";

/** The one sentence of the home. A pending or failed read never says that nothing needs you. */
export function homeHeadline({ loading, error, total, needs, results, unread }: {
  loading: boolean; error: string | null; total: number; needs: number; results: number;
  /** Pull requests that could not be read: then only the missions are known to be clear. */
  unread?: boolean;
}): string {
  if (loading) return "Reading missions…";
  if (error) return "Missions can't be read.";
  if (needs) return `${count(needs)} ${needs === 1 ? "thing needs" : "things need"} you.`;
  if (results) return `${count(results)} new ${results === 1 ? "result" : "results"}.`;
  return total ? unread ? "No mission needs you." : "All clear." : "What are we working on?";
}

/** The missions that wait for a limit and continue by themselves, in one sentence. Empty when there are none. */
export function pausedSummary(tasks: readonly Mission[], now = new Date()): string {
  const waits = tasks.flatMap(t => { const p = pausedLine(t, now); return p?.until ? [p] : []; }).sort((a, b) => a.until!.localeCompare(b.until!));
  if (!waits.length) return "";
  const one = waits.length === 1;
  const who = listed([...new Set(waits.flatMap(p => p.agents))]) || "a usage limit";
  const rows = waits.map(p => p.row!.replace(/^Continues /, ""));
  const same = rows.every(r => r === rows[0]), soon = rows[0] === "any minute";
  return `${count(waits.length)} ${one ? "mission waits" : "missions wait"} for ${who} and ${
    soon && same ? "should continue any minute" : `${one ? "continues by itself" : "continue by themselves"}${same ? " " : ", the first "}${rows[0]}`}.`;
}

/**
 * The Missions home: one sentence, and at most one card, with the globe rising behind the box to write in. What waits on you comes first and is answered right
 * here, with the whole request in view; then what finished and was not opened yet; then nothing. It sorts the
 * list Missions already reads (the plane's own stage, as in the top bar) and reads one mission, the one it shows.
 */
export function MissionsHome({ tasks, loading, error, active, workspace, onChanged, pulls = "off" }: {
  tasks: readonly Mission[]; loading: boolean; error: string | null; active: boolean; workspace: string | null; onChanged: () => void;
  /** The pull requests that wait for a click on GitHub. */
  pulls?: PullsRead;
}) {
  const { prefs, writable, see, putOff, archive } = useMissionPlaces(workspace, tasks);
  const [first, setFirst] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [later, putPullOff] = usePullLater();
  /** What the last press did, with the way back, or why it was not saved. */
  const [said, setSaid] = useState<{ words: string; undo?: () => void } | null>(null);
  const placed = usePlaced(tasks);
  const known = !loading && !error && pulls !== "reading";
  const { needsYou, running } = needsYouCounts(known ? placed : []);
  const { waiting, unread, note } = pullsView(known ? pulls : "off", later);
  const results = known ? unseenFinished(tasks, prefs).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) : [];
  // A followed mission and its pull request are one thing: the pull request's own card once that is there, and one Later.
  const missionOf = new Map(placed.flatMap(t => t.follow?.pullRequest ? [[pullKey(t.follow.pullRequest), t] as const] : []));
  const shown = waiting.filter(pull => !missionOf.get(pullKey(pull))?.place?.laterUntil), keys = new Set(shown.map(pullKey));
  // Missions first, then pull requests, oldest first.
  const needs = [...needsYou.filter(t => !(t.follow?.pullRequest && keys.has(pullKey(t.follow.pullRequest)))).map(task => ({ key: task.id, title: goalTitle(task.goal), full: task.goal, task, pull: null })),
    ...shown.map(pull => ({ key: pullKey(pull), title: pull.title, full: pull.title, task: null, pull }))];
  const queue = needs.length ? needs : results.map(task => ({ key: task.id, title: goalTitle(task.goal), full: task.goal, task, pull: null }));
  const at = Math.max(0, queue.findIndex(item => item.key === first));
  const now = queue[at];
  const then = queue.length > 1 ? queue[(at + 1) % queue.length] : undefined;
  const headline = homeHeadline({ loading: !known && !error, error, total: tasks.length, needs: needs.length, results: results.length, unread });
  // Answering takes the card away: the sentence that replaces it gets the focus, not the page body.
  const answered = () => heading.current?.focus();
  const press = (key: string, words: string, save: (undo: boolean) => Promise<string | null>) => {
    const check = (result: Promise<string | null>) => void result.then(failed => { if (failed) setSaid({ words: `Not saved. ${failed}.` }); });
    setSaid({ words, undo: () => { setSaid(null); setFirst(key); check(save(true)); answered(); } });
    check(save(false));
    answered();
  };
  const until = (at: string) => `Put off until ${returnsAt(at)}.`;
  const laterOn = (task: Mission) => writable ? (at: string) => press(task.id, until(at), undo => putOff(task.id, undo ? null : at)) : undefined;
  return <div className={`shell-home${now ? " has-card" : ""}`}>
    <span className="shell-home-sky" aria-hidden="true"><img className="shell-home-globe" src={globe} alt="" width="1280" height="1280" /></span>
    <h1 ref={heading} tabIndex={-1} className={known ? undefined : "is-unread"}>{headline}</h1>
    {error && !loading && <p role="alert">{error}. Nothing here can say what needs you until the next good read.</p>}
    {known && !tasks.length && <p className="shell-home-line">Write what you want done. Agentic OS picks an AI agent, runs it, and brings the answer back here.</p>}
    {known && tasks.length > 0 && !now && <p className="shell-home-line">{[running.length ? `${running.length} ${running.length === 1 ? "mission is" : "missions are"} running.` : "", pausedSummary(tasks)].filter(Boolean).join(" ") || "Nothing is running."}{note && ` ${note}`}</p>}
    {active && now?.pull && <WaitingPullCard key={now.key} pull={now.pull} onLater={writable ? at => { const { key, pull } = now, mission = missionOf.get(key); if (mission) laterOn(mission)!(at); else press(key, until(at), undo => putPullOff(pull, undo ? null : at)); } : undefined} />}
    {active && now?.task && (needs.length
      ? now.task.follow ? <HomeFollow key={now.key} task={now.task} follow={now.task.follow} onLater={laterOn(now.task)} />
      : <HomeAsk key={now.key} task={now.task} onChanged={onChanged} onAnswered={answered} onLater={laterOn(now.task)} />
      : <HomeResult key={now.key} task={now.task} onSeen={() => { see(now.task.id, now.task.updatedAt); answered(); }}
        back={!!prefs.back?.[now.key]} onLater={laterOn(now.task)} onDone={writable ? () => { const { id } = now.task; press(id, "Done.", undo => archive([id], !undo)); } : undefined} />)}
    {then && <button type="button" className="shell-home-then" title={then.full} onClick={() => setFirst(then.key)}>
      <span>Then:</span> <strong dir="auto">{then.title}</strong></button>}
    {now?.pull && note && <p className="shell-home-note">{note}</p>}
    {known && said && <p className="shell-home-note" role="status">{said.words}{said.undo && <button type="button" onClick={said.undo}>Undo</button>}</p>}
  </div>;
}

/** The request itself, answered in place through the conversation's own approval card. */
function HomeAsk({ task, onChanged, onAnswered, onLater }: { task: Mission; onChanged: () => void; onAnswered: () => void; onLater?: (until: string) => void }) {
  const { snapshot, error } = useMissionSnapshot(task.id);
  const asks = useApprovals(task.id, snapshot, onChanged);
  const state = missionState(task);
  const detail = snapshot?.detail;
  const paused = detail && !detail.active ? pausedLine({ state, wait: detail.wait, schedulerEnabled: detail.schedulerEnabled, pauseKind: detail.pause_kind, assistant: detail.runs.at(-1)?.assistant_id }) : null;
  // One at a time: the next ask of the same mission follows its answer.
  const ask = asks.pending[0];
  const said = asks.notice || (ask ? "" : asks.sent);
  return <section className="shell-home-card" aria-label="Needs you">
    <p className="shell-home-state"><span className="status-dot status-waiting" aria-hidden="true" />{paused ? "Paused" : waitingFor(state)}</p>
    <h2 dir="auto" title={task.goal}>{goalTitle(task.goal)}</h2>
    {paused && <p className="shell-home-paused">{paused.lead} {paused.rest}</p>}
    {ask && <div className="shell-approval" role="group" aria-label="Mission approval">
      {snapshot ? <ApprovalCard event={asks.requestOf(ask.providerRequestId)} assistantId={ask.assistantId} rememberable={ask.rememberable} busy={asks.busy}
        onAnswer={answer => void asks.respond(ask.providerRequestId, answer).then(ok => { if (ok) onAnswered(); })} /> : <p>Reading what the agent asks…</p>}
    </div>}
    {(error || asks.error) && <p role="alert" className="error">Couldn't read what it waits for: {error ?? asks.error}</p>}
    <p className="shell-notice" role="status">{said}</p>
    <div className="shell-home-foot"><a className="shell-home-open" href={missionHref(task.id)} aria-label={`Open mission: ${task.goal}`}>Open mission</a>
      {onLater && <LaterButton words what={task.goal} onLater={onLater} />}</div>
  </section>;
}

/** A finished mission whose pull request waits for its owner: what it waits for, and the way there. */
function HomeFollow({ task, follow, onLater }: { task: Mission; follow: MissionFollowTurn; onLater?: (until: string) => void }) {
  const pr = follow.pullRequest;
  return <section className="shell-home-card" aria-label="Needs you">
    <p className="shell-home-state"><span className="status-dot status-waiting" aria-hidden="true" />{turnLabel(follow)}</p>
    <h2 dir="auto" title={task.goal}>{goalTitle(task.goal)}</h2>
    <p className="shell-home-paused">{turnLine(follow)}</p>
    <div className="ask-actions">
      {pr && <a className="btn btn-primary" href={`https://github.com/${pr.repo}/pull/${pr.number}`} target="_blank" rel="noopener noreferrer">Open on GitHub</a>}
      <a className={pr ? "btn" : "btn btn-primary"} href={missionHref(task.id)} aria-label={`Open mission: ${task.goal}`}>Open mission</a>
      {onLater && <LaterButton words what={task.goal} onLater={onLater} />}
    </div>
  </section>;
}

/** Something finished while you were away: its answer, cut to a few lines. Opening it marks it seen, and Done puts it away. */
function HomeResult({ task, onSeen, back, onLater, onDone }: { task: Mission; onSeen: () => void; /** It came back from Later. */ back: boolean;
  /** Both absent for a session that may not change the list: then it can only be marked seen here. */
  onLater?: (until: string) => void; onDone?: () => void }) {
  const { snapshot, error } = useMissionSnapshot(task.id);
  const text = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  const runs = snapshot?.detail.runs ?? [];
  const { reply } = chatTurn(answeringEvents(snapshot?.events ?? [], runs), true);
  useEffect(() => { const el = text.current; setCut(!!el && el.scrollHeight > el.clientHeight + 4); }, [reply?.text]);
  const state = missionState(task);
  const who = answeringRun(runs)?.assistant_id;
  return <section className="shell-home-card" aria-label="New result">
    <p className="shell-home-state"><span className={`chat-status-dot tone-${describeState(state).tone}`} aria-hidden="true" />
      {[back ? "Back from Later" : "", nextStep(state, describeState(state).label), who ? agentName(who) : "", askedAt(task.updatedAt)].filter(Boolean).join(" · ")}</p>
    <h2 dir="auto" title={task.goal}>{goalTitle(task.goal)}</h2>
    {reply && <div ref={text} className={cut ? "shell-home-answer is-cut" : "shell-home-answer"}><RichText text={reply.text} /></div>}
    {/* The buttons come with the answer, so they never move from under a finger. */}
    {(snapshot || error) && <div className="ask-actions">
      <a className="btn btn-primary" href={missionHref(task.id)} aria-label={`Open mission: ${task.goal}`}>Open mission</a>
      {onLater && <LaterButton words what={task.goal} onLater={onLater} />}
      {onDone ? <button type="button" className="btn" onClick={onDone}>Done</button> : <button type="button" className="btn" onClick={onSeen}>Got it</button>}
    </div>}
  </section>;
}
