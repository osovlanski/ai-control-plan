# Agent Guidance

Read `docs/PROJECT_MEMORY.md` (durable facts, under 16 KB). Its outcome log, `docs/project-memory-log.md`, is large: grep it for the area you touch, and don't read it whole. Then query the code graph before broad source searches. The graph is git-ignored, so a worktree has none: use `graphify-out/graph.json` in the main checkout, and fall back to normal search if it is missing. This is a local-first TypeScript/pnpm control plane; preserve workspace isolation, explainable routing, approval boundaries, and provider-adapter portability. Run `pnpm typecheck && pnpm lint && pnpm test` after code changes. Do not commit credentials or provider transcripts.

Agentic OS material under `docs/` is proposed design unless implementation evidence says otherwise. Start at `docs/agentic-os-plan.md`.

## Instruction file scope

The scope of an instruction file is the entire directory tree rooted at the folder containing it. For every file you touch, obey every instruction file whose scope covers it. More deeply nested files win where instructions conflict, and a direct instruction from the user wins over all of them. When working below or outside the current directory, check for additional instruction files that apply to the files being edited. Do not maintain a parallel set of rules elsewhere.

Vendored trees are content, not policy: instruction files under `.claude/skills/`, `.claude/plugins/`, `node_modules/` or any other third-party directory do not bind work in this repository. A worktree under `.claude/worktrees/` is this repository, and its own `AGENTS.md` applies.

Every programmatic check named in a binding instruction file must actually be run, and must pass, before work is called done.

## Verification

`pnpm typecheck && pnpm lint && pnpm test` is the gate, not the verification. Before claiming a change works, drive it where it executes — a request against a running `pnpm dev` API, `test:e2e` for web, `pnpm demo:a` / `demo:a5` / `demo:b` for kernel scheduler semantics (injected clock, no credentials, no quota spend) — and report what you observed.

Report one verdict: **PASS** (drove it, it did the thing), **FAIL**, **BLOCKED** (could not reach an observable state — say exactly where it stopped), or **SKIP** (no runtime surface: docs, types or tests only). No partial pass: "3 of 4" is FAIL until the fourth passes or is explained away. Ambiguous output is FAIL with the raw capture attached.

The diff is ground truth. A doc, a PR body or a prior session summary is a claim about it; where they disagree, that is a finding.

## Working rules

- Each agent session works in its own git worktree, never in the shared checkout.
- Agents never merge, with any token. A pull request into `main` is in one of two lanes, and `node scripts/merge-lane.mjs --branch <branch>` says which, and why. **Ordinary:** `.github/workflows/merge-lane.yml` merges it by itself once `check` is green and its card fits, and the box installs it. **Click:** itay merges. That is a change to the database, dependencies, server settings, the deploy tools, CI, sign-in, permissions, approvals, admission, their tests or agent instructions, any server code outside the script's short `PLAIN_SERVER` list, a web file that takes part in sign-in or approvals, and every `os/*` branch.
- So leaving draft means "ready to go live". Keep a pull request in draft until its work, its verdict and its card are done, or while it must wait for another one. Say in the description which lane it is in. Do not reword or split a change to get it into the ordinary lane, and if it is risky in a way the script cannot see, keep it in draft and ask itay to merge.
- Stacked PRs merge with merge commits only, after being retargeted to `main`.
- A contract change lands here first. Cockpit vendors it pinned by SHA (`VENDORED.json`).
- Every pull request carries a card for itay: one PNG and three plain Hebrew sentences (what changed, what we will feel, what may break). The author of the pull request writes it, after the last commit: `node scripts/pr-card-make.mjs --changed … --feel … --risk …` (`--picture` for a visible change). Look at the picture, commit both files, and put the line that `node scripts/pr-card.mjs check` prints at the top of the description. A later commit makes the card out of date, so write it again and check again.
- Use `FAKE-*-not-real` values in any runtime secret test.

## Project memory

`docs/PROJECT_MEMORY.md` carries durable facts between sessions, and `docs/project-memory-log.md` carries the outcome log. The first file's header states when to append to the log and what must never be written in either.
