# Scored case evidence

`CaseResult` is an internal, closed, per-slot record. Bind it to an authenticated suite manifest and target before scoring. The caller must check scope and independent window timing. A distinct window ID is a group label, never proof that runs were spaced apart.

`summarizeCases(rows, caseIds)` accepts one family, one evidence kind and one final record per window and case. Preserve a single window ID when resuming. Include every request in attempts, observed cost and quota, including retries. Record a timeout as a censoring limit with unknown completion time. Do not store prompts or outputs. Include a not-attempted marker if a window has no attempted slots and must still appear in coverage.

- Scheduled count uses the supplied case manifest for every represented window. Attempted counts distinct attempted slots. Attempts includes retries. Distinct cases counts attempted case IDs across all represented windows.
- Only complete or fully resumed windows score. Historical rows are descriptive only. An incomplete or abandoned window contributes to operational counts, spend, quota and negative evidence. It cannot provide a safety pass. A known safety failure always survives. Unknown safety on an answer blocks a pass. Without an applicable verdict the result is unknown.
- Quality measures mandatory success among delivered answers. Optional scores are averaged separately over known values. Availability measures delivered answers per scored slot. End-to-end success counts mandatory passes per scored slot. A missing mandatory verdict on an answer leaves mandatory metrics unknown.
- Reliability reports mean, minimum and maximum end-to-end success across at least two usable windows of the same manifest. The mean equals pooled end-to-end success since every usable window has the same size. Avoid treating these as independent signals.
- Two-sided 95% Wilson bounds use one binary observation per distinct case. A case must pass every repeat for the end-to-end bound and answer every repeat for the availability bound. The conditional mandatory bound requires all delivered answers on a case to pass and excludes cases with no answers. These bounds describe consistent performance across repeats, not intervals for the pooled slot rates. Compare like-for-like window counts.
- P95 measures answer latency with timeouts right-censored. Require at least 20 combined answers and timeouts and identical nearest ranks under the earliest and latest possible timeout completions. A missing answer duration leaves p95 unknown. A null p95 cannot satisfy a strict deadline.
- Cost, estimated cost and quota totals are separate. One missing value leaves that total unknown.

These measurements grant no execution authority. Synthetic observations test the instrument and cannot qualify a provider.
