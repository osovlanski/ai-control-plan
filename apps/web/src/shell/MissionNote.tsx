import type { ReactNode } from "react";

const SIGNS = {
  wait: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0a9 9 0 0 1 18 0",
  you: "M12 7v6M12 17h.01M21 12a9 9 0 1 1-18 0a9 9 0 0 1 18 0",
  said: "M12 11v6M12 7h.01M21 12a9 9 0 1 1-18 0a9 9 0 0 1 18 0",
};

/** One thing to know about a mission, in the look the chat gives a pause: a sign, the point, and what can be done about it. */
export function MissionNote({ sign, label, lead, rest, children }: { sign: keyof typeof SIGNS; label?: string; lead?: string; rest?: ReactNode; children?: ReactNode }) {
  return <div className={`shell-chat-paused tone-${sign === "you" ? "human" : "neutral"}`} {...(label ? { role: "group", "aria-label": label } : {})}>
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d={SIGNS[sign]} /></svg>
    <div><p role="status" dir="auto">{lead && <b>{lead}</b>}{lead && rest ? " " : ""}{rest}</p>{children}</div>
  </div>;
}
