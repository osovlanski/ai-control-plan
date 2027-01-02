# Combined routing replay

Run `cd eval && node --import tsx routing/replay.mts`. This reads 24 synthetic goals in 12 paired families, eight each in English, Hebrew and mixed script. It rejects exact reuse of the 60 size calibration goals. The author wrote the coding tag candidate and fixtures together. They are development checks. Independent multilingual validation still needs unseen examples with separate labels.

The optional argument is a local JSONL file with one record per recorded answer. Each record has the exact `key` and `goal`, a `level` from the five-level size question and a Boolean `highStakes`. Missing answers use words. The replay makes no provider calls and does not read credentials.

The comparison covers the first choice under one frozen snapshot. Claude has Opus and Sonnet, the default is Opus, both are eligible, no pin is supplied, the clear trial is off and K13 is advisory. The extra native-only snapshot assumes a full profile, budget, catalog, authentication, workspace and permissions apart from the reviewed MCP call. A hold means that the specified tool cannot be called there.

| Policy | What the replay measures |
| --- | --- |
| A | Strongest eligible Claude selector |
| B | Middle tier first, counting hard families routed there. Escalation requires a recorded failed check |
| C | Production size rules with optional recorded judgments |
| D | Size and reviewed tool compatibility, including the native-only alternative. No historical advantage is assumed |

The script leaves outcomes null. Compare completion, latency and spend only on matched revision, permissions, model, effort, context and checks. Use the API's model results report to collect root totals including failures, retries, reviews and CI repairs. Add classifier cost once per actual call. Keep incomplete totals unknown. Divide all cohort spend by independently accepted roots. Report family-level disagreements and avoid treating two translations as independent samples.

## Release gates

1. Prove approval and quota refusal, request supersession and restart with fake providers. Record the deployed configuration separately.
2. Validate size rows alone with a control, exact account catalog, delivered effort and confirmed served model. Keep the clear rule off and K13 advisory.
3. Start the Claude trial only after the queue and handoff tests pass. Review the first ten missions, stop on a blocking mismatch, and retain the existing fourth-miss stop. Test the project-checks cohort separately.
4. Use independently labeled data before authorizing Jev traffic. Run shadow within the approved cap, then a separate applied cohort with clear off. Drill a switch back to off with an occupied account.
5. Qualify automatic native selection separately on the plane and restricted lanes. Check login, sandbox, tool approvals, network, identity, quota and cleanup before live use.
6. Add one interaction per canary with a concurrent control. Stop on a lost pin, approval, claim or repeated start. Roll back the latest switch, revalidate the queue and retain evidence.
