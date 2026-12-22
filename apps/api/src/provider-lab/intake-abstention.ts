import { classifyTaskV1, TASK_KINDS, type TaskKind } from "@agent-plane/core";
import { hasHebrewGeneralGoal, TASK_SHADOW_GOAL_LIMIT } from "../modules/task-shadow-eligibility.js";
import { development } from "./intake-development.js";
import { fitKinds } from "./intake-linear.js";
import { training } from "./intake-training.js";

interface Example { id: string; goal: string; expected: TaskKind }

export const devCases = TASK_KINDS.flatMap(expected => development[expected].map((goal, i) =>
  ({ id: `dev-${expected}-${i + 1}`, goal, expected })));

export function predictions(cases: Example[], model: Pick<ReturnType<typeof fitKinds>, "score"> = fitKinds(training)) {
  return cases.map(({ id, goal, expected }) => {
    const rules = classifyTaskV1(goal);
    const eligible = goal.length <= TASK_SHADOW_GOAL_LIMIT && hasHebrewGeneralGoal(goal, rules);
    const { kind, margin } = eligible ? model.score(goal) : { kind: rules, margin: 0 };
    return { id, expected, rules, eligible, kind, margin };
  });
}

type Row = ReturnType<typeof predictions>[number];

export function decide(row: Row, minimum: number) {
  return row.eligible && row.margin > 0 && row.margin >= minimum ? row.kind : row.rules;
}

export function assess(rows: Row[], minimum: number) {
  const overrides = rows.filter(r => decide(r, minimum) !== r.rules);
  const gains = overrides.filter(r => r.kind === r.expected).map(r => r.id);
  const losses = overrides.filter(r => r.rules === r.expected).map(r => r.id);
  const baseline = rows.filter(r => r.rules === r.expected).length;
  return {
    minimum, baseline, total: rows.length, eligible: rows.filter(r => r.eligible).length,
    overrides: overrides.length, withheld: rows.filter(r => r.kind !== r.rules).length - overrides.length,
    gains, losses, correct: baseline + gains.length - losses.length,
  };
}

// Select without taking any regression inputs. A rules-only candidate
// guarantees an option when no finite cutoff avoids all new errors.
export function selectThreshold(model = fitKinds(training)) {
  const rows = predictions(devCases, model);
  const grid = [...Array.from({ length: 21 }, (_, i) => i / 10), Infinity];
  const sweep = grid.map(t => assess(rows, t));
  const selected = sweep.filter(s => !s.losses.length).sort((a, b) =>
    b.correct - a.correct || a.overrides - b.overrides || a.minimum - b.minimum)[0]!;
  return { sweep, selected };
}
