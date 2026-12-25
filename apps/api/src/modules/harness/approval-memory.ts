/**
 * "Always", for one run (itay, 2026-12-25): what an approval may cover beyond the one call it was asked for.
 *
 * Only two shapes can be remembered. Everything else (web, MCP, a question, an unknown tool) is answered each time.
 * - `command:<hash>`: the exact same shell call. Every input field counts except the agent's own description of it.
 * - `edits`: file edits that really land inside the run's worktree and touch no dotfile (`.git`, `.env`, `.claude`).
 *
 * A call that hits any floor of the tool gate (`rm -rf`, credential files, history rewrite, a path outside the
 * worktree, a command that cannot be read) is never remembered, so it asks even when its shape was allowed before.
 * The key is computed from the call as the provider sent it, once when asking and again for every later call.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { toolActionFromEvent, toolGateFloorHits } from "@agent-plane/core";
import { inside, realOrParent } from "../read-only-pass.js";

const SHELL_TOOL = /^(bash|shell)$/i;
const EDIT_TOOL = /^(edit|write|multiedit|notebookedit)$/i;

export function approvalGrantKey(payload: unknown, worktree: string | undefined): string | undefined {
  const { tool, input } = (payload ?? {}) as { tool?: unknown; input?: unknown };
  if (!worktree || typeof tool !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const { toolName, commandText, paths, shell } = toolActionFromEvent(payload, undefined);
  const hits = toolGateFloorHits({
    toolName, commandText, paths, shell, worktreePath: worktree,
    toolsAllow: [], toolsDeny: [],
  });
  if (hits.length > 0) return undefined;
  if (SHELL_TOOL.test(tool) && shell && commandText) {
    const { description: _description, ...call } = input as Record<string, unknown>;
    return `command:${createHash("sha256").update(canonical({ tool, call })).digest("hex")}`;
  }
  if (EDIT_TOOL.test(tool) && paths.length === 1) return plainFileInside(worktree, paths[0]!) ? "edits" : undefined;
  return undefined;
}

/** What a stored key covers, for a client. The hash itself says nothing to a person. */
export function grantKind(key: string | null | undefined): "command" | "edits" | null {
  return key === "edits" ? "edits" : key?.startsWith("command:") ? "command" : null;
}

function plainFileInside(worktree: string, path: string): boolean {
  let root: string;
  try { root = realpathSync(worktree); } catch { return false; }
  const real = realOrParent(resolve(root, path));
  if (real === undefined || !inside(root, real)) return false;
  // Both the path as asked and the file it really is: a link named `notes` may point at `.git/hooks`.
  return [relative(root, real), relative(resolve(worktree), resolve(worktree, path))]
    .every(p => !p.split(sep).some(part => part.startsWith(".")));
}

/** JSON with sorted keys, so the same call always gives the same text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
    : v);
}
