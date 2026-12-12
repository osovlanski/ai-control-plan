import { replayJointRoute, type JointRouteInput } from "../src/modules/operator-joint-routing.js";
import { jointFixture } from "./fixtures/operator-joint-routing.js";

const cases: Record<string, (input: JointRouteInput) => void> = {
  "cross-assistant": () => {},
  override: input => { input.intent.overrides = { assistantId: input.assistants[0]!.id, model: "opus" }; },
  quota: input => { input.assistants[1]!.manifest!.core.limits![0]!.usedPercent = 100; },
  "unsupported-effort": input => { input.observations[1]!.effortSource = "advertised"; },
  stale: input => { input.observations[1]!.expiresAt = new Date(++input.nowMs).toISOString(); },
  denied: input => {
    input.observations.push({ ...input.observations[1]!, source: "provider-denial", access: "denied", evidenceId: "denied" });
  },
  "cli-only": input => { input.observations[1]!.launch = "unknown"; },
  "no-eligible": input => { input.ownerApprovals.clear(); },
};

for (const [scenario, change] of Object.entries(cases)) {
  const input = jointFixture();
  change(input);
  const { mode, taskKind, incumbent, proposed, alternatives, exclusions } = replayJointRoute(input);
  const label = ({ target, effort }: NonNullable<typeof proposed>) =>
    `${target.assistantId}/${target.accountGroup}/${target.selector}/${effort ?? "default"}`;
  console.log(JSON.stringify({ scenario, mode, taskKind, incumbent: incumbent.chosen ?? null,
    proposed: proposed && label(proposed), alternatives: alternatives.map(label),
    exclusions: exclusions.map(e => [e.target.assistantId, e.reasons]) }));
}
