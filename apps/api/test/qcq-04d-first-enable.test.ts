/**
 * qcq-04d part 1 (review packet 2.8.2 step 3, owner rows): the first enabled boot, and every boot after a
 * regrouping, resolves each attempt that may have a provider running again, by whether it can produce a strong
 * exit proof. An owner with a `provider_unit` gets the account claim; an owner without one counts as occupancy
 * (`occupies_account`) and never holds a claim, so it can still settle with a weak proof. Every owner of an
 * account is counted before the barrier opens.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttemptStore, configureExitProofs, stopExitWatches } from "../src/modules/attempts.js";
import { FakeExitEvidence, setExitEvidence } from "../src/modules/exit-evidence.js";
import { enforcementEvidenceProblems, hostEnforcementProblems } from "../src/modules/accounts.js";
import { bootRig, type Rig } from "./helpers/composer-cockpit.js";
import { until } from "./helpers/wait.js";

let rig: Rig | undefined;
let evidence: FakeExitEvidence;
afterEach(async () => {
  if (rig) stopExitWatches(rig.db);
  await rig?.close();
  rig = undefined;
  vi.restoreAllMocks();
});

const GOAL = "Add a typed helper to the TypeScript parser module";
type Cfg = NonNullable<Rig["config"]["accounts"]>;
const declare = (limit: number, groups?: Cfg["groups"]): Cfg => ({ enforce: true, defaultLimit: null, maxInheritedKeys: 3,
  groups: groups ?? { acct: { provider: "fake", limit, members: [{ assistant: "fake-a", runAs: "plane" }, { assistant: "fake-c", runAs: "plane" }] } } });

/** A plane whose database was written with enforcement off; `enable` turns it on, as editing the config and restarting would. */
async function boot() {
  rig = await bootRig({ assistants: { "fake-a": { provider: "fake" }, "fake-c": { provider: "fake" } } });
  for (const id of ["fake-a", "fake-c"]) Object.defineProperty(rig.built.registry.adapter(id as never), "scopedSpawn", { value: true });
  evidence = new FakeExitEvidence();
  setExitEvidence(rig.db, evidence);
  configureExitProofs(rig.db, { watchMs: 5 });
  return rig;
}
const enable = (cfg: Cfg) => { rig!.config.accounts = cfg; };

type Attempt = { attempt_id: string; state: string; account_key: string | null; account_source: string; occupies_account: string | null; exit_proof: string | null; reason: string | null; candidate_slot: number };
const attempt = (id: string) => rig!.db.prepare("SELECT * FROM execution_attempts WHERE attempt_id = ?").get(id) as Attempt;
const claims = (id: string) => rig!.db.prepare("SELECT resource, units, released_at, release_reason FROM resource_claims WHERE attempt_id = ? ORDER BY claim_id").all(id) as { resource: string; units: number; released_at: string | null; release_reason: string | null }[];
const liveAccountClaims = () => rig!.db.prepare("SELECT attempt_id FROM resource_claims WHERE resource LIKE 'account:%' AND released_at IS NULL").all() as { attempt_id: string }[];
const requirements = (id: string) => rig!.db.prepare("SELECT resource FROM attempt_requirements WHERE attempt_id = ? AND resource LIKE 'account:%'").all(id) as { resource: string }[];
const reconcile = () => (rig!.built.scheduler as unknown as { reconcileOwnerAccounts(): void }).reconcileOwnerAccounts();
const claimedUnits = (resource: string) => (rig!.built.scheduler as unknown as { claimed(r: string): number }).claimed(resource);

