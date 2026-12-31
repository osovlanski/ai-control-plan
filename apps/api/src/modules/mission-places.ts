/**
 * A mission's place in the list (API 2.79): pinned, done, seen and put off until later, one row per mission.
 *
 * It is about the list only. Nothing here writes to a task, a run, a wait or an approval, and nothing that runs work
 * reads it. A mission that was put off comes back at its time, on the owner's press, or when it needs something that it
 * did not need when it was put off. A status change alone never moves it.
 */
import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { MissionPlace, MissionPlaceImport, MissionPlaceImportResult, MissionPlacePatch, MissionPlacesDone, MissionPlacesDoneResult, TaskStage } from "@agent-plane/core";
import type { Db } from "../db/index.js";
import type { TaskStageReader } from "./task-stage.js";
import type { WaitingPullRequests } from "./waiting-pull-requests.js";

export const PLACE_IMPORT_CAP = 1000;
/** A return time past this is a mistake, not a plan. */
export const LATER_MAX_DAYS = 366;

interface Row { task_id: string; pinned_at: string | null; done_at: string | null; seen_at: string | null; later_until: string | null; later_needs: string | null; back_at: string | null }
type Task = { state: string; pause_kind: string | null; updated_at: string };

const iso = (value: string): string | null => { const at = Date.parse(value); return Number.isFinite(at) ? new Date(at).toISOString() : null; };
const toPlace = (row: Row): MissionPlace => ({
  ...(row.pinned_at ? { pinnedAt: row.pinned_at } : {}),
  ...(row.done_at ? { doneAt: row.done_at } : {}),
  ...(row.seen_at ? { seenAt: row.seen_at } : {}),
  ...(row.later_until ? { laterUntil: row.later_until } : {}),
  ...(row.back_at ? { backAt: row.back_at } : {}),
});
/** A time in the coming year, or null. */
const laterTime = (value: string, at: string): string | null => {
  const until = iso(value);
  return until && until > at && Date.parse(until) - Date.parse(at) <= LATER_MAX_DAYS * 86_400_000 ? until : null;
};
const BAD_TIME = { status: 400, reason: "invalid_time", error: "Pick a time in the coming year." };
const digest = (needs: readonly string[]): string | null =>
  needs.length ? createHash("sha256").update(JSON.stringify([...needs].sort())).digest("hex").slice(0, 16) : null;

export class MissionPlaces {
  constructor(private db: Db, private stages: TaskStageReader, private now: () => Date) {}

