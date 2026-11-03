import assert from 'node:assert/strict';
import { before, after, beforeEach, test } from 'node:test';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { runDailyBriefs, checkDailyBriefs } from '../src/jobs/daily-brief';
import type { BriefRun } from '../src/briefs/run-daily-brief';
import { crons } from '../src/jobs/crons';

let sql: PGlite;
let db: typeof supabase;
let a: string;
let b: string;
let c: string;
let columnReads = 0;
const now = () => new Date('2026-11-03T23:30:00Z');
const date = '2026-11-03';
const alarms: Array<{ error: unknown; counts?: Record<string, unknown> }> = [];
const lines: string[] = [];
const errors: string[] = [];
const log = { log: (line: string) => lines.push(line), error: (line: string) => errors.push(line) };
const alarm = (error: unknown, counts?: Record<string, unknown>) => { alarms.push({ error, counts }); };
const calls: string[] = [];
const result = (quiet = false, audio: BriefRun['audio'] = { outcome: 'already_ready' }): BriefRun => ({
  brief: { kind: quiet ? 'quiet' : 'brief', throughLine: '', spineQuestionId: null, spineMovement: null, items: [], dropped: 0 },
  briefDate: date, costUsd: 0, cost: [], materialCount: 0, saved: true, briefId: null, audio,
});
const run = async (id: string) => { calls.push(id); return result(); };
const mayRun = async () => ({ allowed: true as const, spentUsd: 0, capUsd: 15 });
const deps = () => ({ db, now, run, mayRun, alarm, log });
async function saved(id: string, status = 'ready', kind = 'brief', day = date) {
  await sql.query(`INSERT INTO daily_briefs (user_id, brief_date, kind, through_line, items, audio_status)
    VALUES ($1, $2, $3, '', '[]', $4)`, [id, day, kind, status]);
}

