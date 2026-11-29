import {
  MISSION_IDEA_STAGES, redactValue,
  type MissionIdea, type MissionIdeaDraft, type SaveMissionIdea,
} from "@agent-plane/core";
import type { FastifyInstance } from "fastify";
import type { Db } from "../db/index.js";

const auth = { require: "commands.write" } as const;
const draftSchema = {
  type: "object",
  required: ["title", "goal", "success", "question", "referenceUrl", "stage", "expectedRevision"],
  additionalProperties: false,
  properties: {
    title: { type: "string", minLength: 1, maxLength: 160 },
    goal: { type: "string", minLength: 1, maxLength: 4000 },
    success: { type: "string", maxLength: 4000 },
    question: { type: "string", maxLength: 4000 },
    referenceUrl: { type: "string", maxLength: 2048 },
    stage: { type: "string", enum: MISSION_IDEA_STAGES },
    expectedRevision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
  },
} as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Row = { id: string; revision: number; draft_json: string; updated_at: string };

function toIdea(row: Row): MissionIdea {
  return {
    ...JSON.parse(row.draft_json) as MissionIdeaDraft,
    id: row.id,
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}

function validReference(value: string): boolean {
  if (!value) return true;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch { return false; }
}

/** The DB belongs to the authenticated workspace; callers cannot select another one. */
export function registerMissionIdeas(app: FastifyInstance, db: Db, now: () => Date): void {
  const list = db.prepare<[], Row>("SELECT * FROM mission_ideas ORDER BY updated_at DESC, id");
  const find = db.prepare<[string], Row>("SELECT * FROM mission_ideas WHERE id = ?");
  const insert = db.prepare("INSERT INTO mission_ideas (id, revision, draft_json, updated_at) VALUES (?, 1, ?, ?)");
  const update = db.prepare("UPDATE mission_ideas SET revision = revision + 1, draft_json = ?, updated_at = ? WHERE id = ? AND revision = ?");
  const save = db.transaction((id: string, expected: number, draft: MissionIdeaDraft) => {
    const json = JSON.stringify(draft);
    const existing = find.get(id);
    if (existing?.revision === expected + 1 && existing.draft_json === json) return { idea: toIdea(existing) };
    if ((existing?.revision ?? 0) !== expected) return { conflict: true };
    const at = now().toISOString();
    if (existing) update.run(json, at, id, expected);
    else insert.run(id, json, at);
    return { idea: toIdea({ id, revision: expected + 1, draft_json: json, updated_at: at }) };
  });

  app.get("/api/mission-ideas", { config: { auth } }, (_req, reply) =>
    reply.header("cache-control", "no-store").send(list.all().map(toIdea)));
  app.put<{ Params: { id: string }; Body: SaveMissionIdea }>("/api/mission-ideas/:id", {
    config: { auth },
    schema: { body: draftSchema },
    bodyLimit: 64 * 1024,
  }, (req, reply) => {
    const { id } = req.params;
    const { expectedRevision, title, goal, success, question, referenceUrl, stage } = req.body;
    const draft = redactValue({
      title: title.trim(), goal: goal.trim(), success: success.trim(),
      question: question.trim(), referenceUrl: referenceUrl.trim(), stage,
    });
    if (!uuid.test(id) || !draft.title || !draft.goal || !validReference(referenceUrl.trim()) || !validReference(draft.referenceUrl)) {
      return reply.code(400).send({ error: "Provide a valid idea ID, title, goal and optional HTTP(S) link without credentials." });
    }
    const result = save.immediate(id, expectedRevision, draft);
    if ("conflict" in result) return reply.code(409).send({ error: "This idea has changed. Close the editor and reopen it to get the latest version." });
    return reply.header("cache-control", "no-store").send(result.idea);
  });
}