/** A running attempt written before enforcement: `unit` is a Harness attempt in its cgroup, `pool` a Harness attempt with no unit (a pool-only start), `legacy` a legacy-path owner. */
function owner(assistantId: string, kind: "unit" | "pool" | "legacy", extra: { runAs?: "plane" | "agent" } = {}) {
  const taskId = rig!.built.tasks.create({ goal: GOAL }).taskId;
  rig!.built.tasks.transition(taskId, "ROUTING");
  rig!.built.tasks.transition(taskId, "RUNNING");
  const store = new AttemptStore(rig!.db);
  const a = rig!.db.transaction(() => store.createHeld({ taskId, kind: "direct", path: kind === "legacy" ? "legacy" : "harness", slot: 0, runAs: extra.runAs ?? "plane", assistantId, reason: "fixture: ran before enforcement" }))();
  const at = new Date().toISOString();
  rig!.db.prepare("UPDATE execution_attempts SET state = 'live', entered_at = ?, entered_boot_id = ?, provider_unit = ?, provider_unit_owner = ? WHERE attempt_id = ?")
    .run(at, evidence.bootId(), kind === "unit" ? `aos-att-${a.attempt_id}.scope` : null, kind === "unit" ? JSON.stringify({ uid: 1000 }) : null, a.attempt_id);
  return { taskId, attemptId: a.attempt_id };
}

