import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError, type MissionFollow, type MissionFollowView } from "../api.js";
import { startPolling, type Poller } from "../board/poll.js";
import { atChatEnd } from "./MissionShell.js";
import { POINTS, canOffer, followRead, type PointState } from "./follow.js";

/** The plane reads GitHub every two minutes; this only fetches what it wrote down. */
const LIVE_MS = 30_000, QUIET_MS = 5 * 60_000;
const ended = (f: MissionFollow | null) => !f || f.state === "merged" || f.state === "closed" || f.state === "stopped";
const WORDS: Record<PointState, string> = { past: "done", now: "now", bad: "failed", next: "not yet" };

/**
 * A mission on its way to a merge, under its answer: where it stands, one sentence, and at most one thing to press beside
 * the stop. Shown only when it is followed, or as one quiet button on finished work that can be. It is merged on GitHub,
 * never here.
 */
export function FollowTrack({ taskId, state, changed }: { taskId: string; state: string; /** Files this mission changed. */ changed: number }) {
  const [view, setView] = useState<MissionFollowView | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const poller = useRef<Poller>(undefined);
  const latest = useRef<MissionFollowView | null>(null);
  /** Counts the presses, so a read that left before one does not undo what it showed. */
  const presses = useRef(0);
  const show = (next: MissionFollowView | null) => { latest.current = next; setView(next); };
  useEffect(() => {
    let disposed = false;
    const mine = startPolling(async () => {
      const at = presses.current;
      try {
        const next = await api.missionFollow(taskId);
        if (!disposed && at === presses.current) show(next);
      } catch (e) {
        // An older plane has no such read. Otherwise what was read last stays.
        if (!disposed && e instanceof ApiError && e.status === 404) show(null);
      }
    }, () => (ended(latest.current?.follow ?? null) ? QUIET_MS : LIVE_MS));
    poller.current = mine;
    return () => { disposed = true; mine.stop(); };
  }, [taskId, state]);
  // It arrives after the answer. Someone who reads the end of the chat stays at the end.
  const box = useRef<HTMLDivElement>(null);
  const shown = !!view && (!!view.follow || (view.canFollow && view.canChange && canOffer(state, changed)));
  useEffect(() => {
    if (shown && box.current && atChatEnd(box.current.offsetHeight)) box.current.scrollIntoView({ block: "end" });
  }, [shown]);
  const press = (send: () => Promise<MissionFollowView>) => {
    presses.current++;
    setBusy(true);
    setFailed(null);
    void send().then(show, (e: unknown) => {
      setFailed(e instanceof Error ? e.message.replace(/\.$/, "") : String(e));
      poller.current?.now();
    }).finally(() => { presses.current++; setBusy(false); });
  };
  if (!view || !shown) return null;
  const { follow, canChange } = view;
  const problem = failed && <p className="follow-failed" role="alert">Nothing changed: {failed}.</p>;
  const start = () => press(() => api.followMission(taskId));
  if (!follow) return <div ref={box} className="follow-offer">
    <button type="button" className="btn" disabled={busy} onClick={start}>Open a pull request</button>
    <span>and follow it until you merge it</span>{problem}</div>;
  return <div ref={box} className="follow-box"><Track follow={follow} taskId={taskId} busy={busy} onStop={canChange ? () => press(() => api.stopFollowing(taskId)) : undefined}
    onAgain={canChange && view.canFollow ? start : undefined}>{problem}</Track></div>;
}

export function Track({ follow, taskId, busy = false, onStop, onAgain, children }: {
  follow: MissionFollow; /** The mission this is shown under. */ taskId?: string; busy?: boolean; /** Absent for a session that may only look. */ onStop?: () => void; onAgain?: () => void; children?: ReactNode;
}) {
  const now = followRead(follow), pr = follow.pullRequest;
  const url = pr && `https://github.com/${pr.repo}/pull/${pr.number}`;
  const failed = now.names ? follow.failed ?? [] : [];
  return <section className="follow-track" aria-label="Pull request">
    {pr && <p className="follow-head"><a href={url} target="_blank" rel="noopener noreferrer">Pull request {pr.number}</a> · {pr.repo.split("/")[1] ?? pr.repo}</p>}
    <ol>{POINTS.map((name, i) => <li key={name} className={`is-${now.points[i]}`} aria-current={now.points[i] === "now" ? "step" : undefined}>
      <span className="follow-dot" aria-hidden="true">{now.points[i] === "past" ? <svg viewBox="0 0 24 24" width="15" height="15"><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>
        : now.points[i] === "bad" && <svg viewBox="0 0 24 24" width="15" height="15"><path d="m7 7 10 10M17 7 7 17" /></svg>}</span>
      {name}<span className="sr-only">, {WORDS[now.points[i]!]}</span></li>)}</ol>
    <p className="follow-line" role="status">{now.line}{failed.map((f, i) => <span key={`${f.name} ${i}`}>{i ? "," : ""} <a href={f.url} target="_blank" rel="noopener noreferrer" dir="auto">{f.name}</a></span>)}
      {follow.fix && follow.fix.taskId !== taskId && <> <a href={`#/shell/${encodeURIComponent(follow.fix.taskId)}`}>Open the fix</a></>}</p>
    {children}
    {((now.yours && pr) || (now.again && onAgain) || (now.stop && onStop)) && <div className="follow-actions">
      {now.yours && pr && <a className="btn btn-primary" href={url} target="_blank" rel="noopener noreferrer">Open on GitHub</a>}
      {now.again && onAgain && <button type="button" className="btn" disabled={busy} onClick={onAgain}>{now.again}</button>}
      {now.stop && onStop && <button type="button" className="follow-stop" disabled={busy} onClick={onStop}>Stop following</button>}
    </div>}
  </section>;
}
