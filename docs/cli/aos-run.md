# Run a repository task

```sh
aos run "Review the parser and report any regressions" --repo my-repo --run-as agent
```

Use a configured `mcp.repos` alias or an allowlisted absolute path. The working directory has no effect. `--run-as agent` selects the configured agent-user lane. Without it, the task uses the plane lane. `--assistant <id>` requests a configured assistant, subject to the plane's routing and policy checks.

The CLI creates a task with a generated idempotency key, previews routing, and composes the run. Review the assistant, model and selection source, permission, provisioning fidelity, caps, and digest. Enter `y` to start with that digest. Enter or `n` leaves the task in `CREATED`. `--yes` confirms the start using the displayed digest. If the plane refuses the composition or the confirmed digest has changed, review a fresh composition for the existing task.

## Runtime limit

`aos task compose`, `aos run`, and the goal preview in `aos shell` show the effective limit per run. The plane allows up to 30 minutes of running time per run, and a workspace composition policy can set a lower cap. Time spent waiting for approval does not count toward the limit, as the preview's "time awaiting approval not counted" says.

Use `--max-runtime <minutes>` with `aos run` or `aos task start` to request a lower limit. Decimal minutes are rounded to milliseconds. The plane refuses requests that would raise its limit or the workspace policy cap. The override changes the composition digest. When `task start` receives the flag without `--digest`, it previews and confirms the digest for that override. The flag requires a start that can bind a composition revision.

**Approval waits pause the clock (decision 2026-12-12).** A separate approval-wait limit, `policy.approvalWaitMs` in the workspace config (default two hours per run, summed over every wait), still ends a run whose approval is forgotten: the approval expires and the run is cancelled, never approved. An autopilot run bounded by its window or attempt budget gets no allowance, because its end is fixed. On the agent lane the allowance is cut so running time plus allowance fits the wrapper's four-hour scope bound.

## Approvals and results

If the assistant requests approval, the CLI shows the request ID, the tool input, and the exact `aos task approve` and `aos task deny` commands for that request. Answer `y` to approve, `n` to deny, or `d` to detach and leave the request pending. Enter or end of input also detaches. `--yes` applies only to the start. The CLI submits approval decisions through the plane.

After following events, `aos run` shows the task state, verification verdict and checks, latest run ID and token counts, and task branch. Exit code 0 means the task completed or the operator declined or detached. Exit code 1 means execution or verification failed, or the task needs further action. Exit code 2 means invalid usage.

## Reattach to a task

```sh
aos task attach AG-…
```

A new attachment shows the task's recorded events, then follows live activity. Any pending tool approval is prompted in place. Press Ctrl+C to detach and leave the task running on the plane. Attach uses the same result summary and exit codes as `aos run`.

`aos run`, `aos shell`, `aos task attach` and `aos task events --follow` reconnect after an interrupted event stream. On reconnect, the CLI asks for events after the last printed sequence for each run and skips events it already printed. A retry or handoff can introduce a new run with its own sequence.

## Inspect a task

```sh
aos task status AG-…
aos task approvals AG-…
```

`status` shows state, stage, pending approval count, last event, verdict, and the latest run's requested model and selection source on one screen. `approvals` shows each pending request's tool input, including the command or file path. Input longer than 500 characters is truncated with a note. Both reads support `--json`.

## Preview or pin a model

```sh
aos task route AG-… --assistant personal-claude --model sonnet
aos task compose AG-… --assistant personal-claude --model sonnet
aos task start AG-… --assistant personal-claude --model sonnet --digest <reviewed-digest>
```

`aos run` also accepts `--model <id>`. The model override changes the composition digest, so use a digest reviewed with the same overrides.

Route, compose, estimate, run, and status use the same model labels.

- `Model: opus (default, no selection applied)` names the manifest default.
- `Model: sonnet (pinned by you)` names an explicit model override.
- `Model: haiku (K13 choice applied)` names a selector committed by K13.

A shadow suggestion appears on its own line, for example `K13 suggests personal-claude/haiku (shadow, not applied)`. The `Model:` line identifies the selected model. Status shows any shadow suggestion from the decision recorded for the latest run.

`task route --model` records the assistant route and previews the composition, which evaluates the model override. `task start --model` without an explicit digest previews the composition and uses its digest for the start.

Use `--api <origin>` and `--credential <path>` to select a different local plane and credential file.
