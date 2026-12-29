import { goalTitle } from "../goal-title.js";
import { FoldedRequest } from "./RichText.js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  MISSION_IDEA_STAGES, filterMissionIdeas, previewMissionIdea, type MissionIdea, type MissionIdeaDraft,
  type MissionIdeaStage, type MissionIdeaTaskLink, type SaveMissionIdea,
} from "@agent-plane/core";
import type { NewTaskDraftHandle } from "../NewTask.js";
import { ApiError, api } from "../api.js";
import { usePhone } from "./historyPanel.js";
import { ideaLook, ideasHeadline, NEXT_STAGE } from "./idea-glass.js";
import "../styles/mission-ideas.css";

const labels: Record<MissionIdeaStage, string> = {
  idea: "Ideas",
  needs_clarification: "Needs clarification",
  ready_to_plan: "Ready to plan",
};
const emptyDraft: MissionIdeaDraft = {
  title: "", goal: "", success: "", question: "", referenceUrl: "", stage: "idea",
};
const saveBody = (draft: MissionIdeaDraft, expectedRevision: number): SaveMissionIdea => ({
  title: draft.title, goal: draft.goal, success: draft.success,
  question: draft.question, referenceUrl: draft.referenceUrl, stage: draft.stage, expectedRevision,
});
type SaveError = { message: string; conflict: boolean };
const saveError = (err: unknown): SaveError =>
  ({ message: err instanceof Error ? err.message : String(err), conflict: err instanceof ApiError && err.status === 409 });

const Icon = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>;
const CLOSE = "M6 6l12 12M18 6L6 18";

