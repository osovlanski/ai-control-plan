/**
 * Turning the tools Cockpit installed off and on, removing them, and putting them back (API 2.77), and installing or updating one
 * from where it is published (API 2.90). Cockpit does it, through its management API v1 on loopback, with a token file of its own: the registry's token only reads. Without that file named in the
 * settings the Tools page only looks.
 *
 * Every change names the digest a person was shown, and Cockpit refuses one that moved. The answers are read field by field:
 * known words, ids and times. Cockpit's own error text is never passed on.
 *
 * An install has two steps. A look has Cockpit read the files at one commit and check all of them. The install names that look,
 * and Cockpit writes those bytes and no others. What a check says was written by a model about text from the web: words to show.
 */
import { record, rows, time } from "./cockpit-health.js";
import { readBounded, readRegistryToken } from "./registry-federation.js";

const ACTIONS = ["enable", "disable", "remove"] as const;
export type ToolAction = typeof ACTIONS[number];
export const isToolAction = (v: unknown): v is ToolAction => ACTIONS.includes(v as ToolAction);
export const isToolId = (v: string) => /^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,255}$/.test(v);

export interface ToolPowers {
  /** What can be done to a tool now. A tool that is not here can only be looked at. */
  tools: Array<{ id: string; actions: ToolAction[]; keepsOn: string[];
    /** The repository it is published in, when Cockpit knows it. Only then can it be updated from here. */
    source?: string;
    /** Cockpit's daily check found a newer version. */
    newer?: boolean }>;
  /** What was removed and can be put back, the newest first. */
  trash: Array<{ id: string; name: string; kind: string; removedAt: string; assistants: string[] }>;
}
/** `changed`: the tool is not what was shown, or cannot be changed this way now. Nothing happened. */
export type ManageResult = "ok" | "changed" | "gone" | "refused";

/** Why there is nothing to install, in Cockpit's words. One that this version does not know reads as `unreadable`. */
const WHY = ["no-source", "not-supported", "nothing-there", "too-big", "taken", "unreadable"] as const;
export type ToolLook =
  | { state: "ready"; look: string; name: string; update: boolean;
      /** The installed copy was changed since it was installed. An update writes over that. */
      edited: boolean;
      repo: string;
      /** The very files that were read, on GitHub. */
      url: string;
      files: number;
      /** How many of them can run. */
      runs: number;
      /** Null when Cockpit's check is turned off. */
      check: { passed: boolean; finished: boolean; score: number; needed: number; summary: string; findings: string[] } | null }
  | { state: "same" } | { state: "choose"; paths: string[] } | { state: "none"; why: typeof WHY[number] };

const MAX_BYTES = 2 * 1024 * 1024;
/** Cockpit gives its check 150 seconds, and reads up to 60 files before it. */
const LOOK_MS = 200_000;
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
export const isLookId = (v: string) => /^sha256:[a-f0-9]{64}$/.test(v);
const line = (v: unknown, most: number) => typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, most) : "";
const percent = (v: unknown) => typeof v === "number" && v >= 0 && v <= 100 ? Math.round(v) : 0;
const words = (v: unknown) => Array.isArray(v) ? v.filter((w): w is string => typeof w === "string" && /^[a-z][a-z-]{0,31}$/.test(w)) : [];

export function readPowers(body: unknown): ToolPowers | null {
  const tools = rows(record(body)?.tools), trash = rows(record(body)?.trash);
  if (record(body)?.schemaVersion !== "1.0" || !tools || !trash) return null;
  return {
    tools: tools.flatMap(({ id, actions, keepsOn, source, update }) => typeof id === "string" && isToolId(id) && Array.isArray(actions)
      ? [{ id, actions: actions.filter(isToolAction), keepsOn: words(keepsOn), ...(typeof source === "string" && REPO.test(source) ? { source, newer: update === true } : {}) }] : []),
    trash: trash.flatMap(({ id, name, kind, removedAt, assistants }) => {
      const at = time(removedAt), [word] = words([kind]);
      return typeof id === "string" && isToolId(id) && typeof name === "string" && name.length <= 256 && word && at
        ? [{ id, name, kind: word, removedAt: at, assistants: words(assistants) }] : [];
    }),
  };
}

