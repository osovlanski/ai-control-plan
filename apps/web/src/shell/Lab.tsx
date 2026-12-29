import { useEffect, useState } from "react";
import cork from "../assets/lab/cork.webp";
import liquidBlue from "../assets/lab/liquid-blue.webp";
import liquidLow from "../assets/lab/liquid-low.webp";
import liquidOk from "../assets/lab/liquid-ok.webp";
import surfaceBlue from "../assets/lab/surface-blue.webp";
import surfaceLow from "../assets/lab/surface-low.webp";
import surfaceOk from "../assets/lab/surface-ok.webp";
import { api, isRateLimited, type ProviderLabStatus } from "../api.js";
import { startPolling } from "../board/poll.js";
import { LAB_RUNBOOK, LAB_TRIES, labHeadline, labStudies, tubeLabel, tubeTop, type LabStudy } from "./provider-lab.js";
import { modelServed } from "./runtime-registry.js";

/** The Lab's saved state, read while its tab is open. Reading it starts no study and calls no provider. */
export function useLab(open: boolean) {
  const [status, setStatus] = useState<ProviderLabStatus | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    const poller = startPolling(async () => {
      try {
        setStatus(await api.providerLabStatus());
        setFailed(false);
      } catch (error) {
        // A read refused with 429 keeps what is on screen.
        if (!isRateLimited(error)) setFailed(true);
      }
    }, 60_000);
    return () => poller.stop();
  }, [open]);
  return { status, failed, headline: labHeadline(status, failed) };
}

const LIQUID = { passed: [liquidOk, surfaceOk], collecting: [liquidBlue, surfaceBlue], ended: [liquidLow, surfaceLow], elsewhere: [liquidLow, surfaceLow] } as const;
/** Tries that were put off leave a trace at the bottom, under the first mark: there were tries, and nothing to judge by. */
const TRACE = .04;

/** One study as a test tube: a mark for each try, liquid up to the tries that counted, a cork once it is over. */
export function TestTube({ study }: { study: LabStudy }) {
  const { state, tries, moving } = study;
  const share = !tries ? 0 : tries.counted ? tries.counted / LAB_TRIES : tries.putOff ? TRACE : 0;
  const top = tubeTop(share);
  return <span className="lab-tube" data-state={state} aria-hidden="true">
    {share > 0 && <>
      <img src={LIQUID[state][0]} alt="" draggable={false} style={{ clipPath: `inset(${top.toFixed(2)}% 0 0 0)` }} />
      <img className={tries?.counted ? "lab-top" : "lab-top is-trace"} src={LIQUID[state][1]} alt="" draggable={false} style={{ top: `${(top - 1.5).toFixed(2)}%` }} />
    </>}
    {moving && share > 0 && <><i className="lab-bubble" /><i className="lab-bubble" /><i className="lab-bubble" /></>}
    {/* A stylesheet picture, because light and dark themes have their own. */}
    <span className="lab-glass" />
    {tries && Array.from({ length: LAB_TRIES }, (_, i) => <i key={i} className="lab-mark" style={{ top: `${tubeTop((i + 1) / LAB_TRIES).toFixed(2)}%` }} />)}
    {(state === "ended" || state === "passed" || state === "elsewhere") && <img src={cork} alt="" draggable={false} />}
  </span>;
}

/** The rack: every study is a tube, and one panel under it says what was asked and what came out. */
export function LabRack({ lab: { status, failed }, configuredModels }: { lab: ReturnType<typeof useLab>; configuredModels: ReadonlySet<string> | null }) {
  const [picked, setPicked] = useState<string | null>(null);
  const studies = labStudies(failed ? null : status);
  const study = studies.find((s) => s.id === picked) ?? studies.find((s) => s.state === "passed") ?? studies[0]!;
  const unscheduled = !failed && status !== null && studies.every((s) => s.state === "elsewhere");
  return <section className="lab" aria-label="Provider Lab">
    {failed && <p role="alert" className="error">Could not read the saved Lab status. Check the Plane’s API logs. The tubes below are only the studies kept elsewhere.</p>}
    <div className="lab-scroll">
      <div className="lab-rack" role="group" aria-label="Studies">
        {studies.map((s) => <button key={s.id} type="button" className="lab-slot" aria-pressed={s === study} aria-controls="lab-study" aria-label={tubeLabel(s)} onClick={() => setPicked(s.id)}>
          <TestTube study={s} />
          <strong>{s.name}</strong>
          <small data-state={s.state}>{s.sub}</small>
        </button>)}
      </div>
    </div>
    <section id="lab-study" className="lab-study" aria-label={`${study.name}, ${study.sub}`} aria-live="polite">
      <p className="lab-asks">{study.asks}</p>
      <p>{study.says}</p>
      {study.state === "passed" && <p>Nothing is switched on yet. That is a separate step on the server.</p>}
      {study.at && <a className="agent-link" href={study.at.href} target="_blank" rel="noreferrer">{study.at.label}</a>}
      <details key={study.id} className="catalog-disclosure">
        <summary>Details</summary>
        <p>Model: <code>{study.models}</code>{study.tries && `. ${modelServed(study.models, configuredModels)}`}</p>
        {study.tries && status?.updatedAt && <p>Last saved {new Date(status.updatedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}.</p>}
        {!!study.tries?.putOff && <p>A try is put off when the provider is too busy, too slow or can’t be reached.</p>}
        {!!study.why?.length && <><p>Why it recommends no change:</p><ul>{study.why.map((line, i) => <li key={i}>{line}</li>)}</ul></>}
      </details>
    </section>
    {unscheduled && <p className="lab-note">To schedule a study, follow <a href={LAB_RUNBOOK} target="_blank" rel="noreferrer">the Lab’s runbook</a>.</p>}
  </section>;
}
