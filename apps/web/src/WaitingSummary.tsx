import type { ReactNode } from "react";
import { agentName } from "./agent-name.js";
import type { ResourceWaitStatus, TaskWait } from "./api.js";
import { Fold } from "./MissionPanels.js";
import { waitKindLabel, waitLine } from "./orbital.js";
import { whenText } from "./shell/agent-room.js";
import { MissionNote } from "./shell/MissionNote.js";

const HELD: Readonly<Record<string, string>> = {
  "provider-reset": "At its limit", "inferred-backoff": "At its limit, and it did not say until when", "transient-unavailable": "Not available right now",
  "unknown-recovery": "Stopped, and it did not say why", "intervention-required": "Needs you to sign in or to fix its setup",
};

/** Why a mission waits and when it goes on, in the words of its chat. What the scheduler recorded is one press away. */
export function WaitingSummary({ wait, enabled, started = false, resourceWait, children }: {
  wait: TaskWait; enabled: boolean; started?: boolean; resourceWait?: ResourceWaitStatus | null; children?: ReactNode;
}) {
  const { lead, rest } = waitLine(wait, { enabled, started, resourceWait });
  const blockers = wait.blockers ?? [];
  return <MissionNote sign="wait" label="Why it waits" lead={lead} rest={rest}>
    {wait.kind === "dependency" && !!wait.dependsOn?.length && <p className="wait-for">{wait.dependsOn.map((id, i) =>
      <a key={id} href={`#/missions/${encodeURIComponent(id)}`}>{wait.dependsOn!.length === 1 ? "Open that mission" : `Open mission ${i + 1}`}</a>)}</p>}
    {children && <div className="ask-actions">{children}</div>}
    <Fold title="What was recorded">
      {blockers.length > 0 && <ul className="tile-lines">{blockers.map((b, i) => <li key={i}>
        <b>{agentName(b.assistantId)}</b>: {HELD[b.kind] ?? b.reason}{b.retryAt && b.kind !== "intervention-required" ? `, again ${whenText(b.retryAt)}` : ""}
        <small className="wait-record">{[b.assistantId, b.reason, b.kind, b.source, b.resetProvenance, b.scope.bucket, b.scope.account && `account ${b.scope.account}`].filter(Boolean).join(" · ")}
          {" · seen "}<time dateTime={b.observedAt}>{new Date(b.observedAt).toLocaleString()}</time></small>
      </li>)}</ul>}
      <p className="wait-record">{waitKindLabel(wait)} · {wait.reason} · next check <time dateTime={wait.notBefore}>{new Date(wait.notBefore).toLocaleString()}</time></p>
    </Fold>
  </MissionNote>;
}
