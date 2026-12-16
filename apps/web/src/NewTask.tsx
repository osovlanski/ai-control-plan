import type { MissionIdeaSource } from "@agent-plane/core";
import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from "react";
import { ApiError, api, type CompositionPreview, type RoutingExplanation, type Workspace } from "./api.js";
import { composerKey, initialRepo, LAST_REPO_KEY, threadRepo, mentionDecision, newSendKey, parseMention, repoChoices, repoLabel, sendDecision, startKeyFor, type MentionTarget } from "./chat-send.js";
import { DecisionView } from "./Composition.js";
import { Button, Field, inputStyle, QuotaBar, tokens } from "./ui.jsx";

/**
 * The composition shown next to the route. `off` is advertised by the plane (or a legacy 404 `composer_disabled`),
 * not a guess; `error` is any other failure and leaves routing usable.
 */
type Composition =
  | { state: "none" }
  | { state: "off" }
  | { state: "ready"; preview: CompositionPreview }
  | { state: "error"; message: string };

export const composeFor = async (taskId: string, assistantId?: string): Promise<Composition> => {
  const workspace = await api.workspace().catch(() => undefined);
  if (workspace?.composer?.enabled === false) return { state: "off" };
  try {
    return { state: "ready", preview: await api.compose(taskId, assistantId) };
  } catch (e) {
    if (e instanceof ApiError && e.reason === "composer_disabled") return { state: "off" };
    return { state: "error", message: (e as Error).message };
  }
};

export interface NewTaskDraftHandle {
  loadDraft(goal: string, constraints: string, sourceIdea: MissionIdeaSource): "opened" | "cancelled" | "busy";
  focusGoal(): void;
}

/** conversation-v1 (API 2.42): the chat a message continues, and the repository its last mission used. */
export interface ChatThread { id: string; repoPath: string | null }

