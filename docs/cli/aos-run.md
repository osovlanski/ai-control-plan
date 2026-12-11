# Run a repository task

```sh
aos run "Review the parser and report any regressions" --repo my-repo --run-as agent
```

Use a configured `mcp.repos` alias or an allowlisted absolute path. The working directory has no effect. `--run-as agent` selects the configured agent-user lane. Without it, the task uses the plane lane. `--assistant <id>` requests a configured assistant, subject to the plane's routing and policy checks.

The CLI creates a task with a generated idempotency key, previews routing, and composes the run. Review the assistant, model and selection source, permission, provisioning fidelity, caps, and digest. Enter `y` to start with that digest. Enter or `n` leaves the task in `CREATED`. `--yes` confirms the start using the displayed digest. If the plane refuses the composition or the confirmed digest has changed, review a fresh composition for the existing task.

If the assistant requests approval, the CLI shows the request ID, the tool input, and the exact `aos task approve` and `aos task deny` commands for that request. Answer `y` to approve, `n` to deny, or `d` to detach and leave the request pending. Enter or end of input also detaches. `--yes` applies only to the start. The CLI submits approval decisions through the plane.

After following events, `aos run` shows the task state, verification verdict and checks, latest run ID and token counts, and task branch. Exit code 0 means the task completed or the operator declined or detached. Exit code 1 means execution or verification failed, or the task needs further action. Exit code 2 means invalid usage.

## Inspect a task

```sh
aos task status AG-…
aos task approvals AG-…
```

`status` shows state, stage, pending approval count, last event and verdict on one screen. `approvals` shows each pending request's tool input, including the command or file path. Input longer than 500 characters is truncated with a note. Both reads support `--json`.

## Preview or pin a model

```sh
aos task route AG-… --assistant personal-claude --model sonnet
aos task compose AG-… --assistant personal-claude --model sonnet
aos task start AG-… --assistant personal-claude --model sonnet --digest <reviewed-digest>
```

`aos run` also accepts `--model <id>`. The model override changes the composition digest, so use a digest reviewed with the same overrides. The preview identifies a default, an applied K13 choice or an override. A K13 shadow suggestion leaves the selection unchanged. `task route --model` records the assistant route and previews the composition, which evaluates the model override. `task start --model` without an explicit digest previews the composition and uses its digest for the start.

Use `--api <origin>` and `--credential <path>` to select a different local plane and credential file.
