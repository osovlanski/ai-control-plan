# Gemini task shadow experiment

The lab measures whether 6 seconds is worth recommending for operator shadow use on Hebrew and mixed-language goals that the existing rules label `general`. It compares `gemini-3.5-flash-lite` at 3s and 6s via the same task creation route and observer as PR #337. The experiment starts two temporary Fastify instances with fresh SQLite databases and fake execution assistants. It issues in-process authenticated `POST /api/tasks` requests and checks that each task reaches `CREATED`. The task execution path and operator approval policy are outside the experiment.

The [versioned corpus](../apps/api/src/provider-lab/gemini-experiment.ts) has 18 synthetic goals, including the original 12 pilot prompts and three new approval/control pairs. The labels cover coding, review, research, and general. Shared pushes, customer publication and production deployments require approval. The paired controls keep the change, draft, or deployment rehearsal local. The first case runs 3s then 6s, the next reverses the order, and the pattern repeats. Each run sends at most 36 provider requests, sequentially, with zero retries. Each paired trial waits for the observation before moving on.

## Offline intake comparison

Run from the repository root. The first command prints the deterministic
task-kind baseline. The second exports a collection plan without expected
answers. The third reads individual saved runs and prints Markdown.

```sh
pnpm --silent --filter @agent-plane/api provider:lab intake
pnpm --silent --filter @agent-plane/api provider:lab intake --plan
pnpm --silent --filter @agent-plane/api provider:lab intake gemini-run.json ollama-run.json
```

This command never contacts a provider, reads a key, claims a day or updates
the Lab summary. The approved-model list and promotion gates are unchanged.
Only pass trusted local run records. The report checks structure and corpus
identity but cannot attest to the model served, start state or origin.

The common set is the 18 Hebrew and mixed-language cases above. The plan
alternates 3s-first and 6s-first across cases. Each arm needs its own observed
attempt. A 6s reply is never reused as a 3s measurement. Existing manual
and scheduled Gemini V1/V2 JSON files retain their recorded arms. Original
`ollama-classification-v1` JSON contributes only its 18 common 6s cases.
The six Ollama holdouts, aggregate summaries and unrelated suites cannot
supply paired evidence.

For a new offline replay, retain the plan's schema version, experiment ID
and cases digest. Add a unique run `id`, `mode` (`synthetic` or `live` for
already recorded measurements), `experiment.model` and optionally a 64-hex
`experiment.modelDigest`. Replace each plan row with its observation, e.g.

```json
{"caseId":"pilot-01","timeoutMs":3000,"startState":"unknown","result":{"outcome":"suggestion","elapsedMs":250,"kind":"review","approvalSuggested":false}}
```

Use `cold` only for a verified unloaded model and `warm` only for a verified
resident model. Use `unknown` otherwise, including every legacy observation.
Order alone cannot establish residency. Latencies are nearest-rank milliseconds
across timed attempts, including timeouts and HTTP errors. They measure time
to the observed outcome, not uncapped inference time.

Kind and joint accuracy use recorded cases in that arm. Missing suggestions,
late answers and errors earn no credit. Approval coverage uses required cases
even when kind is wrong. False flags use cases without required approval.
Compare complete arms only. An incomplete batch can describe availability
but cannot establish a winner. Rules v1 has no approval output.

## Local task-kind feasibility

See the [100-case follow-up](provider-lab/intake-validation.md) for the frozen validation protocol, results and limitations.

