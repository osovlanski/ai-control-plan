/**
 * Read-only pass, stage S1 (docs/security/read-only-pass-proposal.md).
 *
 * A pure, deterministic classifier: is one Bash command line provably read-only, given a closed
 * table of program shapes? It never answers an approval by itself. In S1 the plane only records
 * its verdict (shadow). Rules for this file:
 *
 * - **Closed world.** A program, subcommand, flag or value that is not in a spec rejects the whole
 *   line. "No floor fired" is not "read-only": the floors (`tool-floors.ts`) are a deny list.
 * - **A strict lexer of its own.** The floors' reader is permissive on purpose (it reads anything and
 *   marks what it cannot know). This lexer admits only bare words from a safe character set,
 *   single-quoted words, double-quoted words with no `$`, backtick, backslash or `!`, the joiners
 *   `|`, `&&`, `||`, `;`, and the two stderr redirects `2>/dev/null` and `2>&1`. Everything else
 *   rejects, so the words it returns are the words bash would see.
 * - **Re-emit.** `reemitReadOnly` rebuilds the line from the classified argv, every word
 *   single-quoted and every program absolute, so what would run is exactly what was classified.
 * - **Reasons are fixed codes.** Never matched text.
 * - **Linear time.** One forward scan; no regex with nested quantifiers.
 *
 * Path arguments are checked lexically here. Whether they resolve inside the worktree is a
 * filesystem question for the caller (`paths` in the result).
 */

export const READ_ONLY_PASS_SPEC_VERSION = "ro-1";
export const MAX_READ_ONLY_COMMAND_CHARS = 2_048;
export const MAX_READ_ONLY_COMMANDS = 8;

export type ReadOnlyReason =
  | "empty"
  | "too-long"
  | "non-ascii"
  | "metachar"
  | "unbalanced-quote"
  | "expansion"
  | "redirect"
  | "too-many-commands"
  | "empty-stage"
  | "unknown-program"
  | "unknown-subcommand"
  | "unknown-flag"
  | "bad-value"
  | "positional-count"
  | "missing-required-flag"
  | "path-shape";

export type Joiner = "|" | "&&" | "||" | ";";

export interface ReadOnlyCommand {
  specId: string;
  /** Absolute program path the re-emit uses. */
  binary: string;
  /** argv after the program name, quote-removed, in order (re-emit inserts `addFlags`). */
  args: string[];
  /** Flags the re-emit inserts after the subcommand (git: `--no-ext-diff`, `--no-textconv`). */
  addFlags: string[];
  /** Admitted stderr redirect, re-emitted verbatim. */
  stderr?: "2>/dev/null" | "2>&1";
  git: boolean;
}

export type ReadOnlyClassification =
  | {
      verdict: "read-only";
      specVersion: string;
      commands: ReadOnlyCommand[];
      /** `joiners[i]` sits between `commands[i]` and `commands[i + 1]`. */
      joiners: Joiner[];
      /** Every path argument, lexically checked (relative, no `..`, no `.git`). The caller resolves them. */
      paths: string[];
      specIds: string[];
      usesGit: boolean;
    }
  | { verdict: "not-read-only"; specVersion: string; reason: ReadOnlyReason };

/* ------------------------------------------------------------------------- *
 * Lexer
 * ------------------------------------------------------------------------- */

type Token = { kind: "word"; text: string; quoted: boolean } | { kind: "join"; op: Joiner } | { kind: "stderr"; op: "2>/dev/null" | "2>&1" };

/** Unquoted characters a bare word may contain. `~` only inside a word (see `word`). */
const BARE = /^[A-Za-z0-9_./:=,+@%^~-]$/;

class Reject extends Error {
  constructor(readonly reason: ReadOnlyReason) {
    super(reason);
  }
}