  /**
   * What the mission needs from the owner now, one stable name for each need. An approval keeps its own id, a pause is
   * named by the run it followed, so the next pause is a new need and the same pause read twice is not.
   */
  private needs(taskId: string, task: Pick<Task, "state" | "pause_kind">, stage: TaskStage | undefined): string[] {
    if (task.state === "FAILED") return ["failed"];
    if (stage?.value !== "needs-you") {
      // A finished mission whose pull request waits for its owner. Another commit or another reason is a new need.
      const turn = this.turn(taskId);
      return turn ? [`pull-request:${turn.reason}:${turn.head_sha ?? ""}`] : [];
    }
    if (stage.rule === "awaiting-approval") {
      const asked = this.db.prepare("SELECT a.id FROM approvals a JOIN runs r ON r.id = a.session_id WHERE r.task_id = ? AND a.state = 'pending'").all(taskId) as Array<{ id: string }>;
      if (asked.length) return asked.map((a) => `approval:${a.id}`);
      // A run without the harness keeps no approval row: its newest event is the question itself.
      const last = this.db.prepare("SELECT e.run_id, MAX(e.seq) AS seq FROM events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? AND e.type = 'approval.requested' GROUP BY e.run_id").all(taskId) as Array<{ run_id: string; seq: number }>;
      return last.map((e) => `asked:${e.run_id}:${e.seq}`);
    }
    const run = this.db.prepare("SELECT id FROM runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(taskId) as { id: string } | undefined;
    return [`${stage.rule}:${task.pause_kind ?? ""}:${run?.id ?? ""}`];
  }

  private turn(taskId: string): { reason: string; head_sha: string | null } | undefined {
    return this.db.prepare("SELECT reason, head_sha FROM mission_follows WHERE task_id = ? AND state = 'your-turn'").get(taskId) as { reason: string; head_sha: string | null } | undefined;
  }
  private task(taskId: string): Task | undefined {
    return this.db.prepare("SELECT state, pause_kind, updated_at FROM tasks WHERE id = ?").get(taskId) as Task | undefined;
  }

  /**
   * Bring back what is due and what needs something new. Written down rather than worked out on each read, so a mission
   * that came back stays back after its question was answered.
   */
  private settle(stageOf: (id: string) => TaskStage | undefined): void {
    const at = this.now().toISOString();
    const back = this.db.prepare("UPDATE mission_places SET later_until = NULL, later_needs = NULL, back_at = ?, updated_at = ? WHERE task_id = ?");
    for (const row of this.db.prepare("SELECT p.task_id, p.later_until, p.later_needs, t.state, t.pause_kind FROM mission_places p JOIN tasks t ON t.id = p.task_id WHERE p.later_until IS NOT NULL").all() as Array<Row & Task>) {
      const known = new Set(JSON.parse(row.later_needs!) as string[]);
      if (row.later_until! <= at || this.needs(row.task_id, row, stageOf(row.task_id)).some((n) => !known.has(n))) back.run(at, at, row.task_id);
    }
  }

  /** Every mission that has a place of its own. `stageOf` spares the task list a second read of the stages. */
  all(stageOf: (id: string) => TaskStage | undefined = (id) => this.stages.of(id)): Map<string, MissionPlace> {
    this.settle(stageOf);
    return new Map((this.db.prepare("SELECT * FROM mission_places ORDER BY task_id").all() as Row[])
      .map((row) => [row.task_id, toPlace(row)] as const).filter(([, place]) => Object.keys(place).length > 0));
  }

  /** The name of what a mission needs now, for the client to send back when it puts the mission off. */
  need(taskId: string, task: Pick<Task, "state" | "pause_kind">, stage: TaskStage | undefined): string | null {
    return digest(this.needs(taskId, task, stage));
  }

  change(taskId: string, patch: MissionPlacePatch): { place: MissionPlace } | { status: number; reason: string; error: string } {
    return this.db.transaction(() => {
      const task = this.task(taskId);
      if (!task) return { status: 404, reason: "not_found", error: "not found" };
      this.settle((id) => this.stages.of(id));
      const at = this.now().toISOString();
      const row: Row = (this.db.prepare("SELECT * FROM mission_places WHERE task_id = ?").get(taskId) as Row | undefined)
        ?? { task_id: taskId, pinned_at: null, done_at: null, seen_at: null, later_until: null, later_needs: null, back_at: null };
      if (patch.pinned !== undefined) row.pinned_at = patch.pinned ? row.pinned_at ?? at : null;
      if (patch.seenAt !== undefined) { row.seen_at = seen(row.seen_at, patch.seenAt, task.updated_at); row.back_at = null; }
      if (patch.done !== undefined) {
        if (patch.done && !this.canBeDone(taskId)) return { status: 409, reason: "mission_active", error: "A mission that runs or needs an answer can't be marked done." };
        // Never before the mission's own last change, so "finished again since it was done" can be read from the two.
        const last = iso(task.updated_at);
        row.done_at = patch.done ? row.done_at ?? (last && last > at ? last : at) : null;
        if (patch.done) row.later_until = row.later_needs = row.back_at = null;
      }
      if (patch.laterUntil === null) row.later_until = row.later_needs = null;
      else if (patch.laterUntil !== undefined) {
        const until = laterTime(patch.laterUntil, at);
        if (!until) return BAD_TIME;
        const needs = this.needs(taskId, task, this.stages.of(taskId)), current = digest(needs);
        // A question that came up after the owner last looked must not be put off unseen.
        if (patch.need !== undefined && current !== null && patch.need !== current) return { status: 409, reason: "need_changed", error: "This mission needs something new. Look at it before you put it off." };
        row.later_until = until; row.later_needs = JSON.stringify(needs); row.done_at = row.back_at = null;
      }
      this.save(row, at);
      return { place: toPlace(row) };
    }).immediate();
  }

  /** Many at once, all in one write: a clean-up of a long list is one request. */
  done({ ids, done }: MissionPlacesDone): MissionPlacesDoneResult {
    return this.db.transaction(() => {
      const out: MissionPlacesDoneResult = { places: {}, refused: [] };
      for (const taskId of new Set(ids)) {
        const one = this.change(taskId, { done });
        if ("place" in one) out.places[taskId] = one.place; else out.refused.push(taskId);
      }
      return out;
    }).immediate();
  }

  /** Bring over what one browser kept. It only adds: nothing the plane already holds is changed or removed. */
  join(from: MissionPlaceImport): MissionPlaceImportResult {
    return this.db.transaction(() => {
      this.settle((id) => this.stages.of(id));
      const at = this.now().getTime(), stamp = new Date(at).toISOString();
      const pinned = new Map(from.pinned.map((id, i) => [id, new Date(at - (from.pinned.length - i)).toISOString()] as const));
      const done = new Set(from.done);
      const result: MissionPlaceImportResult = { joined: 0, skipped: 0 };
      for (const id of new Set([...pinned.keys(), ...done, ...Object.keys(from.seen)])) {
        const task = this.task(id);
        if (!task) { result.skipped++; continue; }
        const row: Row = (this.db.prepare("SELECT * FROM mission_places WHERE task_id = ?").get(id) as Row | undefined)
          ?? { task_id: id, pinned_at: null, done_at: null, seen_at: null, later_until: null, later_needs: null, back_at: null };
        row.pinned_at ??= pinned.get(id) ?? null;
        if (done.has(id) && !row.later_until && this.canBeDone(id)) row.done_at ??= stamp;
        const saw = Object.hasOwn(from.seen, id) ? from.seen[id] : undefined;
        if (saw !== undefined) row.seen_at = seen(row.seen_at, saw, task.updated_at);
        this.save(row, stamp);
        result.joined++;
      }
      return result;
    }).immediate();
  }

  private canBeDone(taskId: string): boolean {
    const stage = this.stages.of(taskId)?.value;
    return stage !== "needs-you" && stage !== "working" && stage !== "verifying" && !this.turn(taskId);
  }

  private save(row: Row, at: string): void {
    this.db.prepare(`INSERT INTO mission_places (task_id, pinned_at, done_at, seen_at, later_until, later_needs, back_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET pinned_at = excluded.pinned_at, done_at = excluded.done_at, seen_at = excluded.seen_at,
        later_until = excluded.later_until, later_needs = excluded.later_needs, back_at = excluded.back_at, updated_at = excluded.updated_at`)
      .run(row.task_id, row.pinned_at, row.done_at, row.seen_at, row.later_until, row.later_needs, row.back_at, at);
  }
}

/** Until when each waiting pull request is put off, by `repo#number`. GitHub is never told, and only its time brings it back. */
export class PullRequestsLater {
  constructor(private db: Db, private now: () => Date) {}