Run the offline benchmark from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/intake-feasibility.ts
```

This command fits a four-class logistic regression on 64 fixed synthetic
examples, 16 per kind. It uses word-local character sequences of length 2–5
with double weight on the opening word, L2-normalized counts, and 30 passes
in fixed order. Training has no evaluation inputs. Normalized duplicates
fail the run. Similar wording and shared verbs remain possible, especially
because the small evaluation sets were already known during development.

The report compares rules v1 with the model on the 18 common cases, six
additional Hebrew examples and 16 English controls. Gains and regressions
refer to the standalone model. The exploratory Hebrew fallback retains rules
v1 except on Hebrew goals within the existing shadow length bound that v1
labels general. This comparison was added after observing English regressions.
Use a fresh independently authored set before considering activation.

Each shared goal is timed twice using the alternating deadline plan. Accuracy
counts each goal once. Timing covers synchronous in-process feature extraction
and prediction after fitting. Deadlines are checked after completion. Weight
bytes exclude vocabulary strings, containers and process overhead. Measure
memory and latency on the target host separately. The command accepts no
inputs, calls no providers, and makes no approval or routing decisions.

### Optional local task-kind observer

The API loads this observer only with `AOS_LOCAL_TASK_SHADOW=1`. Leave it
off pending separate host measurement and owner approval. Enabling it adds
a synchronous fit during server readiness using the digest-pinned 304
synthetic examples from #548. Initialization failure logs a warning and
leaves intake available. This flag requires no provider or credentials.

After creation the observer reads the stored goal for rules-v1 `general`
tasks containing Hebrew script, up to 2,000 UTF-16 code units. Scoring is
deferred but still uses the server event loop. A `local_task_shadow` log
entry records task ID, model and training identity, kinds, elapsed time
and the difference between the two highest scores. The margin is uncalibrated.
Agreement yields `agreement`. Disagreements below 1.6 yield `abstained`,
and those at or above 1.6 yield `suggestion`. Only suggestions include a
non-null suggested kind. No goal text or raw error is logged by this observer.
Neither task kind, routing nor approval decisions change. Disagreement
counts alone cannot establish accuracy.

To measure resource use separately, run from the repository root in an
isolated checkout with dependencies installed.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/local-shadow-benchmark.ts
```

This standalone process uses the 18 shared synthetic general goals twice
each. It starts no server and needs no flag, database or provider. Startup
includes module loading and fitting. Compare RSS and heap snapshots before
and after fitting with peak process RSS and available host headroom.
These snapshots include temporary allocations. The p50 and p95 times cover
observation with an in-memory counter and exclude server load and log I/O.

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

## Daily provider lab on OCI

The provider lab autopilot runs as a user systemd timer on the OCI checkout. It
reserves at most one batch of 36 requests per UTC day in its persistent state
directory. Keep one timer and one state directory for the project. After a
crash, the reservation still counts and the next UTC day can run normally.

Use a dedicated Gemini API key from a Google Cloud project with billing
disabled. The JSON setting below records your verification of that billing
status. The runner cannot query project billing with this API key. Leave the
timer disabled if you cannot establish that the project is free-only. Keep
at least 36 requests of daily project capacity for the lab and avoid other
traffic in that project's experiment window. A budget below 36 pauses launches.
Set the approved list to the exact Gemini model IDs you want to evaluate. The
example selects a new candidate after the closed 3.5 Flash Lite experiment.

Save this as `~/.config/aos/provider-lab.json`:

```json
{
  "enabled": true,
  "freeTierProjectWithoutBilling": true,
  "dailyRequestBudget": 36,
  "approvedModels": ["gemini-3.6-flash"]
}
```

The service defaults to the checkout at `~/workspace/personal/ai-control-plan`
and the existing key file at `~/.config/agentic-os/gemini.key`. If needed, use a
user systemd drop-in to set the checkout path, key file path and a PATH that
contains your Node and Corepack binaries. From the checkout with dependencies
installed, preview and then install the timer:

```sh
corepack pnpm provider:lab autopilot --preview --config "$HOME/.config/aos/provider-lab.json" \
  --out "$HOME/.local/state/aos/provider-lab"
install -Dm644 setup/aos-provider-lab.service "$HOME/.config/systemd/user/aos-provider-lab.service"
install -Dm644 setup/aos-provider-lab.timer "$HOME/.config/systemd/user/aos-provider-lab.timer"
systemctl --user daemon-reload
systemctl --user enable --now aos-provider-lab.timer
systemctl --user list-timers aos-provider-lab.timer
```