function lex(s: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === " " || c === "\t") {
      i += 1;
    } else if (c === "|" && s[i + 1] === "|") {
      out.push({ kind: "join", op: "||" });
      i += 2;
    } else if (c === "|") {
      if (s[i + 1] === "&") throw new Reject("metachar");
      out.push({ kind: "join", op: "|" });
      i += 1;
    } else if (c === "&" && s[i + 1] === "&") {
      out.push({ kind: "join", op: "&&" });
      i += 2;
    } else if (c === "&") {
      // A single `&` backgrounds a command (or starts `&>`).
      throw new Reject("metachar");
    } else if (c === ";") {
      if (s[i + 1] === ";") throw new Reject("metachar");
      out.push({ kind: "join", op: ";" });
      i += 1;
    } else if (c === "2" && s[i + 1] === ">" && isBoundary(s, i)) {
      const op = s.startsWith("2>/dev/null", i) ? "2>/dev/null" : s.startsWith("2>&1", i) ? "2>&1" : undefined;
      if (!op || !isEnd(s, i + op.length)) throw new Reject("redirect");
      out.push({ kind: "stderr", op });
      i += op.length;
    } else if (c === "<" || c === ">") {
      throw new Reject("redirect");
    } else if (c === "$" || c === "`") {
      throw new Reject("expansion");
    } else {
      const [w, next] = word(s, i);
      out.push(w);
      i = next;
    }
  }
  return out;
}

/** Position `i` starts a token (start of line or after a blank or joiner). */
function isBoundary(s: string, i: number): boolean {
  return i === 0 || " \t;|&".includes(s[i - 1]!);
}

function isEnd(s: string, j: number): boolean {
  return j >= s.length || " \t;|&".includes(s[j]!);
}

function word(s: string, start: number): [Token & { kind: "word" }, number] {
  let i = start;
  let text = "";
  let quoted = false;
  while (i < s.length) {
    const c = s[i]!;
    if (c === " " || c === "\t" || c === ";" || c === "|" || c === "&") break;
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new Reject("unbalanced-quote");
      text += s.slice(i + 1, end);
      quoted = true;
      i = end + 1;
    } else if (c === '"') {
      const end = s.indexOf('"', i + 1);
      if (end < 0) throw new Reject("unbalanced-quote");
      const inner = s.slice(i + 1, end);
      // `$`, backtick and backslash expand or escape inside double quotes; `!` can expand history.
      for (const ch of inner) if (ch === "$" || ch === "`" || ch === "\\" || ch === "!") throw new Reject("expansion");
      text += inner;
      quoted = true;
      i = end + 1;
    } else if (c === "$" || c === "`") {
      throw new Reject("expansion");
    } else if (c === "~" && i === start) {
      // Tilde expansion at the start of a word.
      throw new Reject("expansion");
    } else if (BARE.test(c)) {
      // `~` right after an unquoted `=` or `:` can still expand (assignment-like words).
      if (c === "~" && (s[i - 1] === "=" || s[i - 1] === ":")) throw new Reject("expansion");
      text += c;
      i += 1;
    } else {
      // `\`, `*`, `?`, `[`, `{`, `}`, `(`, `)`, `!`, `#`, `<`, `>`: escapes, globs, groups, comments.
      throw new Reject("metachar");
    }
  }
  // Defensive: a word must consume input, or the lexer would not advance.
  if (i === start) throw new Reject("metachar");
  return [{ kind: "word", text, quoted }, i];
}

/* ------------------------------------------------------------------------- *
 * Specs
 * ------------------------------------------------------------------------- */

type ValueKind =
  | "path"
  | "rev"
  | "revpath"
  | "pattern"
  | "int"
  | "count"
  | "glob"
  | "word"
  | "literal"
  | "fmt"
  | "line-range"
  | "size"
  | "sed-script"
  | "jq-filter"
  | "char"
  | "list"
  | "sort-key"
  | { enum: readonly string[] };

/**
 * `bool`: no value. A value kind: the value is attached (`--x=v`, `-xv`) or the next word.
 * `opt`: optional value, attached only (`--porcelain` or `--porcelain=v2`, `-u` or `-uno`).
 */
