import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runtimeConfigProblems, type AssistantId } from "@agent-plane/core";
import { codexSdkBinary } from "@agent-plane/adapters";
import { createAdapter } from "../src/modules/runtime-catalog.js";
import { probeCapability, probeVersion } from "../src/modules/capability-probe.js";

it("isolates the registry probe and SDK adapter from the interactive login and PATH binary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plane-home-"));
  try {
    vi.stubEnv("OPENAI_API_KEY", "FAKE-key-not-real");
    writeFileSync(join(dir, "codex"), "#!/bin/sh\necho FAKE-interactive-not-real", { mode: 0o700 });
    vi.stubEnv("PATH", dir + ":" + process.env.PATH);
    const options = { isolatedCodexHome: dir };
    expect(runtimeConfigProblems("c", "openai", options)).toEqual([]);
    expect(runtimeConfigProblems("c", "openai", { ...options, appServerInput: true })).not.toEqual([]);
    expect(runtimeConfigProblems("c", "openrouter", options)).not.toEqual([]);
    expect(runtimeConfigProblems("c", "openai", { isolatedCodexHome: "relative" })).not.toEqual([]);
    const adapter = createAdapter("c" as AssistantId, "openai", options, { sessionInputEnabled: true });
    expect((await adapter.describe()).core.auth.state).toBe("missing");
    const first = await probeCapability("openai", options);
    expect(first.version).toBe(await probeVersion(codexSdkBinary()));
    expect(first.version).not.toBe("unavailable");
    expect(first.authState).toBe("missing");
    writeFileSync(join(dir, "auth.json"), "FAKE-login-not-real", { mode: 0o600 });
    const second = await probeCapability("openai", options);
    expect(second.authState).toBe("ok");
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect(JSON.stringify(second)).not.toContain(dir);
    expect((await adapter.describe()).core.auth.account).toBe("codex-isolated-login");
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
});

it("keeps the profiled app-server exclusive and declares only the configured lane", async () => {
  const options = {profiledCodex:true};
  expect(runtimeConfigProblems("c","openai",options)).toEqual([]);
  for (const extra of [{appServerInput:true},{isolatedCodexHome:"/other"}]) {
    expect(runtimeConfigProblems("c","openai",{...options,...extra})).not.toEqual([]);
  }
  expect(runtimeConfigProblems("c","openrouter",options)).not.toEqual([]);
  const adapter = createAdapter("c" as AssistantId,"openai",options,{sessionInputEnabled:true});
  expect((await adapter.describe()).harness).toMatchObject({approvalRelay:true,provisioning:"full",agentUser:false});
});
