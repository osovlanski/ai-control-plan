# Operator account routing

The Codex runtime manifest lists configured selectors in preference order. Account
availability is a separate, optional, expiring attestation for one declared
`scheduling.accounts` group, auth mode and execution lane. The operator selects
among the intersection, preserving K13's existing activation gates and the
configured selector order when K13 does not commit a model. An explicit
unavailable selector is refused with the account and suggested remediation.
Missing, expired, future-dated or mismatched evidence leaves availability unknown.

For the CLI's existing login, Codex app-server's `model/list` can serve bundled or
cached metadata. A model list fetched with a separate API key or OAuth token does
not attest to the CLI's active subscription. Populate the snapshot from verified
entitlements or same-login observations supplied by Provider Lab. Include every
known eligible selector in the configured list whose absence you intend to
enforce. Leave the snapshot unset if evidence is incomplete. Check `codex login
status` as the execution user with the same `CODEX_HOME` first. Replace or remove
the snapshot whenever the login, credentials or auth mode changes. Use a short
expiry and never copy the token or auth file into the workspace config.

Example to adapt in an isolated OCI workspace with the same login and non-live
routing settings. Replace timestamps with the actual observation and expiry.

```yaml
assistants:
  personal-codex:
    provider: openai
    accountKind: subscription
    options:
      models:
        - { id: gpt-6.2-sol, displayName: Sol 6.2 }
        - { id: gpt-5.6-sol, displayName: Sol 5.6 }
    accountCatalog:
      account: personal-codex
      accountKind: subscription
      runAs: plane
      observedAt: '2026-12-04T12:00:00Z'
      expiresAt: '2026-12-05T12:00:00Z'
      models: [gpt-5.6-sol]
scheduling:
  accounts:
    groups:
      personal-codex:
        provider: openai
        limit: 1
        members: [{ assistant: personal-codex, runAs: plane }]
```

After loading the isolated config, create a task without model or assistant
overrides and use `aos task route <task-id> --json`. Inspect
`accountModel` and the candidate's `excludedModels`. This preview does not
run inference. For an offline dispatch and checkpoint test:

```sh
corepack pnpm --filter @agent-plane/api exec vitest run test/operator-account-routing.test.ts
```

On a terminal Codex `model_not_in_accessible_catalog` denial the operator
checkpoints and follows the configured `provider_unavailable` failover trigger.
The denied assistant and aliases in the same declared execution account are
excluded for that task's automatic continuation. This conservative exclusion
covers opaque CLI defaults and avoids a return to the rejected account through
multiple fallback hops. The denial does not update global catalog entitlements
or write a quota cooldown.