type FlagSpec = "bool" | ValueKind | { opt: ValueKind };

interface Slot {
  kind: ValueKind;
  min: number;
  max: number;
}

interface ProgramSpec {
  id: string;
  program: string;
  binary: string;
  /** Required subcommand words, e.g. ["stash", "list"]. */
  sub?: readonly string[];
  flags: Readonly<Record<string, FlagSpec>>;
  positionals: readonly Slot[];
  afterDoubleDash?: ValueKind;
  /** `-<int>` is a count (`head -20`, `git log -5`). */
  numericShort?: boolean;
  /** Flags are matched whole, never split into letters (`find -name`). */
  wholeFlags?: boolean;
  /** When any of these flags is present the first positional slot is skipped (`grep -e PATTERN`, `rg --files`). */
  patternFlags?: readonly string[];
  requiredFlags?: readonly string[];
  addFlags?: readonly string[];
  git?: boolean;
}

const B = (name: string) => `/usr/bin/${name}`;
const bools = (...names: string[]): Record<string, FlagSpec> => Object.fromEntries(names.map((n) => [n, "bool" as const]));
const GIT_DIFF_SAFETY = ["--no-ext-diff", "--no-textconv"] as const;
const LOG_FORMATS = ["oneline", "short", "medium", "full", "fuller", "reference", "raw"] as const;

const git = (sub: readonly string[], rest: Omit<ProgramSpec, "id" | "program" | "binary" | "sub" | "git">): ProgramSpec => ({
  id: `git-${sub.join("-")}`,
  program: "git",
  binary: B("git"),
  sub,
  git: true,
  ...rest,
});

const PATHS = (min: number, max: number): Slot => ({ kind: "path", min, max });

