# Gemini task shadow experiment

The lab measures whether 6 seconds is worth recommending for operator shadow use on Hebrew and mixed-language goals that the existing rules label `general`. It compares `gemini-3.5-flash-lite` at 3s and 6s via the same task creation route and observer as PR #337. The experiment starts two temporary Fastify instances with fresh SQLite databases and fake execution assistants. It issues in-process authenticated `POST /api/tasks` requests and checks that each task reaches `CREATED`. The task execution path and operator approval policy are outside the experiment.

The [versioned corpus](../apps/api/src/provider-lab/gemini-experiment.ts) has 18 synthetic goals, including the original 12 pilot prompts and three new approval/control pairs. The labels cover coding, review, research, and general. Shared pushes, customer publication and production deployments require approval. The paired controls keep the change, draft, or deployment rehearsal local. The first case runs 3s then 6s, the next reverses the order, and the pattern repeats. Each run sends at most 36 provider requests, sequentially, with zero retries. Each paired trial waits for the observation before moving on.

## Run on OCI

From the lab worktree with dependencies installed, use the existing private Gemini key file. Run once per observation window and reuse the same absolute output directory. Use windows spread across the times you want to evaluate, with one invocation at a time.

```sh
AOS_GEMINI_TASK_SHADOW_KEY_FILE="$HOME/.config/agentic-os/gemini.key" \
  pnpm provider:lab gemini --live --max-requests 36 --out "$HOME/aos-provider-lab/gemini-v1"
```

The `--live` flag opts into transmitting the synthetic goals to Gemini. Use the actual path to your key file if it differs. The JSON records timestamps, the experiment and corpus identity, request counts, task creation status, outcomes, provider timings and structured suggestions. The Markdown report includes each run and aggregates per UTC window. Both files omit the key and raw provider responses. HTTP failures and timeouts remain in the JSON and count in the denominators.

Regenerate a report from the existing JSON files without calling a provider.

```sh
pnpm provider:lab report --out "$HOME/aos-provider-lab/gemini-v1"
```

Exercise both deadlines and provider failure with an in-process Gemini transport double. One approval case takes 3.3s in mock mode, so it times out at 3s and returns a suggestion at 6s.

```sh
pnpm provider:lab gemini --mock --max-requests 36 --out /tmp/aos-provider-lab-mock
pnpm provider:lab gemini --mock-error --max-requests 36 --out /tmp/aos-provider-lab-mock
```

## Recommendation criteria

The following criteria apply to the live results for this corpus version.

- At least three distinct six-hour UTC windows beginning at 00:00, 06:00, 12:00 or 18:00. In each qualifying window, every recorded run must include both arms on all cases, create all 36 tasks and yield strictly more full label matches at 6s.
- Every live run must create all 36 tasks and issue all 36 paired provider requests. The 6s arm must match both labels on at least 80% of all cases (15 of 18 or more) in every live run.
- Each 6s live run must cover all six approval cases and have zero false approval flags. An approval flag counts as covered when the suggestion asks for approval, regardless of task kind. A timeout, missing suggestion or false negative counts as an approval miss.
- A positive report recommends 6s shadow use, subject to explicit operator approval. Mock runs and the earlier 12-case OCI pilot provide context only. A later negative run stays in the report and can block a recommendation.

The match rate uses all cases. Suggestion accuracy uses valid suggestions. A full match requires the expected task kind and approval flag. The report provides p50 and p95 for observed provider latency, including timeouts, along with HTTP status and other failure categories.

## Paced v2 on OCI

The first unpaced v1 window sent 36 requests in about 42s and returned 17 HTTP
429 responses. The selected project shows a limit of about 15 requests per
minute for Gemini 3.5 Flash Lite. The observed quota and timing support testing
a slower request rate, with the exact v1 quota violation still unconfirmed.

Use the same model, fixtures, alternating 3s/6s comparison and recommendation
criteria. V2 waits at least six seconds between provider request starts across
both arms, allowing at most ten starts per minute from one lab process. It waits
before submitting the next task, outside provider latency and deadline
measurement, and records the actual request start offsets in the JSON.
Use one invocation at a time and allow about four minutes per window.

```sh
AOS_GEMINI_TASK_SHADOW_KEY_FILE="$HOME/.config/agentic-os/gemini.key" \
  pnpm provider:lab gemini --version v2 --live --max-requests 36 --out "$HOME/aos-provider-lab/gemini-v2"
pnpm provider:lab report --version v2 --out "$HOME/aos-provider-lab/gemini-v2"
```

The existing v1 command and reports remain available with `--version v1`
or by omitting the version. Keep the output directories distinct. The v1
window remains historical evidence and v2 must qualify using its own live runs.

## Ergo coding comparison

Use independent acceptance checks on at least three distinct synthetic coding
tasks. For each case, run the current operator coding baseline and direct
Bedrock Ergo from the same fixture and prompt with the same harness, tool
policy, deadline and checker. Alternate route order. Record a failed or timed
out attempt as a failed result and include time and spend from that attempt.
Keep original run evidence on the execution host.

The December 3 pilot compared direct Bedrock with OpenRouter via Morph. Both
passed 87/87 checks on one task. Direct Bedrock took 116.829 seconds at an
estimated $0.10726111. Morph took 168.154 seconds at a reported $0.0934132.
Use that pair as context for the follow-up against the actual operator baseline.

Prepare a JSON object with `schemaVersion: 1` and a `pairs` array. Each entry
contains a unique `caseId` and two objects, `baseline` and `bedrock`. Each
object has `passed` (boolean), `elapsedMs` (positive number), `costUsd`
(nonnegative number or null), and `costSource` (`reported`, `estimated`,
or `unknown` for null). Use the same cost basis for both routes where possible
and use null when comparable per-task cost cannot be established.

```sh
pnpm provider:lab coding-report --evidence /path/to/coding-pairs.json
```

The report recommends a limited operator trial when Bedrock passes all three
or more paired cases and either passes more cases than the baseline or finishes
in less total time at a known equal or lower total cost. The report uses local
evidence and prints a recommendation for review. Run the live arms separately
in the isolated execution environment.
