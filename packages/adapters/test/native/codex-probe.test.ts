/** Native integration checks for the pinned Codex CLI. Run via `pnpm test:native:codex`. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AssistantId, ProvisionedProfile, ProvisioningInput } from "@agent-plane/core";
import { CodexAdapter, codexSdkBinary, probeCodexProfile } from "../../src/index.js";
import { input } from "./profile-fixture.js";

const INSTRUCTIONS = "# Composed for Codex\n\nUse \"pnpm\", never npm.\n";

async function provisioned(adapter: CodexAdapter, value: ProvisioningInput): Promise<ProvisionedProfile> {
  return adapter.provision(await adapter.prepare(value));
}

const byName = (checks: { name: string; ok: boolean }[]) => Object.fromEntries(checks.map((c) => [c.name, c.ok]));

describe("probeCodexProfile against the pinned Codex binary", () => {
  it("passes for the profile's instructions and fails when the launch drifts from the bundle", async ({ onTestFinished }) => {
    const realCodex = codexSdkBinary();
    const root = mkdtempSync(join(tmpdir(), "native-codex-probe-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const adapter = new CodexAdapter("codex" as AssistantId, { probePromptInput: true, codex: { codexPathOverride: realCodex } });
    const profile = await provisioned(adapter, input(root, INSTRUCTIONS));
    const verification = await adapter.verify(profile);
    expect(verification.checks.filter((c) => !c.ok)).toEqual([]);
    expect(byName(verification.checks)).toMatchObject({ prompt_input_exit: true, prompt_input_output: true, prompt_input_instructions: true, prompt_input_bundle_text: true });

    const drifted: ProvisionedProfile = { ...profile, plan: { ...profile.plan, launch: { harness: "codex", config: { developer_instructions: "# Not the bundle\n" } } } };
    const checks = await probeCodexProfile(drifted, { codexPath: realCodex });
    expect(byName(checks)).toMatchObject({ prompt_input_exit: true, prompt_input_instructions: true, prompt_input_bundle_text: false });
  });
});