/** The v1 table (proposal §6.3). Small on purpose; S2 data decides growth. */
export const READ_ONLY_SPECS: readonly ProgramSpec[] = [
  git(["status"], {
    flags: { ...bools("-s", "--short", "-b", "--branch"), "--porcelain": { opt: { enum: ["v1", "v2"] } }, "-u": { opt: { enum: ["no", "normal", "all"] } }, "--untracked-files": { opt: { enum: ["no", "normal", "all"] } } },
    positionals: [PATHS(0, 16)],
    afterDoubleDash: "path",
  }),
  git(["diff"], {
    flags: {
      ...bools("--stat", "--numstat", "--shortstat", "--name-only", "--name-status", "--cached", "--staged", "--no-color", "--no-ext-diff", "--no-textconv", "-w", "--ignore-all-space"),
      "-U": "int",
      "--unified": "int",
    },
    positionals: [{ kind: "rev", min: 0, max: 2 }],
    afterDoubleDash: "path",
    addFlags: GIT_DIFF_SAFETY,
  }),
  git(["log"], {
    flags: {
      ...bools("--oneline", "--stat", "--name-only", "--name-status", "--graph", "--decorate", "--all", "--reverse", "--first-parent", "--no-merges", "--merges", "-p", "--patch", "--no-color", "--no-ext-diff", "--no-textconv"),
      "-n": "count",
      "--max-count": "count",
      "--format": "fmt",
      "--pretty": { enum: LOG_FORMATS },
      "--since": "literal",
      "--until": "literal",
      "--author": "literal",
      "--grep": "literal",
    },
    positionals: [{ kind: "rev", min: 0, max: 2 }],
    afterDoubleDash: "path",
    numericShort: true,
    addFlags: GIT_DIFF_SAFETY,
  }),
  git(["show"], {
    flags: { ...bools("--stat", "--name-only", "--name-status", "--no-patch", "-s", "--oneline", "--no-color", "--no-ext-diff", "--no-textconv"), "--format": "fmt", "--pretty": { enum: LOG_FORMATS } },
    positionals: [{ kind: "revpath", min: 0, max: 4 }],
    addFlags: GIT_DIFF_SAFETY,
  }),
  git(["branch"], {
    flags: { ...bools("-a", "-r", "-v", "--list", "--show-current", "--all", "--remotes", "--verbose"), "--contains": "rev", "--merged": "rev", "--no-merged": "rev" },
    positionals: [],
  }),
  git(["rev-parse"], {
    flags: bools("--abbrev-ref", "--short", "--show-toplevel", "--verify", "--is-inside-work-tree", "--show-prefix", "--symbolic-full-name"),
    positionals: [{ kind: "rev", min: 0, max: 4 }],
  }),
  git(["merge-base"], { flags: bools("--is-ancestor", "--all"), positionals: [{ kind: "rev", min: 1, max: 4 }] }),
  git(["describe"], { flags: { ...bools("--tags", "--always", "--long", "--dirty"), "--abbrev": "int" }, positionals: [{ kind: "rev", min: 0, max: 1 }] }),
  git(["ls-files"], {
    flags: bools("-m", "-o", "-d", "-c", "-s", "-z", "--exclude-standard", "--others", "--cached", "--modified", "--deleted"),
    positionals: [PATHS(0, 16)],
    afterDoubleDash: "path",
  }),
  git(["ls-tree"], { flags: bools("-r", "-l", "-d", "-t", "--name-only"), positionals: [{ kind: "rev", min: 1, max: 1 }, PATHS(0, 16)], afterDoubleDash: "path" }),
  git(["blame"], { flags: { ...bools("-s", "-w", "-e", "--porcelain", "--no-textconv"), "-L": "line-range" }, positionals: [PATHS(0, 1)], afterDoubleDash: "path", addFlags: ["--no-textconv"] }),
  git(["stash", "list"], { flags: {}, positionals: [] }),
  git(["worktree", "list"], { flags: bools("--porcelain"), positionals: [] }),
  git(["remote"], { flags: bools("-v", "--verbose"), positionals: [] }),
  git(["tag"], { flags: bools("-l", "--list"), positionals: [] }),
  git(["config"], {
    flags: { "--get": { enum: ["user.name", "user.email", "core.autocrlf", "init.defaultBranch"] } },
    positionals: [],
    requiredFlags: ["--get"],
  }),
  { id: "cat", program: "cat", binary: B("cat"), flags: bools("-n", "-b", "-s", "-A"), positionals: [PATHS(0, 16)] },
  { id: "head", program: "head", binary: B("head"), flags: { "-n": "count", "-c": "count", "--lines": "count", "--bytes": "count" }, positionals: [PATHS(0, 16)], numericShort: true },
  { id: "tail", program: "tail", binary: B("tail"), flags: { "-n": "count", "-c": "count", "--lines": "count", "--bytes": "count" }, positionals: [PATHS(0, 16)], numericShort: true },
  { id: "wc", program: "wc", binary: B("wc"), flags: bools("-l", "-w", "-c", "-m"), positionals: [PATHS(0, 16)] },
  { id: "nl", program: "nl", binary: B("nl"), flags: {}, positionals: [PATHS(0, 16)] },
  { id: "ls", program: "ls", binary: B("ls"), flags: bools("-l", "-a", "-A", "-h", "-1", "-R", "-t", "-r", "-S", "-d", "-F"), positionals: [PATHS(0, 16)] },
  { id: "stat", program: "stat", binary: B("stat"), flags: bools("-L"), positionals: [PATHS(1, 16)] },
  { id: "file", program: "file", binary: B("file"), flags: bools("-b", "-i"), positionals: [PATHS(1, 16)] },
  ...(["grep", "egrep", "fgrep"] as const).map((g): ProgramSpec => ({
    id: g,
    program: g,
    binary: B(g),
    flags: {
      ...bools("-n", "-i", "-l", "-L", "-c", "-w", "-x", "-E", "-F", "-r", "-v", "-o", "-h", "-H", "-q", "-s", "-I"),
      "-A": "int",
      "-B": "int",
      "-C": "int",
      "-m": "int",
      "-e": "pattern",
      "--include": "glob",
      "--exclude": "glob",
      "--exclude-dir": "glob",
      "--color": { enum: ["never"] },
    },
    positionals: [{ kind: "pattern", min: 1, max: 1 }, PATHS(0, 16)],
    patternFlags: ["-e"],
  })),
  {
    id: "rg",
    program: "rg",
    binary: B("rg"),
    flags: {
      ...bools("-n", "-i", "-l", "-c", "-w", "-F", "-S", "--files", "--no-heading", "--count", "--files-with-matches", "--fixed-strings", "--line-number", "--ignore-case"),
      "-A": "int",
      "-B": "int",
      "-C": "int",
      "-m": "int",
      "-g": "glob",
      "--glob": "glob",
      "-t": "word",
      "--type": "word",
      "-e": "pattern",
    },
    positionals: [{ kind: "pattern", min: 1, max: 1 }, PATHS(0, 16)],
    patternFlags: ["-e", "--files"],
  },
  {
    id: "find",
    program: "find",
    binary: B("find"),
    wholeFlags: true,
    flags: {
      "-name": "glob",
      "-iname": "glob",
      "-path": "glob",
      "-type": { enum: ["f", "d", "l"] },
      "-maxdepth": "int",
      "-mindepth": "int",
      "-newer": "path",
      "-size": "size",
      "-print": "bool",
      "-print0": "bool",
    },
    positionals: [PATHS(0, 8)],
  },
  { id: "sed", program: "sed", binary: B("sed"), flags: bools("-n"), positionals: [{ kind: "sed-script", min: 1, max: 1 }, PATHS(0, 1)], requiredFlags: ["-n"] },
  { id: "sort", program: "sort", binary: B("sort"), flags: { ...bools("-n", "-r", "-u", "-f", "-h", "-V"), "-k": "sort-key", "-t": "char" }, positionals: [PATHS(0, 16)] },
  { id: "uniq", program: "uniq", binary: B("uniq"), flags: bools("-c", "-d", "-u", "-i"), positionals: [PATHS(0, 1)] },
  { id: "cut", program: "cut", binary: B("cut"), flags: { "-d": "char", "-f": "list", "-c": "list", "-b": "list" }, positionals: [PATHS(0, 16)] },
  { id: "tr", program: "tr", binary: B("tr"), flags: bools("-d", "-s", "-c"), positionals: [{ kind: "literal", min: 1, max: 2 }] },
  { id: "diff", program: "diff", binary: B("diff"), flags: bools("-u", "-q", "-r", "-N", "-w", "-B"), positionals: [PATHS(2, 2)] },
  { id: "cmp", program: "cmp", binary: B("cmp"), flags: bools("-s", "-l"), positionals: [PATHS(2, 2)] },
  { id: "comm", program: "comm", binary: B("comm"), flags: bools("-1", "-2", "-3"), positionals: [PATHS(2, 2)] },
  { id: "sha256sum", program: "sha256sum", binary: B("sha256sum"), flags: {}, positionals: [PATHS(1, 16)] },
  { id: "jq", program: "jq", binary: B("jq"), flags: bools("-r", "-c", "-e", "-S", "-n"), positionals: [{ kind: "jq-filter", min: 1, max: 1 }, PATHS(0, 4)] },
  { id: "pwd", program: "pwd", binary: B("pwd"), flags: {}, positionals: [] },
  { id: "true", program: "true", binary: B("true"), flags: {}, positionals: [] },
  { id: "echo", program: "echo", binary: B("echo"), flags: {}, positionals: [{ kind: "literal", min: 0, max: 16 }] },
];

