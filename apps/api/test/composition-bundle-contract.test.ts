import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assembleBundle, BUNDLE_CONTRACT_DIR, computeBundleDigest, estimateTokens, fileDigest, MAX_BUNDLE_BYTES, validateBundleRequest, validateBundleResponse,
  type BundleRequest, type BundleResponse,
} from "../src/bundle-contract.js";
import {
  checkComposition, COMPOSITION_CONTRACT_DIR, COMPOSITION_SCHEMA_VERSION, validateAgentSpec, validateCompositionDecision,
  type AgentSpec, type CompositionDecision,
} from "../src/composition-contract.js";

const read = (dir: string, path: string): unknown => JSON.parse(readFileSync(join(dir, "fixtures", path), "utf8"));
const bundleFixture = (path: string) => read(BUNDLE_CONTRACT_DIR, path);
const compFixture = (path: string) => read(COMPOSITION_CONTRACT_DIR, path);
const errorsOf = (result: { ok: boolean; errors?: string[] }) => (result.ok ? "" : (result.errors ?? []).join("\n"));

describe("bundle contract v1 conformance fixtures", () => {
  for (const name of ["zero-asset", "two-skill"]) {
    it(`accepts valid/${name} and the response answers its request`, () => {
      const request = validateBundleRequest(bundleFixture(`valid/${name}.request.json`));
      expect(request).toMatchObject({ ok: true });
      const response = validateBundleResponse(bundleFixture(`valid/${name}.response.json`), (request as { value: BundleRequest }).value);
      expect(errorsOf(response)).toBe("");
    });
  }

  const expectations: Record<string, [validate: (body: unknown) => { ok: boolean; errors?: string[] }, reason: RegExp]> = {
    "absolute-relpath.response.json": [(b) => validateBundleResponse(b), /\/files\/0\/relPath must NOT be valid \[#\/\$defs\/notAbsolute\/not\]/],
    "dotdot-relpath.response.json": [(b) => validateBundleResponse(b), /\/files\/0\/relPath must NOT be valid \[#\/\$defs\/noDotSegment\/not\]/],
    "output-path.request.json": [validateBundleRequest, /^\/ must NOT have additional properties \(outputDir\)/m],
  };

  it("has an expectation for every invalid fixture", () => {
    expect(readdirSync(join(BUNDLE_CONTRACT_DIR, "fixtures/invalid")).sort()).toEqual(Object.keys(expectations).sort());
  });

  for (const [file, [validate, reason]] of Object.entries(expectations)) {
    it(`rejects invalid/${file} for the stated reason`, () => {
      const result = validate(bundleFixture(`invalid/${file}`));
      expect(result.ok).toBe(false);
      expect(errorsOf(result)).toMatch(reason);
    });
  }

  it("digests a fragment as the raw bytes of its source file", () => {
    const { file, digest } = bundleFixture("fragment-digest/expected.json") as { file: string; digest: string };
    const bytes = readFileSync(join(BUNDLE_CONTRACT_DIR, "fixtures/fragment-digest", file));
    expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(digest);
  });
});

describe("bundle contract v1 rules beyond the schema", () => {
  const request = bundleFixture("valid/two-skill.request.json") as BundleRequest;
  const bundle = bundleFixture("valid/two-skill.response.json") as BundleResponse;
  const mutate = (fn: (b: BundleResponse) => void) => {
    const copy = structuredClone(bundle);
    fn(copy);
    return errorsOf(validateBundleResponse(copy, request));
  };

  it("bundles the same input to the same bundleDigest, whatever the input order", () => {
    const rendered = bundle.files.map(({ relPath, content }) => ({ relPath, content }));
    const input = { request, compiler: bundle.manifest.compiler, included: bundle.manifest.included, excluded: bundle.manifest.excluded };
    const first = assembleBundle({ ...input, rendered });
    const second = assembleBundle({ ...input, rendered: [...rendered].reverse() });
    expect(second.manifest.bundleDigest).toBe(first.manifest.bundleDigest);
    expect(first).toEqual(bundle);
    expect(computeBundleDigest([...bundle.files].reverse())).toBe(bundle.manifest.bundleDigest);
  });

  it("rejects a stale bundleDigest, a wrong file digest and unsorted files", () => {
    expect(mutate((b) => { b.files[0]!.content += "x"; })).toMatch(/\/files\/0 digest does not match its content/);
    expect(mutate((b) => { b.manifest.bundleDigest = `sha256:${"0".repeat(64)}`; })).toMatch(/bundleDigest .* does not match/);
    expect(mutate((b) => { b.files.reverse(); })).toMatch(/\/files is not strictly sorted by relPath/);
  });

  it("narrows the allowlist per harness", () => {
    expect(mutate((b) => { b.files[2]!.relPath = "AGENTS.md"; })).toMatch(/AGENTS\.md is not allowed for harness claude-code/);
    const codex = { ...request, harness: "codex" as const };
    const result = validateBundleResponse({ ...bundle, manifest: { ...bundle.manifest, harness: "codex" } }, codex);
    expect(errorsOf(result)).toMatch(/\.claude\/skills\/example-review\/SKILL\.md is not allowed for harness codex/);
  });

  it("binds each Codex skill path to its reviewed installed id", () => {
    const render = (id: string, folder: string) => {
      const pin = { id, digest: fileDigest("skill") };
      const req = { ...request, harness: "codex" as const, fragments: [], memoryBundles: [], skills: [pin] };
      const relPath = ".claude/skills/" + folder + "/SKILL.md";
      const response = assembleBundle({
        request: req, compiler: bundle.manifest.compiler, rendered: [{relPath, content: "skill"}],
        included: [{kind: "skill", ref: id, digest: pin.digest, relPath, reason: "selected"}], excluded: [],
      });
      return validateBundleResponse(response, req).ok;
    };
    expect(render("installed.skill:diy", "diy")).toBe(true);
    expect(render("installed.skill:diy", "other")).toBe(false);
    expect(render("installed.skill:other", "other")).toBe(false);
    expect(render("installed.diy.server", "diy")).toBe(false);
  });

  it("rejects timestamps and absolute paths in content", () => {
    const withContent = (content: string) => mutate((b) => {
      b.files[1]!.content = content;
      b.files[1]!.digest = `sha256:${"0".repeat(64)}`;
    });
    expect(withContent("Generated 2026-10-05T10:00:00Z")).toMatch(/content contains a timestamp/);
    expect(withContent("See /home/example/notes.md")).toMatch(/content contains an absolute path/);
  });

  it("bounds the total size", () => {
    // Each file is under the per-file schema cap; together they are one byte over the total.
    const half = MAX_BUNDLE_BYTES / 2;
    const response = assembleBundle({
      request: { ...request, tokenBudget: 200000, model: { ...request.model, charsPerToken: 16 } },
      rendered: [
        { relPath: "CLAUDE.md", content: "a".repeat(half) },
        { relPath: ".claude/skills/example-review/SKILL.md", content: "b".repeat(half + 1) },
      ],
      compiler: bundle.manifest.compiler, included: bundle.manifest.included, excluded: bundle.manifest.excluded,
    });
    expect(errorsOf(validateBundleResponse(response))).toMatch(/exceeds 262144/);
  });

  it("requires the estimate to be recomputable and within budget", () => {
    expect(mutate((b) => { b.manifest.tokens.estimated += 1; })).toMatch(/estimated .* does not match/);
    const tight = { ...request, tokenBudget: 10 };
    const over = assembleBundle({
      request: tight, compiler: bundle.manifest.compiler, included: bundle.manifest.included, excluded: bundle.manifest.excluded,
      rendered: bundle.files.map(({ relPath, content }) => ({ relPath, content })),
    });
    expect(errorsOf(validateBundleResponse(over, tight))).toMatch(/exceeds budget 10/);
  });

  it("requires every requested input to be included or excluded exactly once", () => {
    expect(mutate((b) => { b.manifest.excluded = []; })).toMatch(/do not cover exactly the requested/);
    expect(mutate((b) => { b.manifest.excluded.push({ kind: "fragment", ref: "typescript-style", reason: "dup" }); })).toMatch(/more than once/);
  });

  it("renders skills only from the request, at the pinned digest", () => {
    // Codex round 1: a renderer must not be able to add a skill nobody selected.
    const rogue = "---\nname: unapproved\n---\n";
    const extra = { relPath: ".claude/skills/unapproved/SKILL.md", content: rogue, digest: `sha256:${"0".repeat(64)}` };
    expect(mutate((b) => { b.files.push(extra); b.files.sort((x, y) => (x.relPath < y.relPath ? -1 : 1)); }))
      .toMatch(/\.claude\/skills\/unapproved\/SKILL\.md is not named by an included skill/);
    expect(mutate((b) => { b.manifest.included.find((e) => e.kind === "skill")!.digest = `sha256:${"9".repeat(64)}`; }))
      .toMatch(/rendered sha256:9+, not the pinned/);
    expect(mutate((b) => { b.manifest.included = b.manifest.included.filter((e) => e.kind !== "skill"); }))
      .toMatch(/is not named by an included skill[\s\S]*do not cover exactly the requested/);
  });

  it("rejects an inline credential in rendered content", () => {
    expect(mutate((b) => {
      b.files[2]!.content += `\nexport API_KEY=${["fake", "value"].join("-")}\n`;
      b.files[2]!.digest = `sha256:${"0".repeat(64)}`;
    })).toMatch(/\/files\/2 content contains an inline credential/);
  });

  it("rejects quoted credential assignments in rendered content with correct digests", () => {
    // Review on 314450b: the shared guard missed token="...". The digests here are right, so the
    // secret rule is the only reason left to reject.
    const zeroRequest = bundleFixture("valid/zero-asset.request.json") as BundleRequest;
    const zeroBundle = bundleFixture("valid/zero-asset.response.json") as BundleResponse;
    for (const line of ['token="FAKE_REVIEW_VALUE"', "password = 'FAKE_REVIEW_VALUE'"]) {
      const response = assembleBundle({
        request: zeroRequest, compiler: zeroBundle.manifest.compiler,
        rendered: [{ relPath: "CLAUDE.md", content: `# context\n${line}\n` }],
        included: zeroBundle.manifest.included, excluded: zeroBundle.manifest.excluded,
      });
      expect(errorsOf(validateBundleResponse(response, zeroRequest)), line).toMatch(/\/files\/0 content contains an inline credential/);
    }
    const marker = assembleBundle({
      request: zeroRequest, compiler: zeroBundle.manifest.compiler,
      rendered: [{ relPath: "CLAUDE.md", content: '# context\ntoken="***"\n' }],
      included: zeroBundle.manifest.included, excluded: zeroBundle.manifest.excluded,
    });
    expect(errorsOf(validateBundleResponse(marker, zeroRequest))).toBe("");
  });

  it("renders an instruction file plus the 64 skills a request may select", () => {
    const skills = Array.from({ length: 64 }, (_, i) => ({ id: `claude-skills:s${String(i).padStart(2, "0")}`, digest: `sha256:${"2".repeat(64)}` }));
    const full: BundleRequest = { ...request, fragments: [], memoryBundles: [], skills, tokenBudget: 100000 };
    expect(validateBundleRequest(full)).toMatchObject({ ok: true });
    const response = assembleBundle({
      request: full, compiler: bundle.manifest.compiler,
      rendered: [{ relPath: "CLAUDE.md", content: "# context\n" }, ...skills.map((s, i) => ({ relPath: `.claude/skills/s${String(i).padStart(2, "0")}/SKILL.md`, content: "skill\n" }))],
      included: skills.map((s, i) => ({ kind: "skill" as const, ref: s.id, digest: s.digest, relPath: `.claude/skills/s${String(i).padStart(2, "0")}/SKILL.md`, reason: "selected" })),
      excluded: [],
    });
    expect(response.files).toHaveLength(65);
    expect(errorsOf(validateBundleResponse(response, full))).toBe("");
  });

  it("answers in the request's version", () => {
    expect(errorsOf(validateBundleResponse({ ...bundle, schemaVersion: "1.1" }, request))).toMatch(/does not answer request version 1.0/);
    const newer = { ...request, schemaVersion: "1.1" };
    const rendered = bundle.files.map(({ relPath, content }) => ({ relPath, content }));
    const assembled = assembleBundle({ request: newer, rendered, compiler: bundle.manifest.compiler, included: bundle.manifest.included, excluded: bundle.manifest.excluded });
    expect(assembled.schemaVersion).toBe("1.1");
  });

  it("rejects content with an unpaired surrogate and accepts a surrogate pair", () => {
    const withContent = (content: string) => mutate((b) => {
      b.files[0]!.content = content;
      b.files[0]!.digest = fileDigest(content);
      if (!/\p{Cs}/u.test(content)) b.manifest.bundleDigest = computeBundleDigest(b.files);
      b.manifest.tokens.estimated = estimateTokens(b.files, b.manifest.tokens.charsPerToken);
    });
    expect(withContent("# x \ud800")).toBe("/files/0 content contains an unpaired surrogate");
    expect(withContent("# x \udc00 y")).toMatch(/unpaired surrogate/);
    expect(withContent("# x \ud83d\ude00")).toBe("");
  });

  it("represents every request the request schema accepts (Codex round 2 bounds)", () => {
    const longId = `claude-skills:${"x".repeat(242)}`; // 256 characters, the registry assetId bound
    const big: BundleRequest = {
      ...request,
      fragments: Array.from({ length: 64 }, (_, i) => `f${String(i).padStart(2, "0")}`),
      memoryBundles: Array.from({ length: 64 }, (_, i) => ({ id: `m${String(i).padStart(2, "0")}`, digest: `sha256:${"d".repeat(64)}` })),
      skills: [{ id: longId, digest: `sha256:${"1".repeat(64)}` }],
    };
    expect(validateBundleRequest(big)).toMatchObject({ ok: true });
    const response = assembleBundle({
      request: big, compiler: bundle.manifest.compiler,
      rendered: [{ relPath: "CLAUDE.md", content: "# context\n" }, { relPath: ".claude/skills/long/SKILL.md", content: "skill\n" }],
      included: [
        ...big.fragments.map((ref) => ({ kind: "fragment" as const, ref, digest: `sha256:${"a".repeat(64)}`, reason: "requested" })),
        ...big.memoryBundles.map((m) => ({ kind: "memory_bundle" as const, ref: m.id, digest: m.digest, reason: "requested" })),
        { kind: "skill", ref: longId, digest: big.skills[0]!.digest, relPath: ".claude/skills/long/SKILL.md", reason: "selected" },
      ],
      excluded: [],
    });
    expect(errorsOf(validateBundleResponse(response, big))).toBe("");
  });

  it("rejects an unsorted request and an unknown request major", () => {
    expect(errorsOf(validateBundleRequest({ ...request, fragments: [...request.fragments].reverse() }))).toMatch(/\/fragments is not sorted/);
    expect(errorsOf(validateBundleRequest({ ...request, schemaVersion: "2.0" }))).toMatch(/unsupported schemaVersion "2.0"/);
    expect(errorsOf(validateBundleRequest({ ...request, schemaVersion: "1.1" }))).toMatch(/unsupported schemaVersion "1.1"/);
  });
});

describe("composition contract v1 conformance fixtures", () => {
  // Each composition fixture names the bundle fixture it was rendered with.
  for (const [name, bundleName] of [["zero-asset", "zero-asset"], ["two-skill", "two-skill"], ["general-read-only", "zero-asset"]] as const) {
    it(`accepts valid/${name}, and the spec, decision and bundle agree`, () => {
      const spec = validateAgentSpec(compFixture(`valid/${name}.agent-spec.json`));
      const decision = validateCompositionDecision(compFixture(`valid/${name}.decision.json`));
      expect(errorsOf(spec)).toBe("");
      expect(errorsOf(decision)).toBe("");
      const bundle = {
        request: bundleFixture(`valid/${bundleName}.request.json`) as BundleRequest,
        response: bundleFixture(`valid/${bundleName}.response.json`) as BundleResponse,
      };
      expect(checkComposition((spec as { value: AgentSpec }).value, (decision as { value: CompositionDecision }).value, bundle)).toEqual([]);
    });
  }

  it("zero optional assets is a valid, explained outcome", () => {
    const spec = compFixture("valid/zero-asset.agent-spec.json") as AgentSpec;
    const decision = compFixture("valid/zero-asset.decision.json") as CompositionDecision;
    expect([...spec.assets.skills, ...spec.assets.mcp_servers, ...spec.assets.subagents]).toEqual([]);
    const assets = decision.stages.find((s) => s.stage === "assets")!;
    expect(assets.chosen).toEqual([]);
    expect(assets.why).toMatch(/least-privilege/);
    expect(errorsOf(validateCompositionDecision({ ...decision, stages: decision.stages.map((s) => (s === assets ? { ...s, why: "" } : s)) }))).toMatch(/\/stages\/2\/why must NOT have fewer than 1 characters/);
  });

  const expectations: Record<string, RegExp> = {
    "inline-secret.agent-spec.json": /\/assets\/mcp_servers\/0\/secret_refs\/0 must be object \[.*registry-snapshot\.schema\.json#\/\$defs\/SecretRef\/type\]/,
    "asset-missing-digest.agent-spec.json": /\/assets\/skills\/0 must have required property 'digest'/,
    "mutable-asset-pointer.agent-spec.json": /\/assets\/skills\/0 must NOT have unevaluated properties \(version\)/,
    "general-read-only-at-1.0.agent-spec.json": /\/intent\/kind general requires schema_version 1\.1 or later; this spec is 1\.0\n\/policy\/permission read-only requires schema_version 1\.1/,
  };

  it("has an expectation for every invalid fixture", () => {
    expect(readdirSync(join(COMPOSITION_CONTRACT_DIR, "fixtures/invalid")).sort()).toEqual(Object.keys(expectations).sort());
  });

  for (const [file, reason] of Object.entries(expectations)) {
    it(`rejects invalid/${file} for the stated reason`, () => {
      const result = validateAgentSpec(compFixture(`invalid/${file}`));
      expect(result.ok).toBe(false);
      expect(errorsOf(result)).toMatch(reason);
    });
  }
});

describe("composition contract v1 rules beyond the schema", () => {
  const spec = compFixture("valid/two-skill.agent-spec.json") as AgentSpec;
  const decision = compFixture("valid/two-skill.decision.json") as CompositionDecision;
  const specErrors = (fn: (s: AgentSpec) => void) => {
    const copy = structuredClone(spec);
    fn(copy);
    return errorsOf(validateAgentSpec(copy));
  };

  it("requires an opt-in for an asset outside the allowlist, pinned to its digest", () => {
    expect(specErrors((s) => { delete s.assets.skills[1]!.opt_in; })).toMatch(/\/assets\/skills\/1 must have required property 'opt_in'/);
    expect(specErrors((s) => { s.assets.skills[1]!.opt_in!.digest = `sha256:${"9".repeat(64)}`; })).toMatch(/opt_in pins .* not the attached digest/);
  });

  it("never records ambient as the result of an isolated request", () => {
    expect(specErrors((s) => { s.provisioning.achieved = "ambient"; })).toMatch(/silent fallback/);
    expect(specErrors((s) => { s.provisioning = { requested: "ambient", achieved: "ambient" }; })).toBe("");
  });

  it("rejects unsorted assets and workspace paths", () => {
    expect(specErrors((s) => { s.assets.skills.reverse(); })).toMatch(/\/assets\/skills is not sorted/);
    expect(specErrors((s) => { (s.workspace as Record<string, unknown>).worktree = "/home/example/wt"; })).toMatch(/additional properties \(worktree\)/);
  });

  it("rejects a decision that chooses a filtered or unknown candidate, or skips a stage", () => {
    const withAssets = (patch: Partial<CompositionDecision["stages"][number]>) =>
      errorsOf(validateCompositionDecision({ ...decision, stages: decision.stages.map((s) => (s.stage === "assets" ? { ...s, ...patch } : s)) }));
    expect(withAssets({ chosen: ["claude-skills:unknown"] })).toMatch(/chose claude-skills:unknown, which is not a candidate/);
    expect(withAssets({ filters: [{ filter: "allowlist", removed: ["claude-skills:example-tests"], reason: "not allowlisted" }] }))
      .toMatch(/chose claude-skills:example-tests, which a filter removed/);
    expect(errorsOf(validateCompositionDecision({ ...decision, stages: [...decision.stages].reverse() }))).toMatch(/\/stages must be intent,/);
  });

  it("requires an override to start from candidates and end at the chosen outcome", () => {
    const assets = decision.stages.find((s) => s.stage === "assets")!;
    const withOverride = (override: CompositionDecision["stages"][number]["override"]) =>
      errorsOf(validateCompositionDecision({ ...decision, stages: decision.stages.map((s) => (s.stage === "assets" ? { ...s, override } : s)) }));
    const base = { actor: "operator", reason: "manual pick" };
    expect(withOverride({ ...base, from: ["non-candidate"], to: ["different-non-candidate"] })).toMatch(/override from non-candidate, which is not a candidate[\s\S]*override to does not match chosen/);
    expect(withOverride({ ...base, from: [], to: [...assets.chosen].reverse() })).toBe("");
    if (assets.chosen.length > 1) expect(withOverride({ ...base, from: [], to: [assets.chosen.join("\u0000")] })).toMatch(/override to does not match chosen/);
  });

  it("detects a spec whose assets or bundle disagree with its decision", () => {
    const zeroDecision = compFixture("valid/zero-asset.decision.json") as CompositionDecision;
    expect(checkComposition(spec, { ...zeroDecision, id: decision.id, composition_revision_id: spec.composition_revision_id }))
      .toContain("assets stage chose [] but the spec attaches [claude-skills:example-review, claude-skills:example-tests]");
    const other = {
      request: bundleFixture("valid/zero-asset.request.json") as BundleRequest,
      response: bundleFixture("valid/zero-asset.response.json") as BundleResponse,
    };
    expect(checkComposition(spec, decision, other)).toContain("context.bundle_digest does not match the bundle");
  });

  it("compares input digests across spec, decision and bundle", () => {
    // Codex round 1: ids matching is not enough; the revisions must match too.
    const bundle = {
      request: bundleFixture("valid/two-skill.request.json") as BundleRequest,
      response: bundleFixture("valid/two-skill.response.json") as BundleResponse,
    };
    const drifted = structuredClone(spec);
    drifted.context.memory_bundles[0]!.digest = `sha256:${"7".repeat(64)}`;
    const memoryErrors = checkComposition(drifted, decision, bundle).join("\n");
    expect(memoryErrors).toMatch(/memory bundles \(id and digest\) do not match/);

    const changedSkill = structuredClone(spec);
    changedSkill.assets.skills[0]!.digest = `sha256:${"8".repeat(64)}`;
    const skillErrors = checkComposition(changedSkill, decision, bundle).join("\n");
    expect(skillErrors).toMatch(/assets candidate claude-skills:example-review has digest sha256:1+, but sha256:8+ is attached/);
    expect(skillErrors).toMatch(/attached skill claude-skills:example-review was not rendered/);
  });

  it("rejects a bundle rendered for a different model than the spec selects", () => {
    // Review on 314450b: every document stays individually valid; only the model differs.
    const request = structuredClone(bundleFixture("valid/two-skill.request.json") as BundleRequest);
    request.model.id = "different-model";
    expect(validateBundleRequest(request)).toMatchObject({ ok: true });
    const response = bundleFixture("valid/two-skill.response.json") as BundleResponse;
    expect(checkComposition(spec, decision, { request, response }))
      .toContain(`bundle was rendered for model different-model, but the spec selects ${spec.model.primary.id}`);
  });

  it("records which policy revision authorized the composition", () => {
    const noRevision = structuredClone(spec) as unknown as { policy: { revision?: unknown } };
    delete noRevision.policy.revision;
    expect(errorsOf(validateAgentSpec(noRevision))).toMatch(/\/policy must have required property 'revision'/);
  });

  it("cannot finalize a revision whose bundle excluded an attached skill", () => {
    const request = bundleFixture("valid/two-skill.request.json") as BundleRequest;
    const response = structuredClone(bundleFixture("valid/two-skill.response.json") as BundleResponse);
    const tests = response.manifest.included.find((e) => e.ref === "claude-skills:example-tests")!;
    response.manifest.included = response.manifest.included.filter((e) => e !== tests);
    response.manifest.excluded.push({ kind: "skill", ref: tests.ref, reason: "over budget" });
    expect(checkComposition(spec, decision, { request, response })).toContain("attached skill claude-skills:example-tests was not rendered into the bundle");
  });

  it("writes 1.1, reads stored 1.0 and 1.1, and rejects a newer minor or another major", () => {
    expect(COMPOSITION_SCHEMA_VERSION).toBe("1.1");
    expect(spec.schema_version).toBe("1.0");
    expect(errorsOf(validateAgentSpec(spec))).toBe("");
    expect(errorsOf(validateCompositionDecision(decision))).toBe("");
    expect(errorsOf(validateAgentSpec({ ...spec, schema_version: "1.1" }))).toBe("");
    // "1.01" passes the minor comparison and then fails the schema pattern: refused either way.
    expect(errorsOf(validateAgentSpec({ ...spec, schema_version: "1.01" }))).toMatch(/\/schema_version must match pattern/);
    for (const version of ["1.2", "2.0", 1.1]) {
      expect(errorsOf(validateAgentSpec({ ...spec, schema_version: version }))).toMatch(/unsupported schema_version .*; reader supports 1\.1/);
      expect(errorsOf(validateCompositionDecision({ ...decision, schema_version: version }))).toMatch(/unsupported schema_version/);
    }
    expect(errorsOf(validateAgentSpec({ ...spec, schema_version: "1.2" }, "1.3"))).toBe("");
    // A reader pinned to 1.0 does not read a 1.1 spec, even one that uses no 1.1 value.
    expect(errorsOf(validateAgentSpec({ ...spec, schema_version: "1.1" }, "1.0"))).toMatch(/reader supports 1\.0/);
  });

  it("admits general and read-only from 1.1 on, each on its own", () => {
    const at = (version: string, patch: (s: AgentSpec) => void) => specErrors((s) => { s.schema_version = version; patch(s); });
    expect(at("1.0", (s) => { s.intent.kind = "general"; })).toMatch(/^\/intent\/kind general requires schema_version 1\.1 or later; this spec is 1\.0$/);
    expect(at("1.0", (s) => { s.policy.permission = "read-only"; })).toMatch(/^\/policy\/permission read-only requires schema_version 1\.1 or later; this spec is 1\.0$/);
    expect(at("1.1", (s) => { s.intent.kind = "general"; })).toBe("");
    expect(at("1.1", (s) => { s.policy.permission = "read-only"; })).toBe("");
    expect(at("1.1", (s) => { (s.intent as { kind: string }).kind = "chat"; })).toMatch(/\/intent\/kind must be equal to one of the allowed values/);
  });
});
