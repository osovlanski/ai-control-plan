# Operator account routing

See the [Intelligent Operator V2 proposal](intelligent-operator-v2.md) for planned discovery, evaluation and routing changes.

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

## USD routing preference

Opt in per workspace for single-task dispatch and checkpoint fallback.

```yaml
models:
  costRouting:
    preferLowerCost: true
    maxTaskUsd: 0.20  # optional hard admission limit on estimated spend
```

Qualification stays with each configured assistant. Populate `taskKinds` from
evidence such as passing Provider Lab cases for that exact deployed runtime.
The operator filters by qualification, execution capabilities, approvals,
availability, quota and budget before comparing USD estimates. Bedrock and
experimental runtimes require an explicit qualification when cost routing is
on. Bedrock can run only without a stricter approval requirement and still
needs the capabilities required by the task. Bind its `servingModel` to the
model actually deployed under the configured AgentCore qualifier. Change the
attestation when redeploying.

```yaml
# Add these fields to an already configured, independently qualified assistant.
accountKind: api
costRouting:
  taskKinds: [research]
  servingModel: example-bedrock-model  # Bedrock only
```

Price evidence comes from the existing model catalog with a matching serving
provider and account kind. The route estimates USD by repricing the existing
run estimator's token cohorts for completed runs of the same task kind.
Historic USD amounts, externally published benchmark prices, and subscription
quota or API-equivalent amounts do not price a candidate. With preference
enabled, the lowest typical USD estimate wins among comparable candidates.
The existing profile resolves ties and handles the case where no comparable
USD estimate exists. Explicit assistant and model overrides stay subject to
the hard filters.

A hard cap uses the high token estimates and the remaining task budget.
Unknown spend or an unknown candidate price or token estimate blocks admission
under a cap. The tighter composer USD cap also applies when cost routing is
enabled. The admission check compares estimates. Actual billing depends on
provider usage and tariffs, and overrun handling remains part of the existing
execution policy. A Provider Lab recommendation supplies evidence for the
operator's configuration and does not enable a route or bypass restrictions.

For a quota-free OCI check from the isolated checkout, run:

```sh
corepack pnpm --filter @agent-plane/api exec vitest run \
  test/operator-account-routing.test.ts test/operator-cost-routing.test.ts
```

In an isolated configured workspace, use `aos task route <task-id> --json` on a
coding task and a research task to inspect the priced selector, tariff version,
usage evidence and excluded routes. Use an amount below the priced candidate's
high estimate to exercise rejection in preview.
