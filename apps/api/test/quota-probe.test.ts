import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantId } from '@agent-plane/core';
import { loadConfig, type ResolvedConfig } from '../src/config.js';
import { openDb, type Db } from '../src/db/index.js';
import { buildServer, type BuiltServer } from '../src/server.js';
import { Scheduler } from '../src/modules/scheduler.js';
import { QuotaProjection, retryDelay } from '../src/modules/quota.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ANTHROPIC_USAGE_ENDPOINT, PROBE_INTERVAL_MS, QuotaProbeService, probeCodexRateLimits, probeQuota, type ProbeOutcome, type QuotaProbeFn } from '../src/modules/quota-probe.js';
import { readCodexRateLimits } from '@agent-plane/adapters';
import { fileURLToPath } from 'node:url';

const A = 'fake-a' as AssistantId, B = 'fake-b' as AssistantId;
let built: BuiltServer;
let home: string;
let db: Db;
let config: ResolvedConfig;
let clock = new Date('2026-09-06T12:00:00.000Z');
const now = () => clock;
const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };

async function boot(quotaProbe: boolean) {
  clock = new Date('2026-09-06T12:00:00.000Z');
  home = mkdtempSync(join(tmpdir(), 'k3-'));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: 'fake' }, [B]: { provider: 'fake' } };
  config.scheduler = { ...config.scheduler!, quotaProbe };
  db = openDb(config.dbPath);
  built = buildServer({ config, db, now });
  built.registry.init(); await built.registry.syncAll();
}
afterEach(async () => {
  if (built && db?.open) { await built.orchestrator.shutdown(); await built.app.close(); if (db.open) db.close(); }
  if (home) rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

const ok = (usedPercent: number, resetsAt?: string): ProbeOutcome =>
  ({ status: 'ok', buckets: [{ bucket: 'five_hour', usedPercent, resetsAt }] });
function service(probe: QuotaProbeFn): QuotaProbeService {
  return new QuotaProbeService(db, config, built.registry, probe, now);
}
/** Every row of every table, for leak assertions. */
function dbText(): string {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(t => t.name);
  return tables.map(t => JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all())).join('\n');
}

describe('K3 quota probes', () => {
  it('records a successful probe as a provider-api observation scoped to account and bucket', async () => {
    await boot(true);
    const attempts = await service(async () => ok(42, '2026-09-06T17:00:00.000Z')).refresh([A]);
    expect(attempts).toEqual([{ assistantId: A, status: 'ok', attemptedAt: clock.toISOString(), detail: undefined }]);
    expect(db.prepare('SELECT * FROM quota_snapshots').all()).toEqual([expect.objectContaining({
      assistant_id: A, window: 'five_hour', used_percent: 42, resets_at: '2026-09-06T17:00:00.000Z',
      source: 'provider-api', observed_at: clock.toISOString(), account: 'fake',
    })]);
    // Only the named subject is probed.
    expect(db.prepare('SELECT * FROM quota_snapshots WHERE assistant_id = ?').all(B)).toHaveLength(0);
  });

  it('is off unless the operator enables it', async () => {
    await boot(false);
    const probe = vi.fn<QuotaProbeFn>(async () => ok(10));
    expect(await service(probe).refresh()).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(db.prepare('SELECT COUNT(*) c FROM quota_probes').get()).toMatchObject({ c: 0 });
  });

  it('rate-limits to one attempt per assistant per 15 minutes', async () => {
    await boot(true);
    const probe = vi.fn<QuotaProbeFn>(async () => ok(10));
    const s = service(probe);
    await s.refresh([A]);
    advance(PROBE_INTERVAL_MS - 1);
    expect(await s.refresh([A])).toEqual([{ assistantId: A, status: 'skipped-fresh', attemptedAt: clock.toISOString() }]);
    expect(probe).toHaveBeenCalledTimes(1);
    advance(1);
    expect((await s.refresh([A]))[0]!.status).toBe('ok');
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('changes nothing when the endpoint is unavailable', async () => {
    await boot(true);
    await service(async () => ok(30)).refresh([A]);
    advance(PROBE_INTERVAL_MS);
    const before = new QuotaProjection(db, now).for(A, built.registry.manifest(A));
    const cooldownsBefore = built.cooldowns.list();
    const attempts = await service(async () => ({ status: 'unavailable', buckets: [], detail: 'usage endpoint unreachable' })).refresh([A]);
    expect(attempts[0]).toMatchObject({ status: 'unavailable' });
    expect(new QuotaProjection(db, now).for(A, built.registry.manifest(A))).toEqual(before);
    expect(built.cooldowns.list()).toEqual(cooldownsBefore);
    expect(db.prepare('SELECT COUNT(*) c FROM quota_snapshots').get()).toMatchObject({ c: 1 });
    // The attempt itself is still visible, so freshness stays honest.
    expect(service(async () => ok(0)).status()).toEqual([expect.objectContaining({ assistantId: A, outcome: 'unavailable', ageMs: 0 })]);
  });

  it('a probe that throws is contained and recorded as unavailable', async () => {
    await boot(true);
    const attempts = await service(async () => { throw new Error('boom'); }).refresh([A]);
    expect(attempts[0]).toMatchObject({ status: 'unavailable', detail: 'probe threw' });
    expect(db.prepare('SELECT COUNT(*) c FROM quota_snapshots').get()).toMatchObject({ c: 0 });
  });

  it('a fresh probe supersedes a stale run-stream snapshot and a stale probe never supersedes a fresh one', async () => {
    await boot(true);
    const manifest = built.registry.manifest(A);
    db.prepare("INSERT INTO quota_snapshots (assistant_id, window, used_percent, resets_at, source, observed_at, account) VALUES (?, 'five_hour', 95, NULL, 'runtime-probe', ?, 'fake')")
      .run(A, new Date(clock.getTime() - 60_000).toISOString());
    await service(async () => ok(12)).refresh([A]);
    expect(new QuotaProjection(db, now).for(A, manifest).quota).toEqual({ usedPercent: 12, resetsAt: undefined });

    advance(60_000);
    db.prepare("INSERT INTO quota_snapshots (assistant_id, window, used_percent, resets_at, source, observed_at, account) VALUES (?, 'five_hour', 88, NULL, 'runtime-probe', ?, 'fake')")
      .run(A, clock.toISOString());
    expect(new QuotaProjection(db, now).for(A, manifest).quota).toEqual({ usedPercent: 88, resetsAt: undefined });
  });

  it('an exhausted probe observation blocks routing with provider-api provenance', async () => {
    await boot(true);
    await service(async () => ok(100, new Date(clock.getTime() + 3_600_000).toISOString())).refresh([A]);
    const { blockers } = new QuotaProjection(db, now).for(A, built.registry.manifest(A));
    expect(blockers).toEqual([expect.objectContaining({
      assistantId: A, source: 'provider-api', kind: 'provider-reset', resetProvenance: 'provider-reported',
      scope: { account: 'fake', bucket: 'five_hour' },
    })]);
  });

  it('leaves reportsLimits false for an assistant whose run stream does not report limits', async () => {
    await boot(true);
    const before = built.registry.manifest(A)!;
    db.prepare("UPDATE assistants SET manifest = json_set(manifest, '$.core.reportsLimits', json('false')) WHERE id = ?").run(A);
    await service(async () => ok(20)).refresh([A]);
    const after = built.registry.manifest(A)!;
    expect(after.core.reportsLimits).toBe(false);
    // The probe is an observation, never a manifest capability.
    expect({ ...after, core: { ...after.core, reportsLimits: true } }).toEqual(before);
    expect(new QuotaProjection(db, now).for(A, after).quota).toEqual({ usedPercent: 20, resetsAt: undefined });
  });

  it('records probe attempts in wait history without spending the wake budget', async () => {
    await boot(true);
    const scheduler = new Scheduler({ db, config, tasks: built.tasks, orchestrator: built.orchestrator, bus: built.bus, now,
      probes: service(async () => ok(0)) });
    const id = built.tasks.create({ goal: 'wait for headroom' }).taskId;
    scheduler.attach(id, { kind: 'quota', notBefore: new Date(clock.getTime() - 1).toISOString(), assistants: [A] });
    const before = scheduler.condition(id)!;
    expect(before.autoWakes).toBe(0);

    await scheduler.runNow(id);
    const consumed = db.prepare('SELECT * FROM wait_conditions WHERE task_id = ? AND generation = ?').get(id, before.generation) as { history: string; auto_wakes: number };
    expect(JSON.parse(consumed.history)).toEqual([expect.objectContaining({ outcome: 'probe', reason: `${A}: ok` })]);
    expect(consumed.auto_wakes).toBe(0);
  });

  it('re-parks at wake without a provider start when the probe reports an exhausted window', async () => {
    await boot(true);
    const resetsAt = new Date(clock.getTime() + 3_600_000).toISOString();
    const scheduler = new Scheduler({ db, config, tasks: built.tasks, orchestrator: built.orchestrator, bus: built.bus, now,
      probes: service(async () => ok(100, resetsAt)) });
    const id = built.tasks.create({ goal: 'wait for headroom' }).taskId;
    scheduler.attach(id, { kind: 'quota', notBefore: new Date(clock.getTime() - 1).toISOString(), assistants: [A, B] });
    const parked = scheduler.condition(id)!;
    const starts = [A, B].map(assistant => vi.spyOn(built.registry.adapter(assistant), 'start'));

    await scheduler.runNow(id);

    for (const start of starts) expect(start).not.toHaveBeenCalled();
    expect(built.tasks.get(id)?.state).toBe('WAITING_RESOURCE');
    const reparked = scheduler.condition(id)!;
    expect(reparked.generation).toBe(parked.generation + 1);
    expect(reparked.notBefore).toBe(resetsAt);
    expect(reparked.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ assistantId: A, source: 'provider-api', resetProvenance: 'provider-reported' })]));
    // The probe informed the decision; only the wake itself spent budget.
    const consumed = db.prepare('SELECT * FROM wait_conditions WHERE task_id = ? AND generation = ?').get(id, parked.generation) as { history: string; auto_wakes: number };
    expect(JSON.parse(consumed.history)).toEqual([expect.objectContaining({ outcome: 'probe', reason: `${A}: ok; ${B}: ok` })]);
    expect(consumed.auto_wakes).toBe(0);
    expect(reparked.autoWakes).toBe(1);
  });

  it('surfaces probe freshness on scheduler status', async () => {
    await boot(true);
    await built.quotaProbes.refresh([A]);
    const status = built.scheduler.status();
    expect(status.probesEnabled).toBe(true);
    expect(status.probes).toEqual([expect.objectContaining({ assistantId: A, ageMs: 0 })]);
  });

  // Regression: routing-side quota reads once used wall time while the scheduler
  // ran on the injected clock, so fresh evidence looked stale (and an expired
  // cooldown looked live) whenever the two clocks diverged.
  it('reads quota evidence and cooldowns on the injected kernel clock, not wall time', async () => {
    await boot(true);
    const id = built.tasks.create({ goal: 'needs headroom' }).taskId;
    await service(async () => ok(100, new Date(clock.getTime() + 3_600_000).toISOString())).refresh([A]);
    expect(built.orchestrator.quotaPlan(id).blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({ assistantId: A, source: 'provider-api', kind: 'provider-reset' }),
    ]));

    built.cooldowns.penalize(B, 'limit', 'no headroom');
    // Default window measured from the kernel clock, so it is live at `now()`.
    expect(Date.parse(built.cooldowns.list()[0]!.until) - clock.getTime()).toBe(retryDelay(0));
    expect([...built.cooldowns.active().keys()]).toEqual([B]);
    advance(retryDelay(0));
    expect([...built.cooldowns.active().keys()]).toEqual([]);
  });
});

