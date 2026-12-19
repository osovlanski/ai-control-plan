# Frozen task-kind validation

Run from the repository root. The command takes no arguments and writes
the report to standard output. It makes no network calls.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/intake-validation.ts
```

## Design

The first commit of this PR, `4ccb643349a465b7add538938d0b0313726443a5`,
fixed the 100 synthetic goals and labels before scoring. The author knew
the earlier examples and training method. This is a separate test set
without blind labeling or external adjudication. It measures neither
production prevalence nor approval safety.

Each task kind has ten Hebrew goals, eight with both Hebrew and Latin
characters, and seven English goals. The expected kind follows the requested
deliverable. For example, scheduling a review is calendar work, whereas
critiquing code is review work. A negated action is not the deliverable.

The runner checks counts, scripts and normalized duplicates against the
64 training examples and all 40 earlier evaluation cases. Related concepts
and paraphrases can still occur. It refits the unchanged deterministic model
from #542 with the original training inputs. Only the goal goes into
prediction. The fallback uses the existing Hebrew eligibility check and
length bound on goals labeled general by rules v1. Other goals keep the
rule prediction. Every goal counts once.

## Results at the frozen revision

| Group | Rules v1 | Model alone | Fallback | Corrections | Regressions |
|---|---:|---:|---:|---:|---:|
| Hebrew | 10/40 | 25/40 | 25/40 | 19 | 4 |
| Mixed | 9/32 | 24/32 | 23/32 | 15 | 1 |
| English | 16/28 | 14/28 | 16/28 | 0 | 0 |
| Total | 35/100 | 63/100 | 64/100 | 34 | 5 |

Within the 64 eligible cases the fallback scored 45/64 against 16/64.
All five regressions came from the 16 eligible general requests. The model
mistook two reminders for coding tasks and three writing tasks for reviews.
For example, `mixed-general-7` asks to add a calendar reminder for a GitHub
renewal. English predictions stayed unchanged by construction.

Keep this experiment offline. Inspect false reclassifications and evaluate
an abstention rule on separate development data before another fresh test.
Once these cases inform tuning, use them only for regression checks.

## Follow-up on abstention

Run the comparison offline from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/intake-abstention.ts
```

The classifier exposes the difference between its two highest logits. A larger
margin means greater separation between labels. It has no calibrated probability
interpretation. The training corpus, fitting procedure and eligibility rules
are unchanged. Ties, unknown inputs and margins below the cutoff keep rules v1.
Only Hebrew-script goals labeled general within the existing length limit can
change. An override counts only when the prediction differs from rules v1.

The 48 synthetic development goals include 12 of each task kind. The runner
checks normalized overlap against training, the original 40 examples and the
100 regression cases. Commit `f2769a0` fixed selection before regression replay.
The earlier five failures were known when designing this experiment. The
100 cases now serve only as regression checks.

As a conservative experiment, require zero new errors relative to correct
rule decisions on development. Among cutoffs from 0 to 2 in increments of
0.1 plus a rules-only option, maximize correct decisions, then minimize
overrides, then prefer the smaller cutoff. Zero new errors does not imply
all overrides are correct. A wrong prediction can replace another wrong one.

| Set | Margin | Overrides | Corrections | New errors | Correct |
|---|---:|---:|---:|---:|---:|
| Development | 0 | 41 | 31 | 6 | 37/48 |
| Development | 1.5 | 11 | 11 | 0 | 23/48 |
| Regression | 0 | 46 | 34 | 5 | 64/100 |
| Regression | 1.5 | 3 | 3 | 0 | 38/100 |

The selected cutoff withheld 43 of 46 overrides on the regression set.
It prevented all five errors at the cost of 31 corrections. Rules alone
scored 35/100. Keep this experiment offline. Further work should test
whether more varied training examples improve separation on new data.
No approval suggestions, provider calls or routing changes are involved.

## Expanded training comparison

Run the offline task-kind comparison from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/intake-comparison.ts
```

Commit `17583f3` froze the original 64 training goals plus 240 additional
synthetic examples, giving 76 per kind. The new examples include reminders,
routine writing and requests that explicitly rule out technical work.
Fitting and Hebrew eligibility follow the earlier experiment. The original
training set remains the default outside this comparison.

The two 32-case fixtures under `fixtures/ollama-hebrew` were labeled for
a separate experiment before this classifier existed. They are new to this
comparison, not newly collected production data. Some fixture text was visible
during discovery. Their digests are pinned. The runner rejects normalized
duplicates across training, development, prior benchmarks and evaluation.
Related wording can still occur. No Ollama process or provider key is needed.

The existing development procedure selected 1.5 for the original model and
1.6 for the expanded model. The common 1.5 cutoff isolates the effect of
training. Do not reselect a cutoff on evaluation results.

| Training goals | Margin | Evaluation correct | New errors vs rules | Regression correct | New errors vs rules |
|---|---:|---:|---:|---:|---:|
| Rules alone | — | 16/64 | — | 35/100 | — |
| 64 | 0 | 40/64 | 1 | 64/100 | 5 |
| 64 | 1.5 | 22/64 | 0 | 38/100 | 0 |
| 304 | 0 | 54/64 | 4 | 76/100 | 2 |
| 304 | 1.5 | 42/64 | 0 | 63/100 | 0 |
| 304 | 1.6 | 40/64 | 0 | 61/100 | 0 |

With the selected 1.6 cutoff all 24 evaluation overrides were correct.
The model withheld 25 proposed overrides and 24 goals remained misclassified.
Zero observed regressions on these synthetic samples does not establish
safety or approval quality. Keep the comparison offline. Numeric weight
size excludes the vocabulary and runtime. OCI performance is unmeasured.
