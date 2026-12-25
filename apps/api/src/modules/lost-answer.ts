/**
 * A write whose answer was lost on the way back (API 2.59).
 *
 * On the private link a browser sometimes loses the connection after the plane got the request and did the
 * work. Pressing the button again is then a second command, and the person reads "only CREATED tasks can
 * start" about a mission that started fine. So a write may carry `Idempotency-Key`: the same key again, on
 * the same route with the same body and credential, gets the first request's answer and does nothing.
 *
 * It lives in memory for a few minutes, which is all a repeat needs. Creating and starting a mission keep
 * their durable keys (idempotency.ts); this covers every other command without a line in its route. The
 * repeat passes authentication, authorization and rate limits like any request before it gets here.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { IDEMPOTENCY_KEY, fingerprint } from "./idempotency.js";

const RETENTION_MS = 5 * 60_000;
const MAX_ENTRIES = 1_000;
const MAX_BODY = 256 * 1024;
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

interface Answer { status: number; type: string | undefined; body: string }
interface Entry { print: string; at: number; done: Promise<Answer | undefined>; settle: (answer: Answer | undefined) => void }

export function registerLostAnswers(app: FastifyInstance): void {
  const entries = new Map<string, Entry>();
  const first = new WeakMap<FastifyRequest, Entry>();

  /** Oldest first, as a Map keeps them. A dropped entry that is still being handled frees whoever waits for it. */
  const prune = (now: number) => {
    for (const [id, entry] of entries) {
      if (now - entry.at < RETENTION_MS && entries.size < MAX_ENTRIES) return;
      entries.delete(id);
      entry.settle(undefined);
    }
  };

  // After auth's own hooks: a request that may not do this never learns what the first one answered.
  app.addHook("preHandler", async (req, reply) => {
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || SAFE.has(req.method) || !req.cred) return;
    if (!IDEMPOTENCY_KEY.test(key)) return reply.code(400).send({ error: "Idempotency-Key must match ^[A-Za-z0-9._:-]{16,128}$", reason: "invalid_input" });
    const id = JSON.stringify([req.cred.kid, req.method, req.url, key]);
    const print = fingerprint(req.body ?? null);
    const seen = entries.get(id);
    if (!seen) {
      const at = Date.now();
      prune(at);
      let settle!: Entry["settle"];
      const done = new Promise<Answer | undefined>((resolve) => { settle = resolve; });
      const entry: Entry = { print, at, done, settle };
      entries.set(id, entry);
      first.set(req, entry);
      return;
    }
    if (seen.print !== print) return reply.code(409).send({ error: "this Idempotency-Key was used with different input", reason: "idempotency_conflict" });
    const answer = await seen.done;
    if (!answer) return reply.code(409).send({ error: "the first request was handled, but its answer cannot be repeated", reason: "idempotency_unknown" });
    if (answer.type) reply.header("content-type", answer.type);
    return reply.code(answer.status).header("idempotent-replayed", "true").send(answer.body);
  });

  // Runs also when the client has gone, which is the case this exists for.
  app.addHook("onSend", async (req, reply, payload) => {
    const entry = first.get(req);
    if (!entry) return;
    const body = payload === undefined || payload === null ? "" : payload;
    const type = reply.getHeader("content-type");
    entry.settle(typeof body === "string" && body.length <= MAX_BODY
      ? { status: reply.statusCode, type: typeof type === "string" ? type : undefined, body } : undefined);
  });
}
