/**
 * Turning the tools Cockpit installed off and on, removing them, and putting them back (API 2.77). Cockpit does it, through its
 * management API v1 on loopback, with a token file of its own: the registry's token only reads. Without that file named in the
 * settings the Tools page only looks.
 *
 * Every change names the digest a person was shown, and Cockpit refuses one that moved. The answers are read field by field:
 * known words, ids and times. Cockpit's own error text is never passed on.
 */
import { record, rows, time } from "./cockpit-health.js";
import { readBounded, readRegistryToken } from "./registry-federation.js";

const ACTIONS = ["enable", "disable", "remove"] as const;
export type ToolAction = typeof ACTIONS[number];
export const isToolAction = (v: unknown): v is ToolAction => ACTIONS.includes(v as ToolAction);
export const isToolId = (v: string) => /^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,255}$/.test(v);

export interface ToolPowers {
  /** What can be done to a tool now. A tool that is not here can only be looked at. */
  tools: Array<{ id: string; actions: ToolAction[]; keepsOn: string[] }>;
  /** What was removed and can be put back, the newest first. */
  trash: Array<{ id: string; name: string; kind: string; removedAt: string; assistants: string[] }>;
}
/** `changed`: the tool is not what was shown, or cannot be changed this way now. Nothing happened. */
export type ManageResult = "ok" | "changed" | "gone" | "refused";

const MAX_BYTES = 2 * 1024 * 1024;
const words = (v: unknown) => Array.isArray(v) ? v.filter((w): w is string => typeof w === "string" && /^[a-z][a-z-]{0,31}$/.test(w)) : [];

export function readPowers(body: unknown): ToolPowers | null {
  const tools = rows(record(body)?.tools), trash = rows(record(body)?.trash);
  if (record(body)?.schemaVersion !== "1.0" || !tools || !trash) return null;
  return {
    tools: tools.flatMap(({ id, actions, keepsOn }) => typeof id === "string" && isToolId(id) && Array.isArray(actions)
      ? [{ id, actions: actions.filter(isToolAction), keepsOn: words(keepsOn) }] : []),
    trash: trash.flatMap(({ id, name, kind, removedAt, assistants }) => {
      const at = time(removedAt), [word] = words([kind]);
      return typeof id === "string" && isToolId(id) && typeof name === "string" && name.length <= 256 && word && at
        ? [{ id, name, kind: word, removedAt: at, assistants: words(assistants) }] : [];
    }),
  };
}

export class CockpitManager {
  constructor(private readonly baseUrl: string, private readonly tokenPath: string) {}

  private ask(path: string, body?: object): Promise<Response> {
    const token = readRegistryToken(this.tokenPath);
    return fetch(new URL(`/api/v1/manage${path}`, this.baseUrl), {
      redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  }
  private async change(path: string, body: object): Promise<ManageResult> {
    const response = await this.ask(path, body);
    await response.body?.cancel();
    return response.ok ? "ok" : response.status === 409 ? "changed" : response.status === 404 ? "gone" : "refused";
  }

  /** Null when Cockpit did not answer, or answered in a way this version does not know. */
  async powers(): Promise<ToolPowers | null> {
    try {
      const response = await this.ask("/tools");
      if (!response.ok) { await response.body?.cancel(); return null; }
      return readPowers(JSON.parse(await readBounded(response, MAX_BYTES)));
    } catch { return null; }
  }
  /** Both throw when Cockpit could not be reached or its token file cannot be used. */
  act(id: string, action: ToolAction, digest: string): Promise<ManageResult> { return this.change(`/tools/${encodeURIComponent(id)}/${action}`, { digest }); }
  restore(id: string): Promise<ManageResult> { return this.change(`/trash/${encodeURIComponent(id)}/restore`, {}); }
}