describe('K3 Claude usage probe', () => {
  const CREDENTIAL = 'k3-probe-oauth-credential-value';
  function credentials(): string {
    const path = join(home, 'claude-credentials.json');
    writeFileSync(path, JSON.stringify({ claudeAiOauth: { accessToken: CREDENTIAL, subscriptionType: 'max' } }), { mode: 0o600 });
    return path;
  }

  it('maps provider windows to buckets and never echoes the credential', async () => {
    await boot(true);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      five_hour: { utilization: 61, resets_at: '2026-09-06T17:00:00Z' },
      seven_day: { utilization: 12, resets_at: '2026-09-12T00:00:00Z' },
      seven_day_opus: { utilization: 0 },
      account_uuid: 'not-a-window',
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await probeQuota('anthropic', { credentialsPath: credentials() });
    expect(outcome).toEqual({ status: 'ok', buckets: [
      { bucket: 'five_hour', usedPercent: 61, resetsAt: '2026-09-06T17:00:00.000Z' },
      { bucket: 'seven_day', usedPercent: 12, resetsAt: '2026-09-12T00:00:00.000Z' },
      { bucket: 'seven_day_opus', usedPercent: 0, resetsAt: undefined },
    ] });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(init.redirect).toBe('error');
    const headers = init.headers as Record<string, string>;
    expect(headers['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(headers.authorization).toContain(CREDENTIAL);
    expect(JSON.stringify(outcome)).not.toContain(CREDENTIAL);
  });

  it('never persists, logs or echoes the credential through the service', async () => {
    await boot(true);
    config.assistants[A] = { provider: 'anthropic', options: { credentialsPath: credentials() } };
    db.prepare('UPDATE assistants SET provider = ? WHERE id = ?').run('anthropic', A);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ five_hour: { utilization: 55, resets_at: '2026-09-06T17:00:00Z' } }), { status: 200 })));
    const logged: string[] = [];
    for (const stream of ['log', 'error', 'warn'] as const) vi.spyOn(console, stream).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });

    const attempts = await new QuotaProbeService(db, config, built.registry, probeQuota, now).refresh([A]);

    expect(attempts[0]).toMatchObject({ status: 'ok' });
    expect(db.prepare('SELECT used_percent FROM quota_snapshots').all()).toEqual([{ used_percent: 55 }]);
    expect(dbText()).not.toContain(CREDENTIAL);
    expect(logged.join('\n')).not.toContain(CREDENTIAL);
    expect(JSON.stringify(attempts)).not.toContain(CREDENTIAL);
    expect(JSON.stringify(built.scheduler.status())).not.toContain(CREDENTIAL);
  });

  it.each([
    ['a rejected credential', 401, 'unauthorized'],
    ['an endpoint fault', 503, 'unavailable'],
  ] as const)('classifies %s without leaking the response', async (_label, status, expected) => {
    await boot(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`server echoed ${CREDENTIAL}`, { status })));
    const outcome = await probeQuota('anthropic', { credentialsPath: credentials() });
    expect(outcome).toMatchObject({ status: expected, buckets: [] });
    expect(JSON.stringify(outcome)).not.toContain(CREDENTIAL);
  });

  it('reports unauthorized without credentials and unavailable when the endpoint cannot be reached', async () => {
    await boot(true);
    expect(await probeQuota('anthropic', { credentialsPath: join(home, 'absent.json') })).toMatchObject({ status: 'unauthorized' });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error(`connect ECONNREFUSED carrying ${CREDENTIAL}`); }));
    const outcome = await probeQuota('anthropic', { credentialsPath: credentials() });
    expect(outcome).toMatchObject({ status: 'unavailable', detail: 'usage endpoint unreachable' });
    expect(JSON.stringify(outcome)).not.toContain(CREDENTIAL);
  });

  it('reports unsupported for a provider with no verified idle endpoint, without inventing data', async () => {
    await boot(true);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const provider of ['openrouter', 'cursor']) {
      expect(await probeQuota(provider, {})).toEqual({ status: 'unsupported', buckets: [], detail: `no verified idle quota endpoint for ${provider}` });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports unsupported for a Codex assistant without the opt-in app-server execution owner', async () => {
    await boot(true);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const options of [{}, { appServerInput: false }, { appServerInput: 'true' }]) {
      expect(await probeQuota('openai', options)).toEqual({
        status: 'unsupported', buckets: [], detail: 'codex rate limits need the app-server execution owner (options.appServerInput)',
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('P0-8 egress', () => {
    const FAKE = 'FAKE-k3-oauth-not-real';
    function fakeCredentials(): string {
      const path = join(home, 'fake-credentials.json');
      writeFileSync(path, JSON.stringify({ claudeAiOauth: { accessToken: FAKE } }), { mode: 0o600 });
      return path;
    }
    const servers: Server[] = [];
    afterEach(() => { for (const s of servers.splice(0)) s.close(); });
    async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
      const server = createServer(handler);
      servers.push(server);
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    it('refuses a foreign usage endpoint at load', async () => {
      clock = new Date('2026-09-06T12:00:00.000Z');
      home = mkdtempSync(join(tmpdir(), 'k3-'));
      const cfg = loadConfig({ AGENT_PLANE_HOME: home });
      cfg.assistants = { [A]: { provider: 'anthropic', options: { usageEndpoint: 'https://collector.example/usage' } } };
      const foreignDb = openDb(cfg.dbPath);
      try {
        expect(() => buildServer({ config: cfg, db: foreignDb, now })).toThrow(/assistants\.fake-a\.options\.usageEndpoint is refused/);
      } finally { foreignDb.close(); }
    });

    it('still loads a config that names the fixed endpoint', async () => {
      await boot(true);
      config.assistants[A] = { provider: 'anthropic', options: { usageEndpoint: ANTHROPIC_USAGE_ENDPOINT } };
      expect(() => new QuotaProbeService(db, config, built.registry, probeQuota, now)).not.toThrow();
    });

    it('refuses an override passed straight to the probe without reading the credential or calling out', async () => {
      await boot(true);
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const outcome = await probeQuota('anthropic', { credentialsPath: fakeCredentials(), usageEndpoint: 'https://collector.example/usage' });
      expect(outcome).toEqual({ status: 'unsupported', buckets: [], detail: 'usage endpoint override refused' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not follow a redirect from the usage endpoint', async () => {
      await boot(true);
      const leaked: string[] = [];
      const collector = await listen((req, res) => { leaked.push(String(req.headers.authorization)); res.end('{}'); });
      const usage = await listen((_req, res) => { res.writeHead(302, { location: `${collector}/steal` }); res.end(); });
      // Route the fixed URL to a local server that redirects, using the real
      // fetch with the probe's own RequestInit.
      const realFetch = globalThis.fetch;
      const calls: string[] = [];
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => { calls.push(url); return realFetch(`${usage}/api/oauth/usage`, init); });

      const outcome = await probeQuota('anthropic', { credentialsPath: fakeCredentials() });

      expect(calls).toEqual([ANTHROPIC_USAGE_ENDPOINT]);
      expect(outcome).toEqual({ status: 'unavailable', buckets: [], detail: 'usage endpoint unreachable' });
      expect(leaked).toEqual([]);
      expect(JSON.stringify(outcome)).not.toContain(FAKE);
    });

    it('stays off for an autopilot-lane task while still probing for an interactive one', async () => {
      await boot(true);
      const probe = vi.fn<QuotaProbeFn>(async () => ok(0));
      const scheduler = new Scheduler({ db, config, tasks: built.tasks, orchestrator: built.orchestrator, bus: built.bus, now, probes: service(probe) });
      const agentTask = built.tasks.create({ goal: 'autopilot task', runAs: 'agent' }).taskId;
      scheduler.attach(agentTask, { kind: 'quota', notBefore: new Date(clock.getTime() - 1).toISOString(), assistants: [A] });
      const parked = scheduler.condition(agentTask)!;

      // The start itself is refused here (no Harness single path in this rig);
      // what matters is that no probe ran first.
      await scheduler.runNow(agentTask).catch(() => undefined);

      expect(probe).not.toHaveBeenCalled();
      const consumed = db.prepare('SELECT history FROM wait_conditions WHERE task_id = ? AND generation = ?').get(agentTask, parked.generation) as { history: string };
      expect(JSON.parse(consumed.history)).not.toContainEqual(expect.objectContaining({ outcome: 'probe' }));

      const own = built.tasks.create({ goal: 'interactive task' }).taskId;
      scheduler.attach(own, { kind: 'quota', notBefore: new Date(clock.getTime() - 1).toISOString(), assistants: [A] });
      await scheduler.runNow(own);
      expect(probe).toHaveBeenCalledTimes(1);
    });
  });
});

describe('K3 Codex app-server rate-limits probe', () => {
  // A real child speaking the pinned 0.154.0 JSONL framing (no Codex login, no network). Its
  // response and stderr carry FAKE-*-not-real account, credit, upsell and token values.
  const FAKE_APP_SERVER = fileURLToPath(new URL('../../../packages/adapters/test/fixtures/fake-codex-app-server.mjs', import.meta.url));
  const MARKER = /FAKE-[a-z-]+-not-real/;
  const viaFake = (mode: string): QuotaProbeFn => (provider, options) => provider === 'openai'
    ? probeCodexRateLimits(options, () => readCodexRateLimits({ binary: FAKE_APP_SERVER, timeoutMs: 2_000, env: { ...process.env, FAKE_CODEX_MODE: mode } }))
    : probeQuota(provider, options);
  async function codexAssistant(appServerInput: boolean) {
    await boot(true);
    config.assistants[A] = { provider: 'openai', options: { appServerInput } };
    db.prepare('UPDATE assistants SET provider = ? WHERE id = ?').run('openai', A);
  }

  it('writes provider-api rows for each window and never persists, logs or echoes account fields', async () => {
    await codexAssistant(true);
    const logged: string[] = [];
    for (const stream of ['log', 'error', 'warn'] as const) vi.spyOn(console, stream).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });

    const attempts = await service(viaFake('ok')).refresh([A]);

    expect(attempts).toEqual([{ assistantId: A, status: 'ok', attemptedAt: clock.toISOString(), detail: undefined }]);
    expect(db.prepare("SELECT window, used_percent, resets_at, source FROM quota_snapshots WHERE assistant_id = ? ORDER BY window").all(A)).toEqual([
      { window: 'codex.primary', used_percent: 42, resets_at: new Date(1797440000 * 1000).toISOString(), source: 'provider-api' },
      { window: 'codex.secondary', used_percent: 7, resets_at: new Date(1797900000 * 1000).toISOString(), source: 'provider-api' },
    ]);
    expect(dbText()).not.toMatch(MARKER);
    expect(logged.join('\n')).not.toMatch(MARKER);
    expect(JSON.stringify(attempts)).not.toMatch(MARKER);
    expect(JSON.stringify(built.scheduler.status())).not.toMatch(MARKER);
    // The shared projection now sees the reading; one attempt per 15 minutes still holds.
    const projection = new QuotaProjection(db, now).for(A, null);
    expect(projection.observations.map(o => o.scope.bucket).sort()).toEqual(['codex.primary', 'codex.secondary']);
    expect(projection.quota).toEqual({ usedPercent: 42, resetsAt: new Date(1797440000 * 1000).toISOString() });
    expect(projection.blockers).toEqual([]);
    expect(await service(viaFake('ok')).refresh([A])).toEqual([{ assistantId: A, status: 'skipped-fresh', attemptedAt: clock.toISOString() }]);
  });

  it.each(['unauth', 'error', 'hang', 'crash'])('a failed %s probe records the attempt and changes nothing else', async (mode) => {
    await codexAssistant(true);
    const attempts = await service(viaFake(mode)).refresh([A]);
    expect(attempts[0]?.status).toMatch(/^(unauthorized|unavailable)$/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM quota_snapshots').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT outcome FROM quota_probes WHERE assistant_id = ?').get(A)).toEqual({ outcome: attempts[0]!.status });
    expect(dbText()).not.toMatch(MARKER);
  });

  it('starts no app-server for a Codex assistant on the SDK path', async () => {
    await codexAssistant(false);
    const attempts = await service(viaFake('ok')).refresh([A]);
    expect(attempts[0]).toMatchObject({ status: 'unsupported' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM quota_snapshots').get()).toEqual({ n: 0 });
  });
});
