# Task status contract v1

Status: normative for task status v1 (API 2.43, design-ideas plan task U3,
`docs/agentic-os-design-ideas-plan.md`). It adds one field, `status`, to the two task reads that
already serve the task stage (`docs/contracts/task-stage-v1.md`): the `GET /api/tasks` rows and
`GET /api/tasks/:id`. It replaces the external-ideas plan's B1 (`lastActivity`).

The JSON Schema (draft 2020-12) `contracts/task-status/v1/task-status.schema.json` is the wire
authority. `deriveStatus` in `packages/core/src/task-status.ts` is the only implementation of the
wording below; `apps/api/src/modules/task-status.ts` only gathers its facts. The fixtures in
`contracts/task-status/v1/fixtures/` are run by the plane's tests.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## Why a status

The stage answers "where is this task" in five words. A person reading a list wants one more line:
what it is doing right now, or what exactly it waits on. Clients used to word that themselves from
`state` and generic stage labels (the Web's `NEXT_STEP` map), so the Web, the CLI and Cockpit said
different things about the same task. The status is that line, worded once by the plane from facts
it already holds.

## The `status` object

```text
status: { text, verb, object?, until?, tool?, since? }
```

| Field | Meaning |
| --- | --- |
| `text` | One short sentence. It never contains a clock time, a command line or event payload text. |
| `verb` | Closed set: `done`, `cancelled`, `failed`, `waiting-approval`, `waiting-input`, `limit`, `verifying`, `settling`, `running`, `working`, `starting`, `scheduled`, `waiting-dependency`, `queued`, `routing`, `handing-off`. |
| `object` | What the verb acts on, when known: `tests`, `checks`, `files`, a tool name, an assistant name, `2 missions`. |
| `until` | ISO time the wait is expected to end: the earliest quota blocker's `retryAt`, else the wait's `notBefore`. |
| `tool` | The tool involved, as the provider named it. |
| `since` | ISO time the current activity began: the open tool call, the approval request, the failure. |

**Times.** `text` is the same in every time zone. A client that wants "retrying at 14:05" formats
`until` itself in the viewer's zone and appends it. `until` and `since` are the stored timestamps,
unchanged.

**Redaction.** `text`, `object` and `tool` pass `redactText`, the rule set event summaries pass.
No tool input, command text, error message or stderr is ever copied into the status: an open shell
call reads "Running tests" or "Running checks" when its command matches a test or check runner, and
"Running a Bash command" otherwise; a failed call reads `<tool> failed: exit <n>` (or `: error`).

## Rules

The stage's rule picks the branch (`TASK_STAGE_RULES` order, so a status never disagrees with its
stage); the facts word it.

| Stage rule | Status |
| --- | --- |
| `terminal` | `Done` (COMPLETED), `Cancelled` (CANCELLED); FAILED reads the latest run's newest failure (`Bash failed: exit 1`, `Error: <kind>`) or `Failed`. |
| `awaiting-approval` | `Waiting for your approval: <tool>` (or without the tool), `since` = the request. |
| `limit-paused` | `<Assistant> at its limit, retrying after the reset` with `until`; `… needs you to continue` when the blocker is `intervention-required`; `Paused at a usage limit` with no blocker. |
| `waiting-input` | One fixed sentence per `pause_kind` (exhaustive; `limit` reads the limit line when a blocker exists). |
| `verification-running` | `Checking the work`. |
| `run-ended-unsettled` | `Settling the result`. |
| `live-run` | Newest tool event of the latest run: an open call reads `Running tests` / `Running checks` / `Reading files` / `Editing files` / `Searching the web` / `Running a subagent` / `Running <tool>`; a failure reads as for FAILED; otherwise `Working`. |
| `run-starting` | `Starting`. |
| `wait-condition` | By wait kind: `time` → `Scheduled` with `until`; `quota` → the limit line; `dependency` → `Waiting for N missions to finish`; `resource` → `Queued behind N missions` when the pool queue has N ahead, else `Waiting for a free slot`. |
| `no-run` | `Choosing an agent` (ROUTING), `Handing off` (HANDING_OFF), else `Queued`. |

The assistant name is the registry provider's brand (`anthropic` → Claude, `openai` → Codex,
`cursor`, `bedrock`, `openrouter`), else the assistant id.

## Inputs and cost

The status uses only: the task state, the stage, `tasks.pause_kind`, the latest wait condition
(served as `wait` on the same read), the pool queue position (the same scheduler read the detail
serves as `resourceWait`), the assistants' providers, and from the task's **latest run** (newest
`started_at`) only its newest tool / error event and its newest `approval.requested` among the last
500 events. The tool name of a completed or failed call comes from its `tool.started` with the same
`toolUseId` in that window.

The list read makes one events query for all tasks, using the `(run_id, seq)` index only
(`EXPLAIN QUERY PLAN` is pinned by `apps/api/test/task-status.test.ts` on 500 seeded tasks).
COMPLETED and CANCELLED tasks are not looked up. The queue position is read only for tasks waiting
on a resource pool.

## Where it is served, and where it is not

- `GET /api/tasks` (`tasks.read`): every row adds `status`.
- `GET /api/tasks/:id` (`tasks.read`): adds `status` (null only for a task with no stage).
- **Not** on the SSE `state` frame (a client re-reads the task when a frame arrives).
- **Not** on the public mission listener: its projection is an allowlist and stays unchanged.
- **Not** in MCP `get_task`: its projection is an allowlist and stays unchanged.
- The notifier does not read it.

## Rules for clients

- A client MUST show `status.text` as the plane's words and MUST NOT re-derive it from `state`.
- A client MUST tolerate an unknown `verb` from a newer minor (fall back to `text`). A new verb or
  rule is a minor bump of this contract and of the API.
- The field is additive; a client older than 2.43 ignores it. On an older plane a client keeps its
  own fallback wording.
- Cockpit vendors `contracts/task-stage/v1` pinned by SHA. This contract lives in its own directory,
  so the vendored copy is unchanged; Cockpit sees `status` only after it vendors
  `contracts/task-status/v1`.

## Versioning

`status` arrived in API 2.43. The schema's `$id` carries `v1`; removing a verb or re-meaning one is
a v2 and a major API bump.