describe("first enable by unit (packet 2.8.2 step 3)", () => {
  it("an owner with a provider unit gets the account claim, the requirement and the account key", async () => {
    await boot();
    const o = owner("fake-a", "unit");
    expect(claims(o.attemptId)).toEqual([]);
    enable(declare(1));
    reconcile();
    expect(attempt(o.attemptId)).toMatchObject({ account_key: "account:acct", account_source: "declared", occupies_account: null, state: "live" });
    expect(claims(o.attemptId)).toMatchObject([{ resource: "account:acct", units: 1, released_at: null }]);
    expect(requirements(o.attemptId)).toEqual([{ resource: "account:acct" }]);
    expect(claimedUnits("account:acct")).toBe(1);
  });

  it("an owner without a unit (a legacy start) is occupancy only: no claim, no account key, one unit on the account", async () => {
    await boot();
    const o = owner("fake-a", "legacy");
    enable(declare(1));
    reconcile();
    expect(attempt(o.attemptId)).toMatchObject({ account_key: null, account_source: "none", occupies_account: "account:acct" });
    expect(claims(o.attemptId)).toEqual([]);
    expect(requirements(o.attemptId)).toEqual([]);
    expect(claimedUnits("account:acct")).toBe(1);
    expect(rig!.built.scheduler.pools().find((p) => p.resource === "account:acct")).toMatchObject({ capacity: 1, claimedUnits: 1, availableUnits: 0 }); // the listing counts it
  });

  it("a waiter on the account at limit 1 does not start while the occupancy-only owner is open, and does once it settles", async () => {
    await boot();
    const o = owner("fake-a", "legacy");
    enable(declare(1));
    reconcile();
    const taskId = rig!.built.tasks.create({ goal: GOAL }).taskId;
    rig!.built.tasks.setMode(taskId, "compare");
    rig!.built.tasks.transition(taskId, "ROUTING");
    const opened = rig!.db.transaction(() => rig!.built.scheduler.openGroup(taskId, ["fake-a", "fake-c"].map((assistantId) => ({
      assistantId, path: "harness" as const, plan: { mode: "compare" as const, share: 2, worktree: null, routingDecisionRef: null } }))))();
    if (opened.outcome !== "opened") throw new Error("group not opened");
    expect(opened.slots.map((s) => s.state)).toEqual(["queued", "queued"]); // the account is full: the owner counts
    // The owner settles with the weak proof its kind allows (no CHECK or trigger error), and the account frees.
    await rig!.built.scheduler.reconcileOnBoot();
    expect(attempt(o.attemptId)).toMatchObject({ state: "settled", exit_proof: "boot_unverified" });
    expect(claimedUnits("account:acct")).toBe(0);
  });

  it("a regrouped member moves its claim: the old one is released and the new account's is inserted", async () => {
    await boot();
    const o = owner("fake-a", "unit");
    enable(declare(1));
    reconcile();
    expect(attempt(o.attemptId).account_key).toBe("account:acct");
    enable(declare(1, { other: { provider: "fake", limit: 1, members: [{ assistant: "fake-a", runAs: "plane" }] }, acct: { provider: "fake", limit: 1, members: [{ assistant: "fake-c", runAs: "plane" }] } }));
    reconcile();
    expect(attempt(o.attemptId)).toMatchObject({ account_key: "account:other", state: "live" });
    expect(claims(o.attemptId)).toMatchObject([{ resource: "account:acct", released_at: expect.any(String) }, { resource: "account:other", released_at: null }]);
    expect(requirements(o.attemptId)).toEqual([{ resource: "account:other" }]);
  });

  it("an unchanged declaration is left alone, so a second boot writes nothing", async () => {
    await boot();
    const o = owner("fake-a", "unit");
    enable(declare(1));
    reconcile();
    const before = claims(o.attemptId);
    reconcile();
    expect(claims(o.attemptId)).toEqual(before);
  });

  it("turning enforcement off releases the claim and clears occupancy", async () => {
    await boot();
    const u = owner("fake-a", "unit");
    const l = owner("fake-c", "legacy");
    enable(declare(2));
    reconcile();
    expect(liveAccountClaims()).toEqual([{ attempt_id: u.attemptId }]);
    expect(attempt(l.attemptId).occupies_account).toBe("account:acct");
    enable({ ...declare(2), enforce: false });
    reconcile();
    expect(liveAccountClaims()).toEqual([]);
    expect(attempt(u.attemptId)).toMatchObject({ account_key: null, account_source: "none" });
    expect(requirements(u.attemptId)).toEqual([]);
    expect(attempt(l.attemptId).occupies_account).toBeNull();
    expect(claimedUnits("account:acct")).toBe(0);
  });

  it("an owner that already holds an account claim is never turned into occupancy, and one with no declared account is untouched", async () => {
    await boot();
    const u = owner("fake-a", "unit");
    enable(declare(1));
    reconcile();
    const other = owner("fake-a", "legacy", { runAs: "agent" }); // (fake-a, agent) is in no group and defaultLimit is null
    reconcile();
    expect(attempt(u.attemptId).occupies_account).toBeNull();
    expect(attempt(other.attemptId)).toMatchObject({ account_key: null, occupies_account: null });
  });

  it("an owner that took an account claim but lost its unit stays on its claim and is not also counted as occupancy", async () => {
    await boot();
    const u = owner("fake-a", "unit");
    enable(declare(1));
    reconcile();
    rig!.db.prepare("UPDATE execution_attempts SET provider_unit = NULL WHERE attempt_id = ?").run(u.attemptId);
    reconcile();
    expect(attempt(u.attemptId)).toMatchObject({ account_key: "account:acct", occupies_account: null });
    expect(claimedUnits("account:acct")).toBe(1);
  });

  it("a Harness owner with no unit (a pool-only start) is occupancy only: no claim, no account key", async () => {
    await boot();
    const o = owner("fake-a", "pool");
    expect(attempt(o.attemptId)).toMatchObject({ provider_unit: null });
    enable(declare(1));
    reconcile();
    expect(attempt(o.attemptId)).toMatchObject({ account_key: null, account_source: "none", occupies_account: "account:acct" });
    expect(claims(o.attemptId)).toEqual([]);
    expect(requirements(o.attemptId)).toEqual([]);
    expect(claimedUnits("account:acct")).toBe(1);
    await rig!.built.scheduler.reconcileOnBoot(); // and it settles with the weak proof its kind allows, with no CHECK or trigger error
    expect(attempt(o.attemptId)).toMatchObject({ state: "settled", exit_proof: "boot_unverified" });
  });

  it("an owner whose key is unchanged but whose claim is gone gets the claim again", async () => {
    await boot();
    const o = owner("fake-a", "unit");
    enable(declare(1));
    reconcile();
    rig!.db.prepare("UPDATE resource_claims SET released_at = ?, release_reason = 'fixture: lost' WHERE attempt_id = ? AND released_at IS NULL").run(new Date().toISOString(), o.attemptId);
    expect(liveAccountClaims()).toEqual([]);
    reconcile();
    expect(liveAccountClaims()).toEqual([{ attempt_id: o.attemptId }]);
    expect(attempt(o.attemptId).account_key).toBe("account:acct");
  });

  it("a changed limit on the same account refreshes the stored config hash and keeps the claim", async () => {
    await boot();
    const o = owner("fake-a", "unit");
    enable(declare(1));
    reconcile();
    const before = attempt(o.attemptId) as Attempt & { account_config_hash: string | null };
    enable(declare(3));
    reconcile();
    const after = attempt(o.attemptId) as Attempt & { account_config_hash: string | null };
    expect(before.account_config_hash).toBeTruthy();
    expect(after.account_config_hash).not.toBe(before.account_config_hash);
    expect(liveAccountClaims()).toEqual([{ attempt_id: o.attemptId }]);
  });

  it("a held attempt is not occupancy, even if it carries the marker", async () => {
    await boot();
    const taskId = rig!.built.tasks.create({ goal: GOAL }).taskId;
    const store = new AttemptStore(rig!.db);
    const a = rig!.db.transaction(() => store.createHeld({ taskId, kind: "direct", path: "legacy", slot: 0, runAs: "plane", assistantId: "fake-a", reason: "fixture" }))();
    rig!.db.prepare("UPDATE execution_attempts SET occupies_account = 'account:acct' WHERE attempt_id = ?").run(a.attempt_id);
    enable(declare(1));
    expect(attempt(a.attempt_id).state).toBe("held");
    expect(claimedUnits("account:acct")).toBe(0);
  });

  it("the boot runs the owner reconcile once, before the sweep settles anything", async () => {
    await boot();
    owner("fake-a", "legacy");
    enable(declare(1));
    const calls: string[] = [];
    const reconcileOwners = vi.spyOn(AttemptStore.prototype, "reconcileOwners").mockImplementation(() => { calls.push("owners"); return { released: [], changed: [] }; });
    const settle = vi.spyOn(AttemptStore.prototype, "settleIdle").mockImplementation(function () { calls.push("sweep"); return []; });
    await rig!.built.scheduler.reconcileOnBoot();
    expect(calls.indexOf("owners")).toBe(0);
    expect(calls.indexOf("sweep")).toBeGreaterThan(0);
    settle.mockRestore(); reconcileOwners.mockRestore();
  });

  it("a full boot settles both kinds of owner without a CHECK or trigger error, and releases the claim", async () => {
    await boot();
    const u = owner("fake-a", "unit");
    const l = owner("fake-c", "legacy");
    enable(declare(2));
    await rig!.built.scheduler.reconcileOnBoot();
    expect(attempt(l.attemptId)).toMatchObject({ state: "settled", exit_proof: "boot_unverified" });
    await until(() => attempt(u.attemptId).state === "settled", "the unit owner to settle");
    expect(attempt(u.attemptId)).toMatchObject({ state: "settled", exit_proof: "unscoped_exit" }); // a strong proof, not the weak one
    expect(liveAccountClaims()).toEqual([]);
  });
});

