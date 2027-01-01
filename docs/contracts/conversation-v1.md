# Conversation contract v1

Status: normative for conversation v1 (API 2.42, migration 066, chat phase 1 of
`docs/agentic-os-chat-send-plan.md`, owner answers D4a and D5a, 2026-12-16). It lets a chat in
Missions continue after a mission finishes: each new message becomes a new mission in the same
thread.

The JSON Schemas (draft 2020-12) `contracts/conversation/v1/conversation.schema.json` and
`contracts/conversation/v1/conversation-list.schema.json` are the wire authority for the two reads.
`apps/api/src/modules/conversations.ts` is the only implementation of the rules below.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## Why a conversation

A finished mission cannot take input: the session-input contract rejects a message to a completed
session. So a chat needs a container above missions. That container is a conversation, a sequence
of peer missions. It is not the subtask link (migration 063). A subtask is decomposition under a
parent that limits and budgets its children. A follow-up is a peer that those budgets must not
count, so the two links never mix.

## Identity

A conversation is named by its first mission, the root. The root's `conversation_id` stays NULL,
and every follow-up stores the root's id. So every task is already a one-mission conversation, and
no back-fill exists.

- The link and the digest are written once, at creation, and never change (database triggers).
- A follow-up MUST NOT be a root: the stored id always names a mission whose own id is NULL.
- A subtask MUST NOT join or root a conversation.

## Creating a follow-up

`POST /api/tasks` accepts `conversationId`, the id of any mission in the thread. The plane answers
with `conversationId` set to the root's id. All other create rules are unchanged: the same grants,
idempotency, proposal and repository checks.

| Case | Answer |
| --- | --- |
| Not a non-empty string of at most 128 characters | 400 `invalid_input` |
| Names no mission | 404 `conversation_not_found` |
| Names a subtask | 409 `subtask_not_conversation` |
| Sent to `POST /api/tasks/:id/subtasks` | 400 `invalid_input` |
| From a narrow credential on the local listener (the MCP service) | 403 `narrow_credential`, as for any field outside its list. The remote web listener may send it. |

`conversationId` is part of the idempotency fingerprint after it resolves to the root. A replay
under the same key returns the first answer, and a key reused for a different thread answers 409
`idempotency_conflict`.

## The digest

In the same transaction as the insert, the plane builds a digest of the earlier missions and stores
it on the new task (`conversation_digest`). For the newest five missions, newest last, it holds:

- the mission id and state;
- the agent of the mission's latest run, or of the kept one when two agents did the same mission;
- the branch;
- the goal (at most 300 characters);
- the agent's last message on that run (at most 600 characters).

Older missions are counted, not quoted. Every value is redacted with the default rules, the whole
digest is capped at 4,000 characters, and it MUST NOT contain a host path or a transcript.

The plane adds the digest to the follow-up's first prompt, after the request, marked as context.
The browser never assembles it.

## Routing a follow-up

A follow-up routes with `preferSame` set to the agent of the newest earlier mission in the thread
that ran (the rule K11 uses). The preference applies only among candidates that pass every hard
filter. A per-message override (`overrides.assistantId`) still wins, and a K11 continuation of the
same task is the stronger fact when both exist. The routing explanation adds:

```text
conversationContinuation: { conversationId, previousTaskId, previousAssistantId,
  preferSameSatisfied: boolean, changedBecause?: string }
```

`changedBecause` is `you asked for <id>` for an override, or the previous agent's filter failures.
The field is absent when the task is a root or nothing in the thread ran yet.

## Reads

Both need `tasks.read`. Neither is part of the public mission listener's projection, which answers
404.

- `GET /api/conversations?limit=&before=` lists threads with at least one follow-up. Order is most
  recently active first (the newest `updated_at` among the follow-ups). `limit` is 1 to 100,
  default 20. `next` is the `before` value for the next page, or null. Each row has
  `conversationId`, `title` (the root goal, at most 120 characters), `missionCount` and
  `lastActivityAt`.
- `GET /api/conversations/:id` takes any mission id in the thread and answers the root's id. It
  lists the missions root first, then follow-ups in creation order, at most 200, with `truncated`
  saying when the cap was hit. Each mission has `taskId`, `goal`, `state`, `assistantId` (latest
  run's agent, or null), `createdAt` and `updatedAt`. Unknown id: 404 `conversation_not_found`.

`GET /api/tasks/:id` adds `conversationId` (null on a root) and `conversationDigest` (null on a
root).

## Not in v1

- A provider-neutral message log for cross-agent handoff (phase 4, v1.1).
- Live follow-ups into a running session (phase 2, session input).
- Cockpit does not consume this contract, so nothing is re-vendored. MCP `create_task` may add
  `conversationId` later as an additive mcp-tools change.
