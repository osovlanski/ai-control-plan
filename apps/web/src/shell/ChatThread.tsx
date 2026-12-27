import { useEffect, useRef, useState } from "react";
import { api, type Conversation, type TaskEvent } from "../api.js";
import { Chevron } from "./LiveSteps.js";
import { StatusLine } from "./MissionShell.js";
import { ProjectPlan, isReply, messageText, replyText } from "./ProjectPlan.js";
import { FoldedRequest, RichText, agentInitial } from "./RichText.js";

type ChatMission = Conversation["missions"][number];
/** The other missions' events are read at most this many at a time, newest first. */
const OTHER_READS = 6;

export interface ChatRead {
  thread: Conversation | null;
  /** Events of the chat's other missions, by mission id; absent where not read (yet, or beyond the bound). */
  events: ReadonlyMap<string, readonly TaskEvent[]>;
}

/**
 * conversation-v1 (API 2.42): the missions of this mission's chat, root first, read once when the mission
 * opens and again after an action here. Not polled: the open mission's own state is polled where it is shown.
 * Each other mission's events are read once, and again only when that mission's record changed, so the chat
 * can show what you asked and what the agent answered. On an older plane with no such read, nothing renders.
 */
export function useChatThread(taskId: string, revision: number | string): ChatRead {
  const [thread, setThread] = useState<Conversation | null>(null);
  const [events, setEvents] = useState<ReadonlyMap<string, readonly TaskEvent[]>>(new Map());
  const cache = useRef(new Map<string, { updatedAt: string; events: readonly TaskEvent[] }>());
  useEffect(() => {
    let disposed = false;
    void (async () => {
      try {
        const c = await api.conversation(taskId);
        if (disposed) return;
        setThread(c);
        const others = c.missions.filter(m => m.taskId !== taskId).slice(-OTHER_READS);
        for (const m of others) {
          const hit = cache.current.get(m.taskId);
          if (hit && hit.updatedAt === m.updatedAt) continue;
          try {
            const list = await api.events(m.taskId);
            if (disposed) return;
            cache.current.set(m.taskId, { updatedAt: m.updatedAt, events: list });
          } catch { /* That mission's reply stays unread; its turn still links to it. */ }
        }
        if (!disposed) setEvents(new Map([...cache.current].map(([id, v]) => [id, v.events])));
      } catch {
        if (!disposed) setThread(null);
      }
    })();
    return () => { disposed = true; };
  }, [taskId, revision]);
  return { thread, events };
}

/** The agent's last full message in a mission's latest run, if any. */
export function lastReply(events: readonly TaskEvent[]): string | null {
  const last = [...events].reverse().find(isReply);
  return last ? replyText(messageText(last)) || null : null;
}

function Turn({ mission, events, href }: { mission: ChatMission; events?: readonly TaskEvent[]; href: string }) {
  const reply = events ? lastReply(events) : null;
  return <li className="chat-pair">
    <div className="chat-turn chat-turn-user"><FoldedRequest text={mission.goal} /></div>
    <div className="chat-turn chat-turn-agent">
      <span className="chat-avatar" aria-hidden="true">{agentInitial(mission.assistantId)}</span>
      <div className="chat-turn-body">
        {reply && <RichText text={reply} className="chat-reply chat-reply-earlier" />}
        {events && <ProjectPlan events={events} />}
        <StatusLine state={mission.state} assistantId={mission.assistantId} at={mission.createdAt} href={href}
          label={`Open mission: ${mission.goal.length > 80 ? `${mission.goal.slice(0, 80)}…` : mission.goal}`} />
      </div>
    </div>
  </li>;
}

/**
 * The chat's other missions as conversation turns: "before" draws those asked before the open one, above
 * it and folded to one line until asked for; "after" draws those asked after it, below. Each turn is what you
 * asked, the agent's last reply, and a status line that opens that mission.
 */
export function ChatTurns({ read, taskId, part, href }: {
  read: ChatRead; taskId: string; part: "before" | "after"; href: (id: string) => string;
}) {
  const { thread, events } = read;
  const [open, setOpen] = useState(false);
  if (!thread || thread.missions.length < 2) return null;
  const at = thread.missions.findIndex(m => m.taskId === taskId);
  const missions = part === "before" ? thread.missions.slice(0, Math.max(at, 0)) : at < 0 ? [] : thread.missions.slice(at + 1);
  if (!missions.length) return null;
  return <nav className={`chat-thread chat-thread-${part}`} aria-label={part === "before" ? "This chat" : "Later in this chat"}>
    {part === "before" ? <button type="button" className="chat-earlier" aria-expanded={open} onClick={() => setOpen(!open)}>
      {missions.length} earlier in this chat{thread.truncated ? " (latest shown)" : ""}<Chevron /></button>
      : <span className="chat-thread-label">Later in this chat</span>}
    {(open || part === "after") && <ol>{missions.map(m => <Turn key={m.taskId} mission={m} events={events.get(m.taskId)} href={href(m.taskId)} />)}</ol>}
  </nav>;
}