const BY_PROGRAM: ReadonlyMap<string, readonly ProgramSpec[]> = (() => {
  const m = new Map<string, ProgramSpec[]>();
  for (const s of READ_ONLY_SPECS) m.set(s.program, [...(m.get(s.program) ?? []), s]);
  return m;
})();

/* ------------------------------------------------------------------------- *
 * Values
 * ------------------------------------------------------------------------- */

const PRINTABLE = /^[\x20-\x7e]*$/;
const REV = /^[A-Za-z0-9@][A-Za-z0-9._/@{}^~:-]{0,199}$/;

/**
 * A revision, range or ref name. Git also accepts a path where it expects a revision, so a
 * revision must not look like a path escape: no `.`, `..` or `.git` segment between slashes.
 */
function revOk(v: string): boolean {
  if (!REV.test(v)) return false;
  for (const seg of v.split("/")) if (seg === "." || seg === ".." || seg === ".git") return false;
  return true;
}

/** Lexical path rule; the caller adds `realpath` inside the worktree. */
export function pathShapeOk(p: string): boolean {
  if (p.length === 0 || p.length > 4_096 || p.startsWith("/") || p.startsWith("-") || p.startsWith("~")) return false;
  for (const part of p.split("/")) if (part === ".." || part === ".git") return false;
  return true;
}