/** Null for an answer this version does not know. Nothing can be installed from one. */
export function readLook(body: unknown): ToolLook | null {
  const look = record(body);
  if (look?.schemaVersion !== "1.0") return null;
  if (look.state === "same") return { state: "same" };
  if (look.state === "none") return { state: "none", why: WHY.find(w => w === look.why) ?? "unreadable" };
  if (look.state === "choose") {
    const paths = Array.isArray(look.paths) ? look.paths.filter((p): p is string => typeof p === "string" && p.length <= 300) : [];
    return paths.length ? { state: "choose", paths } : null;
  }
  const { look: id, name, repo, path, commit } = look, files = rows(look.files), check = record(look.check);
  if (look.state !== "ready" || typeof id !== "string" || !isLookId(id) || typeof name !== "string" || !isToolId(name) || typeof path !== "string" ||
      typeof repo !== "string" || !REPO.test(repo) || typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit) || !files?.length || (look.check !== null && !check)) return null;
  const at = path.split("/").filter(Boolean);
  return {
    state: "ready", look: id, name, update: look.update === true, edited: look.edited === true, repo,
    // A path that climbs would show another place than the one that was read.
    url: `https://github.com/${repo}/tree/${commit}${at.includes("..") ? "" : at.map(p => `/${encodeURIComponent(p)}`).join("")}`,
    files: files.length, runs: files.filter(f => f.runs === true).length,
    check: check && { passed: check.passed === true, finished: check.finished === true, score: percent(check.score), needed: percent(check.threshold),
      summary: line(check.summary, 600), findings: (rows(check.findings) ?? []).map(f => line(f.issue, 300)).filter(Boolean).slice(0, 10) },
  };
}

const resultOf = ({ ok, status }: Response): ManageResult => ok ? "ok" : status === 409 ? "changed" : status === 404 ? "gone" : "refused";

export class CockpitManager {
  constructor(private readonly baseUrl: string, private readonly tokenPath: string) {}

  private ask(path: string, body?: object, timeoutMs = 10_000): Promise<Response> {
    const token = readRegistryToken(this.tokenPath);
    return fetch(new URL(`/api/v1/manage${path}`, this.baseUrl), {
      redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  }
  private async change(path: string, body: object): Promise<ManageResult> {
    const response = await this.ask(path, body);
    await response.body?.cancel();
    return resultOf(response);
  }
  private async look(path: string, body: object): Promise<ToolLook | Exclude<ManageResult, "ok">> {
    const response = await this.ask(path, body, LOOK_MS);
    const result = resultOf(response);
    if (result !== "ok") { await response.body?.cancel(); return result; }
    return readLook(JSON.parse(await readBounded(response, MAX_BYTES))) ?? "refused";
  }

  /** Null when Cockpit did not answer, or answered in a way this version does not know. */
  async powers(): Promise<ToolPowers | null> {
    try {
      const response = await this.ask("/tools");
      if (!response.ok) { await response.body?.cancel(); return null; }
      return readPowers(JSON.parse(await readBounded(response, MAX_BYTES)));
    } catch { return null; }
  }
  /** These throw when Cockpit could not be reached or its token file cannot be used. */
  act(id: string, action: ToolAction, digest: string): Promise<ManageResult> { return this.change(`/tools/${encodeURIComponent(id)}/${action}`, { digest }); }
  restore(id: string): Promise<ManageResult> { return this.change(`/trash/${encodeURIComponent(id)}/restore`, {}); }
  lookAtTool(id: string, digest: string) { return this.look(`/tools/${encodeURIComponent(id)}/look`, { digest }); }
  /** `path` is a choice from an earlier look. */
  lookAtFind(id: string, path: string | undefined) { return this.look(`/finds/${encodeURIComponent(id)}/look`, path === undefined ? {} : { path }); }
  install(look: string): Promise<ManageResult> { return this.change(`/looks/${encodeURIComponent(look)}/install`, {}); }
  dismiss(find: string): Promise<ManageResult> { return this.change(`/finds/${encodeURIComponent(find)}/dismiss`, {}); }
}
