# Agentic OS — AI Agent Control Plane

Agentic OS turns a goal into an explainable, observable **mission** and runs it on the best available
**assistant environment**: Claude Code, OpenAI Codex, Cursor, AWS Bedrock agents, or an opt-in
OpenRouter model. It routes between complete environments (runtime, models, skills, MCP servers,
tools and account limits), not bare LLM APIs.

You give goals and constraints in a conversational shell. The plane routes the work, explains why,
asks before anything risky, streams normalized events while it runs, checkpoints progress, and
hands work to another assistant when one runs out of quota.

```text
goal → compose + route (explained) → approve → execute → observe → checkpoint → hand off / resume
```

> Status: local-first and single-owner. It runs on one host you control and is reached privately.
> Public, multi-user deployment is not supported. See [Status](#status).

## What you get today

| Area | What is built |
| --- | --- |
| **Missions** (home) | Chat-style threads per mission with follow-ups, a composer (attachments, voice input), a one-line *Needs you* row for pending approvals, mission history (pin/archive), Ideas, and a **Scheduled** tab for recurring missions |
| **Overview** | Orbit, a 3D globe with your missions around it, and Processes: every task, session and wait |
| **Apps** | Installed agents (for example the DIY agent) delivered from Cockpit's pinned registry, with enable/disable and digest pins |
| **Agents** | Assistant discovery, authentication state, models, cooldowns, usage limits and the Provider Lab |
| **Settings** | Workspace, schedules and security, plus Memory, Routing, Traces, Tools and About pages |
| **Routing** | Deterministic, explainable routing with telemetry-fed scores; every decision is persisted and viewable |
| **Execution harness** | One session runner over all adapters: normalized events over SSE, approvals, verification, crash recovery |
| **Kernel services** | Durable time waits, quota-retry waits with evidence, idle probes, dependency waits, resource slots, recurring schedules with `overlap: queue`, bounded checkpoint continuation, model identity and price evidence |
| **Failover and compare** | Automatic handoff on quota exhaustion; parallel Compare and Race across assistants |
| **Autopilot** | Bounded run windows on a dedicated, network-restricted agent user, with a host admission gate, close timer and nightly backup |
| **Clients** | `aos` CLI, an owner-only MCP connector, a *Needs you* notifier (ntfy / SMTP) and an installable mobile web app (PWA) |

## Repository layout

pnpm monorepo, TypeScript throughout.

| Path | Package | Role |
| --- | --- | --- |
| `apps/api` | `@agent-plane/api` | Fastify + SQLite orchestration service: registry, tasks, routing, scheduler, harness, approvals, SSE |
| `apps/web` | `@agent-plane/web` | React 19 / Vite shell: Missions, Apps, Overview, Agents, Settings |
| `apps/cli` | `@agent-plane/cli` | `aos`, the operator CLI over the plane's own routes |
| `apps/mcp` | `@agent-plane/mcp` | Owner-only MCP connector: list, get, create and start tasks with a narrow credential |
| `apps/notifier` | `@agent-plane/notifier` | Sidecar that pushes one message per task that needs you and per closed Autopilot window |
| `apps/gateway-poc` | `@agent-plane/gateway-poc` | Public Web gateway proof of concept (not for production) |
| `packages/core` | `@agent-plane/core` | Contracts, state machines, routing, composer policy, redaction |
| `packages/adapters` | `@agent-plane/adapters` | Provider runtimes: Claude, Codex (SDK, app-server, profiled), Cursor, Bedrock, OpenRouter, fake |
| `packages/oidc` | `@agent-plane/oidc` | Shared OIDC client and exact `(issuer, subject)` owner pin |
| `contracts/` | — | Versioned JSON Schemas shared with Cockpit (vendored there, pinned by commit SHA) |
| `eval/` | `@agent-plane/eval` | Scenario evals and scorecards |
| `setup/` | — | Host scripts and systemd units for the agent user, close timer, backup and notifier |
| `scripts/` | — | Bootstrap, deploy readiness and verification scripts |
| `docs/`, `plans/` | — | Architecture, ADRs, runbooks, acceptance records and plans |

**Cockpit** is a companion service that owns installed skills, plugins, hooks and MCP servers, plus
durable memory. The plane consumes it only through versioned, authenticated contracts.

Entry points: `apps/api/src/index.ts`, `apps/api/src/server.ts`, `apps/web/src/main.tsx`,
`apps/web/src/App.tsx`. Migrations live in `apps/api/src/db/migrations`.

## Quick start

Requirements:

| Environment | Node.js | pnpm |
| --- | --- | --- |
| CI | 22.x | 10.33.0 |
| Reference Linux host | 24.x | 10.33.0 |
| Other machines | `>=22` | 10.33.0 |

```bash
node scripts/bootstrap-dev.mjs   # pins pnpm and installs the frozen lockfile
corepack pnpm dev                # API on 127.0.0.1:4176, web on 127.0.0.1:5176
corepack pnpm --filter @agent-plane/api open   # one-time browser bootstrap link
```

Always run project commands through `corepack pnpm` so the repository's pnpm pin is used.

Workspace state lives under `~/.agent-plane/<workspace>/` (`config.yaml`, SQLite database,
checkpoints). Override with `AGENT_PLANE_HOME` and `AGENT_PLANE_WORKSPACE`. Validate a config with
`corepack pnpm --filter @agent-plane/api config:check`.

Provider credentials stay in each provider's own CLI or environment; the plane never stores them.

### Common commands

| Command | What it does |
| --- | --- |
| `corepack pnpm typecheck` / `lint` / `test` | The merge gate (`test` = deterministic profile, no provider credentials) |
| `corepack pnpm build` | Build all packages; the API can then serve the built UI |
| `corepack pnpm test:native:codex` | Native Codex integration; reports `unsupported` (exit 2) where the sandbox is missing |
| `corepack pnpm test:harness-on` / `test:recovery-chaos` | Harness and recovery suites |
| `corepack pnpm demo:a` / `demo:a5` / `demo:b` / `demo:journey` | Deterministic walkthroughs with a fake adapter and an injected clock |
| `corepack pnpm aos run "<goal>" --repo <alias>` | The operator CLI (`aos`); see `docs/cli/` for every command |
| `corepack pnpm provider:lab` | Offline Provider Lab experiments (shadow only, never routes work) |
| `corepack pnpm eval` | Scenario evals |

### Running on a headless server

Bind stays on loopback. Reach the UI over an SSH tunnel with
`corepack pnpm --filter @agent-plane/api open --headless`; see
[docs/headless-open.md](docs/headless-open.md). Remote access from a phone or laptop is a second
loopback listener behind a private reverse proxy (Tailscale Serve) with OIDC owner login; see
[docs/adr/remote-auth-design.md](docs/adr/remote-auth-design.md).

## Safety model

- **Approvals.** Each workspace sets a permission mode (`auto-approve`, `prompt-on-escalation`,
  `read-only`) that acts as a ceiling. Risky actions raise approval events that you answer in the
  shell, the CLI, or from a notifier link. Approvals are isolated per mission.
- **Composition before start.** A run starts only against a reviewed composition digest: assistant,
  model, permissions, provisioning fidelity, runtime cap (30 minutes at most) and pinned assets.
- **Policy filters.** Strict workspaces refuse partial or ambient provisioning, and assets must
  match pinned sha256 digests from the registry.
- **Agent user.** Tasks with `runAs: agent` run as a separate Unix user with its own worktrees and
  egress limited to the provider's published ranges ([setup/README.md](setup/README.md)).
- **Auth everywhere.** Every API route needs a bearer credential or a bootstrapped browser session,
  even on loopback. Credentials are scoped by capability (`tasks.read`, `commands.write`, ...).
- **Redaction** happens before anything is persisted. Repositories must be allowlisted.

## Integration

`GET /api/meta` publishes the API contract version (currently **2.46**), the normalized-event
contract version (**1.0**) and the capabilities your credential holds. Cockpit is a live consumer.
Contract changes land here first; JSON Schemas are in `contracts/`.

## Deployment and operations

| Topic | Document |
| --- | --- |
| Deployment decision (single host, private) | [docs/adr/agentic-os-deployment.md](docs/adr/agentic-os-deployment.md) |
| Daily check and maintenance sequence | [docs/autopilot/daily-readiness.md](docs/autopilot/daily-readiness.md) |
| Deploy pipeline design | [docs/autopilot/deploy-pipeline-design.md](docs/autopilot/deploy-pipeline-design.md) |
| Post-deploy check | `scripts/verify-deploy.sh` |
| Autopilot runbook | [docs/autopilot/runbook.md](docs/autopilot/runbook.md) |
| Backup and restore | [docs/autopilot/restore-runbook.md](docs/autopilot/restore-runbook.md) |
| Host setup for the agent user | [setup/README.md](setup/README.md) |
| Notifier | [docs/autopilot/notifier.md](docs/autopilot/notifier.md) |
| MCP connector | [docs/adr/mcp-connector.md](docs/adr/mcp-connector.md) |
| Installed agents on Codex | [docs/codex-installed-agent.md](docs/codex-installed-agent.md) |

## Status

- **Built:** the conversational shell, routing, harness, kernel services,
  failover, Compare/Race, Autopilot windows, CLI, MCP connector, notifier and mobile web.
- **Phase A (private integration) passed offline acceptance** on 19 December 2026, including private
  Apps and the DIY installed agent. A first private live canary is the next step; see
  [docs/phase-a-integration-acceptance.md](docs/phase-a-integration-acceptance.md).
- **Installed agents run on Claude Code today.** Codex support is an opt-in profiled transport
  (`profiledCodex`) that needs host acceptance first.
- **Provider Lab** experiments (Gemini, Ollama, Jev and others) are shadow or offline only. They
  never grant routing eligibility.
- **Not supported:** a public gateway, public mutations, multi-tenant hosting and a remote runner.

## Further reading

| Document | Purpose |
| --- | --- |
| [docs/ui/agentic-os-ui-v3.md](docs/ui/agentic-os-ui-v3.md) | Shell architecture, ownership and navigation |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Code-level architecture |
| [docs/PROJECT_MEMORY.md](docs/PROJECT_MEMORY.md) | Durable facts for contributors and agents |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Now, next, later and avoid |
| [docs/agentic-os-plan.md](docs/agentic-os-plan.md) | Agentic OS design plan |
| [docs/agentic-os-kernel-services.md](docs/agentic-os-kernel-services.md) | Kernel services design and truthful bounds |
| [docs/execution-harness.md](docs/execution-harness.md) | Execution harness |
| [docs/provider-lab.md](docs/provider-lab.md) | Provider Lab experiments |
| [docs/cli/aos-run.md](docs/cli/aos-run.md) | Running a repository task from the CLI |
| [docs/demo/demo-a.md](docs/demo/demo-a.md) | Demo A walkthrough |
| [docs/revised-architecture.md](docs/revised-architecture.md) | The accepted target architecture |

## Contributing

Read [AGENTS.md](AGENTS.md) first. Work in your own git worktree, run
`corepack pnpm typecheck && corepack pnpm lint && corepack pnpm test`, and verify the change where
it runs before calling it done. Never commit credentials, provider transcripts or host details.
