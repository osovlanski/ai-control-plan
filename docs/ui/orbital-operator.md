# Orbital operator console — visual language (UI v2 / V3)

**Conversational shell (2026-09-17):** [current architecture, audit, ownership and acceptance](agentic-os-ui-v3.md). Supersedes the historical three-tab navigation; existing kernel behavior is preserved.

V3 updates the shell, composer and composition described here. See the
[V3 audit, navigation decisions and visual evidence](agentic-os-ui-v3.md).

The Orbital board is the awareness layer of the Agentic OS operator UI; the
inspector is the precision layer. Everything the board draws is
derived from persisted K1–K3 kernel truth (`/api/tasks`, `/api/tasks/:id`,
`/api/scheduler/status`, `/api/assistants`, `/api/cooldowns`). The board never
invents state, and it never forecasts time.

## 1. Shell

| Region | Role |
|---|---|
| Left rail | System navigation: **Orbital** (board), **Intake** (new mission), **Agents** (assistant catalog). Same three screens as before; the routes did not change. |
| Top bar | Brand, workspace, and the **needs-you badge** — "N needs you · M running", counted from the plane's task stage (`needs-you`; `working` and `verifying`) through `useBoard()`. One click opens the one mission that needs you (or the one running), otherwise the grouped Overview. Scheduler armed / idle / disabled with due conditions and open dispatches, read from `/api/scheduler/status`, is the tooltip; it stays visible only as a warning when unreadable or disabled. |
| Overview header | The view switch **Orbit \| Processes**, and New mission, which opens Missions. Missions is the only place a mission is written. |

## 2. Orbit (since 2026-12-25)

One glass globe with up to eight missions on three rings around it, and one card that says what to do
next. It replaced both the Summary and the flat map. Nothing on it is decoration that looks like data.

| Part | Where |
|---|---|
| The scene: globe, rings, missions, names | `apps/web/src/board/Orbit.tsx` |
| Its maths: camera, ring points, frames, seats for the names | `apps/web/src/orbit-scene.ts` |
| States: ring, movement, chip groups | `apps/web/src/orbital.ts` (`ringOf`, `isMoving`, `pulseGroup`) |
| A mission's bead, in the scene and on its chip | `apps/web/src/board/Bead.tsx` |
| The page around it: chips, card, tools | `apps/web/src/OrbitalBoard.tsx` |
| The pictures and how they are made | `apps/web/src/assets/orbit/`, `apps/web/orbit/` |

**Ring = state group. Place on the ring = order.** Neither is a forecast.

| Ring | States | Why |
|---|---|---|
| Inner | `ROUTING`, `RUNNING`, `HANDING_OFF` | In motion, closest to the globe |
| Middle | `WAITING_RESOURCE`, `WAITING_INPUT`, `AWAITING_APPROVAL`, `LIMIT_PAUSED`, `CREATED` | Held: something must happen first |
| Outer | `COMPLETED`, `FAILED`, `CANCELLED` | Settled |

The globe is a picture, not live 3D: 48 frames of one full turn, rendered in Blender and drawn on a
canvas. There is no WebGL and no 3D library. The rings and missions are placed with the same camera
the frames were rendered with, so a mission really passes behind the glass. A still picture shows
first; the turn loads after it, a smaller one on phones, and not at all with data saver on.

Each mission is a real button, named `Select task: <goal> · <state>`.

| Truth | On Orbit |
|---|---|
| Running, routing, handing off | Green bead that travels its ring with a tail of light; the globe turns slowly |
| Needs a person | Larger amber bead with a slow beacon. It never travels |
| Stopped at a limit | Amber bead with a broken outline |
| Held by the scheduler | Blue bead with a thin outline |
| Not started | Clear bead |
| Runtime unknown | Clear bead with a question mark, never travelling |
| Completed / failed / cancelled | Grey with a check / red with a cross / clear with a dash, on the outer ring |
| Failed or missing read | Nothing moves, no counts are claimed, and the card says the snapshot is the last good one |

Every mission shows its name, outlined in its status colour. **Missions make way for names.** `arrange`
gives each one a seat: a place on its own ring, as near its own place as it can be, and a side for its
name, so that no name covers another name, a mission or the card. While work travels it looks 2.4
seconds ahead, and the others step aside in time. What needs you never ends up behind the globe. This
is layout, not state: a mission that steps aside has not started to run, and has no tail of light.
`orbit-scene.test.ts` holds it to eight missions, four widths, five turns and a minute of travel. If two
names still meet for a moment, the less important one waits. Long names end in "…"; the card has the
whole one.

