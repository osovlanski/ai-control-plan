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
