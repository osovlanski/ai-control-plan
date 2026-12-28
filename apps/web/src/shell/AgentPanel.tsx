import done from "../assets/orbit/bead-running.webp";
import failed from "../assets/orbit/bead-failed.webp";
import quiet from "../assets/orbit/bead-quiet.webp";
import waiting from "../assets/orbit/bead-needs.webp";
import type { Assistant, ConformanceResult } from "../api.js";
import { Button, tokens } from "../ui.jsx";
import { Lifecycle, TestReport } from "./AgentDetails.js";
import { agentChain, agoText, runningLow, whenText, type LinkState, type Room } from "./agent-room.js";

export type AgentAction = "sync" | "test" | "disable" | "enable";
const BUSY_TEXT: Record<AgentAction, string> = { sync: "Syncing…", test: "Testing…", disable: "Turning off…", enable: "Turning on…" };
const BEAD: Record<LinkState, string> = { ok: done, bad: failed, wait: waiting, none: quiet };

/** The agent the page is on: its standing, the checks behind it, one bar for each limit it reports, and every action. */
export function AgentPanel({ assistant: a, name, room, silence, standing, cooldown, test, busy, anyBusy, details, onDetails, onAct }: {
  assistant: Assistant; name: string; room: Room;
  /** Why there is no level, in the plane's own evidence. */
  silence: string;
  standing: string; cooldown?: { reason: string; until: string }; test?: ConformanceResult;
  busy?: AgentAction; anyBusy: boolean; details: boolean; onDetails: () => void; onAct: (action: AgentAction) => void;
}) {
  const { lifecycle } = a;
  const core = a.manifest?.core;
  const off = lifecycle?.enablement.operator === "disabled";
  const passed = test?.checks.filter((c) => c.status === "pass").length ?? 0;
  const reasons = lifecycle && !lifecycle.readiness.ready ? lifecycle.readiness.reasons : [];
  return <section id="agent-panel" className="agent-panel" aria-label={`Assistant ${a.id}`}>
    <div className="agent-about">
      <h2>{name}</h2>
      <p className="agent-line">{cooldown ? `Missions skip it until ${new Date(cooldown.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}: ${cooldown.reason}`
        : standing === "Ready" ? room.tightest?.left === 0 ? "Nothing left for now." : "Ready for missions."
        : standing === "Disabled" ? "New missions skip it. Running work is not stopped."
        : standing === "Enabled" ? "Turned on in config."
        : lifecycle?.auth.state === "missing" ? "Nobody signed in to it, so missions skip it." : "Missions skip it for now."}</p>
      {reasons.length > 0 && <ul className="agent-reasons" aria-label="Why not ready">{reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
      {lifecycle && <ul className="agent-chain" aria-label="Checks">{agentChain(lifecycle).map((l) => <li key={l.key} data-state={l.state}>
        <img src={BEAD[l.state]} alt="" width="18" height="18" /><span>{l.label}{l.note && <small>{l.note}</small>}</span></li>)}</ul>}
    </div>
    <div className="agent-limits" role="group" aria-label="What is left">
      {room.windows.map((w) => <div key={w.id} className="agent-limit" data-low={w.left !== null && runningLow(w.left) ? "" : undefined}>
        <p><b>{w.name}</b><span>{w.left === null ? "No reading" : `${w.left}% left`}</span></p>
        {w.left !== null && <i aria-hidden="true"><u style={{ width: `${w.left}%` }} /></i>}
        <small>{w.left === null
          ? w.resetsAt ? `Filled up again ${whenText(w.resetsAt)}. Not read since.` : `Last read ${w.readAt ? agoText(w.readAt) : "earlier"}.`
          : [w.resetsAt && `Fills up again ${whenText(w.resetsAt)}`, w.readAt && `read ${agoText(w.readAt)}`].filter(Boolean).join(" · ")}</small>
      </div>)}
      {room.windows.length === 0 && <p className="agent-silent"><b>No reading</b>{silence}</p>}
    </div>
    <div className="agent-buttons">
      {lifecycle && <Button onClick={() => onAct("test")} disabled={anyBusy}>{busy === "test" ? BUSY_TEXT.test : "Test"}</Button>}
      <Button variant="secondary" onClick={() => onAct("sync")} disabled={anyBusy}>{busy === "sync" ? BUSY_TEXT.sync : "Sync"}</Button>
      {lifecycle && <Button variant="secondary" onClick={() => onAct(off ? "enable" : "disable")} disabled={anyBusy}>
        {busy === "disable" || busy === "enable" ? BUSY_TEXT[busy] : off ? "Turn routing on" : "Turn routing off"}</Button>}
      <button type="button" className="agent-link" aria-expanded={details} aria-controls="agent-details" onClick={onDetails}>Models and details</button>
    </div>
    {test && <p className="agent-result"><img src={test.status === "pass" ? done : failed} alt="" width="18" height="18" />
      {`Test ${test.status === "pass" ? "passed" : test.status}. ${passed} of ${test.checks.length} checks passed, and no quota was used.`}</p>}
    <div id="agent-details" className="agent-details" hidden={!details}>
      {test && <TestReport result={test} />}
      {lifecycle ? <Lifecycle lifecycle={lifecycle} /> : <p>This plane serves no runtime lifecycle (API 2.10 or later), so Test and the routing switch are not offered.</p>}
      {!core && <p>No manifest yet. Press Sync to discover what it can do.</p>}
      {core && <>
        <p>
          <code>{a.id}</code> · {a.provider}{core.auth.account ? ` · account: ${core.auth.account}` : ""} · models: {core.models.map((m) => m.id).join(", ") || "none listed"} · resume:{" "}
          {String(core.canResume)} · mcp: {String(core.canMcp)} · reports limits:{" "}
          <strong style={{ color: core.reportsLimits ? tokens.ok : tokens.warn }}>{String(core.reportsLimits)}</strong> · adapter input flag: {String(core.supportsMidRunInput)}
        </p>
        <p className="fine-print">The input flag can cover approval replies. Free-text session delivery is not available through the task API.</p>
        {a.manifestUpdatedAt && <p className="fine-print">Last sync {new Date(a.manifestUpdatedAt).toLocaleString()}</p>}
      </>}
    </div>
  </section>;
}