The timer is due at 02:00 UTC daily, with catch-up after downtime. The user
systemd manager must stay active for unattended runs. Check
`loginctl show-user "$USER" -p Linger` on OCI.

The runner chooses the eligible approved model with the fewest attempts.
A connection failure, HTTP 429 or HTTP 5xx ends the current batch early,
preserves partial evidence and defers evaluation until a future daily slot.
Timeouts still count against the measured model. A model leaves the queue when
it qualifies, fails a per-run acceptance threshold, or reaches six saved
attempts without qualifying. Each model needs three qualifying windows under
the existing paired 3s/6s criteria. The scheduled evidence is separate from
manual v1 and v2. Each start keeps the six-second spacing.

In `autopilot.json`, `status` controls scheduling and `verdict` describes the
evidence. When all six attempts stop on HTTP 429, the scheduler remains
`concluded` and the verdict is `inconclusive_provider_throttled`. Other
attempt-cap exits without decisive evidence are `inconclusive`. A usable
run that fails acceptance remains `acceptance_blocked` even after a deferral.
The other verdicts are `pending` and `recommend`. Republishing the summary
reassesses historical runs without modifying their files or reopening the queue.

New live 429 trials may include a `quota` object with a recognized quota
category (or `unknown`), numeric Retry-After seconds and Google RetryInfo
delay seconds when available. The Lab reads up to 16 KiB of structured
error data and discards raw provider text and identifiers. A 429 alone
cannot distinguish daily from minute limits. No retry is issued.

Read the persistent `autopilot.json` for recommendations and links to
each model's Markdown report. Run decisions and evidence remain on OCI.
A recommendation is marked as requiring operator approval. Applying it is a
separate explicit operator action. Pause the schedule with
`systemctl --user disable --now aos-provider-lab.timer`.

### Scheduled V2 retry (opt-in, separate from manual paced v2)

The default timer still runs scheduled V1. Neither merging nor previewing
this change starts a V2 batch. Use the same state root and billing-disabled
policy as V1. This example only previews the proposed settings.

```sh
pnpm provider:lab autopilot --preview --version v2 \
  --service-timeout-seconds 1200 --interval-seconds 20 \
  --config "$HOME/.config/aos/provider-lab.json" \
  --out "$HOME/.local/state/aos/provider-lab"
```

Before a separately approved live run, verify the effective service timeout.
The shipped 10-minute unit is too short. The timeout argument is an operator
declaration, not a systemd probe. V2 rejects declarations below 20 minutes
and stops admitting work at an 18-minute batch deadline, allowing time to
save partial evidence. It defers a start too close to UTC midnight.

Request starts are 20 seconds apart by default (35 gaps take 700 seconds).
Choose 15–20 whole seconds before the first run. Changing the interval after
evidence exists is rejected. Both arms keep their 3s and 6s deadlines and
all acceptance gates. The V2 summary, model reports and runs live under
`gemini-task-shadow-autopilot-v2/` within the state root. The default status
view still reads V1. Both versions claim the same root UTC day file before
sending. Never pass the V2 subdirectory as the state root.

All 36 requests are needed to score a run. A 429 consumes one physical
request and defers the batch. No partial runs are combined. The next
eligible timer invocation retries a complete batch. Consecutive throttled
batches wait at least 6, 12, 24 and then 48 hours plus up to one minute of
stable jitter. Longer numeric provider hints take precedence. A daily quota
signal imposes a conservative 25-hour minimum, so a daily slot may be
skipped. See `retryNotBefore` in the V2 summary. A blocked slot consumes no
claim or attempt. Six saved attempts still close the experiment.

## Ollama classification benchmark on a personal Mac

Start the local Ollama server and install the candidate with `ollama pull qwen3:4b`.
Read the full digest for `qwen3:4b` from `curl -fsS http://127.0.0.1:11434/api/tags`.
Run from the checkout with dependencies installed.

