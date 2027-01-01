import { TaskPlan } from "./TaskPlan.js";
import type { MissionIdeaSource } from "@agent-plane/core";
import { useCallback, useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from "react";
import { ApiError, api, failureText, type CompositionPreview, type DraftComposition, type MissionPreview, type MissionRequest, type OperatorPlan, type RoutingExplanation, type Workspace } from "./api.js";
import { composerKey, initialRepo, questionRepo, LAST_REPO_KEY, threadRepo, lostRepo, mentionDecision, newSendKey, parseMention, repoLabel, sandboxedOnMainUser, sendDecision, sendsAsAgentUser, startKeyFor, type MentionTarget } from "./chat-send.js";
import { launchChoice, routeSelector } from "./launch-choice.js";
import { agentName } from "./shell/chat-turn.js";
import { useComposerVoice } from "./composer-voice.js";
import { DecisionView } from "./Composition.js";
import { agentInitial } from "./shell/RichText.js";
import { agentChoice, appDecision, appLabel, limitLines, profileName, withApp, type AskedApp } from "./plus-menu.js";
import { PlusChip, PlusIcon, PlusMenu, type PlusLevel } from "./PlusMenu.js";
import { Button, QuotaBar, tint, tokens } from "./ui.jsx";

/**
 * The composition shown next to the route. `off` is advertised by the plane (or a legacy 404 `composer_disabled`),
 * not a guess; `error` is any other failure and leaves routing usable.
 */
type Composition =
  | { state: "none" }
  | { state: "off" }
  | { state: "ready"; preview: DraftComposition }
  | { state: "error"; message: string };

/** The composition of a stored mission. A preview brings its own. */
export const composeFor = async (taskId: string, assistantId?: string): Promise<Extract<Composition, { state: "off" | "error" }> | { state: "ready"; preview: CompositionPreview }> => {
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

/**
 * The mission on screen. Until the person runs or splits it, it exists only here: `id` is the id the plane
 * reserved for it in the preview, and `created` says whether a create has already used it.
 */
interface Draft { id: string; request: MissionRequest; key: string; plan?: OperatorPlan; created: boolean; agentLaneSend?: boolean }

const readAgents = async (): Promise<MentionTarget[]> => (await api.assistants()).map(a => ({
  id: a.id, provider: a.provider, enabled: a.enabled, ownSandbox: sandboxedOnMainUser(a),
}));

export function NewTask({ onStarted, onPreviewed, draftHandle, conversation, active = true }: {
  onStarted: (taskId: string) => void;
  onPreviewed: () => void;
  draftHandle?: Ref<NewTaskDraftHandle>;
  active?: boolean;
  /** Set when this composer continues a finished mission's chat: every create joins that thread. */
  conversation?: ChatThread;
}) {
  const inputId = useId();
  const helpId = useId();
  const menuId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const optionsButton = useRef<HTMLButtonElement>(null);
  /** Where the + menu is open, or null while it is closed. */
  const [menu, setMenu] = useState<PlusLevel | null>(null);
  const goalInput = useRef<HTMLTextAreaElement>(null);
  const [goal, setGoal] = useState("");
  const [constraints, setConstraints] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [profile, setProfile] = useState("auto");
  /** The one agent picked in the + menu. A leading @mention outranks it. */
  const [picked, setPicked] = useState("");
  /** The installed app this message asked for. */
  const [app, setApp] = useState<AskedApp | null>(null);
  const [sourceIdea, setSourceIdea] = useState<MissionIdeaSource>();
  /** One logical Send that passed the guard, kept across a retry so a lost response never makes a second task or run. */
  const cleared = useRef<{ draft: Draft; confirm: { assistantId: string; compositionDigest: string } } | undefined>(undefined);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  /** The assistants a leading @mention may name. */
  const [agents, setAgents] = useState<MentionTarget[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const taskId = draft?.id ?? null;
  const [explanation, setExplanation] = useState<RoutingExplanation | null>(null);
  const [composition, setComposition] = useState<Composition>({ state: "none" });
  /** The assistant the operator asked to compose on instead of the recommended one. */
  const [target, setTarget] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | null>(null);
  /** Set when a send stopped because this workspace runs every mission in a repository and none is chosen. */
  const [askRepo, setAskRepo] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Technical details stay folded unless something in them needs a look.
  const [techOpen, setTechOpen] = useState(false);
  const invalidatePreview = () => {
    cleared.current = undefined;
    setDraft(null);
    setExplanation(null);
    setComposition({ state: "none" });
    setTarget(undefined);
    setTechOpen(false);
    setNotice(null);
    setAskRepo(false);
  };
  const voice = useComposerVoice(active && !busy, text => {
    setGoal(current => current + (current && !/\s$/.test(current) ? " " : "") + text);
    invalidatePreview();
  });
  const reset = () => { setGoal(""); setSourceIdea(undefined); setMenu(null); setPicked(""); setApp(null); invalidatePreview(); };
  // A pick leads back to the message, except by touch, where that would open the keyboard.
  const closeMenu = useCallback((why: "picked" | "dismissed" | "left") => {
    setMenu(null);
    if (why === "left") return;
    const touch = window.matchMedia?.("(pointer: coarse)").matches;
    (why === "picked" && !touch ? goalInput : optionsButton).current?.focus();
  }, []);

  useImperativeHandle(draftHandle, () => ({
    loadDraft(nextGoal, nextConstraints, nextSourceIdea) {
      if (busy) return "busy";
      const hasDraft = goal.trim() || constraints.trim() || repoPath.trim() || profile !== "auto" || picked || app || taskId;
      if (hasDraft && !window.confirm("Replace the current Shell draft with this idea?")) return "cancelled";
      voice.abort();
      invalidatePreview();
      setError(null);
      setGoal(nextGoal);
      setSourceIdea(nextSourceIdea);
      setConstraints(nextConstraints);
      setRepoPath("");
      setProfile("auto");
      setPicked("");
      setApp(null);
      setMenu(null);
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
    void readAgents().then(list => {
      if (!disposed) setAgents(list);
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, []);
  const mention = parseMention(goal, agents);
  const thread = conversation ? { conversationId: conversation.id } : {};
  /** The one agent this message is for, or "" when the plane picks. */
  const asked = mention.kind === "agent" ? mention.assistantId : picked;
  /** The goal and override a create sends; a mention error stops before any request. */
  const request = () => {
    if (mention.kind === "error") { setError(mention.message); return undefined; }
    return { goal: withApp(mention.goal, app), ...(app ? { requiredAppId: app.id } : {}), ...(asked ? { overrides: { assistantId: asked } } : {}) };
  };
  const asksFreely = questionRepo(workspace?.repoAllowlist ?? []) !== undefined && !lostRepo(workspace?.repoAllowlist ?? [], conversation?.repoPath ?? null);
  const agentLane = workspace?.execution?.agentUser === true;
  const selected = target ?? asked;
  const asAgentUser = draft?.agentLaneSend ? draft.request.runAs === "agent" : sendsAsAgentUser(agentLane, selected, agents);

  // Only Send can make this exception. Recheck the named entry just before previewing it.
  const sendUser = async (id: string): Promise<MissionRequest["runAs"]> => {
    if (sendsAsAgentUser(true, id, agents)) return "agent";
    const fresh = await readAgents().catch(() => null);
    if (!fresh) return "agent";
    setAgents(fresh);
    return sendsAsAgentUser(true, id, fresh) ? "agent" : undefined;
  };
  const rememberRepo = (path: string) => { try { window.localStorage.setItem(LAST_REPO_KEY, path); } catch { /* best effort */ } };

  const requestFor = (wanted: Pick<MissionRequest, "goal" | "overrides" | "requiredAppId">, repo: string): MissionRequest => ({
    ...wanted,
    constraints: limitLines(constraints),
    repoPath: repo || undefined,
    profile,
    ...thread,
  });

  /** Shows a mission nobody has created. */
  const show = (previewed: MissionPreview, mission: MissionRequest, agentLaneSend = false) => {
    setDraft({ id: previewed.draftId, agentLaneSend, request: mission, key: newSendKey(), plan: previewed.plan, created: false });
    setTarget(undefined);
    setComposition(previewed.composition ? { state: "ready", preview: previewed.composition } : { state: "off" });
    setExplanation(previewed.explanation);
  };

  /** Shows the current route of a mission that was already created but did not start. */
  const showCreated = async (mission: Draft) => {
    setDraft({ ...mission, plan: undefined, created: true });
    setTarget(undefined);
    // The composition routes the task itself and records that decision, so it is read back
    // rather than routed a second time. With the composer off, routing is all there is.
    const composed = await composeFor(mission.id);
    setComposition(composed);
    const recorded = composed.state === "ready" && composed.preview.routingDecisionId !== null
      ? (await api.routing(mission.id)).at(-1)?.explanation
      : undefined;
    setExplanation(recorded ?? await api.route(mission.id));
    onPreviewed();
  };

  /** Turns the mission on screen into a stored one. Repeating it is safe: the key makes it the same mission. */
  const create = async (mission: Draft) => {
    if (mission.created) return;
    await api.createTask({ ...mission.request, draftId: mission.id, idempotencyKey: mission.key, ...(sourceIdea ? { sourceIdea } : {}) });
    mission.created = true;
    onPreviewed();
  };

  const readWorkspace = async () => {
    const read = workspace ?? await api.workspace().catch(() => null);
    if (read) setWorkspace(read);
    return read;
  };
  /**
   * Where the message runs. With no repository chosen it goes to the workspace's place for questions, without
   * asking, unless this chat was about a repository that can't be named any more. A workspace that has none and refuses missions without a repository (`composer.requireRevision`)
   * is the only one where a send still has to ask; `null` then.
   */
  const placeFor = (repo: string, read: Workspace | null): string | null => {
    if (repo) return repo;
    const allowlist = read?.repoAllowlist ?? [];
    const question = questionRepo(allowlist);
    if (question && !lostRepo(allowlist, conversation?.repoPath ?? null)) return question;
    return read?.composer?.enabled !== false && read?.composer?.requireRevision === true ? null : "";
  };

  /**
   * Send (D1): preview, check it (D2, chat-send.ts), then create and start exactly that route with `confirm`.
   * Anything the guard will not start stops at the preview with the reason, and no mission exists. The create
   * and the start carry idempotency keys, so pressing Send again after a failure resumes the same request.
   */
  const send = async (chosen = repoPath.trim()) => {
    if (busy || !goal.trim() || taskId) return;
    voice.abort();
    setMenu(null);
    const wanted = request();
    if (!wanted) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      if (!cleared.current) {
        const current = await readWorkspace();
        if (!current) { setError("Could not read the workspace. Nothing started. Try sending again."); return; }
        const repo = placeFor(chosen, current);
        if (repo === null) { setAskRepo(true); return; }
        const agentLaneSend = !!repo && current.execution?.agentUser === true;
        const mission = requestFor(wanted, repo);
        if (agentLaneSend) mission.runAs = await sendUser(asked);
        const previewed = await api.previewTask(mission);
        // A named agent the plane did not choose stops first, then an app the mission would run without; then the
        // same guard as automatic routing (paid, digest, estimate).
        const decision = !repo
          ? { kind: "preview" as const, reason: "No repository is selected, so this stopped at a preview. Chat missions start directly only in an allowlisted repository." }
          : (asked ? mentionDecision(asked, previewed.explanation) : undefined)
            ?? appDecision(app, previewed.composition, previewed.explanation) ?? sendDecision(previewed);
        if (decision.kind === "preview") {
          show(previewed, mission, agentLaneSend);
          setNotice(decision.reason);
          return;
        }
        cleared.current = { draft: { id: previewed.draftId, agentLaneSend, request: mission, key: newSendKey(), created: false }, confirm: decision.confirm };
      }
      const { draft: mission, confirm } = cleared.current;
      await create(mission);
      rememberRepo(chosen);
      try {
        await api.start(mission.id, undefined, confirm.compositionDigest, { confirm, idempotencyKey: startKeyFor(mission.key) });
      } catch (e) {
        if (e instanceof ApiError && e.reason === "route_changed") {
          await showCreated(mission);
          setNotice("The route changed between the proposal and the start, so nothing started. Review the new route, then run it.");
          return;
        }
        throw e;
      }
      onStarted(mission.id);
      reset();
    } catch (e) {
      setError(`${failureText(e)} Press Send again to retry this same request; it will not start a second mission.`);
    } finally {
      setBusy(false);
    }
  };

  const previewRoute = async () => {
    voice.abort();
    setMenu(null);
    setError(null);
    const wanted = request();
    if (!wanted) return;
    setBusy(true);
    try {
      if (draft?.created) { await showCreated(draft); setNotice(null); return; }
      const mission = requestFor(wanted, repoPath.trim() || (placeFor("", await readWorkspace()) ?? ""));
      const previewed = await api.previewTask(mission);
      const without = appDecision(app, previewed.composition, previewed.explanation);
      setNotice(without?.kind === "preview" ? without.reason : null);
      show(previewed, mission);
    } catch (e) {
      setError(`${failureText(e)} Nothing was created. Press Preview routing to try again.`);
    } finally {
      setBusy(false);
    }
  };

  const choices = (workspace?.repoAllowlist ?? []).slice(0, 6);
  /** Who the box says will do it. */
  const who = asked ? agentChoice(asked, agents) : profileName(profile);
  const limits = limitLines(constraints).length;
  const eligible = explanation?.candidates.filter((c) => c.passedFilters) ?? [];
  const composed = composition.state === "ready" && composition.preview.outcome.status === "composed" ? composition.preview : null;
  // With composer.requireRevision the plane refuses a start that carries no revision (422), so a preview
  // that did not compose offers no Run button: pressing it could only fail.
  const unrunnable = composition.state === "ready" && !composed && workspace?.composer?.requireRevision === true
    ? composition.preview.outcome : null;
  const noRepository = unrunnable?.status === "skipped" && unrunnable.reason === "no_repository";
  const runsOn = target ?? explanation?.chosen;
  const appHold = explanation && appDecision(app, composed, { chosen: runsOn });
  const launch = explanation && runsOn
    ? launchChoice(explanation, runsOn, composed?.specDraft?.model.primary.id ?? routeSelector(explanation, runsOn), workspace?.routing?.appliesEffort === true,
      composed ? composed.modelSelection : explanation.chosen === runsOn ? explanation.modelSelection : undefined) : null;
  // Open the details by themselves only when they hold the reason nothing can run.
  const needsLook = !!explanation && (!explanation.chosen || (!!unrunnable && !noRepository) || composition.state === "error");
  useEffect(() => { if (needsLook) setTechOpen(true); }, [needsLook]);

  const startParallel = async (mode: "compare" | "race") => {
    if (!draft || appHold) return;
    setError(null);
    setBusy(true);
    try {
      await create(draft);
      await api.startParallel(draft.id, eligible.map((c) => c.assistantId), mode);
      onStarted(draft.id);
      reset();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** Runs what was previewed. With a composition, the digest the operator saw is what the plane must reproduce. */
  const start = async (assistantId?: string) => {
    if (!draft || appHold) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await create(draft);
      await api.start(draft.id, assistantId ?? target, composed?.compositionDigest ?? undefined);
      onStarted(draft.id);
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
    if (!draft) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      // The recommended route is composed without an override, so it is the plane's own choice again.
      const on = recommended ? undefined : assistantId;
      const mission = { ...draft.request };
      if (draft.agentLaneSend) {
        mission.runAs = await sendUser(on ?? asked);
        if (draft.created && mission.runAs !== draft.request.runAs) {
          setError("This mission already has an execution user. Send a new message to switch agents.");
          return;
        }
      }
      if (draft.created) setComposition(await composeFor(draft.id, on));
      else {
        const previewed = await api.previewTask({ ...mission, ...(on ? { on } : {}) });
        show(previewed, mission, draft.agentLaneSend);
        // The recommendation stays on screen beside what was chosen instead of it.
        if (on) setExplanation(explanation);
      }
      setTarget(on);
    } catch (e) {
      setError(failureText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="shell-intake">
      <form ref={formRef} className={conversation ? "shell-composer shell-composer-thread" : "shell-composer"} aria-label={conversation ? "Continue this chat" : "Command"} onSubmit={e => { e.preventDefault(); if (!busy && goal.trim()) void previewRoute(); }}>
        <label className="shell-goal-label" htmlFor={inputId}>{conversation ? "Continue this chat" : "What should Agentic OS do?"}</label>
        <div className="shell-composer-pill">
          <textarea dir="auto" ref={goalInput} id={inputId} aria-describedby={helpId} disabled={busy} value={goal}
            onChange={e => { setGoal(e.target.value); invalidatePreview(); }} rows={1}
            placeholder={conversation ? "Ask a follow-up…" : "Ask Agentic OS…"}
            onKeyDown={e => {
              const action = composerKey({ key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing });
              if (action === "preview") { e.preventDefault(); if (!busy && goal.trim()) void previewRoute(); }
              if (action === "send") { e.preventDefault(); if (!taskId) void send(); }
            }} />
          <div className="shell-composer-tools">
            <button ref={optionsButton} className="shell-composer-icon plus-toggle" type="button" aria-label="Composer options" aria-haspopup="true"
              aria-expanded={menu !== null} aria-controls={menu ? menuId : undefined} disabled={busy} onClick={() => setMenu(menu ? null : "root")}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
            </button>
            <div className="plus-chips">
              <PlusChip icon="repository" title={repoPath || undefined} disabled={busy} onOpen={() => setMenu("repository")}
                label={repoPath.trim() ? repoLabel(repoPath.trim()) : asksFreely ? "Question, no repository" : "No repository"}
                onRemove={repoPath.trim() ? () => { setRepoPath(""); invalidatePreview(); } : undefined} />
              {app && <PlusChip icon="app" label={appLabel(app)} disabled={busy} onOpen={() => setMenu("app")} onRemove={() => { setApp(null); invalidatePreview(); }} />}
              {who !== "Automatic" && <PlusChip className="plus-narrow" icon="agent" label={who} disabled={busy} onOpen={() => setMenu("agent")}
                onRemove={mention.kind === "agent" ? undefined : () => { setProfile("auto"); setPicked(""); invalidatePreview(); }} />}
              {limits > 0 && <PlusChip icon="limits" label={`${limits} ${limits === 1 ? "limit" : "limits"}`} disabled={busy} onOpen={() => setMenu("limits")}
                onRemove={() => { setConstraints(""); invalidatePreview(); }} />}
            </div>
            <button type="button" className="plus-who" aria-label={`Agent: ${who}`} aria-haspopup="true" disabled={busy} onClick={() => setMenu("agent")}>{who}<PlusIcon name="down" /></button>
            <span className="sr-only" role="status">{asked ? `Asked for ${asked}` : ""}</span>
            {/* Nothing to preview in an empty box, so the box stays quiet until you write. */}
            {(busy || taskId || goal.trim()) && <button className="shell-composer-link" type="submit" disabled={busy || !goal.trim()}>
              {busy ? "Preparing…" : taskId ? "Re-route" : "Preview routing"}
            </button>}
            {voice.supported && <button className="shell-composer-icon" type="button" aria-label={voice.listening ? "Stop dictation" : "Start dictation"}
              aria-pressed={voice.listening} title={voice.listening ? "Stop dictation" : "Dictate using your browser"}
              disabled={busy} onClick={voice.toggle}>
              <svg aria-hidden="true" viewBox="0 0 24 24">{voice.listening
                ? <rect x="7" y="7" width="10" height="10" rx="1" />
                : <><rect x="9" y="3" width="6" height="13" rx="3" /><path d="M5 11v2a7 7 0 0 0 14 0v-2M12 20v2M9 22h6" /></>}</svg>
            </button>}
            {!taskId && <button className="shell-composer-icon shell-send" type="button" aria-label="Send" title="Send (Enter)"
              disabled={busy || !goal.trim()} onClick={() => void send()}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 19V5m-6 6 6-6 6 6" /></svg>
            </button>}
          </div>
        </div>
        <p id={helpId} hidden>Press Enter to send, or Shift and Enter for a new line.</p>
        {agentLane && !asAgentUser && <p className="fine-print">{selected} runs as your main user, in its own sandbox.</p>}
        {menu && !busy && <PlusMenu id={menuId} level={menu} onLevel={setMenu} onClose={closeMenu} anchor={formRef} trigger={optionsButton}
          repos={workspace?.repoAllowlist ?? []} repoPath={repoPath.trim()} asksFreely={asksFreely} onRepo={path => { setRepoPath(path); invalidatePreview(); }}
          app={app} onApp={next => { setApp(next); invalidatePreview(); }}
          agents={agents} asked={asked} profile={profile} onAgent={(nextProfile, agent) => { setProfile(nextProfile); setPicked(agent); invalidatePreview(); }}
          limits={constraints} onLimits={text => { setConstraints(text); invalidatePreview(); }}
          dictation={voice.supported ? { language: voice.language, disabled: voice.listening, onLanguage: voice.setLanguage } : undefined}
          help={<>
            {conversation && <p>A follow-up is a new mission in this chat. The earlier missions provide context and the same agent is preferred when eligible.</p>}
            <p>Enter sends{asAgentUser ? " (as the agent user)" : ""} · Shift+Enter adds a line · Ctrl/⌘+Enter previews only · @claude / @codex asks for an agent.</p>
            <p>{asksFreely ? "A question needs no repository. Paid and unconfirmable routes stop for review." : "Paid routes, unconfirmable routes and missions without a repository stop for review."} A preview creates nothing.</p>
            {voice.supported && <p>Dictation uses your browser's speech service. Agentic OS does not upload or store audio.</p>}
          </>} />}
        {voice.listening && <p className="shell-composer-voice-status fine-print" role="status">Listening… Dictation never sends automatically.</p>}
        {voice.error && <p role="alert" className="error">{voice.error}</p>}
        {error && <p role="alert" className="error">{error}</p>}
      </form>
      {askRepo && <section className="shell-proposal shell-ask-repo" aria-label="Choose a repository">
        <div role="status">
          <h2 className="shell-ready-title">Not sent yet. Where should this run?</h2>
          <p>{choices.length === 0
            ? "Every mission here runs in a repository, and this workspace has none to choose from. Add one to its configuration first."
            : "Every mission here runs in a repository. Choose one and your message is sent."}</p>
        </div>
        <div className="shell-ask-repo-choices">
          {choices.map(entry => <Button key={entry} variant="secondary" disabled={busy}
            onClick={() => { setRepoPath(entry); setAskRepo(false); void send(entry); }}>{repoLabel(entry)}</Button>)}
        </div>
      </section>}
      {explanation && <section className="shell-proposal" aria-label="Routing recommendation">
        {/* One plain card first: who runs it, on which model, and the button. The reason, route table,
            composition stages, limits and digests fold under Technical details. */}
        <div className="shell-ready" role="status">
          <span className="chat-avatar" aria-hidden="true">{agentInitial(target ?? explanation.chosen)}</span>
          <div className="shell-ready-text">
            <h2 className="shell-ready-title">{!launch ? "No agent can take this yet" : unrunnable || appHold ? `Preview only: would go to ${launch.headline}` : `Ready to send to ${launch.headline}`}</h2>
            {launch?.note && !unrunnable && <p className="shell-ready-open">{launch.note}</p>}
            {/* The account ID only when it adds something, such as which of two Claude accounts. */}
            {runsOn && agentName(runsOn).toLowerCase() !== runsOn.toLowerCase() && <p className="fine-print">Account: {runsOn}</p>}
            {target && explanation.chosen && <p className="fine-print">You chose it instead of the recommended {explanation.chosen}.</p>}
          </div>
          {explanation.chosen && !unrunnable && !appHold && <Button onClick={() => void start()} disabled={busy}>{composed ? "Run composed" : "Run recommended"}</Button>}
        </div>
        {appHold?.kind === "preview" && appHold.reason !== notice && <p className="shell-ready-blocked">{appHold.reason}</p>}
        {!explanation.chosen
          ? <p className="shell-ready-blocked">Nothing can start: every agent failed a hard filter. Technical details says why.</p>
          : unrunnable && <p className="shell-ready-blocked">{noRepository
            ? "Every mission here runs in a repository, and this one has none. Choose one in the + menu and send it again."
            : "This mission could not be prepared, so it can't run here. Technical details says why."}</p>}
        {notice && <p role="alert" className="shell-drift">{notice}</p>}
        {draft && <TaskPlan key={draft.id} taskId={draft.id} draft={draft.plan && { plan: draft.plan, create: () => create(draft) }}
          onSplit={() => { onPreviewed(); reset(); window.location.hash = `/missions/${encodeURIComponent(draft.id)}`; }} />}
        {composition.state === "error" && <p role="alert" className="error">Composition preview unavailable: {composition.message}</p>}
        <details className="shell-technical" open={techOpen} onToggle={e => setTechOpen(e.currentTarget.open)}>
          <summary>Technical details · route{composition.state === "ready" ? ", composition stages" : ""}, limits and evidence</summary>
          <p className="fine-print">Why this agent: {explanation.ruleFired}{explanation.tieBreaker ? `. Tie broken by ${explanation.tieBreaker}` : ""}</p>
          {launch?.why && <p className="fine-print">Why this model: {launch.why}</p>}
        {composition.state === "off" && <p className="fine-print shell-composer-off">Composer is off for this workspace (<code>composer.enabled</code>): routing only, no composition is recorded.</p>}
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
                  background: c.assistantId === explanation.chosen ? tint(tokens.accent, 4) : "transparent",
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
                    {composition.state === "ready" || draft?.agentLaneSend
                      ? <Button variant="secondary" onClick={() => void composeOn(c.assistantId)} disabled={busy || target === c.assistantId}>
                        {target === c.assistantId ? `Composed on ${c.assistantId}` : `Compose on ${c.assistantId} instead`}
                      </Button>
                      : <Button variant="secondary" onClick={() => void start(c.assistantId)} disabled={busy || !!appHold}>
                        Run on {c.assistantId} instead
                      </Button>}
                  </div>
                )}
              </div>
            ))}
            {!appHold && eligible.length > 1 && !(draft?.agentLaneSend && !asAgentUser) && <div className="shell-parallel">
              <p className="fine-print">Parallel execution runs multiple candidates. Choose it deliberately.</p>
              <p className="fine-print">{composition.state === "off" || !draft?.request.repoPath
                ? "Compare and Race start on routing only because the Composer is off or this task has no repository."
                : composition.state === "ready"
                  ? "Compare and Race compose a separate revision and profile for each candidate, each with an equal share of the remaining task token and cost budget. Runtime limits apply per run."
                  : "With the Composer enabled and a repository, Compare and Race compose a separate revision and profile for each candidate, each with an equal share of the remaining task token and cost budget. Otherwise they start on routing only."} The previewed composition does not bind these runs.</p>
              <Button variant="secondary" disabled={busy} onClick={() => void startParallel("compare")}>Compare {eligible.length}</Button>
              <Button variant="secondary" disabled={busy} onClick={() => void startParallel("race")}>Race {eligible.length}</Button>
            </div>}
            {!explanation.chosen && <p className="error">No eligible assistant — every candidate failed a hard filter.</p>}
        </details>
        </details>
      </section>}
    </div>
  );
}
