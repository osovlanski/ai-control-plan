import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AssistantId, ScheduleInput, ScheduleWeek } from '@agent-plane/core';
import { loadConfig, type ResolvedConfig } from '../src/config.js';
import { openDb, type Db } from '../src/db/index.js';
import { buildServer, type BuiltServer } from '../src/server.js';
import { credentialPath, readCredential, rotateCredential } from '../src/auth/credential-file.js';

/** GET /api/schedules/runs: seven days of planned and recorded runs, in the reader's zone. */
let home: string; let db: Db; let config: ResolvedConfig; let built: BuiltServer; let instant: number;
const at = (iso: string) => { instant = Date.parse(iso); };
const auth = (secret = readCredential(credentialPath(config.dir)).secrets[0]!.secret) => ({ authorization: `Bearer ${secret}` });
const make = (cron: string, timezone = 'UTC', over: Partial<ScheduleInput> = {}) => built.scheduler.schedules.create({ goal: 'digest', cron, timezone, ...over }).scheduleId;
const week = (timezone?: string): ScheduleWeek => built.scheduler.schedules.week(timezone);
/** The planned instants of one schedule on every day, as hours in UTC. */
const planned = (w: ScheduleWeek, id: string) => w.days.map(d => d.schedules.find(s => s.scheduleId === id)?.planned.map(p => p.slice(5, 16)) ?? []);

beforeEach(async () => {
  at('2030-01-07T12:00:00Z'); // A Monday.
  home = mkdtempSync(join(tmpdir(), 'week-'));
  config = loadConfig({ AGENT_PLANE_HOME: home });
  config.assistants = { ['fake-a' as AssistantId]: { provider: 'fake' } };
  db = openDb(config.dbPath); built = buildServer({ config, db, now: () => new Date(instant) });
  built.registry.init(); await built.registry.syncAll();
});
afterEach(async () => { await built.orchestrator.shutdown(); await built.app.close(); if (db.open) db.close(); rmSync(home, { recursive: true, force: true }); });

