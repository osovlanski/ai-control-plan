import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  MISSION_IDEA_STAGES, filterMissionIdeas, previewMissionIdea, type MissionIdea, type MissionIdeaDraft,
  type MissionIdeaStage, type MissionIdeaTaskLink, type SaveMissionIdea,
} from "@agent-plane/core";
import type { NewTaskDraftHandle } from "../NewTask.js";
import { ApiError, api } from "../api.js";
import "../styles/mission-ideas.css";

const labels: Record<MissionIdeaStage, string> = {
  idea: "Ideas",
  needs_clarification: "Needs clarification",
  ready_to_plan: "Ready to plan",
};
const emptyDraft: MissionIdeaDraft = {
  title: "", goal: "", success: "", question: "", referenceUrl: "", stage: "idea",
};

function IdeaEditor({ idea, onSaved, onClose, onReload }: {
  idea: MissionIdea | null;
  onSaved: (idea: MissionIdea) => void;
  onClose: () => void;
  onReload: () => void;
}) {
  const [id] = useState(() => idea?.id ?? crypto.randomUUID());
  const [draft, setDraft] = useState<MissionIdeaDraft>(() => idea ?? emptyDraft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; conflict: boolean } | null>(null);

  const titleInput = useRef<HTMLInputElement>(null);
  useEffect(() => titleInput.current?.focus(), []);

  function change<K extends keyof MissionIdeaDraft>(field: K, value: MissionIdeaDraft[K]) {
    setDraft(current => ({ ...current, [field]: value }));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || error?.conflict) return;
    setSaving(true);
    setError(null);
    const body: SaveMissionIdea = {
      title: draft.title, goal: draft.goal, success: draft.success,
      question: draft.question, referenceUrl: draft.referenceUrl, stage: draft.stage,
      expectedRevision: idea?.revision ?? 0,
    };
    try {
      onSaved(await api.saveMissionIdea(id, body));
    } catch (err) {
      setError({ message: err instanceof Error ? err.message : String(err), conflict: err instanceof ApiError && err.status === 409 });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="mission-idea-editor" aria-label={idea ? "Edit idea" : "New idea"} onSubmit={save}>
      <fieldset disabled={saving}>
        <legend>{idea ? "Edit idea" : "New idea"}</legend>
        <label>Title<input dir="auto" ref={titleInput} required maxLength={160} value={draft.title} onChange={e => change("title", e.target.value)} /></label>
        <label>Goal<textarea dir="auto" required maxLength={4000} value={draft.goal} onChange={e => change("goal", e.target.value)} /></label>
        <label>What success looks like<textarea dir="auto" maxLength={4000} value={draft.success} onChange={e => change("success", e.target.value)} /></label>
        <label>Open question<textarea dir="auto" maxLength={4000} value={draft.question} onChange={e => change("question", e.target.value)} /></label>
        <label>Reference link<input type="url" maxLength={2048} value={draft.referenceUrl} onChange={e => change("referenceUrl", e.target.value)} /></label>
        <label>Status<select value={draft.stage} onChange={e => change("stage", e.target.value as MissionIdeaStage)}>
          {MISSION_IDEA_STAGES.map(stage => <option key={stage} value={stage}>{labels[stage]}</option>)}
        </select></label>
        {error && <p role="alert">{error.message}</p>}
        <div className="mission-idea-actions">
          <button type="submit" className="btn" disabled={error?.conflict}>{saving ? "Saving…" : "Save idea"}</button>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          {error?.conflict && <button type="button" className="btn" onClick={onReload}>Discard edits and reload</button>}
        </div>
      </fieldset>
    </form>
  );
}