describe("host evidence for enforcement (packet 2.2)", () => {
  const cfg = (over: Partial<Cfg> = {}): Cfg => ({ ...declare(1), ...over });
  const both = [{ id: "fake-a", scopedSpawn: true }, { id: "fake-c", scopedSpawn: true }];
  it("passes when every declared member has a scoped spawn and its lane has provider scopes", () => {
    expect(enforcementEvidenceProblems(cfg(), both, () => undefined)).toEqual([]);
  });
  it("is not asked when enforcement is off", () => {
    expect(enforcementEvidenceProblems({ ...cfg(), enforce: false }, [{ id: "fake-a", scopedSpawn: false }], () => "no manager")).toEqual([]);
  });
  it("names a member whose adapter cannot be scoped", () => {
    expect(enforcementEvidenceProblems(cfg(), [{ id: "fake-a", scopedSpawn: true }, { id: "fake-c", scopedSpawn: false }], () => undefined))
      .toEqual(["scheduling.accounts.groups.acct: fake-c (plane) has no scoped spawn, so its exit cannot be observed"]);
  });
  it("names a lane with no provider scopes once, not once per member", () => {
    expect(enforcementEvidenceProblems(cfg(), both, (lane) => (lane === "plane" ? "no systemd user manager" : undefined)))
      .toEqual(["scheduling.accounts.groups.acct: no provider scopes for the plane lane (no systemd user manager)"]);
  });
  it("with a defaultLimit every configured assistant needs evidence, not only the members", () => {
    const withDefault = cfg({ defaultLimit: 1 });
    expect(enforcementEvidenceProblems(withDefault, [...both, { id: "fake-x", scopedSpawn: false }], () => undefined))
      .toEqual(["scheduling.accounts.defaultLimit: fake-x (plane) has no scoped spawn, so its exit cannot be observed"]);
  });
  it("with a defaultLimit and an agent user, the agent lane needs provider scopes too", () => {
    const withDefault = cfg({ defaultLimit: 1, groups: {} });
    const agentless = (lane: "plane" | "agent") => (lane === "agent" ? "agent user has no systemd user manager" : undefined);
    expect(enforcementEvidenceProblems(withDefault, both, agentless, true))
      .toEqual(["scheduling.accounts.defaultLimit: no provider scopes for the agent lane (agent user has no systemd user manager)"]);
    expect(enforcementEvidenceProblems(withDefault, both, agentless, false)).toEqual([]); // no agent user: no agent-lane task exists
  });
  it("ignores a declared member that is not a configured assistant", () => {
    expect(enforcementEvidenceProblems(cfg(), [{ id: "fake-a", scopedSpawn: true }], () => undefined)).toEqual([]);
  });

  describe("against a built plane (what the entry runs)", () => {
    it("reads the adapters after init: no throw, no problems with scopes and a scoped adapter, and names an unscoped one", async () => {
      await boot();
      const registry = rig!.built.registry;
      const ok = { unavailable: () => undefined };
      expect(hostEnforcementProblems(declare(1), Object.keys(rig!.config.assistants), registry, ok, undefined)).toEqual([]);
      Object.defineProperty(registry.adapter("fake-c" as never), "scopedSpawn", { value: false });
      expect(hostEnforcementProblems(declare(1), Object.keys(rig!.config.assistants), registry, ok, undefined))
        .toEqual(["scheduling.accounts.groups.acct: fake-c (plane) has no scoped spawn, so its exit cannot be observed"]);
    });
    it("the entry passes the configured agent user through: defaultLimit names the agent lane with one, and asks nothing without", () => {
      const cfg = { enforce: true, defaultLimit: 1, maxInheritedKeys: 3, groups: {} };
      const registry = { adapter: () => ({ scopedSpawn: true }) };
      const noAgentScopes = { unavailable: (lane: "plane" | "agent") => (lane === "agent" ? "agent user has no systemd manager" : undefined) };
      expect(hostEnforcementProblems(cfg, ["fake-a"], registry, noAgentScopes, "aos-agent"))
        .toEqual(["scheduling.accounts.defaultLimit: no provider scopes for the agent lane (agent user has no systemd manager)"]);
      expect(hostEnforcementProblems(cfg, ["fake-a"], registry, noAgentScopes, undefined)).toEqual([]);
    });
    it("a group member on the agent lane with no agent user is a problem; enforcement off asks nothing", async () => {
      await boot();
      const cfg = declare(1, { acct: { provider: "fake", limit: 1, members: [{ assistant: "fake-a", runAs: "agent" }] } });
      const ok = { unavailable: () => undefined };
      expect(hostEnforcementProblems(cfg, ["fake-a"], rig!.built.registry, ok, undefined))
        .toEqual(["scheduling.accounts.groups.acct: no provider scopes for the agent lane (no agent user)"]);
      expect(hostEnforcementProblems({ ...cfg, enforce: false }, ["fake-a"], rig!.built.registry, ok, undefined)).toEqual([]);
    });
  });
});