function valueOk(kind: ValueKind, v: string): boolean {
  if (!PRINTABLE.test(v)) return false;
  if (typeof kind === "object") return kind.enum.includes(v);
  switch (kind) {
    case "path":
      return pathShapeOk(v);
    case "rev":
      return revOk(v);
    case "revpath": {
      const i = v.indexOf(":");
      if (i < 0) return revOk(v);
      const rev = v.slice(0, i);
      const tree = v.slice(i + 1);
      return (rev === "" || revOk(rev)) && (tree === "" || pathShapeOk(tree));
    }
    case "pattern":
    case "literal":
      return v.length <= 512;
    case "int":
      return /^[0-9]{1,7}$/.test(v);
    case "count":
      return /^[+-]?[0-9]{1,9}$/.test(v);
    case "glob":
      return v.length > 0 && v.length <= 200 && !v.includes("..") && !v.startsWith("/");
    case "word":
      return /^[a-z0-9]{1,20}$/.test(v);
    case "fmt":
      return v.length > 0 && v.length <= 120;
    case "line-range":
      return /^[0-9]{1,7}(?:,[+-]?[0-9]{1,7})?$/.test(v);
    case "size":
      return /^[+-]?[0-9]{1,9}[ckMG]?$/.test(v);
    case "sed-script":
      return /^[0-9]{1,7}(?:,[0-9]{1,7})?p$/.test(v);
    case "jq-filter":
      // `$ENV` and `env` print the environment; `input_filename`/`$__loc__` are harmless but unneeded.
      return v.length > 0 && v.length <= 512 && !/env/i.test(v) && !v.includes("$__");
    case "char":
      return v.length === 1;
    case "list":
      return /^[0-9][0-9,-]{0,39}$/.test(v);
    case "sort-key":
      return /^[0-9][0-9.,a-zA-Z]{0,19}$/.test(v);
  }
}

/* ------------------------------------------------------------------------- *
 * Matching one simple command
 * ------------------------------------------------------------------------- */

interface Matched {
  command: ReadOnlyCommand;
  paths: string[];
}