function IdeaPreview({ idea, onOpenInShell }: {
  idea: MissionIdea;
  onOpenInShell: NewTaskDraftHandle["loadDraft"];
}) {
  const preview = previewMissionIdea(idea);
  const [busy, setBusy] = useState(false);

  function openInShell() {
    const constraints = [
      preview.success && `What success looks like: ${preview.success}`,
      preview.question && `Open question: ${preview.question}`,
      preview.referenceUrl && `Reference: ${preview.referenceUrl}`,
    ].filter(Boolean).join("\n");
    setBusy(onOpenInShell(preview.goal, constraints, { ideaId: preview.ideaId, revision: preview.revision }) === "busy");
  }
  return (
    <details className="mission-idea-preview">
      <summary>Preview mission</summary>
      <section aria-label="Mission preview">
        <h3 dir="auto">{preview.title}</h3>
        <p>Idea {preview.ideaId} · Revision {preview.revision} · {labels[preview.stage]}</p>
        <dl>
          <dt>Goal</dt><dd dir="auto">{preview.goal}</dd>
          <dt>What success looks like</dt><dd>{preview.success ?? "Missing"}</dd>
          {preview.question && <><dt>Open question</dt><dd>{preview.question}</dd></>}
          {preview.referenceUrl && <><dt>Reference</dt><dd><a href={preview.referenceUrl}>{preview.referenceUrl}</a></dd></>}
        </dl>
        {preview.stage === "ready_to_plan" && <button type="button" className="btn" onClick={openInShell}>Open in Shell</button>}
        {busy && <p role="status">Shell is finishing an operation. Try again in a moment.</p>}
      </section>
    </details>
  );
}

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
  const linkedCard = useRef<HTMLDetailsElement>(null);
  const [editor, setEditor] = useState<MissionIdea | "new" | null>(null);
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [stageFilter, setStageFilter] = useState<MissionIdeaStage | "">("");
  const linksByIdea = new Map<string, MissionIdeaTaskLink[]>();
  for (const link of links) {
    const siblings = linksByIdea.get(link.ideaId);
    if (siblings) siblings.push(link);
    else linksByIdea.set(link.ideaId, [link]);
  }
  const visibleIdeas = filterMissionIdeas(ideas ?? [], { stage: stageFilter || undefined, query });
  const visibleStages = stageFilter ? [stageFilter] : MISSION_IDEA_STAGES;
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

  useEffect(() => {
    if (ideaId && ideas) linkedCard.current?.scrollIntoView({ block: "nearest" });
  }, [ideaId, ideas]);

  function reloadIdeas() {
    setEditor(null);
    setIdeas(null);
    setError(null);
    setLinks([]);
    setLinksError(false);
    setNotice("");
    setReload(current => current + 1);
  }

  return (
    <div className="mission-ideas">
      <header className="application-heading mission-ideas-heading">
        <h1>Mission ideas</h1>
        <button type="button" className="btn" disabled={!ideas || !!editor} onClick={() => { setNotice(""); setEditor("new"); }}>New idea</button>
      </header>
      {notice && <p role="status">{notice}</p>}
      {ideaId && ideas && !ideas.some(idea => idea.id === ideaId) && <p role="status">Source idea unavailable.</p>}
      {linksError && <p role="status">Linked missions unavailable. <button type="button" className="btn" onClick={reloadIdeas}>Retry</button></p>}
      {error ? <p role="alert">Ideas unavailable: {error} <button type="button" className="btn" onClick={reloadIdeas}>Retry</button></p>
        : !ideas && <p role="status">Loading ideas…</p>}
      {editor && <IdeaEditor key={editor === "new" ? "new" : editor.id} idea={editor === "new" ? null : editor}
        onSaved={saved => {
          setIdeas(current => [saved, ...(current ?? []).filter(old => old.id !== saved.id)]);
          setEditor(null);
          setNotice("Idea saved.");
          onSaved?.();
        }} onClose={() => setEditor(null)} onReload={reloadIdeas} />}
      {ideas && <div className="mission-ideas-filters">
        <label>Search ideas<input dir="auto" type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
        <label>Filter by status<select value={stageFilter} onChange={event => {
          const selected = event.target.value;
          setStageFilter(MISSION_IDEA_STAGES.find(stage => stage === selected) ?? "");
        }}>
          <option value="">All statuses</option>
          {MISSION_IDEA_STAGES.map(stage => <option key={stage} value={stage}>{labels[stage]}</option>)}
        </select></label>
        {filtered && <p role="status">{visibleIdeas.length === 0 ? "No matching ideas." :
          `${visibleIdeas.length} matching ${visibleIdeas.length === 1 ? "idea" : "ideas"}.`}</p>}
      </div>}
      {ideas && <div className="mission-ideas-board">
        {visibleStages.map(stage => (
          <section className="mission-ideas-column" key={stage} aria-label={labels[stage]}>
            <h2>{labels[stage]}</h2>
            {!filtered && !visibleIdeas.some(idea => idea.stage === stage) && <p className="mission-idea-goal" dir="auto">No ideas in this stage.</p>}
            {visibleIdeas.filter(idea => idea.stage === stage).map(idea => (
              <details className="mission-idea" key={idea.id} open={idea.id === ideaId || undefined}
                ref={idea.id === ideaId ? linkedCard : undefined}>
                <summary>
                  <span className="mission-idea-title" dir="auto">{idea.title}</span>
                  <span className="mission-idea-goal" dir="auto">{idea.goal}</span>
                </summary>
                {(idea.success || idea.question) && <dl>
                  {idea.success && <><dt>What success looks like</dt><dd>{idea.success}</dd></>}
                  {idea.question && <><dt>Open question</dt><dd>{idea.question}</dd></>}
                </dl>}
                <IdeaPreview idea={idea} onOpenInShell={onOpenInShell} />
                {linksByIdea.has(idea.id) && <section aria-label="Linked missions">
                  <h3>Linked missions</h3>
                  <ul>{linksByIdea.get(idea.id)?.map(link => (
                    <li key={link.taskId}>
                      <a dir="auto" href={`#/missions/${encodeURIComponent(link.taskId)}`}>{link.goal}</a>
                      {" · Idea revision "}{link.revision}
                    </li>
                  ))}</ul>
                </section>}
                <div className="mission-idea-actions">
                  {idea.referenceUrl && <a href={idea.referenceUrl}>Open reference</a>}
                  <button type="button" className="btn" disabled={!!editor} onClick={() => { setNotice(""); setEditor(idea); }}>Edit idea</button>
                </div>
              </details>
            ))}
          </section>
        ))}
      </div>}
    </div>
  );
}
