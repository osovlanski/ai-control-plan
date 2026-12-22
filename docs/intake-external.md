# Score an external case set offline

Run `pnpm --filter @agent-plane/api exec tsx src/bin/intake-external.ts /absolute/path/cases.jsonl`.
Keep private files outside the checkout. One synthetic example follows.

```json
{"id":"a","goal":"Review this diff","kind":"review","approval":false,"lang":"en","cluster":"diff-1"}
```

Use unique string IDs, nonempty string clusters shared by related variants, language tags and boolean approval labels. Only the number of true labels is counted. Output contains language tags and aggregate scores. Neither arm estimates approval.

The local arm uses the comparison tool's predictions and decision rule. Only Hebrew-containing v1 general goals within the shadow length limit qualify. A changed kind at margin ≥1.6 is a suggestion. Otherwise v1 stands. Rules alone make zero suggestions. Coverage divides suggestions by all cases. Precision divides correct suggestions by suggestions. Confusion rows are actual kinds. Macro F1 averages all four kinds with zero for an absent kind.

Point estimates count cases. For each rate, cluster95 gives separate exact one-sided 95% Clopper–Pearson endpoints for **cluster success**, assuming independent clusters. Each cluster passes only if every included case succeeds (correct for accuracy, suggested for coverage, correct among suggestions for precision). Clusters without suggestions are excluded from precision. Empty denominators give null. Language slices repeat this calculation after filtering. These bounds do not describe case-weighted rates or macro F1.

The gzip snapshot stores JSON pairs of gram and full-precision weight array in insertion order from the digest-checked fitLocalModel(). It was serialized once with gzipSync. The command checks its SHA-256 and uses the same feature extraction and logits without fitting or selecting a threshold.
