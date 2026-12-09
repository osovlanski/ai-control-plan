import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { publicMissionRead } from "@agent-plane/core/public-mission-reads";
import { publicGatewayConfigured } from "../api-origin.js";
import { SignIn } from "../auth/AuthGate.js";
import { restoreReturnHash } from "../auth/remote.js";
import { TaskRegisterRow } from "../board/TaskRegister.js";
import { describeState } from "../orbital.js";
import { useShellRoute } from "../shell/routes.js";
import { WorkspaceFrame } from "../shell/WorkspaceFrame.js";
import { Button, Card, StateBadge } from "../ui.js";
import { publicApi, publicError, PublicRequestError, type PublicSession } from "./api.js";

type Read<T> = { value: T } | { error: unknown };
type Expire = () => void;
const unauthorized = (error: unknown) => error instanceof PublicRequestError && error.status === 401;

function useRead<T>(key: string | null, load: (key: string, signal: AbortSignal) => Promise<T>, expire: Expire) {
  const [result, setResult] = useState<Read<T>>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (key === null) return;
    const controller = new AbortController();
    void load(key, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult({ value });
    }, error => {
      if (controller.signal.aborted) return;
      if (unauthorized(error)) expire();
      else setResult({ error });
    });
    return () => controller.abort();
  }, [key, load, expire, revision]);

  return {
    result,
    reload: () => { setResult(undefined); setRevision(value => value + 1); },
  };
}

function Readout<T>({ read, children }: { read: ReturnType<typeof useRead<T>>; children: (value: T) => ReactNode }) {
  if (!read.result) return <p role="status">Loading…</p>;
  if ("error" in read.result) return <Failure error={read.result.error} retry={read.reload} />;
  return children(read.result.value);
}

function Failure({ error, retry }: { error: unknown; retry: () => void }) {
  return <>
    <p role="alert" className="error">{publicError(error)}</p>
    <Button variant="secondary" onClick={retry}>Try again</Button>
  </>;
}

function MissionList({ expire }: { expire: Expire }) {
  const workspace = useRead("workspace", publicApi.workspace, expire);
  const missions = useRead("list", publicApi.list, expire);
  const [query, setQuery] = useState("");
  return <>
    <div className="application-heading">
      <h1>Missions</h1>
      <Readout read={workspace}>{data => <>
        <p>{data.workspace}</p>
        <p>Repository aliases · {data.repoAllowlist.join(", ") || "None published"}</p>
      </>}</Readout>
    </div>
    <section className="task-register" aria-label="Mission register">
      <div className="register-toolbar">
        <h2>Published missions</h2>
        <input className="input" aria-label="Search missions" placeholder="Search ID or repository"
          value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      <div className="task-rows">
        <Readout read={missions}>{rows => {
          const search = query.trim().toLowerCase();
          const visible = rows.filter(row => `${row.id} ${row.repository}`.toLowerCase().includes(search));
          if (!visible.length) return <p className="empty-register">{rows.length ? "No missions match this search." : "No published missions."}</p>;
          return visible.map(row => <a className="task-row public-mission-row" href={`#/missions/${row.id}`} key={row.id}>
            <TaskRegisterRow title={row.id} subtitle={row.repository} state={row.state}
              description={describeState(row.state)} updatedAt={row.updatedAt} />
          </a>);
        }}</Readout>
      </div>
    </section>
  </>;
}

function Timestamp({ value }: { value: string }) {
  return <time dateTime={value}>{new Date(value).toLocaleString()}</time>;
}

function Verification({ id, taskId, expire }: { id: string; taskId: string; expire: Expire }) {
  const verification = useRead(id, publicApi.verification, expire);
  return <Readout read={verification}>{data => {
    if (data.taskId !== taskId) return <p role="alert">Verification could not be matched to this mission.</p>;
    const { result } = data;
    if (!result) return <p>No verification run recorded.</p>;
    return <dl>
      <dt>State</dt><dd>{result.state}</dd>
      <dt>Verdict</dt><dd>{result.passed === null ? "Pending" : result.passed ? "Passed" : "Failed"}</dd>
    </dl>;
  }}</Readout>;
}

function MissionDetail({ id, grants, expire }: { id: string; grants: string[]; expire: Expire }) {
  const canReadTask = grants.includes("tasks.read");
  const canReadRouting = grants.includes("routing.read");
  const canReadVerification = grants.includes("verification.read");
  const task = useRead(canReadTask ? id : null, publicApi.task, expire);
  const routing = useRead(canReadRouting ? id : null, publicApi.routing, expire);
  const details = task.result && "value" in task.result ? task.result.value : undefined;
  return <div className="task-detail public-mission-detail">
    <div className="application-heading">
      <a href="#/shell">← Missions</a>
      <h1>{id}</h1>
    </div>
    {canReadTask && <Card>
      <section aria-label="Mission metadata">
        <h2>Mission metadata</h2>
        <Readout read={task}>{data => <dl>
          <dt>Repository</dt><dd>{data.repository}</dd>
          <dt>State</dt><dd><StateBadge state={data.state} /></dd>
          <dt>Created</dt><dd><Timestamp value={data.createdAt} /></dd>
          <dt>Updated</dt><dd><Timestamp value={data.updatedAt} /></dd>
        </dl>}</Readout>
      </section>
    </Card>}
    {canReadRouting && <Card>
      <section aria-label="Routing summary">
        <h2>Routing summary</h2>
        <Readout read={routing}>{data => data.decision ? <dl>
          <dt>Rule</dt><dd>{data.decision.rule}</dd>
          <dt>Candidate</dt><dd>{data.decision.selected ? "Selected" : "None selected"}</dd>
          <dt>Decided</dt><dd><Timestamp value={data.decision.at} /></dd>
        </dl> : <p>No routing decision recorded.</p>}</Readout>
      </section>
    </Card>}
    {canReadVerification && details && <Card>
      <section aria-label="Verification">
        <h2>Verification</h2>
        {details.verificationSessionId
          ? <Verification key={details.verificationSessionId} id={details.verificationSessionId} taskId={id} expire={expire} />
          : <p>No eligible verification session.</p>}
      </section>
    </Card>}
    {!canReadTask && !canReadRouting && <p role="status">This session has no mission metadata or routing access.</p>}
  </div>;
}

