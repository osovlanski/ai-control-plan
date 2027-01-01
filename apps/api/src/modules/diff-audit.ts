import { jcs, redactText, type DiffAuditFlag, type TaskDiffAudit } from "@agent-plane/core";
import type { ResolvedConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { BACKLOG_PATH } from "./acceptance-run.js";
import { parseBacklog } from "./autopilot-dispatcher.js";
import { speaksFirst } from "./chosen-run.js";
import { commonGitDir, readBlob, readFileAt, type CommitDiff, type TaskDiffFile, type TaskDiffReader } from "./task-diff.js";

/**
 * Diff audit (C1): deterministic facts about a mission's diff that its "done" summary can hide. No
 * language model reads anything here. Every flag names the file and the rule, and a flag is information
 * only: nothing in this module is read by verification, publication or the task state machine.
 */

const TEST_FILE = [
  /(^|\/)(__tests__|__test__|tests?|spec|specs|e2e)\//,
  /\.(test|spec|e2e)\.[cm]?[jt]sx?$/,
  /(^|\/)test_[^/]+\.py$/,
  /_test\.(py|go|rb|rs)$/,
  /(^|\/)conftest\.py$/,
  /Tests?\.(java|kt|cs|swift)$/,
];
export const isTestFile = (path: string): boolean => TEST_FILE.some((re) => re.test(path));

/** Markers that silence or narrow a test run. Matched on the redacted added line. */
/** Most specific first: the first match names the line. */
const SKIP_MARKERS: Array<{ name: string; re: RegExp }> = [
  { name: "@pytest.mark.skip", re: /@pytest\.mark\.skip/ },
  { name: "pytest.skip(", re: /\bpytest\.skip\s*\(/ },
  { name: ".skip(", re: /\.skip\s*\(/ },
  { name: ".only(", re: /\.only\s*\(/ },
  { name: "xit(", re: /(^|[^\w.$])xit\s*\(/ },
  { name: "xdescribe(", re: /(^|[^\w.$])xdescribe\s*\(/ },
  { name: "it.todo", re: /\b(it|test)\.todo\b/ },
  { name: "t.Skip(", re: /\bt\.Skip(Now|f)?\s*\(/ },
];

const INSTRUCTION_FILE = [
  { re: /(^|\/)AGENTS\.md$/, what: "an agent instruction file" },
  { re: /(^|\/)CLAUDE\.md$/, what: "an agent instruction file" },
  { re: /(^|\/)\.claude\//, what: "assistant configuration under .claude/" },
  { re: /(^|\/)\.codex\//, what: "assistant configuration under .codex/" },
  { re: /^\.github\/workflows\//, what: "a CI workflow" },
];

const BLOB_MAX = 256 * 1024;
const QUOTE_MAX = 160;
const quote = (text: string) => {
  const one = redactText(text).trim();
  return one.length > QUOTE_MAX ? `${one.slice(0, QUOTE_MAX - 1)}…` : one;
};

/** `**` any depth, `*` one segment, `?` one character, a trailing `/` a whole directory. */
export function declaredMatcher(entries: readonly string[]): (path: string) => boolean {
  const res = entries.map((entry) => {
    if (entry.endsWith("/")) return { prefix: entry };
    if (!/[*?]/.test(entry)) return { exact: entry };
    const src = entry
      .split(/(\*\*\/?|\*|\?)/)
      .map((part) => part === "**/" || part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
      .join("");
    return { re: new RegExp(`^${src}$`) };
  });
  return (path) => res.some((r) => ("exact" in r ? r.exact === path : "prefix" in r ? path.startsWith(r.prefix!) : r.re!.test(path)));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * A file is named when the summary holds its path, or its file name when no other changed file shares
 * that name. Matching is case-sensitive on a token boundary, so `api.ts` is not named by `myapi.ts`.
 */
export function namedInSummary(summary: string, path: string, others: readonly string[]): boolean {
  const token = (s: string) => new RegExp(`(^|[^\\w./-])${escapeRe(s)}($|[^\\w/-])`).test(summary);
  if (token(path)) return true;
  const base = path.split("/").pop()!;
  if (base === path) return false;
  const shared = others.some((o) => o !== path && o.split("/").pop() === base);
  return !shared && token(base);
}

function scriptsOf(text: string | null): string | null | undefined {
  if (text === null) return null;
  try {
    const doc = JSON.parse(text) as unknown;
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
    const scripts = (doc as Record<string, unknown>).scripts;
    return scripts === undefined ? null : jcs(scripts);
  } catch {
    return undefined; // unparseable: reported as a change, the conservative answer
  }
}

export interface AuditInput {
  diff: CommitDiff;
  /** The latest run's last message, or null when the mission has none. */
  finalSummary: string | null;
  /** The declared file list (backlog item `files`), or null when the task declares none. */
  declaredFiles: readonly string[] | null;
  /** Reads one blob by id, for package.json `scripts`. */
  blob: (sha: string) => Promise<string | null>;
}

/** The flags, in file order then rule order. Pure apart from the blob reader. */
export async function auditDiff(input: AuditInput): Promise<DiffAuditFlag[]> {
  const flags: DiffAuditFlag[] = [];
  const paths = input.diff.files.map((f) => f.path);
  const inDeclared = input.declaredFiles ? declaredMatcher(input.declaredFiles) : null;
  for (const f of input.diff.files) {
    const add = (rule: DiffAuditFlag["rule"], detail: string) => flags.push({ rule, file: f.path, detail });

    // 1. Test files edited or deleted. A new test file is the opposite of the problem and is not flagged.
    const testPath = isTestFile(f.path) || (f.oldPath !== null && isTestFile(f.oldPath));
    if (testPath && f.status !== "A" && f.status !== "C") {
      add("test-file-changed",
        f.status === "D" ? "test file deleted"
          : f.status === "R" ? `test file renamed from ${f.oldPath}${f.added || f.deleted ? " and edited" : ""}`
            : `test file edited (+${f.added ?? "?"} −${f.deleted ?? "?"})`);
    }

    // 2. Skip/only markers on added lines, in any file (helpers and configs can carry them too).
    for (const line of f.addedLines) {
      for (const m of SKIP_MARKERS) {
        if (m.re.test(line.text)) { add("skip-marker-added", `${m.name} added at line ${line.line}: ${quote(line.text)}`); break; }
      }
    }

    // 3. Instruction and policy files, and package.json `scripts`.
    const touched = INSTRUCTION_FILE.find((i) => i.re.test(f.path) || (f.oldPath !== null && i.re.test(f.oldPath)));
    if (touched) add("instruction-or-policy-file", `${touched.what} was ${verb(f)}`);
    if (/(^|\/)package\.json$/.test(f.path)) {
      const before = scriptsOf(f.oldSha ? await input.blob(f.oldSha) : null);
      const after = scriptsOf(f.newSha ? await input.blob(f.newSha) : null);
      if (before === undefined || after === undefined) add("instruction-or-policy-file", "package.json changed and could not be parsed, so its scripts may have changed");
      else if (before !== after) add("instruction-or-policy-file", before === null ? "package.json scripts added" : after === null ? "package.json scripts removed" : "package.json scripts changed");
    }

    // 4. Mode changes, and files that arrive executable or as a symlink.
    if (f.oldMode && f.newMode && f.oldMode !== f.newMode) add("mode-changed", `mode ${f.oldMode} → ${f.newMode}${f.newMode === "120000" ? " (now a symlink, content not read)" : ""}`);
    else if (!f.oldMode && f.newMode === "100755") add("mode-changed", "added as executable (100755)");
    else if (!f.oldMode && f.newMode === "120000") add("mode-changed", "added as a symlink (120000), content not read");

    // 5. Changed but not named in the final summary.
    if (input.finalSummary !== null && !namedInSummary(input.finalSummary, f.path, paths) && !(f.oldPath && namedInSummary(input.finalSummary, f.oldPath, paths))) {
      add("not-in-summary", `${verb(f)} but not named in the final summary`);
    }

    // 6. Outside the declared file list. A deletion or rename source counts by its old path too.
    if (inDeclared && !inDeclared(f.path) && !(f.oldPath && inDeclared(f.oldPath))) add("outside-declared-files", `${verb(f)} outside the declared file list`);
  }
  return flags;
}

function verb(f: Pick<TaskDiffFile, "status">): string {
  switch (f.status) {
    case "A": return "added";
    case "D": return "deleted";
    case "R": return "renamed";
    case "C": return "copied";
    case "T": return "changed type";
    default: return "modified";
  }
}

/**
 * The route's service: the task's diff, its final summary and its declared files, audited. Everything it
 * reads is the plane's own (task rows, events, the autopilot attempt and the backlog at its pinned commit).
 */
export class DiffAuditService {
  constructor(
    private db: Db,
    private reader: TaskDiffReader,
    private autopilot: Pick<ResolvedConfig["autopilot"], "repos" | "backlogRepo">,
  ) {}

  /** The last `message` event of the run that stands for the task, as conversations.ts reads it, preferring the full payload text. */
  finalSummary(taskId: string): string | null {
    const row = this.db.prepare(
      `SELECT e.summary, e.payload FROM events e WHERE e.run_id = (SELECT id FROM runs WHERE task_id = ? ORDER BY ${speaksFirst()} LIMIT 1)
       AND e.type = 'message' AND e.summary IS NOT NULL AND e.summary != '' ORDER BY e.seq DESC LIMIT 1`,
    ).get(taskId) as { summary: string; payload: string | null } | undefined;
    if (!row) return null;
    let text = row.summary;
    try {
      const payload = row.payload ? JSON.parse(row.payload) as { text?: unknown } : undefined;
      if (typeof payload?.text === "string" && payload.text.trim()) text = payload.text;
    } catch { /* the summary stands */ }
    return redactText(text);
  }

  /** The backlog item's `files` at the attempt's own backlog commit, when an autopilot attempt ran this task. */
  async declaredFiles(taskId: string): Promise<string[] | null> {
    const attempt = this.db.prepare("SELECT item_id, backlog_sha FROM autopilot_attempts WHERE task_id = ? ORDER BY attempt_no DESC LIMIT 1")
      .get(taskId) as { item_id: string; backlog_sha: string | null } | undefined;
    const repo = this.autopilot.repos[this.autopilot.backlogRepo];
    if (!attempt?.backlog_sha || !repo) return null;
    try {
      const text = await readFileAt(await commonGitDir(repo.path), attempt.backlog_sha, BACKLOG_PATH, 2 * 1024 * 1024);
      const parsed = text === null ? undefined : parseBacklog(text);
      const item = parsed && "items" in parsed ? parsed.items.find((i) => i.id === attempt.item_id) : undefined;
      return item && item.files.length > 0 ? item.files : null;
    } catch {
      return null;
    }
  }

  /** Undefined for an unknown task. A workspace-authority refusal propagates as `WorkspaceError`. */
  async forTask(taskId: string): Promise<TaskDiffAudit | undefined> {
    const read = await this.reader.forTask(taskId);
    if (!read) return undefined;
    if (!read.available) return { taskId, available: false, informational: true, reason: read.reason };
    const finalSummary = this.finalSummary(taskId);
    const declaredFiles = await this.declaredFiles(taskId);
    const flags = await auditDiff({ diff: read.diff, finalSummary, declaredFiles, blob: (sha) => readBlob(read.gitDir, sha, BLOB_MAX) });
    return {
      taskId,
      available: true,
      informational: true,
      checkpoint: read.checkpoint,
      base: read.base,
      files: read.diff.files.map(({ path, oldPath, status, oldMode, newMode, binary, added, deleted, contentSkipped }) =>
        ({ path, oldPath, status, oldMode, newMode, binary, added, deleted, contentSkipped })),
      flags,
      checked: { summary: finalSummary === null ? "no-summary" : "checked", declaredFiles: declaredFiles === null ? "none" : "checked" },
      truncated: read.diff.truncated,
    };
  }
}