describe('a week of schedule runs', () => {
  it('cuts seven days at midnight where the reader is, not where the schedule is', () => {
    const id = make('0 23 * * *', 'UTC'); // 01:00 the next day in Jerusalem.
    const w = week('Asia/Jerusalem');
    expect(w).toMatchObject({ schemaVersion: 1, timezone: 'Asia/Jerusalem', observedAt: '2030-01-07T12:00:00.000Z' });
    expect(w.days.map(d => d.day)).toEqual(['2030-01-07', '2030-01-08', '2030-01-09', '2030-01-10', '2030-01-11', '2030-01-12', '2030-01-13']);
    expect(w.days[0]).toMatchObject({ from: '2030-01-06T22:00:00.000Z', to: '2030-01-07T22:00:00.000Z', schedules: [] });
    expect(planned(w, id)[1]).toEqual(['01-07T23:00']);
  });

  it('plans exactly the instants the plane goes on to fire, across a clock change', async () => {
    // New York springs forward on 2030-03-10: 02:30 does not exist that day, and the day has 23 hours.
    at('2030-03-09T12:00:00Z');
    const id = make('30 2 * * *', 'America/New_York');
    const w = week('America/New_York');
    expect(Date.parse(w.days[1]!.to) - Date.parse(w.days[1]!.from)).toBe(23 * 3_600_000);
    expect(planned(w, id).slice(0, 3)).toEqual([[], [], ['03-11T06:30']]);
    expect(built.scheduler.schedules.get(id)!.nextFireAt).toBe('2030-03-11T06:30:00.000Z');
    // It falls back on 2030-11-03: 01:30 happens twice, and the schedule fires on the first one only.
    at('2030-11-02T12:00:00Z');
    const back = make('30 1 * * *', 'America/New_York');
    const autumn = week('America/New_York');
    expect(Date.parse(autumn.days[1]!.to) - Date.parse(autumn.days[1]!.from)).toBe(25 * 3_600_000);
    expect(planned(autumn, back).slice(0, 3)).toEqual([[], ['11-03T05:30'], ['11-04T06:30']]);
  });

  it('starts a day at its first instant where midnight itself is skipped', () => {
    // Beirut springs forward at midnight: 2030-03-31 begins at 01:00.
    at('2030-03-30T12:00:00Z');
    const w = week('Asia/Beirut');
    expect(w.days[1]).toMatchObject({ day: '2030-03-31', from: '2030-03-30T22:00:00.000Z', to: '2030-03-31T21:00:00.000Z' });
  });

  it('keeps what ran today beside what is still to come, and never lists one instant twice', async () => {
    const id = make('0 */6 * * *');
    at('2030-01-07T18:00:00Z');
    // Due, and not recorded yet.
    expect(planned(week('UTC'), id)[0]).toEqual(['01-07T18:00']);
    await built.scheduler.tick();
    const today = week('UTC').days[0]!.schedules[0]!;
    expect(today).toMatchObject({ planned: [], more: false });
    expect(today.recorded.map(o => [o.occurrenceAt, o.outcome, !!o.taskId])).toEqual([['2030-01-07T18:00:00.000Z', 'created', true]]);
    expect(week('UTC').days[1]!.schedules[0]!.planned).toHaveLength(4);
  });

  it('plans nothing for a paused schedule and still says what it did today', async () => {
    const id = make('0 13 * * *');
    at('2030-01-07T13:00:00Z'); await built.scheduler.tick();
    built.scheduler.schedules.update(id, { enabled: false });
    const w = week('UTC');
    expect(planned(w, id).flat()).toEqual([]);
    expect(w.days[0]!.schedules[0]!.recorded).toHaveLength(1);
    expect(w.days.slice(1).every(d => d.schedules.length === 0)).toBe(true);
  });

  it('bounds a schedule that runs all day and says there is more', () => {
    const dense = make('* * * * *'); const quarter = make('*/15 * * * *');
    const w = week('UTC');
    expect(w.days.map(d => d.schedules.find(s => s.scheduleId === dense)!)).toSatisfy((all: ScheduleWeek['days'][number]['schedules']) => all.every(s => s.more && s.planned.length === 96));
    expect(w.days[1]!.schedules.find(s => s.scheduleId === quarter)).toMatchObject({ more: false });
    expect(w.days[1]!.schedules.find(s => s.scheduleId === quarter)!.planned).toHaveLength(96);
  });

  it('adds the last seven recorded runs of each schedule', async () => {
    const id = make('0 * * * *');
    for (let h = 13; h < 23; h++) { at(`2030-01-07T${h}:00:00Z`); await built.scheduler.tick(); }
    const { recent } = week('UTC');
    expect(recent).toHaveLength(7);
    expect(recent[0]).toMatchObject({ scheduleId: id, occurrenceAt: '2030-01-07T22:00:00.000Z' });
  });

  it('serves it under schedules.read, defaults to the workspace zone and refuses an unknown one', async () => {
    make('0 2 * * *');
    const get = (url: string, headers = auth()) => built.app.inject({ method: 'GET', url, headers });
    const before = db.prepare('SELECT (SELECT COUNT(*) FROM schedule_occurrences) + (SELECT COUNT(*) FROM tasks) AS n').get();
    const ok = await get('/api/schedules/runs?timezone=Asia/Jerusalem');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().days).toHaveLength(7);
    expect((await get('/api/schedules/runs')).json().timezone).toBe(week().timezone);
    expect((await get('/api/schedules/runs?timezone=Mars/Olympus')).statusCode).toBe(400);
    expect((await get('/api/schedules/runs?timezone=UTC&timezone=UTC')).statusCode).toBe(400);
    expect(db.prepare('SELECT (SELECT COUNT(*) FROM schedule_occurrences) + (SELECT COUNT(*) FROM tasks) AS n').get()).toEqual(before);
    expect((await built.app.inject({ method: 'GET', url: '/api/schedules/runs' })).statusCode).toBe(401);
    expect((await get('/api/schedules/runs', auth(rotateCredential(credentialPath(config.dir), 0, ['tasks.read'], new Date(instant)).secret))).statusCode).toBe(403);
  });
});
