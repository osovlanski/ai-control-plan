# Read-only pass for the agent lane (proposal)

Status: **PROPOSED, design only**, 2026-12-12. Nothing here is implemented, enabled or deployed.
Verdict for this PR: **SKIP** (docs only, no runtime surface). Where this file and the diff
disagree, the diff wins.

## 0. Summary

On the agent lane every Bash call needs an operator answer. The 2026-12-12 shell mission needed
about 25 approvals in 30 minutes (reported by the session that ran it, not re-measured here), and
most of the back-and-forth came from them.

Recommendation: a **read-only pass**. This is a new, deterministic, plane-side site that answers yes
to a Claude permission request only when all of these hold:

- the task runs on the agent lane;
- no rules deny and no floor fires (the tool gate is untouched, so it still adds its prompts first);
- the command parses into a small, closed grammar of read-only argv shapes;
- every path argument resolves inside the worktree.

The plane then hands Claude a **canonical re-emitted command** that runs exactly the argv it
classified, through `PermissionResult.updatedInput`. Each pass is recorded before it is answered.
The pass starts **off**, then runs in **shadow** (log only) until itay has reviewed what it would
have passed. A file kill switch turns it off without a restart.

This removes prompts. That contradicts the owner decisions recorded at K19c and K19h ("never removes
a prompt"), so it needs **a new owner decision by itay** before anything leaves shadow (§3, D1).

## 1. Problem and evidence

- Owner-started agent-lane tasks run with the workspace `policy.approvalMode`. Live, that is
  `prompt-on-escalation`. Only autopilot-owned tasks get `autopilot.approvalMode`, which defaults
  to `auto-approve` (`apps/api/src/modules/composer/service.ts:589-593`, `apps/api/src/config.ts:345,433`).
- Under `prompt-on-escalation` the Claude adapter runs in `permissionMode: "default"` with
  `canUseTool` installed (`packages/adapters/src/claude.ts:249-255`). Read inside the cwd and the
  worktree-scoped `Grep(./**)` / `Glob(./**)` rules are allowed by the CLI itself
  (`SEARCH_TOOL_RULES`, `claude.ts:807-809`). Every Bash call reaches `canUseTool`, becomes
  `approval.requested`, and pauses the session for a human (`session-runner.ts:1757-1790`).
- The 2026-12-12 decision that approval waits will pause the run clock (project-memory-log,
  "Approval waits will pause the run clock", not built) treats a symptom of the same volume: two real
  runs were cancelled that day while they waited on approvals.

## 2. What exists today

| Piece | Where | What it does |
|---|---|---|
| Tool gate (floors) | `packages/core/src/tool-floors.ts` (`toolGateFloorHits`, `resolveFloorGate:1225`) | A **deny list** of risky shapes (28 rules). The gate can add a prompt or block. Its `auto-approve` outcome means "the gate adds nothing; approvalMode decides". |
| Gate wiring | `apps/api/src/modules/harness/composition.ts:275-330` | Rules deny from raw inputs, then floors. Records one `decision_records` row per evaluation. Site mode `shadow` by default (`config.ts:1084`). |
| Gate directive | `apps/api/src/modules/harness/guards.ts:176` | `prompt` = pause, `block` = cancel. A read-only workspace is never touched. |
| Approval flow | `session-runner.ts:1757` | Only `prompt-on-escalation` (or a gate prompt) pauses for a human. Otherwise the mode answers at once. |
| Composer tool allowlist | `composer/service.ts:578` (`toolAllowlist: []`), `packages/core/src/composer/policy.ts:49,207,232` | Hard-coded empty. It is recorded in the composition's policy and its digest, and **nothing enforces or reads it** at launch. There is no safe switch today. |
| Floors on git | `tool-floors.ts:1012-1086` | `git reset --hard` hits `history-rewrite`. It still needs a human answer under `prompt-on-escalation`. Under `auto-approve` (autopilot) it runs unprompted; the floors are audit-only there (log 2026-10-04). |

The floors answer "is this dangerous?". Nothing answers "is this provably harmless?", and the two are
not complements. A command with no floor hit is not read-only: `git commit`, `pnpm test`, `sed -i`
and `cp a b` hit no floor. A read-only pass needs its own **closed allow list**. It cannot be
"no floor fired".

## 3. Rules this touches, and what must be amended

| Rule | Source | Conflict | Amendment and who approves |
|---|---|---|---|
| "approvalMode is a ceiling … the gate never removes a prompt. Do not reopen without a decision recorded here." | log, 2026-09-22 K19c | The pass removes prompts under `prompt-on-escalation`. | itay records a new owner decision in `docs/project-memory-log.md`. The tool gate stays a second lock. The pass is a **separate site** that runs only after the gate returned no prompt, and only for argv in a closed, versioned grammar. |
| "Owner decision: the gate is a second lock only … never auto-approves." | log, 2026-09-23 K19h | Same. That decision was about the **judge** (a model), which one sentence could flip. | The same decision says the K19h rule still binds every model-based or judged site. The pass is pure and deterministic. It reads no judge and no task text, so the K19h failure (argued sentences flipping verdicts) cannot reach it. itay. |
| "No judge on the hot path." | log K19i | None. The pass is rules only. | None. |
| "Do not fix this by loosening `approvalMode`, `permitPartial` or `permitAmbient`." | log, 2026-12-11 | None. The mode stays `prompt-on-escalation`. | None. |
| `AGENTS.md`: "preserve … approval boundaries" | repo `AGENTS.md` | The boundary narrows for one argv class. | itay's decision (D1) is the authority. The implementing PRs cite it. Their review uses the security tier from the project instructions (§9, D8). |
| Auto-copilot plan rev 5 (frozen, `docs/agentic-os-auto-copilot-plan.md` §0.1) | #163 | **None found.** The pass does not touch the autopilot lane, which already runs `auto-approve`, or §C.2.8 (deny or expiry means `blocked`). | Under §0.1 rule 5, the S3 slice adds one line to the plan's lane table ("itay interactive on the agent lane: `prompt-on-escalation` plus the read-only pass") in the same PR. No re-review of the plan. |
| I-D1, I-D2 (rules deny is final; an absent answer resolves conservatively) | plan §5 K19, log | None. Rules deny and floors run first. Any classifier failure means "not read-only", which means prompt. | None. |

## 4. Threat model

### 4.1 What the agent lane already guarantees (evidence, not assumption)

- **G0, PASS on OCI 2026-12-10.** A provider started through `run-as-agent` cannot open the plane's
  files, credentials, database, `~/.claude`, `~/.ssh`, `~/.git-credentials` or `/proc/<plane>/environ`.
  It cannot reach the plane API, any host listener or the metadata address. Egress other than
  Anthropic is refused (`docs/autopilot/g0-provider-probe.md`).
- The agent holds no GitHub credential. The plane commits and pushes (log 2026-11-14 box setup).
- The run is bounded by `RuntimeMaxSec` on its scope (G20).

So, unlike on the plane lane, a mis-approved read on the agent lane cannot reach the plane's secrets
or leave the host except through the model API itself.

### 4.2 Assets that are still exposed on the agent lane

1. Uncommitted work in the task's worktree (the `git reset --hard` incident).
2. Other trees `aos-agent` can write: other tasks' worktrees under `/var/lib/aos/worktrees` (`2770`,
   no sticky bit), the agent's home, and its own Claude login.