function matchCommand(words: Array<{ text: string; quoted: boolean }>, stderr: ReadOnlyCommand["stderr"]): Matched {
  const program = words[0]!;
  // A quoted or path-shaped program name is not a table key.
  const candidates = program.quoted ? undefined : BY_PROGRAM.get(program.text);
  if (!candidates) throw new Reject("unknown-program");
  let spec: ProgramSpec | undefined;
  for (const c of candidates) {
    const sub = c.sub ?? [];
    if (sub.every((s, k) => words[1 + k]?.text === s && !words[1 + k]!.quoted)) {
      if (!spec || (c.sub?.length ?? 0) > (spec.sub?.length ?? 0)) spec = c;
    }
  }
  if (!spec) throw new Reject("unknown-subcommand");
  const args = words.slice(1 + (spec.sub?.length ?? 0)).map((w) => w.text);
  const seen = new Set<string>();
  const positionals: string[] = [];
  const flagPaths: string[] = [];
  const dd: string[] = [];
  let afterDD = false;

  /** Validate a flag's value (attached, or the next word) and return the index it ends at. */
  const takeValue = (kind: ValueKind, inline: string | undefined, k: number): number => {
    const v = inline ?? args[k + 1];
    if (v === undefined || !valueOk(kind, v)) throw new Reject("bad-value");
    if (kind === "path") flagPaths.push(v);
    return inline === undefined ? k + 1 : k;
  };

  for (let k = 0; k < args.length; k += 1) {
    const a = args[k]!;
    if (afterDD) {
      dd.push(a);
      continue;
    }
    if (a === "--") {
      if (!spec.afterDoubleDash) throw new Reject("unknown-flag");
      afterDD = true;
      continue;
    }
    if (spec.numericShort && /^-[0-9]{1,9}$/.test(a)) {
      seen.add("-<n>");
      continue;
    }
    if (a.startsWith("--") || (spec.wholeFlags && a.startsWith("-") && a.length > 1)) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      const inline = eq < 0 ? undefined : a.slice(eq + 1);
      const f = Object.hasOwn(spec.flags, name) ? spec.flags[name]! : undefined;
      if (f === undefined) throw new Reject("unknown-flag");
      seen.add(name);
      if (f === "bool") {
        if (inline !== undefined) throw new Reject("bad-value");
      } else if (typeof f === "object" && "opt" in f) {
        if (inline !== undefined && !valueOk(f.opt, inline)) throw new Reject("bad-value");
      } else {
        k = takeValue(f, inline, k);
      }
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      // A cluster of short flags; a value-taking letter ends it.
      for (let j = 1; j < a.length; j += 1) {
        const name = `-${a[j]}`;
        const f = Object.hasOwn(spec.flags, name) ? spec.flags[name]! : undefined;
        if (f === undefined) throw new Reject("unknown-flag");
        seen.add(name);
        if (f === "bool") continue;
        const rest = a.slice(j + 1);
        if (typeof f === "object" && "opt" in f) {
          if (rest !== "" && !valueOk(f.opt, rest)) throw new Reject("bad-value");
        } else {
          k = takeValue(f, rest === "" ? undefined : rest, k);
        }
        break;
      }
      continue;
    }
    positionals.push(a);
  }

  for (const r of spec.requiredFlags ?? []) if (!seen.has(r)) throw new Reject("missing-required-flag");
  const realPositionals = positionals;

  const slots = spec.patternFlags?.some((f) => seen.has(f)) ? spec.positionals.slice(1) : spec.positionals;
  const paths = [...flagPaths];
  let p = 0;
  for (const slot of slots) {
    let n = 0;
    while (n < slot.max && p < realPositionals.length && valueOk(slot.kind, realPositionals[p]!)) {
      if (slot.kind === "path") paths.push(realPositionals[p]!);
      n += 1;
      p += 1;
    }
    if (n < slot.min) {
      if (p >= realPositionals.length) throw new Reject("positional-count");
      throw new Reject(slot.kind === "path" ? "path-shape" : "bad-value");
    }
  }
  if (p < realPositionals.length) {
    const left = realPositionals[p]!;
    throw new Reject(slots.some((s) => s.kind === "path") && !pathShapeOk(left) ? "path-shape" : "positional-count");
  }
  for (const v of dd) {
    if (!valueOk(spec.afterDoubleDash!, v)) throw new Reject("path-shape");
    if (spec.afterDoubleDash === "path") paths.push(v);
  }
  // `find` with no start point and `grep -r` / `rg` with no path search the cwd.
  if (spec.program === "find" && !realPositionals.length) paths.push(".");

  return {
    command: { specId: spec.id, binary: spec.binary, args: words.slice(1).map((w) => w.text), addFlags: [...(spec.addFlags ?? [])], ...(stderr ? { stderr } : {}), git: spec.git === true },
    paths,
  };
}

/* ------------------------------------------------------------------------- *
 * Public surface
 * ------------------------------------------------------------------------- */