- **Chips** count each status, filter the scene, and are its legend: each carries the same bead. A status with no missions has no chip.
- **The card** is the selected mission: its state, one next step, one action.
- **All missions** opens the full list with its search under the scene, and **Details** the inspector.
  Both are remembered in this browser.
- **Ambient** leaves the scene alone on the whole window. Escape goes back.
- A mission on the move holds still while the pointer or the keyboard is on it.
- Drag the scene, or focus it and use the left and right arrow keys, to turn it.
- The drawing loop runs only while something moves and the scene is on screen. With reduced motion
  nothing moves by itself, and dragging still turns it.

Agents and the models a router would choose are not on the scene. ACTUAL and SHADOW are read in the
inspector, in words, side by side: a solid edge for what runs, a dashed one for advice.

## 3. The inspector

Header: state badge, goal, task id, one-sentence reason. Then the **decision
strip** — *Decided* (run/route target), *Because* (`ruleFired`, or the wait
reason), *Next* (derived by `nextStep()` from the wait condition, scheduler
enablement and state). Then the tabs Demo A relies on: Execution, Decision,
Context, Schedule, Quota. Operator controls (Run now, replace wait, cancel)
stay in the Schedule tab.

Future sections (model intelligence, composition, attached skills/MCP/memory,
context pressure, dependency/schedule state) are listed under Context as
`Planned` with their milestone. They are not mocked.

## 4. Design tokens

- Environment: near-black blue base with two soft light sources and a grain
  layer, generated in CSS — no image.
- One accent (ion teal) for execution and selection; amber for human
  attention; slate for scheduler waits; orange for limits; lavender for
  handoffs; green for completion; red for failure.
- Type: IBM Plex Sans Variable for UI, IBM Plex Mono for identifiers, times and
  rules (OFL, bundled via `@fontsource`).

## 5. Reference captures

```bash
pnpm --filter @agent-plane/web visual
```

Boots the same deterministic in-process API as Demo A (`e2e/harness.ts`),
seeds one mission per state, and writes to
`apps/web/test-results/visual-*/`:
`1-desktop-active`, `2-desktop-quota-wait`, `3-desktop-needs-you`, `4-laptop`,
`5-mobile`, `6-desktop-reduced-motion`, `7-intake` (plus `-full` page variants).
The Demo A stills in `docs/demo/assets/` come from `pnpm demo:a`.

## PR #26 independent review corrections

The command entry describes its preview-before-run boundary. Intake invalidates
its recommendation after any goal, constraint, repository or profile edit;
starting always uses the currently previewed immutable intent. Earlier previews
remain unstarted missions in the register.

Task state and runtime state are separate. For RUNNING missions, the board reads
existing task detail and session endpoints in batches of at most six missions.
An effective AWAITING_APPROVAL run becomes a stationary amber attention body,
while the inspector retains the explanation that task state is RUNNING. Legacy
runs without durable sessions, and failed runtime reads, display Runtime unknown
without execution motion; they do not imply that approval is safe or absent.
CREATED missions count as ready to start, not as scheduler-owned waits. Only
WAITING_RESOURCE contributes to the scheduler-wait count. LIMIT_PAUSED alone does
not prove that the automatic wake budget was exhausted.

The scene admits at most eight missions. Selection has priority; All missions opens the complete
register. Attention and unfinished missions precede history. The desktop shell,
state colours, sphere and motion vocabulary are retained. Mobile command entry
and full task toolbars/tabs wrap within the viewport.

The browser harness now uses the server's existing Registry dependency injection
and public adapter method, without accessing its private map. The visual approval
is produced by the real Execution Harness using FakeAdapter, not a fabricated
session row. Browser time matches the injected kernel clock. Additional review
coverage lives in `apps/web/e2e/review.spec.ts`.

Session detail renders durable pending approvals with the existing Approve/Deny
command, including when the task was opened after the request arrived. This
closes the board → inspector → full controls → Sessions path without depending
on a live-only SSE approval event. Approval authorization and provider delivery
remain backend-owned and unchanged.
