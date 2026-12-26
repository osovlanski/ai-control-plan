# Small-task shadow trial: task titles

`modules/small-task-shadow.ts` asks `deepseek/deepseek-v4.1-flash-1214` and `google/gemma-4-26b-a4b-it` on OpenRouter for a short title of each new task. It is **off by default**. The title is shown nowhere and nothing reads it but the report.

**Owner approval, 2026-12-26:** a shadow trial on real tasks. Turning it on is a separate, explicit go.

**What leaves the machine:** the task goal, redacted and cut to 2000 characters, to OpenRouter and the host that serves the model. Redaction removes recognised secrets only, not private content. `data_collection: deny` excludes hosts that OpenRouter labels as keeping or training on prompts; the plane cannot verify that.

**Bounds:** 0.10 USD per rolling 24 hours for both models, reserved before each send; hosts above 0.5 USD in or 2 USD out per million tokens are refused; one request per task and model, no retry, 10 second timeout; three failures of one model pause it for an hour; a request that cost more than its reservation stops the trial for 24 hours. The trial ends after 50 tasks or 14 days from its first request. Never in maintenance mode, never for a review task, personal workspace only.

**Turning it on:** in the personal workspace's `config.yaml` set `smallTaskShadow: { openrouterApiKeyRef: <ENV NAME> }`, put a new OpenRouter key with its own small limit in that variable, set `AOS_SMALL_TASK_SHADOW=1`, and restart. Removing the variable turns it off.

**Reading it:** `pnpm small-task:report` prints, per model, the answered share, latency, cost and mandatory checks (one line, at most 72 characters, the goal's language, no secret or redaction marker). The language check only asks whether a Hebrew goal got a Hebrew title and any other goal a title without Hebrew. `--sample <dir>` writes 20 blinded pairs to rate and, separately, the key. A pass routes nothing; routing is its own decision.
