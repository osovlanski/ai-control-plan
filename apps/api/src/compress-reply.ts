import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { FastifyReply, FastifyRequest } from "fastify";

const gzipAsync = promisify(gzip);
/** Below this a compressed body saves nothing worth the work. */
const MIN_BYTES = 1024;

/** True when `Accept-Encoding` names gzip and does not refuse it with `q=0`. */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  return String(header ?? "").split(",").some((part) => {
    const [name, ...params] = part.split(";").map((s) => s.trim().toLowerCase());
    return name === "gzip" && !params.some((p) => /^q=0(?:\.0*)?$/.test(p));
  });
}

/**
 * A route's `onSend` hook that gzips a large JSON answer for a caller that accepts it. For big lists that every
 * open screen polls. Never put it on an answer that carries a secret beside text a caller can choose: the
 * compressed length would leak it.
 */
export async function gzipJson(req: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> {
  if (reply.statusCode !== 200 || typeof payload !== "string" || Buffer.byteLength(payload) < MIN_BYTES) return payload;
  const vary = reply.getHeader("vary");
  reply.header("vary", vary ? `${String(vary)}, Accept-Encoding` : "Accept-Encoding");
  if (!acceptsGzip(req.headers["accept-encoding"])) return payload;
  const body = await gzipAsync(payload);
  reply.header("content-encoding", "gzip").removeHeader("content-length");
  return body;
}
