# Codex installed-agent acceptance

## Baseline exclusions

Plane e96dd98 and Cockpit 14aede5. Paths below are relative to the Plane unless prefixed with Cockpit.

| Boundary | Evidence | Effect |
| --- | --- | --- |
| Registry | Cockpit installedAgents.ts:80, packages/core/src/composer/assets.ts:56–61 | Both DIY assets advertise only Claude. Compatibility fails before the skill path check. |
| Selection | packages/core/src/composer/assets.ts:19,60,74–95,150–152,213–215 | Even with compatibility fixed, Codex lacks a skill path. Removing either asset removes the pair. Freshness, enablement, intent, pinned trust and requirements still apply. |
| Rendering | Cockpit bundleRender.ts:208, apps/api/src/bundle-contract.ts:33, packages/adapters/src/provisioning.ts:272 | Renderer excludes the skill. Plane and adapter only accept AGENTS.md for Codex. |
| Launch | packages/adapters/src/codex-probe.ts:30–37, Cockpit agentLaunch.mjs:6–18 | Codex supplies neither the profile environment nor the byte-identical paired file. The launcher also checks ownership, package pin and enabled state. |
| Approval | packages/core/src/runtime-kinds.ts:51, apps/api/src/modules/router.ts:363–365, apps/api/src/modules/composer/ports.ts:232, packages/core/src/composer/policy.ts:180, packages/adapters/src/codex-permissions.ts:24–27 | The SDK refuses escalation. Both selection stages enforce that refusal. |
| Approval delivery | packages/adapters/src/codex.ts:124,149–159, packages/adapters/src/codex-app-server-protocol.ts:45–48, apps/api/src/modules/harness/session-runner.ts:1264–1267 | No answer path. The existing app-server rejects server requests. |
| Fidelity | packages/adapters/src/codex.ts:124,165,191, packages/adapters/src/provisioning.ts:284–290, apps/api/src/modules/router.ts:367–369, packages/core/src/composer/policy.ts:176–177,213 | SDK exposes user config. Existing app-server input takes no profile. Strict workspaces reject partial and ambient. A full profile also needs startup evidence at session-runner.ts:1593–1612. |
| Agent user | apps/api/src/modules/runtime-catalog.ts:162,179–181, packages/adapters/src/codex.ts:124,202, apps/api/src/modules/router.ts:89,417, apps/api/src/modules/harness/session-runner.ts:1306–1310 | Only Claude receives the production launcher. Agent tasks require a launcher, accessible worktree and no secret references. |

## Optional transport

The host owner must review the root-owned launcher and pinned Codex binary before enabling OpenAI assistant option `profiledCodex: true`. Existing SDK, OpenRouter and session-input configurations do not acquire this capability. The transport requires composition, a fresh thread and a verified profile on every start. Resume, custom credential sources, secret-bearing MCP and interactive session input are unavailable. Keep the current workspace approval mode and partial/ambient restrictions.

The adapter starts `/usr/local/lib/aos/codex-profile`. The reviewed script in `setup/codex-profile` requires the launching user's own private CLI file login and runs the separately installed `/usr/local/lib/aos/codex`. It does not pin or check that executable's version. Verify its build and ownership independently on each host. The repository pins the SDK and its bundled CLI at 0.179.0. Neither the SDK pin nor a version from PATH establishes the deployed version. The parent transmits profile TOML on stdin before JSONL. The script uses a fresh private HOME and CODEX_HOME and links only that user's login. Check credential refresh and cleanup after interrupted runs before rollout. Install the complete vendor package and point `/usr/local/lib/aos/codex` at its `bin/codex`: a copied executable without `codex-resources/bwrap` passes the startup checks on a host without bubblewrap, and then every command is refused. The agent lane uses the existing bounded sudo wrapper. It must have its own usable login and network authorization.

A run that may write gets one sentence of ours after the profile's developer instructions: leave the changes uncommitted, the Plane commits them. A read-only run gets the profile's instructions alone.

Commands find `node`, `npm` and `pnpm` in `/opt/aos-tools/bin`, which `setup/aos-setup` makes. The run's config names it; the launcher does not change.

## Offline native boundary

Run `pnpm test:native:codex` on a host that supports the native workspace sandbox. On Linux the CLI needs to be able to run bubblewrap. A missing capability fails the check. The suite exercises the bundled CLI's prompt rendering and a fresh profiled app-server turn in a disposable Git repository.

The turn test substitutes a private shell bootstrap at the adapter's fixed launcher boundary. It consumes the real profile prelude, disables plugins and analytics, directs the model to a loopback Responses fixture without credentials and execs the pinned app-server. The fixture scripts tool requests. Codex reads and edits the files and runs the check. Only a marker append requests escalation. The test denies, approves once and denies again. Separate cases cancel while awaiting approval and reject changed instructions before model traffic.

The API suite reuses that bootstrap for a single Plane-user task with an empty MCP inventory. It supplies fixture login availability and a model catalog, then confirms the Operator proposal through authenticated task routes. The standard SDK is excluded under mandatory approvals and full provisioning. Native Codex edits a separate worktree. Only Harness runs the project check. A fresh server reads the routing decision, approval history, events and verified commit from the same database. The planned selector and effort remain distinct from provider-reported identity.

The cancellation case checks for an expired approval and no marker. A failing project check after a successful turn pauses the task without publication. The disposable repository has no remote. Host login, egress, installed packages, Unix-user switching and live publication remain outside this test.

## Separate rollout for the two Unix users

For a Plane-user trial set only the assistant option `profiledCodex: true` after the launcher and Plane-user prerequisites are verified. Leave `profiledCodexAgentUser` unset or false. A shared `execution.agentUser` block can remain configured for Claude. Check the refreshed manifest for full provisioning, approval relay and `agentUser: false`. Verify that an agent-user route still excludes Codex.

Only after separate agent-user acceptance may the owner opt that assistant into `profiledCodexAgentUser: true`. It also requires `profiledCodex: true` and the workspace launcher. Verify login, egress, cancellation and an agent-owned store independently. Removing the per-assistant agent option withdraws that lane after configuration reload without changing Claude. A mismatched capability cache stays unavailable until refresh.

## Still requires owner-controlled host acceptance

1. Verify binary ownership/version, wrapper and scope cancellation, provider egress, separate login and access to the reviewed Cockpit package and its private SQLite store under the correct user. Never open the owner's private store to another user as a workaround.
2. Refresh registry and assistant capabilities. Confirm the reviewed package and both exact pins, then check route, compose and estimate for a floating shelf. An unchanged SDK assistant must remain excluded.
3. With separate live approval, confirm the thread reports workspace-write, on-request, human reviewer, no network expansion, matching developer instructions and the selected MCP inventory before the first turn. Check an explicit denial and a one-shot approval, including expiry and cancellation.
4. Verify a DIY plan and an explicitly requested save. Verify disablement and pin drift fail closed. Check scope exit, profile removal and absence of changes to the interactive login.

## From the site

From the site, name the entry (`@codex-full`, or the Agent menu) and the mission runs as the main user, in the sandbox above. Without a name the site asks for the agent user, and Codex cannot take it.