function PublicWorkspace({ session, expire, signOut, signingOut, logoutError }: {
  session: PublicSession;
  expire: Expire;
  signOut: () => void;
  signingOut: boolean;
  logoutError: string | null;
}) {
  const [route] = useShellRoute();
  const main = useRef<HTMLElement>(null);
  const id = route.screen === "mission" || route.screen === "shell" ? route.taskId : undefined;
  const missionId = id && publicMissionRead(`/api/tasks/${id}`) ? id : undefined;
  const list = route.screen === "overview" || (route.screen === "shell" && !id);

  useEffect(() => {
    document.title = `${id ?? "Missions"} · Agentic OS`;
  }, [id]);
  useEffect(() => {
    main.current?.focus();
    window.scrollTo(0, 0);
  }, [route.key]);

  return <WorkspaceFrame route={route} label="Missions" publicMode main={main} topbar={<>
    <span className="public-mode-label">Read only</span>
    {session.csrfToken && <Button variant="secondary" onClick={signOut} disabled={signingOut}>Sign out</Button>}
  </>}>
    {logoutError && <p role="alert" className="error">{logoutError}</p>}
    {missionId &&
      <MissionDetail key={missionId} id={missionId} grants={session.grants} expire={expire} />}
    {list && (session.grants.includes("tasks.read") ? <MissionList expire={expire} /> : <>
      <h1>Missions</h1>
      <p role="status">{session.grants.includes("routing.read")
        ? "Mission discovery requires task access. Open a mission link to view its routing summary."
        : "Mission discovery requires task access."}</p>
    </>)}
    {!list && !missionId && <>
      <h1>Page unavailable</h1>
      <a href="#/shell">View missions</a>
    </>}
  </WorkspaceFrame>;
}

export function PublicApp() {
  const [session, setSession] = useState<PublicSession | null>(null);
  const [reason, setReason] = useState<"signin" | "expired" | "signedout">();
  const [failure, setFailure] = useState<{ error: unknown }>();
  const [attempt, setAttempt] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const expire = useCallback(() => {
    setSession(null);
    setReason("expired");
  }, []);
  const nextActivity = useRef(0);
  useEffect(() => {
    if (!publicGatewayConfigured) return;
    const controller = new AbortController();
    void publicApi.session(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      restoreReturnHash();
      setSession(value);
    }, failure => {
      if (controller.signal.aborted) return;
      if (unauthorized(failure)) setReason("signin");
      else setFailure({ error: failure });
    });
    return () => controller.abort();
  }, [attempt]);

  useEffect(() => {
    if (!session) return;
    const deadline = Math.min(Date.parse(session.idleExpiresAt), Date.parse(session.expiresAt));
    const timer = window.setTimeout(expire, Math.max(0, deadline - Date.now()));
    const controller = new AbortController();
    const activity = (event: Event) => {
      if (signingOut || !event.isTrusted || !session.csrfToken || Date.now() < nextActivity.current) return;
      // A delayed browser timer must not let input renew an expired deadline.
      if (Date.now() >= deadline) { expire(); return; }
      nextActivity.current = Date.now() + 60_000;
      void publicApi.activity(session, controller.signal).then(idleExpiresAt => {
        if (!controller.signal.aborted) setSession(current => current && { ...current, idleExpiresAt });
      }, failure => {
        if (!controller.signal.aborted && unauthorized(failure)) expire();
      });
    };
    window.addEventListener("pointerdown", activity, { passive: true });
    window.addEventListener("keydown", activity);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      window.removeEventListener("pointerdown", activity);
      window.removeEventListener("keydown", activity);
    };
  }, [session, expire, signingOut]);

  const signOut = async () => {
    if (!session) return;
    setSigningOut(true);
    setLogoutError(null);
    try {
      await publicApi.logout(session);
      setSession(null);
      setReason("signedout");
    } catch (failure) {
      if (unauthorized(failure)) expire();
      else setLogoutError(`Sign out failed. ${publicError(failure)}`);
    } finally {
      setSigningOut(false);
    }
  };

  if (session) return <PublicWorkspace session={session} expire={expire} logoutError={logoutError}
    signOut={() => { void signOut(); }} signingOut={signingOut} />;
  if (reason) return <SignIn reason={reason} publicMode />;
  return <main className="remote-signin">
    <div className="remote-signin-card">
      <h1>Agentic OS</h1>
      {!publicGatewayConfigured ? <p role="alert">Public Web requires a configured HTTPS Gateway origin.</p>
        : failure ? <Failure error={failure.error} retry={() => {
          setFailure(undefined);
          setAttempt(value => value + 1);
        }} /> : <p role="status">Checking your session…</p>}
    </div>
  </main>;
}
