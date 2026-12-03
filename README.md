# AI Agent Control Plane

**Conversational shell (2026-09-17):** [current architecture, audit, ownership and acceptance](docs/ui/agentic-os-ui-v3.md). Supersedes the historical three-tab navigation; existing kernel behavior is preserved.

An agnostic control plane that catalogs your available AI assistant environments (Claude Code, OpenAI Codex, Cursor, AWS Bedrock agents), explains and selects the best one for each task, observes execution through a normalized event timeline, and hands work off between assistants — automatically when the active one hits its usage limits.

It routes between **complete assistant environments** (runtime + models + skills + MCP + tools + account limits), not bare LLM APIs.

## Experimental Ox Alpha evaluation

Ox Alpha is an OpenRouter model, not a standalone coding-agent environment. The
control plane can evaluate it inside the Codex harness so shell, filesystem,
streaming events, checkpoints, and Compare mode remain available.

Keep the key outside configuration and source control:

```bash
export OPENROUTER_API_KEY="sk-or-..."
```

Add this opt-in assistant to the active workspace's
`~/.agent-plane/<workspace>/config.yaml`:

```yaml
assistants:
  personal-claude: { provider: anthropic }
  personal-codex: { provider: openai }
  personal-ox-alpha:
    provider: openrouter
    options:
      model: stealth/ox-alpha
      reasoningEffort: high
```

Then use Compare mode on representative tasks before allowing automatic
routing. Ox Alpha is an anonymous preview model and its provider retains prompts
and completions, so do not send sensitive or proprietary repositories unless
that data policy is acceptable. It is deliberately not enabled by default.

## Gemini task-classifier evaluation

From the repository root, compare the two rule-based classifiers on 21
synthetic tasks:

```bash
pnpm --filter @agent-plane/api decision:gemini-shadow --rules-only
```

Set `GEMINI_API_KEY` in the process environment and omit `--rules-only`
to add Gemini 3.6 Flash. Add `--probe` to run only G, L, and I. Live runs
stop on HTTP 429 and report the status, Retry-After, and skipped cases.
The JSON lines show the expected label, both
rules labels, the shadow rules' high-stakes signal, and the model's
label, approval prediction, attempts and latency. The final summary
reports classification gains and regressions against the active rules,
as well as missed approvals and unavailable responses. The command
uses only synthetic tasks and runs independently of the plane.

For the Flash-Lite comparison, run this command twice in different time
windows. It sends at most one request per case, in G, L, I, F order.
Case F is a review-only control that quotes a deployment instruction.
The command stops on HTTP 429.

```bash
pnpm --filter @agent-plane/api decision:gemini-shadow --compare --model gemini-3.5-flash-lite
```

## Status

Implemented local-first prototype through Phases 0–5. The core loop, portable
handoff/checkpoints, quota failover, retention/redaction, workspaces, Bedrock and
Cursor adapters, parallel Compare/Race, and telemetry-fed routing are present.
The suite currently contains 84 API, 10 core, and 8 adapter tests.

The API is deliberately loopback-only. Configuration rejects non-loopback binds
until an authenticated remote mode exists. Read-only observability clients can
negotiate the integration boundary through `GET /api/meta`; the current API
contract version is `2.2` and the normalized-event contract version is `1.0`.

| Document | Purpose |
|---|---|
| [`docs/original-plan.md`](docs/original-plan.md) | The original proposed architecture (kept for traceability) |
| [`docs/architecture-review.md`](docs/architecture-review.md) | Review: verified provider capabilities, challenged assumptions, KEEP / CHANGE / REMOVE / DEFER |
| [`docs/revised-architecture.md`](docs/revised-architecture.md) | The accepted target architecture |
| [`plans/implementation-plan.md`](plans/implementation-plan.md) | Phased delivery plan (Phase 0–5) |
| [`docs/agentic-os-plan.md`](docs/agentic-os-plan.md) | Agentic OS — design & change plan (Phases 6–10, proposed) |
| [`docs/agentic-os-vnext-plan.md`](docs/agentic-os-vnext-plan.md) | vNext reconciliation and increments 1–17 (proposed) |
| [`docs/agentic-os-kernel-services.md`](docs/agentic-os-kernel-services.md) | Kernel services M12–M15: model intelligence, scheduler, context lifecycle, runtime seam (proposed) |
| [`plans/jev-decision-service-plan.md`](plans/jev-decision-service-plan.md) | M16 Decision Service — Jev (System One) tool gate and classifier, K17–K22 (proposed) |
| [`plans/progress.md`](plans/progress.md) | Living progress log |

## Demo A — durable waits, quota resume and idle probes

`pnpm demo:a` runs the whole walkthrough against an in-process API and the
deterministic FakeAdapter: no provider credentials, no wall-clock waits, no real
quota exhaustion. Full operator runbook: [`docs/demo/demo-a.md`](docs/demo/demo-a.md).
The operator console it runs through is the Orbital UI v2; its visual language
and semantic mapping are in [`docs/ui/orbital-operator.md`](docs/ui/orbital-operator.md).

![Demo A: a durable time wait, a quota wait with blocker evidence, and an idle quota observation](docs/demo/assets/demo-a-walkthrough.gif)

The three panels above are read back from the API, not staged:

1. **Durable time wait (K1)** — wait kind, condition state and generation, next
   eligible time, wakes used, and whether a checkpoint anchors the wake.
2. **Quota wait (K2)** — the checkpoint the continuation resumes from, and each
   blocker's scope, source, provenance and retry instant.
3. **Idle observation (K3)** — a scoped, timestamped reading where the account
   exposes an endpoint, and an explicit `unsupported` where it does not.

Full-page stills: [K1](docs/demo/assets/demo-a-1-k1-waiting.png) ·
[K2](docs/demo/assets/demo-a-2-k2-quota-wait.png) ·
[K3](docs/demo/assets/demo-a-3-k3-idle-probe.png). Each run also writes a
Playwright trace and a video; both stay out of git, under
`apps/web/test-results/`.

## Run and verify

```bash
pnpm install
pnpm dev
pnpm typecheck
pnpm test
pnpm build
```

For a remote headless server, use `pnpm --filter @agent-plane/api open --headless`
and the [OCI / SSH bootstrap runbook](docs/headless-open.md).

## Core loop being proven first

```text
prompt → route (explainably) → execute → observe (normalized events) → checkpoint → handoff
```

## Workspaces

- **Personal** (Claude Code + Codex): automatic quota failover, cross-provider handoff.
- **Work** (Claude Code + Cursor + Codex + Bedrock): isolated by running its own control-plane instance on the work machine — credentials and data never mix by construction.
