import { useEffect, useState } from "react";
import { api, type Conversation } from "../api.js";
import { describeState } from "../orbital.js";
import { askedAt } from "./MissionShell.js";

/**
 * conversation-v1 (API 2.42): the missions of this mission's chat, root first, read once when the
 * mission opens and again after an action here. Not polled: the missions' own states are polled where
 * they are shown. Nothing renders for a one-mission chat, or on an older plane that has no such read.
 */
export function ChatThread({ taskId, revision, href }: { taskId: string; revision: number | string; href: (id: string) => string }) {
  const [thread, setThread] = useState<Conversation | null>(null);
  useEffect(() => {
    let disposed = false;
    void api.conversation(taskId)
      .then(c => { if (!disposed) setThread(c); })
      .catch(() => { if (!disposed) setThread(null); });
    return () => { disposed = true; };
  }, [taskId, revision]);
  if (!thread || thread.missions.length < 2) return null;
  return <nav className="shell-thread" aria-label="This chat">
    <span className="eyebrow">This chat · {thread.missions.length} missions{thread.truncated ? " (latest shown in Mission details)" : ""}</span>
    <ol>
      {thread.missions.map(m => {
        const state = describeState(m.state);
        const current = m.taskId === taskId;
        return <li key={m.taskId} className={current ? "is-current" : undefined}>
          <a href={href(m.taskId)} aria-current={current ? "page" : undefined}>{m.goal}</a>
          <span className="fine-print"><span className={`tone-${state.tone}`}>{state.label}</span>{m.assistantId ? ` · ${m.assistantId}` : ""}{askedAt(m.createdAt) ? ` · ${askedAt(m.createdAt)}` : ""}</span>
        </li>;
      })}
    </ol>
  </nav>;
}