/** One idea's fields, in a dialog. What you wrote is only dropped when you say so. */
function IdeaEditor({ idea, onSaved, onClose, onReload }: {
  idea: MissionIdea | null;
  onSaved: (idea: MissionIdea) => void;
  onClose: () => void;
  onReload: () => void;
}) {
  const [id] = useState(() => idea?.id ?? crypto.randomUUID());
  const [draft, setDraft] = useState<MissionIdeaDraft>(() => idea ?? emptyDraft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<SaveError | null>(null);
  const name = idea ? "Edit idea" : "New idea";

  const dialog = useRef<HTMLDialogElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
    titleInput.current?.focus();
  }, []);

  function change<K extends keyof MissionIdeaDraft>(field: K, value: MissionIdeaDraft[K]) {
    setDraft(current => ({ ...current, [field]: value }));
  }
  // The dialog closes itself, so the browser gives the focus back to the button that opened it.
  const close = () => dialog.current?.close();
  function mayClose() {
    const start = idea ?? emptyDraft;
    const written = (Object.keys(emptyDraft) as (keyof MissionIdeaDraft)[]).some(field => draft[field] !== start[field]);
    return !saving && (!written || window.confirm("Close without saving what you wrote?"));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || error?.conflict) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await api.saveMissionIdea(id, saveBody(draft, idea?.revision ?? 0));
      close();
      onSaved(saved);
    } catch (err) {
      setError(saveError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog ref={dialog} className="agent-add" aria-labelledby="idea-editor-title" onCancel={event => { if (!mayClose()) event.preventDefault(); }} onClose={onClose}>
      <form className="agent-add-body idea-editor" aria-label={name} onSubmit={save}>
        <div className="agent-add-head">
          <h2 id="idea-editor-title">{name}</h2>
          <button type="button" className="agent-round" aria-label="Close" onClick={() => { if (mayClose()) close(); }}><Icon d={CLOSE} /></button>
        </div>
        <fieldset disabled={saving}>
          <label>Title<input dir="auto" ref={titleInput} required maxLength={160} value={draft.title} onChange={e => change("title", e.target.value)} /></label>
          <label>Goal<textarea dir="auto" required maxLength={4000} value={draft.goal} onChange={e => change("goal", e.target.value)} /></label>
          <label>Done when<textarea dir="auto" maxLength={4000} value={draft.success} onChange={e => change("success", e.target.value)} /></label>
          <label>Open question<textarea dir="auto" maxLength={4000} value={draft.question} onChange={e => change("question", e.target.value)} /></label>
          <label>Reference link<input type="url" maxLength={2048} value={draft.referenceUrl} onChange={e => change("referenceUrl", e.target.value)} /></label>
          <label>Status<select value={draft.stage} onChange={e => change("stage", e.target.value as MissionIdeaStage)}>
            {MISSION_IDEA_STAGES.map(stage => <option key={stage} value={stage}>{labels[stage]}</option>)}
          </select></label>
          {error && <p role="alert">{error.message}</p>}
          <div className="idea-actions">
            <button type="submit" className="btn btn-primary" disabled={error?.conflict}>{saving ? "Saving…" : "Save idea"}</button>
            <button type="button" className="btn" onClick={close}>Cancel</button>
            {error?.conflict && <button type="button" className="btn" onClick={onReload}>Discard edits and reload</button>}
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}

/** The chosen idea: what it says, the missions that came from it, and the next step it is ready for. */
function IdeaPanel({ idea, links, onClose, onEdit, onSaved, onReload, onOpenInShell }: {
  idea: MissionIdea; links: MissionIdeaTaskLink[];
  onClose: () => void; onEdit: () => void; onSaved: (idea: MissionIdea) => void; onReload: () => void;
  onOpenInShell: NewTaskDraftHandle["loadDraft"];
}) {
  const preview = previewMissionIdea(idea);
  const next = NEXT_STAGE[idea.stage];
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<SaveError | null>(null);

  function start() {
    const constraints = [
      preview.success && `What success looks like: ${preview.success}`,
      preview.question && `Open question: ${preview.question}`,
      preview.referenceUrl && `Reference: ${preview.referenceUrl}`,
    ].filter(Boolean).join("\n");
    setBusy(onOpenInShell(preview.goal, constraints, { ideaId: preview.ideaId, revision: preview.revision }) === "busy");
  }
  async function move(stage: MissionIdeaStage) {
    setSaving(true);
    setError(null);
    try {
      onSaved(await api.saveMissionIdea(idea.id, saveBody({ ...idea, stage }, idea.revision)));
    } catch (err) {
      setError(saveError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <article id="idea-panel" className="idea-panel" aria-label={idea.title}>
      <header><span>{labels[idea.stage]}</span>
        <button type="button" className="agent-round" aria-label="Close" onClick={onClose}><Icon d={CLOSE} /></button></header>
      <h2 dir="auto">{idea.title}</h2>
      <div className="idea-goal"><FoldedRequest text={preview.goal} /></div>
      {preview.question && <p className="idea-question" dir="auto"><span className="sr-only">Open question: </span>{preview.question}</p>}
      <p className="idea-done"><span>Done when</span>{preview.success ? <bdi>{preview.success}</bdi> : "Not written yet"}</p>
      {links.length > 0 && <section className="idea-links" aria-label="Linked missions">
        <h3>{links.length === 1 ? "One mission came from this" : `${links.length} missions came from this`}</h3>
        <ul>{links.map(link => <li key={link.taskId}>
          <a dir="auto" href={`#/missions/${encodeURIComponent(link.taskId)}`} title={link.goal}>{goalTitle(link.goal)}</a>
          {link.revision !== idea.revision && <small>From revision {link.revision}</small>}
        </li>)}</ul>
      </section>}
      {error && <p role="alert">{error.message} {error.conflict && <button type="button" className="btn" onClick={onReload}>Reload ideas</button>}</p>}
      {busy && <p role="status">Another mission is being sent. Try again in a moment.</p>}
      <div className="idea-actions">
        {next ? <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void move(next.stage)}>{saving ? "Saving…" : next.words}</button>
          : <button type="button" className="btn btn-primary" onClick={start}>Start a mission</button>}
        <button type="button" className="btn" disabled={saving} onClick={onEdit}>Edit</button>
        {preview.referenceUrl && <a href={preview.referenceUrl}>Open reference</a>}
      </div>
      <details className="idea-id"><summary>Revision {idea.revision}</summary><p>For the command line: <code>{idea.id}</code></p></details>
    </article>
  );
}

/** Every idea is a glass drop. It is far and frosted at first, and gets closer and clearer until it can be planned. */
export function MissionIdeas({ ideaId, onOpenInShell, onSaved }: {
  ideaId?: string;
  /** An idea was added or changed, so a list elsewhere is out of date. */
  onSaved?: () => void;
  onOpenInShell: NewTaskDraftHandle["loadDraft"];
}) {
  const [ideas, setIdeas] = useState<MissionIdea[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [links, setLinks] = useState<MissionIdeaTaskLink[]>([]);
  const [linksError, setLinksError] = useState(false);
  const [picked, setPicked] = useState(ideaId);
  const drops = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<MissionIdea | "new" | null>(null);
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [stageFilter, setStageFilter] = useState<MissionIdeaStage | "">("");
  const visibleIdeas = filterMissionIdeas(ideas ?? [], { stage: stageFilter || undefined, query });
  // On a wide page they come closer from top to bottom. A phone starts with what is ready.
  const phone = usePhone();
  const visibleStages = stageFilter ? [stageFilter] : phone ? [...MISSION_IDEA_STAGES].reverse() : MISSION_IDEA_STAGES;
  const filtered = Boolean(query.trim() || stageFilter);

  useEffect(() => {
    let disposed = false;
    api.missionIdeas().then(result => {
      if (!disposed) setIdeas(result);
    }).catch((err: unknown) => {
      if (!disposed) setError(err instanceof Error ? err.message : String(err));
    });
    api.missionIdeaTaskLinks().then(result => {
      if (!disposed) setLinks(result);
    }).catch((err: unknown) => {
      if (!disposed && !(err instanceof ApiError && err.status === 404)) setLinksError(true);
    });
    return () => { disposed = true; };
  }, [reload]);

  const loaded = ideas !== null;
  useEffect(() => {
    if (ideaId && loaded) drops.current?.querySelector('.idea[aria-pressed="true"]')?.scrollIntoView({ block: "center" });
  }, [ideaId, loaded]);

  function reloadIdeas() {
    setEditor(null);
    setIdeas(null);
    setError(null);
    setLinks([]);
    setLinksError(false);
    setNotice("");
    setPicked(ideaId);
    setReload(current => current + 1);
  }

  function keep(saved: MissionIdea, words: string) {
    setIdeas(current => [saved, ...(current ?? []).filter(old => old.id !== saved.id)]);
    setPicked(saved.id);
    setNotice(words);
    onSaved?.();
  }
  function edit(what: MissionIdea | "new") {
    setNotice("");
    setEditor(what);
  }
  function closePanel() {
    drops.current?.querySelector<HTMLElement>('.idea[aria-pressed="true"]')?.focus();
    setPicked(undefined);
  }
  /** You look through the list: the last notice is old, and on a phone the panel lies over the list. */
  const uncover = () => { setNotice(""); if (phone) setPicked(undefined); };
  const chosen = visibleIdeas.find(idea => idea.id === picked);

  return (
    <div className="mission-ideas">
      <header className="ideas-head">
        <h1><span className="sr-only">Mission ideas. </span>{ideasHeadline(ideas, !!error)}</h1>
        <div className="ideas-tools">
          {ideas && ideas.length > 0 && <label className="ideas-search"><Icon d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20 20l-4-4" />
            <input dir="auto" type="search" aria-label="Search ideas" placeholder="Search ideas" value={query} onChange={event => { uncover(); setQuery(event.target.value); }} /></label>}
          {(!ideas || ideas.length > 0) && <button type="button" className="btn btn-primary" disabled={!ideas} onClick={() => edit("new")}>New idea</button>}
        </div>
      </header>
      <p className="ideas-note" role="status">{notice || (filtered && ideas ? visibleIdeas.length === 0 ? "No matching ideas."
        : `${visibleIdeas.length} matching ${visibleIdeas.length === 1 ? "idea" : "ideas"}.` : "")}</p>
      {ideaId && ideas && !ideas.some(idea => idea.id === ideaId) && <p role="status">Source idea unavailable.</p>}
      {linksError && <p role="status">Linked missions unavailable. <button type="button" className="btn" onClick={reloadIdeas}>Retry</button></p>}
      {error ? <p role="alert">Ideas unavailable: {error} <button type="button" className="btn" onClick={reloadIdeas}>Retry</button></p>
        : !ideas && <p role="status">Loading ideas…</p>}
      {editor && <IdeaEditor key={editor === "new" ? "new" : editor.id} idea={editor === "new" ? null : editor}
        onSaved={saved => keep(saved, "Idea saved.")} onClose={() => setEditor(null)} onReload={reloadIdeas} />}
      {ideas?.length === 0 && <div className="ideas-none"><i className="idea-drop" data-stage="idea" data-look="a" aria-hidden="true" />
        <p>Write one line. It can wait here until it is clear.</p>
        <button type="button" className="btn btn-primary" onClick={() => edit("new")}>New idea</button></div>}
      {ideas && ideas.length > 0 && <div className="ideas-body" data-open={chosen ? "" : undefined}>
        <div className="ideas-depth" ref={drops}>
          {visibleStages.map(stage => {
            const here = visibleIdeas.filter(idea => idea.stage === stage);
            const count = ideas.filter(idea => idea.stage === stage).length;
            return <section key={stage} className="ideas-row" data-stage={stage} aria-label={labels[stage]}>
              <button type="button" className="ideas-stage" aria-pressed={stageFilter === stage} title={stageFilter === stage ? "Show every idea" : `Show only ${labels[stage]}`}
                onClick={() => { uncover(); setStageFilter(stageFilter === stage ? "" : stage); }}>{labels[stage]} <b>{count}</b></button>
              <div>
                {here.map(idea => {
                  const { look, flip } = ideaLook(idea.id);
                  return <button key={idea.id} type="button" className="idea" aria-pressed={idea === chosen} aria-controls={idea === chosen ? "idea-panel" : undefined}
                    onClick={() => { setNotice(""); setPicked(idea === chosen ? undefined : idea.id); }}>
                    <i className="idea-drop" data-stage={stage} data-look={look} data-flip={flip || undefined} aria-hidden="true" />
                    <strong dir="auto">{idea.title}</strong>
                    {stage === "needs_clarification" && idea.question && <small dir="auto">{idea.question}</small>}
                  </button>;
                })}
                {here.length === 0 && !filtered && <p>None now.</p>}
              </div>
            </section>;
          })}
        </div>
        {chosen && <IdeaPanel key={chosen.id} idea={chosen} links={links.filter(link => link.ideaId === chosen.id)} onClose={closePanel} onEdit={() => edit(chosen)}
          onSaved={saved => keep(saved, `Moved to ${labels[saved.stage]}.`)} onReload={reloadIdeas} onOpenInShell={onOpenInShell} />}
      </div>}
    </div>
  );
}