export function NewTask({ onStarted, onPreviewed, draftHandle, conversation }: {
  onStarted: (taskId: string) => void;
  onPreviewed: () => void;
  draftHandle?: Ref<NewTaskDraftHandle>;
  /** Set when this composer continues a finished mission's chat: every create joins that thread. */
  conversation?: ChatThread;
}) {
  const inputId = useId();
  const helpId = useId();
  const goalInput = useRef<HTMLTextAreaElement>(null);
  const contextDetails = useRef<HTMLDetailsElement>(null);
  const [goal, setGoal] = useState("");
  const [constraints, setConstraints] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [profile, setProfile] = useState("auto");
  const [sourceIdea, setSourceIdea] = useState<MissionIdeaSource>();
  const createKey = useRef<string | undefined>(undefined);
  /** One logical Send, kept across a retry so a lost response never makes a second task or run. */
  const sendKey = useRef<string | undefined>(undefined);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  /** The assistants a leading @mention may name, read once per composer. */
  const [agents, setAgents] = useState<MentionTarget[]>([]);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [explanation, setExplanation] = useState<RoutingExplanation | null>(null);
  const [composition, setComposition] = useState<Composition>({ state: "none" });
  /** The assistant the operator asked to compose on instead of the recommended one. */
  const [target, setTarget] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const invalidatePreview = () => {
    createKey.current = undefined;
    sendKey.current = undefined;
    setTaskId(null);
    setExplanation(null);
    setComposition({ state: "none" });
    setTarget(undefined);
    setNotice(null);
  };
  const reset = () => { setGoal(""); setSourceIdea(undefined); invalidatePreview(); };

  useImperativeHandle(draftHandle, () => ({
    loadDraft(nextGoal, nextConstraints, nextSourceIdea) {
      if (busy) return "busy";
      const hasDraft = goal.trim() || constraints.trim() || repoPath.trim() || profile !== "auto" || taskId;
      if (hasDraft && !window.confirm("Replace the current Shell draft with this idea?")) return "cancelled";
      invalidatePreview();
      setError(null);
      setGoal(nextGoal);
      setSourceIdea(nextSourceIdea);
      setConstraints(nextConstraints);
      setRepoPath("");
      setProfile("auto");
      if (contextDetails.current) contextDetails.current.open = Boolean(nextConstraints);
      return "opened";
    },
    focusGoal() { goalInput.current?.focus(); },
  }));

  // One workspace read per composer: the repository choices and whether the agent lane exists (API 2.41).
  useEffect(() => {
    let disposed = false;
    void api.workspace().then(w => {
      if (disposed) return;
      setWorkspace(w);
      let remembered: string | null = null;
      try { remembered = window.localStorage.getItem(LAST_REPO_KEY); } catch { /* storage refused: no preference */ }
      // A chat keeps its own repository; a new chat starts from the last one used here.
      setRepoPath(current => current || (conversation
        ? threadRepo(w.repoAllowlist ?? [], conversation.repoPath)
        : initialRepo(w.repoAllowlist ?? [], remembered)));
    }).catch(() => undefined);
    void api.assistants().then(list => {
      if (!disposed) setAgents(list.map(a => ({ id: a.id, provider: a.provider, enabled: a.enabled })));
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, []);
  const mention = parseMention(goal, agents);
  const thread = conversation ? { conversationId: conversation.id } : {};
  /** The goal and override a create sends; a mention error stops before any request. */
  const request = () => {
    if (mention.kind === "error") { setError(mention.message); return undefined; }
    return { goal: mention.goal, ...(mention.kind === "agent" ? { overrides: { assistantId: mention.assistantId } } : {}) };
  };
  const agentLane = workspace?.execution?.agentUser === true;
  const rememberRepo = (path: string) => { try { window.localStorage.setItem(LAST_REPO_KEY, path); } catch { /* best effort */ } };

  /** Shows the route and composition for a task that already exists: the same reads Preview makes. */
  const loadPreview = async (id: string) => {
    setTaskId(id);
    setTarget(undefined);
    // The composition preview routes the task itself and records that decision, so it is read back
    // rather than routed a second time. With the composer off, routing is all there is.
    const composed = await composeFor(id);
    setComposition(composed);
    const recorded = composed.state === "ready" && composed.preview.routingDecisionId !== null
      ? (await api.routing(id)).at(-1)?.explanation
      : undefined;
    setExplanation(recorded ?? await api.route(id));
    onPreviewed();
  };

  /**
   * Send (D1): create with a proposal, check it (D2, chat-send.ts), and start exactly that route with
   * `confirm`. Anything the guard will not start stops at the preview with the reason. Both requests carry
   * idempotency keys, so pressing Send again after a failure resumes the same request.
   */
  const send = async () => {
    if (busy || !goal.trim() || taskId) return;
    const asked = request();
    if (!asked) return;
    if (!repoPath.trim()) {
      await previewRoute();
      setNotice("No repository is selected, so this stopped at a preview. Chat missions start directly only in an allowlisted repository.");
      return;
    }
    setError(null);
    setNotice(null);
    setBusy(true);
    const key = sendKey.current ??= newSendKey();
    try {
      const created = await api.createTask({
        ...asked,
        constraints: constraints.split("\n").map(c => c.trim()).filter(Boolean),
        repoPath: repoPath.trim(),
        profile,
        propose: true,
        idempotencyKey: key,
        ...thread,
        ...(agentLane ? { runAs: "agent" as const } : {}),
        ...(sourceIdea ? { sourceIdea } : {}),
      });
      rememberRepo(repoPath.trim());
      const estimate = created.proposal?.eligible
        ? await api.estimate(created.taskId).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))))
        : undefined;
      // A named agent the plane did not choose stops first; then the same guard as automatic routing (paid, digest, estimate).
      const decision = (mention.kind === "agent" ? mentionDecision(mention.assistantId, created.proposal) : undefined)
        ?? sendDecision(created.proposal, estimate);
      if (decision.kind === "preview") {
        await loadPreview(created.taskId);
        setNotice(decision.reason);
        return;
      }
      try {
        await api.start(created.taskId, undefined, decision.confirm.compositionDigest, { confirm: decision.confirm, idempotencyKey: startKeyFor(key) });
      } catch (e) {
        if (e instanceof ApiError && e.reason === "route_changed") {
          await loadPreview(created.taskId);
          setNotice("The route changed between the proposal and the start, so nothing started. Review the new route, then run it.");
          return;
        }
        throw e;
      }
      onStarted(created.taskId);
      reset();
    } catch (e) {
      setError(`${(e as Error).message}. Press Send again to retry this same request; it will not start a second mission.`);
    } finally {
      setBusy(false);
    }
  };

  const previewRoute = async () => {
    setError(null);
    const asked = taskId ? { goal } : request();
    if (!asked) return;
    setBusy(true);
    try {
      const created = taskId
        ? { taskId }
        : await api.createTask({
            ...asked,
            constraints: constraints
              .split("\n")
              .map((c) => c.trim())
              .filter(Boolean),
            repoPath: repoPath.trim() || undefined,
            profile,
            ...thread,
            ...(sourceIdea ? { sourceIdea, idempotencyKey: createKey.current ??= crypto.randomUUID() } : {}),
          });
      setNotice(null);
      await loadPreview(created.taskId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const eligible = explanation?.candidates.filter((c) => c.passedFilters) ?? [];
  const composed = composition.state === "ready" && composition.preview.outcome.status === "composed" ? composition.preview : null;

  const startParallel = async (mode: "compare" | "race") => {
    if (!taskId) return;
    setError(null);
    setBusy(true);
    try {
      await api.startParallel(taskId, eligible.map((c) => c.assistantId), mode);
      onStarted(taskId);
      reset();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** Runs what was previewed. With a composition, the digest the operator saw is what the plane must reproduce. */
  const start = async (assistantId?: string) => {
    if (!taskId) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await api.start(taskId, assistantId ?? target, composed?.compositionDigest ?? undefined);
      onStarted(taskId);
      reset();
    } catch (e) {
      if (e instanceof ApiError && e.reason === "composition_drift") {
        // The plane re-ran the pipeline and got a different answer. Nothing started; show the new one.
        const fresh = (e.body as { preview?: CompositionPreview }).preview;
        if (fresh) setComposition({ state: "ready", preview: fresh });
        setNotice("The composition changed since you previewed it, so nothing started. Review the new decision, then run again.");
      } else {
        setError((e as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  /** Composes on another assistant and shows it, so the operator confirms what will really run. */
  const composeOn = async (assistantId: string, recommended = false) => {
    if (!taskId) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      // The recommended route is composed without an override, so it is the plane's own choice again.
      setComposition(await composeFor(taskId, recommended ? undefined : assistantId));
      setTarget(recommended ? undefined : assistantId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="shell-intake">
      <form className={conversation ? "shell-composer shell-composer-thread" : "shell-composer"} aria-label={conversation ? "Continue this chat" : "Command"} onSubmit={e => { e.preventDefault(); if (!busy && goal.trim()) void previewRoute(); }}>
        <label className="shell-goal-label" htmlFor={inputId}>{conversation ? "Continue this chat" : "What should Agentic OS do?"}</label>
        <textarea ref={goalInput} id={inputId} aria-describedby={helpId} disabled={busy} value={goal}
          onChange={e => { setGoal(e.target.value); invalidatePreview(); }} rows={1}
          placeholder={conversation ? "Ask a follow-up. It starts a new mission in this chat." : "What do you want Agentic OS to do?"}
          onKeyDown={e => {
            const action = composerKey({ key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing });
            if (action === "preview") { e.preventDefault(); if (!busy && goal.trim()) void previewRoute(); }
            // With a preview open, Enter does nothing: the Run button below is the one way to start it.
            if (action === "send") { e.preventDefault(); if (!taskId) void send(); }
          }} />
        <div className="shell-composer-actions">
          <span className="shell-repo-chip">
            <select aria-label="Repository" title="Repository for this mission" disabled={busy} value={repoPath.trim()} onChange={e => { setRepoPath(e.target.value); invalidatePreview(); }}>
              <option value="">No repository</option>
              {repoChoices(workspace?.repoAllowlist ?? [], repoPath).map(entry => <option key={entry} value={entry}>{repoLabel(entry)}</option>)}
            </select>
          </span>
          <span className="shell-auto" role="status">{mention.kind === "agent" ? `Asked for ${mention.assistantId}` : "Automatic routing"}</span>
          <span className="shell-composer-buttons">
            <button className={taskId ? "btn btn-primary" : "btn"} type="submit" disabled={busy || !goal.trim()}>
              {busy ? "Preparing…" : taskId ? "Re-route" : "Preview routing"}
            </button>
            {!taskId && <button className="btn btn-primary shell-send" type="button" aria-label="Send" title="Send (Enter)"
              disabled={busy || !goal.trim()} onClick={() => void send()}>
              <span aria-hidden="true">Send ➤</span>
            </button>}
          </span>
        </div>
        <details ref={contextDetails} className="shell-context">
          <summary>Context & constraints</summary>
          <div className="shell-context-fields">
            <Field label="Repository path (must be in the workspace allowlist)">
              <input disabled={busy} value={repoPath} onChange={e => { setRepoPath(e.target.value); invalidatePreview(); }} style={inputStyle} placeholder="/path/to/your/repository" />
            </Field>
            <Field label="Constraints (one per line)">
              <textarea disabled={busy} value={constraints} onChange={e => { setConstraints(e.target.value); invalidatePreview(); }} rows={2} style={inputStyle} placeholder="Keep the public API compatible" />
            </Field>
            <Field label="Routing profile">
              <select disabled={busy} value={profile} onChange={e => { setProfile(e.target.value); invalidatePreview(); }} style={inputStyle}>
                <option value="auto">Auto</option><option value="preserve-quota">Preserve Quota</option>
                <option value="fastest">Fastest (measured)</option><option value="best-quality">Best Quality (measured)</option>
                <option value="lowest-tokens">Lowest Tokens (measured)</option>
              </select>
            </Field>
            <p className="fine-print">Repository context is available. File upload, memory recall and per-mission tool selection are planned.</p>
          </div>
        </details>
        <p id={helpId} className="fine-print">{conversation && "A follow-up is a new mission in this chat. It is told what the earlier missions did and stays on the same agent when that agent can take it. "}Enter sends and starts when the route can be confirmed{agentLane ? " (as the agent user)" : ""}. Paid-per-use routes and missions without a repository stop at a preview. Shift + Enter adds a line; Ctrl/⌘ + Enter previews only. Start with @claude or @codex to ask for one agent.</p>
        {error && <p role="alert" className="error">{error}</p>}
      </form>
      {explanation && <section className="shell-proposal" aria-label="Routing recommendation">
        <div className="shell-proposal-summary" role="status">
          <span className="eyebrow">Proposed route</span>
          {/* Four labelled rows answer what runs, on which model, why, and what to do next, before any details are opened. */}
          <dl className="shell-route-rows" aria-label="Route summary">
            <div>
              <dt>Tool</dt>
              <dd>
                <strong>{target ?? explanation.chosen ?? "No eligible assistant"}</strong>
                {target && explanation.chosen && <span className="fine-print">You chose it instead of the recommended {explanation.chosen}.</span>}
              </dd>
            </div>
            <div>
              <dt>Model</dt>
              <dd>
                {composed?.specDraft ? <strong>{composed.specDraft.model.primary.id}</strong> : "decided at launch"}
                <span className="fine-print">{composed?.specDraft
                  ? "The revision binds it, so the run requests it unless the task's own model override is set. The model that served the run is reported when execution provides evidence."
                  : "The model that served the run is reported when execution provides evidence."}</span>
              </dd>
            </div>
            <div>
              <dt>Why</dt>
              <dd>{explanation.ruleFired}{explanation.tieBreaker ? `. Tie broken by ${explanation.tieBreaker}` : ""}</dd>
            </div>
            <div>
              <dt>Next step</dt>
              <dd>{explanation.chosen
                ? <Button onClick={() => void start()} disabled={busy}>{composed ? "Run composed" : "Run recommended"}</Button>
                : "None yet: every candidate failed a hard filter. Open the routing evidence below."}</dd>
            </div>
          </dl>
        </div>
        {notice && <p role="alert" className="shell-drift">{notice}</p>}
        {composition.state === "off" && <p className="fine-print shell-composer-off">Composer is off for this workspace (<code>composer.enabled</code>): routing only, no composition is recorded.</p>}
        {composition.state === "error" && <p role="alert" className="error">Composition preview unavailable: {composition.message}</p>}
        {composition.state === "ready" && (
          <section className="shell-composition" aria-label="Composition preview">
            <div className="shell-composition-head">
              <span className="eyebrow">Composition{target ? ` on ${target}` : ""}</span>
              <span className="fine-print">Six stages, each with the plane's reason. Nothing is attached until you run.</span>
            </div>
            <DecisionView decision={composition.preview.decision} outcome={composition.preview.outcome}
              spec={composition.preview.specDraft} digest={composition.preview.compositionDigest} resynced={composition.preview.resynced} />
          </section>
        )}
        <details className="shell-route-details"><summary>Routing evidence & advanced overrides</summary>
            {explanation.candidates.map((c) => (
              <div
                key={c.assistantId}
                style={{
                  padding: "0.7rem 0.8rem",
                  marginBottom: "0.6rem",
                  borderRadius: 8,
                  border: `1px solid ${c.assistantId === explanation.chosen ? tokens.accent : tokens.border}`,
                  background: c.assistantId === explanation.chosen ? `${tokens.accent}0a` : "transparent",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong style={{ fontSize: "0.92rem" }}>{c.assistantId}</strong>
                  {c.assistantId === explanation.chosen && (
                    <span style={{ fontSize: "0.75rem", color: tokens.accent, fontWeight: 600 }}>RECOMMENDED</span>
                  )}
                </div>
                {c.quota && <div style={{ marginTop: "0.4rem" }}><QuotaBar {...c.quota} /></div>}
                {c.filterFailures.length > 0 ? (
                  <ul style={{ margin: "0.4rem 0 0", paddingLeft: "1.1rem", fontSize: "0.8rem", color: tokens.danger }}>
                    {c.filterFailures.map((f) => (
                      <li key={f}>{f}</li>
                    ))}
                  </ul>
                ) : (
                  <p style={{ margin: "0.4rem 0 0", fontSize: "0.8rem", color: tokens.ok }}>
                    passed all hard filters
                  </p>
                )}
                {c.assistantId === explanation.chosen && target !== undefined && (
                  <div style={{ marginTop: "0.5rem" }}>
                    <Button variant="secondary" onClick={() => void composeOn(c.assistantId, true)} disabled={busy}>
                      Compose on {c.assistantId} (recommended) again
                    </Button>
                  </div>
                )}
                {c.passedFilters && c.assistantId !== explanation.chosen && (
                  <div style={{ marginTop: "0.5rem" }}>
                    {composition.state === "ready"
                      ? <Button variant="secondary" onClick={() => void composeOn(c.assistantId)} disabled={busy || target === c.assistantId}>
                        {target === c.assistantId ? `Composed on ${c.assistantId}` : `Compose on ${c.assistantId} instead`}
                      </Button>
                      : <Button variant="secondary" onClick={() => void start(c.assistantId)} disabled={busy}>
                        Run on {c.assistantId} instead
                      </Button>}
                  </div>
                )}
              </div>
            ))}
            {eligible.length > 1 && <div className="shell-parallel">
              <p className="fine-print">Parallel execution runs multiple candidates. Choose it deliberately.</p>
              <p className="fine-print">{composition.state === "off" || !repoPath.trim()
                ? "Compare and Race start on routing only because the Composer is off or this task has no repository."
                : composition.state === "ready"
                  ? "Compare and Race compose a separate revision and profile for each candidate, each with an equal share of the remaining task token and cost budget. Runtime limits apply per run."
                  : "With the Composer enabled and a repository, Compare and Race compose a separate revision and profile for each candidate, each with an equal share of the remaining task token and cost budget. Otherwise they start on routing only."} The previewed composition does not bind these runs.</p>
              <Button variant="secondary" disabled={busy} onClick={() => void startParallel("compare")}>Compare {eligible.length}</Button>
              <Button variant="secondary" disabled={busy} onClick={() => void startParallel("race")}>Race {eligible.length}</Button>
            </div>}
            {!explanation.chosen && <p className="error">No eligible assistant — every candidate failed a hard filter.</p>}
        </details>
      </section>}
    </div>
  );
}
