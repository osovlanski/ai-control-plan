import type { AssistantLifecycle, ConformanceResult } from "../api.js";
import { tokens } from "../ui.jsx";
import { authText, conformanceText, enablementText, installedText, statusTone } from "./runtime-registry.js";

export function Lifecycle({ lifecycle }: { lifecycle: AssistantLifecycle }) {
  const { readiness } = lifecycle;
  return (
    <>
      <dl className="runtime-lifecycle">
        <dt>Installed</dt>
        <dd>{installedText(lifecycle.installed)}{lifecycle.installed.observedAt ? ` · probed ${new Date(lifecycle.installed.observedAt).toLocaleString()}` : ""}</dd>
        <dt>Sign-in</dt>
        <dd style={{ color: lifecycle.auth.state === "ok" ? tokens.ok : tokens.warn }}>{authText(lifecycle.auth)}</dd>
        <dt>Conformance</dt>
        <dd>
          {conformanceText(lifecycle.conformance)}{lifecycle.conformance.checkedAt ? ` · tested ${new Date(lifecycle.conformance.checkedAt).toLocaleString()}` : ""}
          {lifecycle.conformance.state === "stale" && lifecycle.installed.state === "unknown" && (
            <div style={{ color: tokens.muted }}>No capability probe has observed a version yet, so a stored result cannot be matched to one.</div>
          )}
        </dd>
        <dt>Enablement</dt>
        <dd>{enablementText(lifecycle.enablement)}{lifecycle.enablement.operatorChangedAt ? ` · changed ${new Date(lifecycle.enablement.operatorChangedAt).toLocaleString()}` : ""}</dd>
        <dt>Ready</dt>
        <dd>
          <strong style={{ color: readiness.ready ? tokens.ok : tokens.danger }}>{readiness.ready ? "Yes" : "No"}</strong>
        </dd>
      </dl>
      <p className="fine-print">Ready covers only checks that do not depend on a task. The router still decides each task against {lifecycle.requestDependent.join(", ")}.</p>
    </>
  );
}

export function TestReport({ result }: { result: ConformanceResult }) {
  const tone = statusTone(result.status);
  return (
    <section className="runtime-test" aria-label={`Test result for ${result.assistantId}`}>
      <p style={{ margin: 0 }}>
        <strong style={{ color: tokens[tone] }}>Test {result.status}</strong>
        <span style={{ color: tokens.muted }}>
          {` · CLI ${result.cliVersion ?? "version not repeated"} · descriptor v${result.descriptorVersion} · ${new Date(result.checkedAt).toLocaleString()} · ${result.recorded ? "recorded" : "not recorded"}`}
        </span>
      </p>
      {result.reasons.length > 0 && <p style={{ margin: "0.3rem 0 0", color: tokens.muted }}>Reasons: {result.reasons.join(", ")}</p>}
      <div className="runtime-checks">
        <table>
          <thead><tr><th scope="col">Check</th><th scope="col">Result</th><th scope="col">Evidence</th><th scope="col">Reason</th></tr></thead>
          <tbody>
            {result.checks.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td style={{ color: tokens[statusTone(c.status)] }}>{c.status}</td>
                <td>{c.level}</td>
                <td>{c.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="fine-print">A pass covers only the checks listed as pass. The test makes no model call and spends no quota.</p>
    </section>
  );
}