  all(): Map<string, string> {
    return new Map((this.db.prepare("SELECT repo, number, later_until FROM pull_request_later WHERE later_until > ?").all(this.now().toISOString()) as Array<{ repo: string; number: number; later_until: string }>)
      .map((r) => [`${r.repo}#${r.number}`, r.later_until]));
  }

  /** `value` null brings it back now. False when the time is no plan. */
  set(repo: string, number: number, value: string | null): boolean {
    const at = this.now().toISOString(), until = value === null ? null : laterTime(value, at);
    if (value !== null && !until) return false;
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM pull_request_later WHERE later_until <= ? OR (repo = ? AND number = ?)").run(at, repo, number);
      if (until) this.db.prepare("INSERT INTO pull_request_later (repo, number, later_until) VALUES (?, ?, ?)").run(repo, number, until);
    }).immediate();
    return true;
  }
}

/** Seen only moves forward, and never past the mission's own last change. */
function seen(before: string | null, value: string, updated: string): string | null {
  const last = iso(updated), sent = iso(value);
  if (!sent) return before;
  const at = last && sent > last ? last : sent;
  return before && before > at ? before : at;
}

const read = { config: { auth: { require: "tasks.read" } } } as const;
const arrange = { config: { auth: { require: "tasks.arrange" } } } as const;
const id = { type: "string", minLength: 1, maxLength: 128 } as const;
const time = { type: "string", minLength: 1, maxLength: 40 } as const;
const patchSchema = {
  type: "object", additionalProperties: false,
  properties: { pinned: { type: "boolean" }, done: { type: "boolean" }, seenAt: time, laterUntil: { ...time, nullable: true }, need: { type: "string", maxLength: 64, nullable: true } },
} as const;
const pullSchema = { type: "object", additionalProperties: false, required: ["laterUntil"], properties: { laterUntil: { ...time, nullable: true } } } as const;
const doneSchema = {
  type: "object", additionalProperties: false, required: ["ids", "done"],
  properties: { ids: { type: "array", minItems: 1, maxItems: PLACE_IMPORT_CAP, items: id }, done: { type: "boolean" } },
} as const;
const importSchema = {
  type: "object", additionalProperties: false, required: ["pinned", "done", "seen"],
  properties: {
    pinned: { type: "array", maxItems: PLACE_IMPORT_CAP, items: id }, done: { type: "array", maxItems: PLACE_IMPORT_CAP, items: id },
    seen: { type: "object", maxProperties: PLACE_IMPORT_CAP, propertyNames: id, additionalProperties: time },
  },
} as const;

