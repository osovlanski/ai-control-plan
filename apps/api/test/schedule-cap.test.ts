/**
 * C6: `schedules.maxFiresPerDay`, a daily cap on the tasks user schedules start.
 *
 * Injected clock and explicit `tick()` calls only: no sleep, no real cron timer, no provider.
 * The default workspace is `personal`, whose scheduling timezone is Asia/Jerusalem (UTC+2 in
 * January), so the cap's calendar day turns over at 22:00Z.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantId, ScheduleInput } from '@agent-plane/core';
import { loadConfig, schedulesConfigProblems, type ResolvedConfig } from '../src/config.js';
import { migrate, openDb, type Db } from '../src/db/index.js';
import { buildServer, type BuiltServer } from '../src/server.js';
import { Scheduler } from '../src/modules/scheduler.js';
import { checkConfig } from '../src/bin/config-check.js';

let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer;
let instant = Date.parse('2030-01-01T00:00:00Z');
const now = () => new Date(instant);
const A = 'fake-a' as AssistantId;
const flush = () => new Promise(resolve => setImmediate(resolve));

async function boot(cap?: number) {
  home = mkdtempSync(join(tmpdir(), 'c6-'));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { [A]: { provider: 'fake' } };
  if (cap !== undefined) config.schedules = { maxFiresPerDay: cap };
  db = openDb(config.dbPath); built = buildServer({ config, db, now });
  built.registry.init(); await built.registry.syncAll();
}
function scheduler(onDb: Db = db, server: BuiltServer = built) {
  return new Scheduler({ db: onDb, config, tasks: server.tasks, orchestrator: server.orchestrator, bus: server.bus, now });
}
function at(iso: string) { instant = Date.parse(iso); }
const hourly = (goal: string, extra: Partial<ScheduleInput> = {}): ScheduleInput => ({ goal, cron: '0 * * * *', timezone: 'UTC', ...extra });
/** Every task the schedules made so far is finished, so the next occurrence is not an overlap. */
function finishAll() { db.prepare("UPDATE tasks SET state = 'COMPLETED'").run(); }
function outcomes(s: Scheduler, id: string) { return s.schedules.occurrences(id).map(o => [o.occurrenceAt, o.outcome]).reverse(); }
function taskCount() { return (db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n; }

afterEach(async () => {
  vi.useRealTimers();
  if (built && db?.open) { await built.orchestrator.shutdown(); await built.app.close(); }
  if (db?.open) db.close();
  if (home) rmSync(home, { recursive: true, force: true });
  instant = Date.parse('2030-01-01T00:00:00Z');
  vi.restoreAllMocks();
});

describe('C6 daily cap on scheduled runs', () => {
  it('without the key nothing is capped (behaviour before C6)', async () => {
    await boot(); const s = scheduler();
    at('2030-01-01T09:59:00Z');
    const a = s.schedules.create(hourly('a')); const b = s.schedules.create(hourly('b'));
    for (const h of ['10', '11', '12']) { at(`2030-01-01T${h}:00:00Z`); await s.tick(); finishAll(); }
    expect(outcomes(s, a.scheduleId).map(o => o[1])).toEqual(['created', 'created', 'created']);
    expect(outcomes(s, b.scheduleId).map(o => o[1])).toEqual(['created', 'created', 'created']);
  });

  it('counts across every user schedule, skips with skipped-cap, and resets at the operator day boundary', async () => {
    await boot(3); const s = scheduler();
    at('2030-01-01T19:59:00Z');
    const a = s.schedules.create(hourly('a')); const b = s.schedules.create(hourly('b'));
    const sys = s.schedules.create(hourly('housekeeping', { kind: 'system' }));
    at('2030-01-01T20:00:00Z'); await s.tick(); finishAll();   // a, b: 2 of 3
    at('2030-01-01T21:00:00Z'); await s.tick(); finishAll();   // one of a/b gets the 3rd, the other is capped
    const tasksAtCap = taskCount();
    // 22:00Z is 00:00 in Jerusalem: a new day, so the count starts again.
    at('2030-01-01T22:00:00Z'); await s.tick(); finishAll();
    const user21 = [...outcomes(s, a.scheduleId), ...outcomes(s, b.scheduleId)].filter(o => o[0] === '2030-01-01T21:00:00.000Z').map(o => o[1]).sort();
    expect(user21).toEqual(['created', 'skipped-cap']);
    for (const id of [a.scheduleId, b.scheduleId]) {
      expect(outcomes(s, id).find(o => o[0] === '2030-01-01T20:00:00.000Z')?.[1]).toBe('created');
      expect(outcomes(s, id).find(o => o[0] === '2030-01-01T22:00:00.000Z')?.[1]).toBe('created');
    }
    // A system schedule is never counted or capped.
    expect(outcomes(s, sys.scheduleId).map(o => o[1])).toEqual(['created', 'created', 'created']);
    // The capped occurrence made no task: 3 user + 2 system by 21:00Z.
    expect(tasksAtCap).toBe(5);
    const capped = s.schedules.occurrences(a.scheduleId).concat(s.schedules.occurrences(b.scheduleId)).find(o => o.outcome === 'skipped-cap')!;
    expect(capped.taskId).toBeUndefined();
    // The schedule still advances past the capped occurrence.
    expect(s.schedules.get(a.scheduleId)!.nextFireAt).toBe('2030-01-01T23:00:00.000Z');
  });

  it('uses scheduling.timezone for the day: in UTC the same 22:00Z run is still capped', async () => {
    await boot(1); config.scheduling = { ...config.scheduling!, timezone: 'UTC' }; const s = scheduler();
    at('2030-01-01T20:59:00Z');
    const a = s.schedules.create(hourly('a'));
    at('2030-01-01T21:00:00Z'); await s.tick(); finishAll();
    at('2030-01-01T22:00:00Z'); await s.tick(); finishAll();
    at('2030-01-01T23:00:00Z'); await s.tick(); finishAll();
    at('2030-01-02T00:00:00Z'); await s.tick(); finishAll();
    expect(outcomes(s, a.scheduleId).map(o => o[1])).toEqual(['created', 'skipped-cap', 'skipped-cap', 'created']);
  });

  it('a queued occurrence whose turn comes after the cap is used is recorded skipped-cap, keeps its queue provenance, and starts nothing', async () => {
    await boot(1); const s = scheduler();
    at('2030-01-01T09:59:00Z');
    const q = s.schedules.create(hourly('queued one', { overlap: 'queue' }));
    at('2030-01-01T10:00:00Z'); await s.tick();
    const first = s.schedules.occurrences(q.scheduleId)[0]!;
    expect(first.outcome).toBe('created');
    db.prepare("UPDATE tasks SET state = 'RUNNING' WHERE id = ?").run(first.taskId);
    at('2030-01-01T11:00:00Z'); await s.tick();
    expect(s.schedules.occurrences(q.scheduleId)[0]).toMatchObject({ occurrenceAt: '2030-01-01T11:00:00.000Z', outcome: 'queued' });
    const before = taskCount();
    built.tasks.transition(first.taskId!, 'COMPLETED'); await flush();
    s.schedules.drain();
    const row = db.prepare("SELECT outcome, queued_at, intent_json, task_id, promoted_at FROM schedule_occurrences WHERE schedule_id = ? AND occurrence_at = '2030-01-01T11:00:00.000Z'")
      .get(q.scheduleId) as { outcome: string; queued_at: string | null; intent_json: string | null; task_id: string | null; promoted_at: string | null };
    expect(row).toMatchObject({ outcome: 'skipped-cap', task_id: null, promoted_at: null });
    expect(row.queued_at).not.toBeNull();
    expect(row.intent_json).not.toBeNull();
    expect(taskCount()).toBe(before);
    expect(s.schedules.get(q.scheduleId)!.queuedCount).toBe(0);
  });

  it('a restart does not reset or double-count: the count comes from schedule_occurrences', async () => {
    await boot(2); const s = scheduler();
    at('2030-01-01T09:59:00Z');
    const a = s.schedules.create(hourly('a'));
    at('2030-01-01T10:00:00Z'); await s.tick(); finishAll();
    at('2030-01-01T11:00:00Z'); await s.tick(); finishAll();
    // Cold restart: a new connection and a new service composition over the same DB file.
    const cold = openDb(config.dbPath);
    const server = buildServer({ config, db: cold, now });
    server.registry.init(); await server.registry.syncAll();
    const restarted = scheduler(cold, server);
    at('2030-01-01T12:00:00Z'); await restarted.tick();
    // A duplicate tick for the same instant records nothing new.
    await restarted.tick();
    expect(outcomes(restarted, a.scheduleId)).toEqual([
      ['2030-01-01T10:00:00.000Z', 'created'], ['2030-01-01T11:00:00.000Z', 'created'], ['2030-01-01T12:00:00.000Z', 'skipped-cap'],
    ]);
    await server.orchestrator.shutdown(); await server.app.close(); cold.close();
  });

  it('reports a bad value: problems list, loadConfig and pnpm config:check', () => {
    expect(schedulesConfigProblems(undefined)).toEqual([]);
    expect(schedulesConfigProblems({ maxFiresPerDay: 5 })).toEqual([]);
    expect(schedulesConfigProblems({ maxFiresPerDay: 0 })[0]).toMatch(/schedules\.maxFiresPerDay must be a positive integer/);
    expect(schedulesConfigProblems({ maxFiresPerDay: 2.5 })).toHaveLength(1);
    expect(schedulesConfigProblems({ maxFiresPerDay: '3' })).toHaveLength(1);
    expect(schedulesConfigProblems({ maxFirePerDay: 3 })).toEqual(['schedules.maxFirePerDay is not a known key']);
    expect(schedulesConfigProblems([1])).toEqual(['schedules must be a mapping']);

    home = mkdtempSync(join(tmpdir(), 'c6cfg-'));
    const dir = join(home, 'personal'); mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, 'config.yaml');
    writeFileSync(path, 'workspace: personal\nschedules:\n  maxFiresPerDay: 0\n');
    expect(() => loadConfig({ AGENT_PLANE_HOME: home, AGENT_PLANE_WORKSPACE: 'personal' })).toThrow(/schedules\.maxFiresPerDay must be a positive integer/);
    const checked = checkConfig(path);
    expect(checked.ok).toBe(false);
    expect(checked.problems.join('\n')).toMatch(/schedules\.maxFiresPerDay must be a positive integer/);

    writeFileSync(path, 'workspace: personal\nschedules:\n  maxFiresPerDay: 4\n');
    expect(loadConfig({ AGENT_PLANE_HOME: home, AGENT_PLANE_WORKSPACE: 'personal' }, { checkOnly: true }).schedules).toEqual({ maxFiresPerDay: 4 });
  });

  it('migration 067 carries every existing occurrence across unchanged and accepts skipped-cap only without a task', () => {
    home = mkdtempSync(join(tmpdir(), 'c6m-'));
    const migrations = join(home, 'migrations'); mkdirSync(migrations);
    const source = join(import.meta.dirname, '../src/db/migrations');
    const files = readdirSync(source).filter(f => /^\d+_.+\.sql$/.test(f)).sort();
    for (const f of files.filter(f => f < '067_')) copyFileSync(join(source, f), join(migrations, f));
    const old = new Database(join(home, 'db.sqlite'));
    old.pragma('foreign_keys = ON');
    migrate(old, migrations);
    old.prepare(`INSERT INTO tasks (id, goal, state, profile, envelope, intent_json, created_at, updated_at)
      VALUES ('t1','g','COMPLETED','auto','{}','{}','2029-01-01T00:00:00.000Z','2029-01-01T00:00:00.000Z'),
             ('t2','g','COMPLETED','auto','{}','{}','2029-01-01T00:00:00.000Z','2029-01-01T00:00:00.000Z')`).run();
    old.prepare(`INSERT INTO schedules(schedule_id,kind,intent_json,cron,timezone,enabled,overlap,catch_up_window_minutes,created_at,updated_at)
      VALUES('s1','user','{"goal":"g"}','0 * * * *','UTC',1,'queue',1440,'x','x')`).run();
    const ins = old.prepare('INSERT INTO schedule_occurrences(schedule_id,occurrence_at,fired_at,outcome,task_id,queued_at,promoted_at,intent_json) VALUES(?,?,?,?,?,?,?,?)');
    ins.run('s1', '1', 'f', 'created', 't1', null, null, null);
    ins.run('s1', '2', 'f', 'created', 't2', 'q', 'p', '{"goal":"g"}');
    ins.run('s1', '3', 'f', 'queued', null, 'q', null, '{"goal":"g"}');
    ins.run('s1', '4', 'f', 'skipped-overlap', null, null, null, null);
    ins.run('s1', '5', 'f', 'skipped-catch-up', null, null, null, null);
    ins.run('s1', '6', 'f', 'skipped-disabled', null, null, null, null);
    const before = old.prepare('SELECT * FROM schedule_occurrences ORDER BY occurrence_at').all();

    copyFileSync(join(source, '067_schedule_skipped_cap.sql'), join(migrations, '067_schedule_skipped_cap.sql'));
    expect(migrate(old, migrations)).toEqual(['067_schedule_skipped_cap.sql']);
    expect(old.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(old.prepare('SELECT * FROM schedule_occurrences ORDER BY occurrence_at').all()).toEqual(before);
    // The queue index survived the rebuild.
    expect(old.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'schedule_occurrences' ORDER BY name").all().map(r => (r as { name: string }).name))
      .toEqual(expect.arrayContaining(['idx_schedule_queue', 'idx_schedule_occurrences_task', 'idx_schedule_occurrences_started']));

    ins.run('s1', '7', 'f', 'skipped-cap', null, null, null, null);                    // skipped at its cron instant
    old.prepare("UPDATE schedule_occurrences SET outcome = 'skipped-cap' WHERE occurrence_at = '3'").run(); // skipped at promotion
    expect(() => ins.run('s1', '8', 'f', 'skipped-cap', 't1', null, null, null)).toThrow(/CHECK/);
    expect(() => ins.run('s1', '9', 'f', 'skipped-cap', null, 'q', null, null)).toThrow(/CHECK/);
    // The FK still cascades.
    old.prepare("DELETE FROM schedules WHERE schedule_id = 's1'").run();
    expect(old.prepare('SELECT COUNT(*) AS n FROM schedule_occurrences').get()).toEqual({ n: 0 });
    old.close();
  });
});