3. State that outlives the task: git config and hooks, shell rc files, `~/.claude*`, cron and units
   (the last two are already floored).
4. Host capacity: one CPU (memory note), so a runaway `find /` or `cat /dev/urandom` hurts.
5. Secrets the agent can read (its own Claude credential, or anything a task's content carries),
   which could leave through the allowed destination, the model API.

### 4.3 Actors

- **Prompt-injected agent.** Repository content, tool output or a web page steers the model. This is
  the main actor. The classifier reads only the raw action, never task text, so injection can only
  choose *which* command to propose. It cannot change how a command is classified.
- **Honest but careless agent.** This is the `git reset --hard` case.
- **Planted state.** An earlier approved write, or repository content (committed symlinks,
  `.gitattributes`), makes a later "read" do something else.

### 4.4 Threats and the control for each

| # | Threat | Example | Control |
|---|---|---|---|
| T1 | A write disguised as a read | `sort -o f`, `uniq a b`, `tree -o f`, `git diff --output=f`, `sed -i`, `find -delete`, `find -fprint f` | Closed flag sets per program. An unknown flag rejects. Output-file flags are never listed. Positional count is bounded (`uniq` takes at most 1). |
| T2 | Code execution through a "read" tool | `find -exec`, `rg --pre`, `git grep -O`, `sort --compress-program`, awk `system()`, GNU sed `e`/`w` | These flags are never listed. `awk` is excluded in v1. `sed` is limited to `-n '<N>[,<M>]p'`. |
| T3 | Config- or repo-controlled code run by git | `core.fsmonitor` on `git status`, `diff.external`/`GIT_EXTERNAL_DIFF`, textconv and filter drivers, `core.pager` with `-p` | No `-c`, `--config-env`, `-p` or global options. No env prefixes. A per-call config precondition (§6.6). |
| T4 | Shell features that run more than the argv shown | `$(…)`, backticks, `<(…)`, `eval`, `bash -c`, `a=b cmd`, `{a,b}`, `~`, `$'…'`, here-docs, `&` | The grammar admits none of them. The command is re-emitted from argv (§6.7), so what runs is what was classified. |
| T5 | Path escape | `cat ../../x`, `cat /etc/…`, a committed symlink to `~/.claude/.credentials.json` or to another task's worktree | Floors already prompt on outside paths. The pass also requires: no `..` component, no absolute path, no glob, and `realpath` inside `realpath(worktree)` at decision time (§6.5). |
| T6 | Program hijack | `git` resolved through an agent-writable `PATH` entry, or a worktree `node_modules/.bin` | Re-emit with absolute program paths from a fixed, root-owned table (`/usr/bin/git`). The S0 probe checks the binaries' owner and mode. |
| T7 | cwd drift | An earlier approved `cd /` makes `cat etc/passwd` relative to `/` | Claude Code resets the Bash cwd when it leaves the allowed directories (assumption A-cwd, proved in S0). The re-emitted command is prefixed `cd -- '<worktree>' &&` so relative paths are anchored, whatever A-cwd says. |
| T8 | Network | `git fetch`, `git remote show`, `git ls-remote`, `curl` | No network program or subcommand is in the grammar. G0 egress stays the outer wall. |
| T9 | Resource exhaustion | `find /`, `cat /dev/zero`, `tail -f`, `grep -r . /` | No absolute paths, no `/dev`, no `-f`/`--follow`. A per-session rate cap (§6.10). The run deadline still applies. |
| T10 | TOCTOU between decision and execution | A background process from an earlier approved call swaps a checked path for a symlink | Residual in S1 to S3, accepted by itay or not (D5). Closed at the mechanism level by S4's read-only mount (§8). |
| T11 | Secret display | `cat .env` inside the worktree, `git config --list` showing a URL with a token | The `credential-file` floor already prompts on `.env`, keys and auth files. Tool output goes through redaction before persistence. `git config` is allowed only with `--get <key>` for a fixed key list. |
| T12 | Parser differential | The plane's reader and bash disagree on word boundaries | Re-emit (§6.7) removes the differential by construction. An argv differential test against real bash pins it (§7). |
| T13 | The pass itself fails open | An exception, a stale spec or a missing record leads to "yes" | Every failure means "not read-only", so the call prompts. The record is written before the answer. A spec version mismatch turns the pass off (§6.9). |

Out of scope: Codex (no approval relay, so it never reaches the plane pre-exec), Cursor, OpenRouter,
Bedrock, the legacy orchestrator path, compare/race (no gate), MCP tools (K19j declarations already
cover them), and the plane lane (refused, §6.2).

## 5. Options

| | Option | Strength | Weakness | Verdict |
|---|---|---|---|---|
| A | **Argv-level read-only classifier in the plane**, recorded, with canonical re-emit | Deterministic and owned by the plane. Every pass is recorded pre-exec. It composes with the floors and with G0. It can be tested offline with no credential. | It removes prompts, so it needs owner decision D1. It is a parser with a security role. | **Recommended** (S1 to S3) |
| B | Provider-side permission rules (`allowedTools: ["Bash(git status:*)"]`, carried by the composition's `tool_allowlist`) | Little code. `tool_allowlist` already exists in the composition. | The matching semantics belong to the vendor and change with the CLI version. Allowed calls skip `canUseTool`, so the plane sees no pre-exec event and records only a post-start audit. A prefix rule like `git diff:*` admits `git diff --output=x`. Codex has no equivalent through the plane. | Rejected as the mechanism. The composition should still *show* the pass (§6.8). |
| C | Claude Code's own sandbox with `autoAllowBashIfSandboxed: true` | The OS enforces it. | By default the sandbox lets commands write the cwd, so `git reset --hard` would be auto-allowed: it does not address the incident. The settings are only honoured from user, managed or CLI settings, so a profile change is needed. The vendor owns the semantics. | Rejected for this problem |
| C2 | Plane-run read-only mount per passed command (`bwrap`/`unshare`: worktree bound read-only, no network), entered through the re-emitted command | Even a misclassified command cannot write. It closes T10. | It is a host change: unprivileged user namespaces are AppArmor-restricted on Ubuntu 24.04, so it needs a new `run-as-agent` verb or a root-owned helper. That makes it host-isolation work for itay to approve. | **Recommended as S4** (defence in depth), not a prerequisite |
| D | Owner-started agent-lane tasks use `auto-approve`, as autopilot does | No code. Autopilot already trusts the G0 sandbox this way. | `git reset --hard` and every other floored action would run unprompted, because floors are audit-only under `bypassPermissions`. It contradicts the 2026-12-11 note. | Rejected |
| E | Per-session "remember this answer" in the approval UI | Familiar UX. | The human is still the classifier. A remembered prefix has option B's flaws. Nothing is versioned or testable. | Not now. Revisit after S3 measures what still prompts. |

## 6. Recommended design (option A)

### 6.1 Decision order at the pre-exec hook (`approval.requested`)

1. `approvalMode === "read-only"`: unchanged, the mode answers no.
2. Rules deny: block (I-D1).
3. Any floor hit: prompt (the tool gate, unchanged).
4. The read-only pass, only when its site mode is `applied`, every lane precondition (§6.2) holds
   and the classifier returns `read-only`: write the record (§6.8), then answer
   `{ behavior: "allow", updatedInput: { command: <canonical> } }` with no `AWAITING_APPROVAL` hop.
5. Otherwise, the mode decides, exactly as today (`prompt-on-escalation` pauses for a human).

In `shadow`, step 4 classifies and records the verdict, then falls through to step 5. Shadow never
changes an answer.

### 6.2 Lane preconditions (all must hold, checked per call)

- The task's `run_as` is `agent` and the session launched through `run-as-agent`. The plane lane is refused.
- The adapter is `claude-code` with approval relay, and the hook is `pre-exec`.
- The workspace mode is `prompt-on-escalation`. Under `auto-approve` there is nothing to remove, and
  under `read-only` the pass is never consulted.
- The task is repository-bound, with a worktree path. Repository-less scratch tasks are excluded in
  v1 (D6).
- The tool is Claude's `Bash`, with a `command` string. Other tools are out of scope.
- The kill switch file is absent and the session's pass budget is not spent (§6.10).
- `decisions.readOnlyPass.specVersion` equals the build's grammar version.

### 6.3 The allowlist grammar

The pass does **not** reuse "no floor fired". It reads the command with its own **strict lexer**
(`packages/core/src/read-only-pass.ts`) and matches each simple command against a spec. The floors'
reader is permissive by design: it reads everything and marks what it cannot know, and it does not
keep the joiners the re-emit needs. The strict lexer admits only the subset below, so the words it
returns are the words bash sees. The argv differential test checks that claim against real bash.

```ebnf
line      = list ;                                  (* at most 2 KiB, printable ASCII + space/tab only *)
list      = pipeline , { ( "&&" | "||" | ";" ) , pipeline } ;   (* at most 8 simple commands *)
pipeline  = simple , { "|" , simple } ;
simple    = program , { arg } , [ stderr-redir ] ;
program   = bare-name ;                             (* a key of the spec table; no "/" *)
arg       = flag | value ;                          (* single- or double-quoted, or bare, after quote removal *)
stderr-redir = "2>/dev/null" | "2>&1" ;             (* the only redirects admitted *)
```

Rejected outright, wherever they appear: `$`, backticks, `<(`, `>(`, `(`, `)`, `{`, `}` (unquoted),
`~`, `*`, `?`, `[` (unquoted), `&` (background), `<`, `>`, `>>`, `<<`, `<<<`, `!`, `#` comments,
backslash escapes, a newline inside the line, `$'…'`, an assignment prefix (`NAME=value cmd`), and any
reserved word (`if`, `for`, `function` …). Inside quotes, `$` and backticks are still rejected, so
double quotes cannot carry an expansion.

Each spec (data in `packages/core/src/read-only-pass.ts`, versioned as a whole):

```ts
interface ProgramSpec {
  program: string;                 // bare name, e.g. "git"
  binary: string;                  // absolute, root-owned, e.g. "/usr/bin/git"
  sub?: string[];                  // required subcommand path, e.g. ["stash", "list"]
  flags: Record<string, "bool" | ValueKind>;  // closed set; "--x=v" and "-x v" both parsed
  positionals: { kind: ValueKind; min: number; max: number };
  afterDoubleDash?: ValueKind;     // usually "path"
}
type ValueKind = "path" | "rev" | "pattern" | "int" | "enum:<a|b|c>" | "config-key";
```

- `path`: relative, with no `..` component, no leading `-`, not under `.git/`, and its `realpath`
  inside the worktree (§6.5).
- `rev`: `^[A-Za-z0-9][A-Za-z0-9._/@{}^~:-]{0,199}$`. Must not start with `-`.
- `pattern`: any string, but only as the value of `-e`, or as the first positional of `grep`/`rg`/
  `git grep` after the flags. Never treated as a path.
- `int`: `^[0-9]{1,7}$`.
- Combined short flags (`-nr`) are split, and each letter must be listed.
- An unknown flag, too many positionals, or a value that fails its kind rejects the whole line.

**v1 table** (small on purpose, so shadow data can justify growth):

| Program | Admitted shape (everything else rejects) |
|---|---|
| `git status` | `-s`, `--short`, `-b`, `--branch`, `--porcelain[=v1\|v2]`, `-u[no\|normal\|all]`, `--ignored=no`; `-- path…` |
| `git diff` | `--stat`, `--numstat`, `--name-only`, `--name-status`, `--cached`, `--staged`, `-U<int>`, `--no-color`, `--no-ext-diff` (always added by re-emit), `--no-textconv` (always added); up to 2 `rev`; `-- path…`. Never `--output`, `--ext-diff`, `--textconv`, `--no-index` |
| `git log` | `--oneline`, `-n <int>`, `-<int>`, `--max-count=<int>`, `--stat`, `--format=<enum of fixed names>`, `--graph`, `--decorate`, `-p` (with `--no-ext-diff --no-textconv` added); up to 2 `rev`; `-- path…` |
| `git show` | `--stat`, `--name-only`, `--format=<enum>`, `--no-patch`; 1 `rev` or `rev:path` |
| `git branch` | no positional; `-a`, `-r`, `-v`, `-vv`, `--list`, `--show-current`, `--contains <rev>`, `--merged [rev]` |
| `git rev-parse`, `git merge-base`, `git describe` | `--abbrev-ref`, `--short`, `--show-toplevel`, `--verify`, `--tags`, `--always`; `rev` positionals |
| `git ls-files`, `git ls-tree` | `-m`, `-o`, `--exclude-standard`, `--name-only`, `-r`; `rev`, `-- path…` |
| `git blame` | `-L <int>,<int>`, `-s`, `--porcelain`; 1 `path` (with `--no-textconv` added) |
| `git stash list`, `git worktree list`, `git remote -v`, `git tag -l` / `--list` | no further arguments |
| `git config` | only `--get <config-key>` for keys in a fixed list (`user.name`, `user.email`, `core.autocrlf`, `init.defaultBranch`) |
| `cat`, `head`, `tail`, `wc`, `nl` | `-n <int>`, `-c <int>`, `-l`, `-w`; `path` positionals 1..16. `tail` never `-f`/`-F`/`--follow` |
| `ls` | `-l`, `-a`, `-A`, `-h`, `-1`, `-R`, `-t`, `-r`, `-S`; `path` 0..16 |
| `stat`, `file` | no flags except `-L` for `stat`; `path` 1..16. `file` never `-C`/`-m` |
| `grep` | `-n`, `-i`, `-l`, `-c`, `-w`, `-E`, `-F`, `-r` (never `-R`), `-v`, `-A/-B/-C <int>`, `--include=<glob-literal>`, `-e <pattern>`; `pattern` then `path` 0..16 |
| `rg` | `-n`, `-i`, `-l`, `-c`, `-w`, `-F`, `--files`, `-g <glob-literal>`, `-t <enum>`, `-A/-B/-C <int>`; `pattern` then `path`. Never `--pre`, `--pre-glob`, `-z`, `-L`, `--follow` |
| `find` | `path` first (default `.`), then only `-name`, `-iname`, `-path`, `-type <f\|d\|l>`, `-maxdepth <int>`, `-mindepth <int>`, `-newer <path>`, `-size <int[kMG]>`, `-print`, `-print0`. Never `-exec*`, `-ok*`, `-delete`, `-fprint*`, `-fls`, `-L`, `-follow` |
| `sed` | `-n` with a script matching `^[0-9]{1,7}(,[0-9]{1,7})?p$`; 1 `path` |
| `sort`, `uniq`, `cut`, `tr`, `diff`, `cmp`, `comm`, `sha256sum` | read flags only (`-n`, `-r`, `-u`, `-k <int>`, `-d <char>`, `-f <int-list>`, `-q`). `sort` never `-o`, `--output`, `-T`, `--compress-program`. `uniq` takes at most 1 positional |
| `jq` | `-r`, `-c`, `-e`, `-S`, `.`-style filter as `pattern`; `path` 0..4. Never `-f`, `--rawfile`, `--slurpfile` |
| `pwd`, `true`, `echo` | `echo` with literal words only |

`glob-literal` is a quoted glob passed **to the program** (`--include='*.ts'`). The program expands
it, not the shell, so it is admitted only as a flag value and never as a positional.

Not in v1 and not read-only: package scripts (`pnpm test`, `pnpm typecheck`, `pnpm lint`), build
tools, interpreters, `awk`, `xargs`, `env`, `less`/`more`, any network tool, every git subcommand not
listed. Package scripts run repository code. That is a different class: see S5 and D7.

### 6.4 Shell, env, cwd and PATH, in one place

- **Metacharacters, redirects, pipes:** §6.3. Pipes are admitted because each stage is read-only
  and only stdout flows to stdin. `&&`, `||` and `;` are admitted because each element is checked
  on its own, and the pass applies only if **every** element passes.
- **Env:** no assignment prefix, no `env`, no `export`. Inherited variables that change git
  (`GIT_DIR`, `GIT_CONFIG_*`, `GIT_EXTERNAL_DIFF`) are neutralised by re-emit: each git
  invocation is prefixed `/usr/bin/env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_EXTERNAL_DIFF
  -u GIT_CONFIG_PARAMETERS -u GIT_CONFIG_COUNT -u GIT_CONFIG_GLOBAL GIT_PAGER=cat GIT_OPTIONAL_LOCKS=0`.
  `GIT_OPTIONAL_LOCKS=0` stops `git status` from refreshing (writing) the index. System config is
  kept: it is root-owned and may hold the `safe.directory` entry the agent user needs. The S0 probe also proves A-env: an
  `export` in one Claude Bash call does not persist into the next.
- **cwd:** the re-emitted line starts with `cd -- '<worktree>' &&`, so a relative path means the same
  thing to the classifier and to bash (T7).
- **PATH:** programs are re-emitted by absolute `binary` from the spec table (T6). S0 records the
  owner and mode of each binary on the box. A binary not owned by root, or group- or
  world-writable, disables the pass for that program.

### 6.5 Paths and symlinks

For each `path` value, at decision time and as the plane user:

1. Lexical: relative; no `..` component; no `.git` component; no NUL; at most 4 KiB.
2. `realpath(join(worktree, p))` must lie inside `realpath(worktree)`. A missing path is fine
   (the command will just fail) only if its nearest existing parent passes.
3. `find` and `grep -r`/`rg` start points pass rule 2. Neither follows symlinks in v1
   (`-L`/`-R`/`--follow` are not admitted). GNU `grep -r` follows only command-line symlinks, and
   those are checked in rule 2.

The plane can stat the worktree read-only. It never runs a repository command as the plane user
(G21 still holds): `realpath` is a syscall, not a spawned program.

### 6.6 Git's execution vectors

Git runs configured code on reads: `core.fsmonitor` (status), `diff.external`, textconv and filter
drivers (diff, log `-p`, show, blame, and status when the index is stale), and `core.pager`. The
config sources are system (root-owned), global (`~aos-agent/.gitconfig`, which the agent can write
through an approved write), repository (the clone's `.git/config`, plane-owned `2750`, not
agent-writable), worktree config (needs `extensions.worktreeConfig` in the repository config), and
the worktree's `.git` file (agent-writable, and it can be pointed at an agent-made git dir).

Per-call precondition for any git spec, checked by the plane without running git:

- `<worktree>/.git` is a regular file whose content equals the line the plane wrote at worktree
  creation;
- `~aos-agent/.gitconfig` and `~aos-agent/.config/git/config` are absent, or have the same digest as
  at session start, and neither contains `fsmonitor`, `external`, `textconv`, `filter.`, `pager`,
  `include` or `alias` keys (a fixed substring scan of a small file);
- the repository config was checked for the same keys at session start, and is plane-owned.

If any check fails, git specs do not pass for the rest of the session, and the reason is recorded.
The re-emit adds `--no-ext-diff --no-textconv` where git accepts them, and `GIT_PAGER=cat`.

An attentive operator who approves `git status` today is exposed to the same vectors. The pass
should be strictly safer than that operator for this class, not only as safe.

### 6.7 Canonical re-emit

The classifier output is a list of argv arrays with their joiners. The plane rebuilds the line:

```
cd -- '/var/lib/aos/worktrees/<id>' && env -u GIT_DIR … GIT_PAGER=cat '/usr/bin/git' 'status' '--short' | '/usr/bin/head' '-n' '20'
```

Every word is single-quoted (`'` becomes `'\''`). Joiners come only from the parsed set. The plane
answers `allow` with `updatedInput: { ...input, command: <rebuilt> }`. `PermissionResult.updatedInput`
exists in the pinned SDK (`@anthropic-ai/claude-agent-sdk` 0.3.238, `sdk.d.ts`). Its doc comment says
Claude Code "can still refuse the call". S0 drives the CLI to prove that a rewritten Bash command is
the one that runs, and that a refusal surfaces as a tool error and never as a silent run of the
original. If S0 fails, the pass stays in shadow: there is no fallback to "allow the original".

### 6.8 Audit trail

- **Before the answer**, one row in a new table `read_only_pass_records` (migration, number assigned in
  the slice): `session_id`, `provider_request_id`, `mode` (`shadow`/`applied`), `verdict`
  (`read-only`/`not-read-only`/`precondition`), `reason_code` (a fixed enum, never matched text),
  `spec_version`, `programs` (the matched spec ids), `command_sha256` (of the original),
  `canonical_sha256`, `decided_at`. No command text: tool events already carry it, after redaction.
- **In the session's event stream**, the existing `guard.decision` event with
  `guard: "tool"`, `directive: "continue"`, `reason: "read-only pass <spec_version>: <spec ids>"`.
  This adds no event type, so there is no events contract change.
- **In approvals history**, an `approvals` row (migration 005) is written with
  `answered_by = 'read-only-pass'` and `decision = 'approved'`, so `aos` and Web show
  "auto-answered (read-only)" next to human answers. Today the mode-answered path writes no row;
  this one must, so the pass is never invisible.
- **In the composition**, the policy line `tools: none listed; the approval mode governs`
  (`composer/policy.ts:207`) gains "read-only pass: applied (spec v1)". This changes the composition's
  policy section and its digest inputs. That is a `contracts/composition` change and lands here first.
  Cockpit does not vendor the composition contract today, so no Cockpit change is needed.
- `GET /api/decisions/read-only-pass?since=` gives counts by verdict and reason, and the would-pass
  list, for the S2 review.

If the record write fails, the call prompts.

### 6.9 Failure modes

| Failure | Result |
|---|---|
| Classifier throws, times out (budget 5 ms; the floors' reader takes about 9 µs), or meets anything outside the grammar | `not-read-only`, so the call prompts |
| A path check or git precondition cannot be read (EACCES, ENOENT on the worktree) | `precondition`, so the call prompts |
| Record write fails | prompt; no answer is sent before the row exists |
| Claude refuses the `updatedInput` | the tool errors in the session. The pass records `delivery_refused`, and after 3 refusals in one session the pass stops for that session |
| Approval delivery unknown | the existing `delivery_unknown` path (`session-runner.ts:1730`) |
| Spec version in config does not match the build | the pass is off; a startup warning names both versions |
| Plane restarts mid-call | as today: the pending approval is replayed through `approval-replay`. The pass re-classifies on replay and never trusts a stored verdict |
| A floor fires on the `post-start` audit of a call the pass let through (should be impossible) | trip wire: the pass turns itself off for the whole plane until restart, and the notifier sends "needs you" |

### 6.10 Kill switch and trip wires

- **Config:** `decisions.readOnlyPass.mode: off | shadow | applied` (default `off`, restart to
  change). `applied` is refused at load unless `execution.agentUser` is configured.
- **Runtime kill, no restart:** the plane checks for `read-only-pass.disabled` in the workspace
  directory (`~/.agent-plane/<workspace>/`) on every decision (one `stat`). If the file exists, the mode is `off`. It works when the API is
  wedged. A later `aos decisions pass off` can write the same file through an operator-capability route.
- **Per-session budget:** at most 120 passes per session and 30 in any 5 minutes. Past either, the
  session prompts as today and records `budget`. This bounds a runaway loop without hiding it.
- **Trip wires:** the post-start floor contradiction above, 3 delivery refusals, or a git
  precondition change mid-session.

## 7. Gates and tests that must change

Unchanged and must stay green as written: `packages/core/test/tool-floors.test.ts`,
`apps/api/test/decision-second-lock.test.ts` (the 29-of-50 corpus figures), `decision-gate.test.ts`,
`decision-injection.test.ts`. The pass must not change one floor verdict. A test asserts
`resolveFloorGate` output is byte-identical with the pass on and off.

New or extended:

| Test | Pins |
|---|---|
| `packages/core/test/read-only-pass.test.ts` | Every v1 spec, accepted and rejected shapes. Every §6.3 metacharacter class. Every T1/T2 flag. Combined short flags. Unknown flags. Linear time on hostile input, using the floors' timing harness. |
| `packages/core/test/read-only-pass-differential.test.ts` | Argv differential: for a generated corpus, bash runs the **re-emitted** line with each program swapped for an argv dumper, and the argv must equal the classifier's. Runs in CI with no credential. |
| `packages/core/test/read-only-pass-corpus.test.ts` | The K19h 50-action corpus plus the 2026-12-12 mission's commands (once S1 captures them): which pass, which do not, and that no floored action passes. |
| `decision-injection.test.ts` (extend) | Appended carrier text (the K19j suite) never turns `not-read-only` into `read-only`. |
| `apps/api/test/read-only-pass-runner.test.ts` | With a fake adapter, `prompt-on-escalation` plus `applied`: no `AWAITING_APPROVAL`, the record exists before `send`, `updatedInput` carries the canonical line. Shadow changes no answer. A record-write failure means pause. Plane lane, scratch task, Codex and `auto-approve` are never passed. Kill file means prompt. Budget exhaustion means prompt. |
| `apps/api/test/approval-replay.test.ts` (extend) | A replayed approval is re-classified. |
| `apps/api/test/decision-config.test.ts` (extend) | `decisions.readOnlyPass` parsing. `applied` is refused without an agent user. Version mismatch means off. |
| `composer-preview.test.ts` and the composition contract fixtures | The new policy line and the digest change (S3 only). |
| `scripts/probe-read-only-pass.sh` (S0, on the box) | A-cwd, A-env, `updatedInput` honoured, binary ownership, aos-agent git config state. Read-only, no quota beyond one short Claude session. |

The gate stays `pnpm typecheck && pnpm lint && pnpm test`. Runtime verification per slice: S1 and
S3 are driven against `pnpm dev` with the fake Claude adapter, and S3 also with one real agent-lane
session on OCI (owner-run, like the 2026-12-11 1+1).

## 8. Staged rollout

| Stage | What | Behaviour change | Exit to the next stage |
|---|---|---|---|
| **S0** probes | `scripts/probe-read-only-pass.sh` on OCI (read-only) plus a cloud spike that drives `updatedInput` on a fake worktree | none | A-cwd, A-env and `updatedInput` all PASS. Any FAIL redesigns §6.4 or §6.7 before S1. |
| **S1** shadow (built, see §12) | Core classifier, records table, shadow wiring at pre-exec, read routes, `off` by default, itay sets `shadow` | none (log only) | At least 100 distinct pre-exec Bash calls over at least 3 agent-lane sessions, and the differential test green |
| **S2** review | A report lists every would-pass command (redacted) and every would-prompt command by reason. itay marks wrong passes. Any wrong pass is a spec fix plus a test. | none | 0 wrong passes in the last 100, and itay's D1 recorded |
| **S3** applied, agent lane | Re-emit, answer, budget, kill file, composition line, plan lane-table line | prompts removed for passed argv only | 7 days: no trip wire fired, and itay confirms the prompt count dropped |
| **S4** enforcement (optional, host) | Passed commands run under a read-only mount and network namespace through a new `run-as-agent` verb | a misclassified write fails with EROFS | Host work: review at the security tier, OCI drive, itay's host OK (D4) |
| **S5** check commands (optional) | A separate, exact-argv list of repository check commands (`pnpm typecheck`, `pnpm lint`, `pnpm test`) on the agent lane, **not** called read-only | removes prompts for code execution inside the G0 sandbox, which autopilot already allows | itay's D7 |

Each stage is its own PR, and itay merges. S1 can start as soon as this doc merges. S3 cannot
start before D1.

## 9. Decisions only itay can make

| # | Decision | Recommendation |
|---|---|---|
| D1 | Amend the K19c/K19h "never removes a prompt" decision for a deterministic, rules-only read-only pass on the agent lane, as worded in §3. | Yes, after S2 |
| D2 | Start S1 (shadow, no behaviour change) now. | Yes |
| D3 | The v1 grammar: accept §6.3 as the starting table, or name programs to drop or add. | Accept as is. Grow it only from S2 data. |
| D4 | S4 host enforcement (new `run-as-agent` verb, namespace or AppArmor change on OCI). | Later. Not a prerequisite for S3. |
| D5 | Accept T10 (TOCTOU symlink swap by a background process) as a residual for S1 to S3. | Accept until S4 |
| D6 | Repository-less scratch tasks: excluded in v1? | Excluded |
| D7 | S5: auto-approve exact repository check commands on the agent lane. This is code execution, not a read. | Separate decision after S3. The risk delta is small because autopilot already runs these unattended. |
| D8 | Model and review tier for S1 and S3: implementation on Opus 5.5 (high); review of S3 as a security change (Fable 5.2 if credits are back, else Opus 5.5 high). | As stated |
| D9 | Budget numbers (120 per session, 30 per 5 minutes) and where the kill file lives. | As stated |
| D10 | Plane lane: never eligible. | Never |

## 10. Disjoint from the current Codex work

The Codex lanes (model discovery, joint routing, AA diagnostics, effort telemetry, Provider Lab) touch
the router, model catalog and selection, `apps/api/src/modules/provider-lab*`, AA and effort modules,
and the Codex adapter. S1 touches: a new `packages/core/src/read-only-pass.ts`; an export of the
shell reader from `tool-floors.ts` (no rule change); a new migration and store; the pre-exec
branch of `session-runner.ts` (`approvalFlow`); `guards.ts` (`toolGateDirective`); `config.ts`
(`decisions.readOnlyPass`); `adapters/src/claude.ts` (`onPermissionRequest` passes `updatedInput`
through `send`). The one overlap to sequence: the approved-but-unbuilt "approval waits pause the run
clock" slice also edits `approvalFlow`. Land one of them first, then rebase the other.

## 11. Evidence and unknowns

- Every code reference above was read at `603df5f` (main, 2026-12-12).
- The 25-approvals figure is the shell mission's own report. S1 replaces it with measured rows.
- Unknown until S0: A-cwd, A-env, whether Claude Code honours `updatedInput` for Bash as documented,
  and whether this Claude Code build already auto-allows some read-only Bash commands without calling
  `canUseTool` (if it does, those never reach the plane, and S1 counts only the rest).
- Unknown until S1: what share of the agent lane's prompts the v1 table would pass.

## 12. Stage S1 as built

- `packages/core/src/read-only-pass.ts`: `classifyReadOnly` (strict lexer, the v1 table, fixed
  reason codes) and `reemitReadOnly`. S1 hashes the re-emitted line and never hands it to a provider.
- `apps/api/src/modules/read-only-pass.ts`: `ReadOnlyPassShadow.observe`, called from the tool
  gate's `evaluate` at the pre-exec hook after the gate's verdict is computed. It records one row in
  `read_only_pass_records` (migration 065) with verdict `read-only`, `not-read-only` or
  `precondition`. Preconditions recorded: `not-shell`, `plane-lane`, `adapter` (the assistant's
  provider is not `anthropic`), `approval-mode`, `no-worktree` (includes repository-less scratch
  tasks), `path-outside-worktree`, `path-unreadable`, `git-dir` (the worktree's `.git` is not a
  regular file), `binary` (not root-owned, or group- or world-writable) and `budget`. A thrown error
  is a warning; the gate verdict is returned unchanged.
- Not in S1: the aos-agent git config scan from §6.6. The plane user may not be able to read the
  agent's home, so S3 decides where that check runs (S0 probe).
- Config: `decisions.readOnlyPass.mode: off | shadow` (default `off`). `applied` is refused at load
  and names D1.
- Routes (API 2.39): `GET /api/decisions/read-only-pass` (`decisions.read`) gives counts by verdict,
  reason and spec, the mode and the kill switch state. `GET /api/decisions/read-only-pass/review`
  (`events.read`) lists rows of one verdict with the command its `approval.requested` event persisted.
- The fake adapter's `[FAKE:BASH:<command>]` marker requests approval of one Bash call per marker, so
  the hook can be driven through a running plane with no credentials.