before(async () => {
  ({ db: sql } = await freshDatabase());
  await sql.exec("ALTER TABLE users ADD COLUMN access text DEFAULT 'member'");
  a = await insertUser(sql); b = await insertUser(sql); c = await insertUser(sql);
  await sql.query('UPDATE users SET daily_brief_enabled = true');
  await sql.query("UPDATE users SET access = 'waitlisted' WHERE id = $1", [c]);
  const client = supabaseOnPglite(sql);
  // The shared client has no schema builder: answer this one catalog read with real SQL.
  db = { ...client, schema: (schema: string) => {
    assert.equal(schema, 'information_schema');
    return { from: (table: string) => {
      assert.equal(table, 'columns');
      const filters: Record<string, string> = {};
      const query = {
        select: () => query,
        eq: (key: string, value: string) => { filters[key] = value; return query; },
        then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => {
          columnReads++;
          return sql.query(`SELECT column_name FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
          [filters.table_schema, filters.table_name, filters.column_name])
            .then(({ rows }) => resolve({ data: rows, error: null }), reject);
        },
      };
      return query;
    } };
  } } as unknown as typeof supabase;
});
after(async () => { await sql?.close(); });
beforeEach(async () => {
  await sql.exec('DELETE FROM daily_briefs');
  alarms.length = lines.length = errors.length = calls.length = columnReads = 0;
});

test('members only; saved today is skipped before spend, yesterday is not', async () => {
  await saved(b); await saved(a, 'ready', 'brief', '2026-11-02');
  const spendCalls: string[] = [];
  const report = await runDailyBriefs({ ...deps(), mayRun: async (id) => { spendCalls.push(id); return mayRun(); } });
  assert.deepEqual(calls, [a]);
  assert.deepEqual(spendCalls, [a]);
  assert.deepEqual(report, { members: 2, made: 1, quiet: 0, alreadyMade: 1, skippedSpend: 0, failed: 0, audioReady: 1, audioFailed: 0, audioNone: 0 });
  assert.equal(columnReads, 1); assert.equal(alarms.length, 0);
});

test('staff are included; disabled and suspended people are excluded', async () => {
  await sql.query("UPDATE users SET access = 'staff' WHERE id = $1", [a]);
  await sql.query('UPDATE users SET daily_brief_enabled = false WHERE id = $1', [b]);
  await sql.query("UPDATE users SET access = 'suspended' WHERE id = $1", [c]);
  try {
    const report = await runDailyBriefs(deps());
    assert.equal(report.members, 1); assert.deepEqual(calls, [a]);
  } finally {
    await sql.query("UPDATE users SET access = 'member', daily_brief_enabled = true WHERE id IN ($1, $2)", [a, b]);
    await sql.query("UPDATE users SET access = 'waitlisted' WHERE id = $1", [c]);
  }
});

test('a catalog read failure alarms once without leaking the database error', async () => {
  const broken = { ...db, schema: () => { throw new Error('SENTINEL-ROW-TEXT'); } } as unknown as typeof supabase;
  await runDailyBriefs({ ...deps(), db: broken });
  assert.equal(alarms.length, 1); assert.equal(calls.length, 0);
  assert.doesNotMatch(JSON.stringify(alarms) + errors.join('\n'), /SENTINEL/);
  alarms.length = 0;
  await checkDailyBriefs({ ...deps(), db: broken });
  assert.equal(alarms.length, 1);
});

test('one failure continues, alarms once with counts, and logs only the error name', async () => {
  const report = await runDailyBriefs({ ...deps(), run: async (id) => {
    calls.push(id); if (id === a) throw new Error('SENTINEL-ROW-TEXT'); return result();
  } });
  assert.equal(report.failed, 1); assert.equal(report.made, 1); assert.equal(calls.length, 2);
  assert.equal(alarms.length, 1);
  assert.equal((alarms[0]!.error as Error).message, 'daily brief incomplete');
  assert.deepEqual(alarms[0]!.counts, { date, ...report });
  assert.doesNotMatch(JSON.stringify(alarms), /SENTINEL|[0-9a-f]{8}-[0-9a-f]{4}-/i);
  assert.ok(errors.includes(`[daily-brief] user=${a} failed: Error`));
  assert.doesNotMatch([...lines, ...errors].join('\n'), /SENTINEL/);
});

test('spend skips alarm only when everyone is skipped', async () => {
  const denied = { allowed: false as const, spentUsd: 15, capUsd: 15, scope: 'person' as const, message: 'limit' };
  const report = await runDailyBriefs({ ...deps(), mayRun: async (id) => id === a ? denied : mayRun() });
  assert.equal(report.skippedSpend, 1); assert.equal(alarms.length, 0);
  await runDailyBriefs({ ...deps(), mayRun: async () => denied });
  assert.equal(alarms.length, 1);
});

test('failed audio alarms; quiet audio counts as none without alarming', async () => {
  const report = await runDailyBriefs({ ...deps(), run: async () => result(false, { outcome: 'failed', reason: 'exception' }) });
  assert.equal(report.audioFailed, 2); assert.equal(alarms.length, 1);
  alarms.length = 0;
  const quiet = await runDailyBriefs({ ...deps(), run: async () => result(true, null) });
  assert.equal(quiet.quiet, 2); assert.equal(quiet.made, 0); assert.equal(quiet.audioNone, 2); assert.equal(alarms.length, 0);
});

test('ready outcomes count and the summary matches the report', async () => {
  const report = await runDailyBriefs({ ...deps(), run: async (id) => result(false, id === a
    ? { outcome: 'ready', path: 'fixture.mp3', durationSeconds: 1, parts: [], chars: 0 }
    : { outcome: 'already_ready' }) });
  assert.equal(report.audioReady, 2); assert.equal(alarms.length, 0);
  assert.deepEqual(lines, [`[daily-brief] date=${date} members=2 made=2 quiet=0 already=0 skipped_spend=0 failed=0 audio_ready=2 audio_failed=0`]);
});

test('watchdog counts missing members and audio, ignoring quiet and ineligible rows', async () => {
  await saved(a); await saved(c, 'failed');
  await checkDailyBriefs(deps());
  assert.equal(alarms[0]!.counts?.missing, 1);
  await saved(b, 'failed'); alarms.length = 0;
  await checkDailyBriefs(deps());
  assert.equal(alarms[0]!.counts?.audioMissing, 1);
  for (const status of ['none', 'making']) {
    await sql.query('UPDATE daily_briefs SET audio_status = $1 WHERE user_id = $2', [status, b]);
    alarms.length = 0; await checkDailyBriefs(deps());
    assert.equal(alarms[0]!.counts?.audioMissing, 1);
  }
  await sql.query("UPDATE daily_briefs SET kind = 'quiet' WHERE user_id = $1", [b]);
  alarms.length = 0; lines.length = 0;
  await checkDailyBriefs(deps());
  assert.equal(alarms.length, 0); assert.deepEqual(lines, ['[daily-brief] watchdog ok members=2']);
});

test('three daily cron entries share the flag and run at 08, 09, 10 UTC', () => {
  assert.deepEqual(crons.slice(0, 3).map(({ name, flag, schedule }) => ({ name, flag, schedule })),
    ['daily-brief', 'daily-brief-catch-up', 'daily-brief-watchdog'].map((name, i) => ({ name, flag: 'ENABLE_DAILY_BRIEF', schedule: `0 ${8 + i} * * *` })));
});

test('without access, every enabled person remains eligible', async () => {
  await sql.exec('ALTER TABLE users DROP COLUMN access');
  try {
    const report = await runDailyBriefs(deps());
    assert.equal(report.members, 3); assert.equal(calls.length, 3); assert.equal(columnReads, 1);
  } finally {
    await sql.exec("ALTER TABLE users ADD COLUMN access text DEFAULT 'member'");
    await sql.query("UPDATE users SET access = 'waitlisted' WHERE id = $1", [c]);
  }
});