/** Classify one Bash command line. Pure; never throws. */
export function classifyReadOnly(command: string): ReadOnlyClassification {
  const no = (reason: ReadOnlyReason): ReadOnlyClassification => ({ verdict: "not-read-only", specVersion: READ_ONLY_PASS_SPEC_VERSION, reason });
  if (command.trim() === "") return no("empty");
  if (command.length > MAX_READ_ONLY_COMMAND_CHARS) return no("too-long");
  // Printable ASCII plus space and tab only: no newline (a second command), no control or
  // non-ASCII characters (terminal escapes, homoglyphs).
  for (let i = 0; i < command.length; i += 1) {
    const code = command.charCodeAt(i);
    if (code === 9) continue;
    if (code < 0x20 || code > 0x7e) return no("non-ascii");
  }
  try {
    const tokens = lex(command);
    const commands: ReadOnlyCommand[] = [];
    const joiners: Joiner[] = [];
    const paths: string[] = [];
    let words: Array<{ text: string; quoted: boolean }> = [];
    let stderr: ReadOnlyCommand["stderr"];
    const flush = () => {
      if (words.length === 0) throw new Reject("empty-stage");
      if (commands.length >= MAX_READ_ONLY_COMMANDS) throw new Reject("too-many-commands");
      const m = matchCommand(words, stderr);
      commands.push(m.command);
      paths.push(...m.paths);
      words = [];
      stderr = undefined;
    };
    for (const t of tokens) {
      if (t.kind === "word") {
        if (stderr) throw new Reject("redirect"); // a word after the redirect
        words.push({ text: t.text, quoted: t.quoted });
      } else if (t.kind === "stderr") {
        if (stderr || words.length === 0) throw new Reject("redirect");
        stderr = t.op;
      } else {
        flush();
        joiners.push(t.op);
      }
    }
    if (joiners.length > 0 && words.length === 0 && tokens[tokens.length - 1]?.kind === "join" && joiners[joiners.length - 1] === ";") {
      // A trailing `;` is harmless: drop it.
      joiners.pop();
    } else {
      flush();
    }
    const specIds = [...new Set(commands.map((c) => c.specId))].sort();
    return {
      verdict: "read-only",
      specVersion: READ_ONLY_PASS_SPEC_VERSION,
      commands,
      joiners,
      paths,
      specIds,
      usesGit: commands.some((c) => c.git),
    };
  } catch (err) {
    if (err instanceof Reject) return no(err.reason);
    throw err;
  }
}

const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Environment a re-emitted git call runs with (proposal §6.4). System config stays: it is root-owned and may carry `safe.directory`. */
export const GIT_REEMIT_ENV = {
  unset: ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_EXTERNAL_DIFF", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL"],
  set: { GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0" },
} as const;

/**
 * The line that would run instead of the agent's: anchored to the worktree, every program
 * absolute, every word single-quoted, git with a neutral environment and its diff-safety flags.
 * S1 hashes it only; S3 hands it to the provider.
 */
export function reemitReadOnly(c: Extract<ReadOnlyClassification, { verdict: "read-only" }>, worktree: string): string {
  const parts: string[] = [];
  c.commands.forEach((cmd, i) => {
    const sub = cmd.git ? (READ_ONLY_SPECS.find((s) => s.id === cmd.specId)?.sub ?? []) : [];
    const rest = cmd.args.slice(sub.length);
    const argv = [cmd.binary, ...sub, ...cmd.addFlags, ...rest].map(sq);
    const env = cmd.git
      ? ["/usr/bin/env", ...GIT_REEMIT_ENV.unset.flatMap((v) => ["-u", v]), ...Object.entries(GIT_REEMIT_ENV.set).map(([k, v]) => `${k}=${v}`)].map(sq)
      : [];
    parts.push([...env, ...argv, ...(cmd.stderr ? [cmd.stderr] : [])].join(" "));
    if (i < c.joiners.length) parts.push(c.joiners[i]!);
  });
  return `cd -- ${sq(worktree)} && { ${parts.join(" ")}; }`;
}