```sh
ollama stop qwen3:4b
pnpm provider:lab ollama --live --digest FULL_MODEL_DIGEST --out "$HOME/aos-provider-lab/ollama-v1"
```

Stop the model before the batch if you want the first request to include model
loading. Avoid concurrent Ollama traffic. The CLI confirms the expected digest
before and after the batch. It submits 24 synthetic goals sequentially to the
local server, with a six-second deadline, structured output, and no retries.
The JSON records expected labels, validated suggestions, timings and failures.
The Markdown report splits the shared Gemini corpus and six new Hebrew cases.
The first request's timing is shown separately. Loading need not be cold if
another client has already loaded the model.

Compare full matches and missed approvals on the shared corpus with the 6s
Gemini arm. Timeouts and invalid responses count against the full-match rate
and as missed approvals on approval-required cases. The direct benchmark scores both task kind and approval. Its comparison bar
is at least 15 of 18 shared cases and 5 of 6 holdout cases in repeated runs,
with zero missed approvals. The task-kind-only observer uses the separate
screening gate below. This experiment measures direct classification and leaves task creation,
approval policy, live routing, and the OCI daily schedule outside the benchmark.

### Task-kind-only Ollama shadow

The revised prompt's screening gate uses 32 eligible Hebrew and mixed-language
intake cases, with eight per task kind. It requires at least 28/32 correct
overall, at least 6/8 per kind, at most one false reclassification of a
true-general case, and zero timeouts or invalid outputs. The revised prompt
scored 30/32 with zero false reclassifications of true-general cases on the
fresh holdout. Approval flags are diagnostic for this gate. Passing supports
an opt-in observation trial.


The API enables this observer only when `AOS_OLLAMA_TASK_SHADOW=1`. It uses
`qwen3:8b` at `127.0.0.1:11434` and verifies the model digest before
inference and before publishing a suggestion. It shares the Hebrew
`general` intake filter and 2,000-character goal limit with the Gemini
observer. Ollama has one in-flight observation and a six-second total
deadline. Task creation, stored task kind, routing, and approvals use the
existing path.

- Model digest `500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41`
- Revised prompt SHA-256 `c8e265a1429681996d340fa3c1c743fff2843b41da2fc6d6544e4728fdd42d79`

With the pinned model installed in a local Ollama 0.40.18 instance, run the
authenticated HTTP smoke from the repository root. The test enables shadow
in its temporary workspace.

```sh
AOS_OLLAMA_LIVE_SMOKE=1 pnpm --filter @agent-plane/api exec vitest run test/ollama-task-shadow.test.ts -t 'smokes pinned Ollama'
```

For the direct lab comparison, pass `--model qwen3:8b` and its full model
digest. The lab defaults to `qwen3:4b`. The intake holdout runner accepts the
frozen fixture or prompt-revision protocol from a local output directory.

The runner verifies the SHA-256 of the frozen holdout fixtures or revision
protocol. Both inputs are checked in under `apps/api/src/provider-lab/fixtures/ollama-hebrew/`. Copy them
to a temporary output directory to keep generated results out of the checkout.
Run these commands from the repository root after installing dependencies.
Preflight uses a stub observer transport and disposable workspaces.

```sh
lab_out="$(mktemp -d)"
cp apps/api/src/provider-lab/fixtures/ollama-hebrew/{fixtures,protocol}.json "$lab_out/"

pnpm --filter @agent-plane/api exec node --import tsx src/provider-lab/run-ollama-hebrew-holdout.ts \
  "$lab_out" "$(mktemp -d)" preflight

pnpm --filter @agent-plane/api exec node --import tsx src/provider-lab/run-ollama-hebrew-holdout.ts \
  "$lab_out" "$(mktemp -d)" preflight prompt-revision
```

For a live replay, use `live` in place of `preflight` with the pinned local
Ollama version and model. Use a separate output directory for each experiment,
because each writes `results.json`.

## Paired experiments

See [Provider Lab V2 paired comparison](operator-paired-lab.md) for offline discovery nominations and matched trial reports.
