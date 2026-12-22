# Score judge answers against labels

Offline. It joins the answers of one judge replay to a labelled case file.

1. Write the case file in the [external case format](intake-external.md). Add optional boolean `needs_repo` and `high_stakes` labels where you have them. `approval` is not `high_stakes` and is not scored here.
2. Run the replay with the case file as its corpus and keep the answers with `--rows`. Only `goal` is sent to the judge; labels stay local.
3. Score: `pnpm --filter @agent-plane/api exec tsx src/bin/k20-judge-score.ts /abs/cases.jsonl /abs/rows.jsonl`

```sh
pnpm --filter @agent-plane/api exec tsx src/bin/k20-judge-replay.ts \
  --corpus /abs/cases.jsonl --max-requests 260 --out /abs/report.md --rows /abs/rows.jsonl
```

That command uses the scripted fake judge. A live run also needs the flags and keys listed in `src/bin/k20-judge-replay.ts`, and the owner's approval.

Keep case and rows files outside the checkout. Rows hold ids, goal hashes and answers, no goal text.

## Reading the output

- `rules` and `judge` use the same measures as the external scorer. A judge "suggestion" is an answered kind that differs from rules v1. No confidence threshold is applied or chosen.
- A case without an answer counts as wrong. `answeredAccuracy` covers answered cases only. If `complete` is false, goals were never sent and the totals are not a result.
- `needsRepo` and `highStakes` read a probability of 0.5 or more as yes. An unanswered positive is a missed positive.
- Every case needs a row with the same goal. You may score a subset of the case file that was run (for example the adversarial cases); `rowsNotScored` counts the rest.
- `synthetic: true` means the fake judge answered. It is not evidence about any model.
- Calibration is not computed.