export function registerMissionPlaces(app: FastifyInstance, places: MissionPlaces): void {
  const refuse = (reply: FastifyReply, status: number, reason: string, error: string) => reply.code(status).send({ error, reason });
  app.get("/api/mission-places", read, (_req, reply) => reply.header("cache-control", "no-store").send({ places: Object.fromEntries(places.all()) }));
  app.put<{ Params: { id: string }; Body: MissionPlacePatch }>("/api/mission-places/:id", { ...arrange, schema: { body: patchSchema }, bodyLimit: 4096 }, (req, reply) => {
    const { pinned, laterUntil, seenAt, done } = req.body;
    if ([pinned, laterUntil, seenAt, done].every((v) => v === undefined)) return refuse(reply, 400, "invalid_input", "say what to change: pinned, done, seenAt or laterUntil");
    if ([laterUntil, seenAt].some((v) => typeof v === "string" && !iso(v))) return refuse(reply, 400, "invalid_time", "times must be ISO-8601");
    if (done && typeof laterUntil === "string") return refuse(reply, 400, "invalid_input", "a mission is done or put off, not both");
    const out = places.change(req.params.id, req.body);
    return "place" in out ? reply.send({ taskId: req.params.id, place: out.place }) : refuse(reply, out.status, out.reason, out.error);
  });
  app.put<{ Body: MissionPlacesDone }>("/api/mission-places", { ...arrange, schema: { body: doneSchema }, bodyLimit: 256 * 1024 }, (req) => places.done(req.body));
  app.post<{ Body: MissionPlaceImport }>("/api/mission-places/import", { ...arrange, schema: { body: importSchema }, bodyLimit: 512 * 1024 }, (req) => places.join(req.body));
}

/** The pull requests that wait now, each with the time it is put off to, and the one route that changes that time. */
export function registerPullRequestsLater(app: FastifyInstance, later: PullRequestsLater, view: () => WaitingPullRequests): void {
  app.get("/api/pull-requests/waiting", read, (): WaitingPullRequests => {
    const now = view(), until = later.all();
    return { ...now, waiting: now.waiting.map((p) => { const at = until.get(`${p.repo}#${p.number}`); return at ? { ...p, laterUntil: at } : p; }) };
  });
  app.put<{ Params: { repo: string; number: string }; Body: { laterUntil: string | null } }>("/api/pull-requests/:repo/:number/later", { ...arrange, schema: { body: pullSchema }, bodyLimit: 1024 }, (req, reply) => {
    const pull = view().waiting.find((p) => p.repo.split("/")[1] === req.params.repo && String(p.number) === req.params.number);
    if (!pull) return reply.code(404).send({ error: "That pull request does not wait any more.", reason: "not_found" });
    if (!later.set(pull.repo, pull.number, req.body.laterUntil)) return reply.code(400).send({ error: BAD_TIME.error, reason: BAD_TIME.reason });
    return reply.send({ laterUntil: later.all().get(`${pull.repo}#${pull.number}`) ?? null });
  });
}
