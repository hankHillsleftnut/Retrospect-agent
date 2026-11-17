/**
 * Performance audit part 1, batch P1 (F335, 16 Nov 2026): the brain's background jobs.
 * Each fix against real Postgres built from the migrations (PGlite), 166 included.
 *
 *   C1  B200  a dead-lettered sync marks its source `error` once, not every 15 minutes for ever
 *   C2  B201  "who has new material" answers every person, past PostgREST's 1,000 rows
 *   C5  B204  one instance runs a cron tick / one person's onboarding step; crons stop on shutdown
 *   C9  B212  the integration worker refills a free slot at once
 *   C10 B213  material arrivals are claimed one person per free reader
 *   C11       the onboarding tick drops finished people in one call
 *   C12       an ingest heartbeat never outlives its run
 *   C15       the spend guard sums in the database
 *   C18       one failed heartbeat is not a lost lease
 *   C19       an idle worker asks less often
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite, MAX_ROWS } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { markDeadLetteredConnections, scheduleDueConnections } from '../src/jobs/integration-scheduler';
import { peopleWithMaterialSince } from '../src/jobs/people-with-material';
import { leasesInDb, withLease, heldLeases, releaseHeldLeases, LeaseCallError, type LeaseApi } from '../src/jobs/job-lease';
import { runTick, startCrons, GUARDS_ITSELF } from '../src/jobs/cron-runner';
import { runOnboardingPipeline, settledPeople, peopleMidOnboarding } from '../src/jobs/onboarding-pipeline';
import { startIntegrationWorkerLoop, watchLease, beatOnce, type Beat } from '../src/jobs/integration-worker';
import { handleArrivals, claimFromDb, finishInDb, type Claim } from '../src/events/arrivals';
import { runWeeklyPodcasts, weekStart, doneThisWeek } from '../src/jobs/weekly-podcast';
import { weeklyPodcast, weeklyPodcastCatchUp } from '../src/jobs/crons/weekly-podcast';
import { startHeartbeat, heartbeatsRunning } from '../src/brain/lease';
import { runIngest } from '../src/pipelines/ingest';
import { spendSince, projectSpendSince } from '../src/pipelines/spend-guard';
import type { CronJob } from '../src/jobs/crons/job';
import type { IntegrationJob } from '../src/types';
import type { AdvanceDeps, OnboardingFacts } from '../src/onboarding/pipeline';

const MIGRATION_166 = readFileSync(join(__dirname, '..', 'supabase', 'migrations', '166_perf_p1_jobs.sql'), 'utf8');

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const until = async (what: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(2);
  }
};

// ── C1 / B200 ───────────────────────────────────────────────────────────────

async function connection(pg: PGlite, user: string, provider: string, status = 'connected'): Promise<string> {
  const { rows } = await pg.query<{ id: string }>(
    `INSERT INTO integration_connections (user_id, provider_id, collection_mode, status) VALUES ($1, $2, 'oauth_api', $3) RETURNING id`,
    [user, provider, status],
  );
  return rows[0]!.id;
}
async function deadLetter(pg: PGlite, user: string, connectionId: string, jobType = 'oauth_sync', diedAt = 'now()'): Promise<string> {
  const { rows } = await pg.query<{ id: string }>(
    `INSERT INTO integration_jobs (user_id, connection_id, job_type, status, attempt_count, dead_lettered_at)
     VALUES ($1, $2, $3, 'dead_letter', 5, ${diedAt}) RETURNING id`,
    [user, connectionId, jobType],
  );
  return rows[0]!.id;
}
const statusOf = async (pg: PGlite, id: string) =>
  (await pg.query<{ status: string }>(`SELECT status FROM integration_connections WHERE id = $1`, [id])).rows[0]!.status;

test('C1: a dead-lettered sync marks its source error once; a reconnect is not undone on the next tick', async () => {
  const user = await insertUser(db);
  const gmail = await connection(db, user, 'gmail');
  await deadLetter(db, user, gmail);

  assert.deepEqual(await markDeadLetteredConnections(), [gmail]);
  assert.equal(await statusOf(db, gmail), 'error');

  // The person reconnects (the backend sets action_required and queues a read), then the read succeeds.
  await db.query(`UPDATE integration_connections SET status = 'action_required' WHERE id = $1`, [gmail]);
  assert.deepEqual(await markDeadLetteredConnections(), [], 'the old dead letter is not applied again');
  assert.equal(await statusOf(db, gmail), 'action_required');
  await db.query(`UPDATE integration_connections SET status = 'connected' WHERE id = $1`, [gmail]);
  for (let tick = 0; tick < 3; tick++) await markDeadLetteredConnections();
  assert.equal(await statusOf(db, gmail), 'connected', 'still connected ticks later: this is what never happened before');

  // The dead letter itself is kept, with its status: /health/ready and /health/metrics count them.
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM integration_jobs WHERE connection_id = $1 AND status = 'dead_letter'`, [gmail]);
  assert.equal(rows[0]!.n, 1);
});

test('C1: a new dead letter after the reconnect marks the source again', async () => {
  const user = await insertUser(db);
  const gmail = await connection(db, user, 'gmail');
  await deadLetter(db, user, gmail);
  await markDeadLetteredConnections();
  await db.query(`UPDATE integration_connections SET status = 'connected' WHERE id = $1`, [gmail]);
  await deadLetter(db, user, gmail, 'initial_backfill');
  assert.deepEqual(await markDeadLetteredConnections(), [gmail]);
  assert.equal(await statusOf(db, gmail), 'error');
});

test('C1: not marked when the source has been read successfully since the job died, when the job was not a read, or when the person stopped the source', async () => {
  const user = await insertUser(db);
  const recovered = await connection(db, user, 'google_calendar');
  await deadLetter(db, user, recovered, 'oauth_sync', `now() - interval '2 hours'`);
  await db.query(`INSERT INTO integration_sync_states (connection_id, last_success_at) VALUES ($1, now() - interval '1 hour')`, [recovered]);

  const checked = await connection(db, user, 'youtube');
  await deadLetter(db, user, checked, 'reconcile');
  await deadLetter(db, user, checked, 'device_batch');

  const stopped = await connection(db, user, 'google_docs', 'disconnected');
  await deadLetter(db, user, stopped);

  const broken = await connection(db, user, 'gmail');
  await deadLetter(db, user, broken, 'oauth_sync', `now() - interval '10 minutes'`);
  await db.query(`INSERT INTO integration_sync_states (connection_id, last_success_at) VALUES ($1, now() - interval '1 day')`, [broken]);

  assert.deepEqual(await markDeadLetteredConnections(), [broken]);
  assert.equal(await statusOf(db, recovered), 'connected');
  assert.equal(await statusOf(db, checked), 'connected');
  assert.equal(await statusOf(db, stopped), 'disconnected');
  assert.equal(await statusOf(db, broken), 'error');
  // Every one of them was looked at once and is not read again.
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM integration_jobs WHERE status = 'dead_letter' AND NOT (metadata ? 'connection_marked_at')`);
  assert.equal(rows[0]!.n, 0);
});

test('C1: without the function (migration 166 not applied) nothing is marked and nothing throws', async () => {
  const noFunction = { rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'no function' } }) } as unknown as typeof supabase;
  assert.deepEqual(await markDeadLetteredConnections(noFunction), []);
});

test('166: dead letters from before the migration are stamped by it, so a source reconnected earlier is left alone; the file runs twice', async () => {
  const { db: old, results } = await freshDatabase({ through: '165_conversation_entry_atomic.sql' });
  assert.deepEqual(results.filter((r) => !r.ok), []);
  const user = await insertUser(old);
  const gmail = await connection(old, user, 'gmail');
  const job = await deadLetter(old, user, gmail);

  await old.exec(MIGRATION_166);
  await old.exec(MIGRATION_166);

  const { rows } = await old.query<{ metadata: Record<string, unknown> }>(`SELECT metadata FROM integration_jobs WHERE id = $1`, [job]);
  assert.equal(rows[0]!.metadata.connection_marked_by, 'migration_166');
  const marked = await old.query(`SELECT * FROM mark_dead_lettered_connections()`);
  assert.equal(marked.rows.length, 0);
  assert.equal(await statusOf(old, gmail), 'connected');
  await old.close();
});

test('166: every new function is for the service only', async () => {
  const { rows } = await db.query<{ proname: string; anon: boolean; authed: boolean; service: boolean }>(
    `SELECT p.proname,
            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authed,
            has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
     FROM pg_proc p
     WHERE p.proname IN ('try_job_lease', 'renew_job_lease', 'release_job_lease', 'people_with_material_since',
                         'mark_dead_lettered_connections', 'spend_since', 'onboarding_settled',
                         'claim_material_arrivals', 'finish_material_arrival')`,
  );
  assert.equal(rows.length, 9, 'one of each: no old overload left behind');
  for (const r of rows) assert.deepEqual({ anon: r.anon, authed: r.authed, service: r.service }, { anon: false, authed: false, service: true }, r.proname);
});

test('C1 + B221: a whole scheduler tick: every connected source is scheduled (past 1,000), by its last success, and an old dead letter breaks nothing', async () => {
  const { db: own } = await freshDatabase();
  const fake = supabaseOnPglite(own);
  const real = { from: supabase.from, rpc: supabase.rpc };
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
  try {
    const user = await insertUser(own);
    // 1,040 phone sources (a daily check each) and three Google ones.
    await own.query(
      `INSERT INTO integration_connections (user_id, provider_id, collection_mode, status) SELECT $1, 'phone_' || g, 'native_ios', 'connected' FROM generate_series(1, $2::int) g`,
      [user, MAX_ROWS + 40],
    );
    const never = await connection(own, user, 'gmail');
    const stale = await connection(own, user, 'google_calendar');
    const recent = await connection(own, user, 'google_docs');
    await own.query(`INSERT INTO integration_sync_states (connection_id, last_success_at) VALUES ($1, now() - interval '2 days'), ($2, now() - interval '5 minutes')`, [stale, recent]);
    // Gmail dead-lettered long ago, was marked then, and the person has reconnected since.
    await deadLetter(own, user, never);
    await own.query(`UPDATE integration_jobs SET metadata = metadata || '{"connection_marked_at": "2026-11-01T00:00:00Z"}' WHERE connection_id = $1`, [never]);

    await scheduleDueConnections();

    const jobs = async (id: string) => (await own.query<{ job_type: string }>(`SELECT job_type FROM integration_jobs WHERE connection_id = $1 AND status = 'queued' ORDER BY job_type`, [id])).rows.map((r) => r.job_type);
    assert.deepEqual(await jobs(never), ['initial_backfill', 'reconcile']);
    assert.deepEqual(await jobs(stale), ['oauth_sync', 'reconcile']);
    assert.deepEqual(await jobs(recent), ['reconcile'], 'read five minutes ago: not due');
    const { rows } = await own.query<{ n: number }>(`SELECT count(DISTINCT connection_id)::int AS n FROM integration_jobs WHERE job_type = 'reconcile'`);
    assert.equal(rows[0]!.n, MAX_ROWS + 43, 'every source, where the old read stopped at 1,000');
    assert.equal(await statusOf(own, never), 'connected', 'the reconnected Gmail is still connected after the tick');
  } finally {
    Object.assign(supabase, real);
    await own.close();
  }
});

// ── C2 / B201 ───────────────────────────────────────────────────────────────

test('C2: one person with more rows than a page no longer hides everyone else', async () => {
  const { db: own } = await freshDatabase();
  const client = supabaseOnPglite(own) as unknown as typeof supabase;
  const backfilled = await insertUser(own);
  const others = [await insertUser(own), await insertUser(own), await insertUser(own)];
  await own.query(
    `INSERT INTO raw_content (user_id, content_type, content) SELECT $1, 'gmail_message', 'mail ' || g FROM generate_series(1, $2::int) g`,
    [backfilled, MAX_ROWS + 200],
  );
  for (const id of others) await own.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'x')`, [id]);
  const since = new Date(Date.now() - 3600_000).toISOString();

  // The old read: one request, cut at 1,000 rows, all of them the backfill's.
  const old = await client.from('raw_content').select('user_id').gte('created_at', since);
  const oldPeople = new Set(((old.data ?? []) as Array<{ user_id: string }>).map((r) => r.user_id));
  assert.ok(oldPeople.size < 4, 'the old read missed people (this is the bug)');

  assert.deepEqual((await peopleWithMaterialSince(since, { db: client })).sort(), [backfilled, ...others].sort());
  // Pages of two: the keyset paging hands every person out exactly once.
  assert.deepEqual((await peopleWithMaterialSince(since, { db: client, pageSize: 2 })).sort(), [backfilled, ...others].sort());
  // Only one kind of material, as the onboarding tick asks.
  assert.deepEqual(await peopleWithMaterialSince(since, { db: client, contentType: 'journal_entry' }).then((p) => p.sort()), [...others].sort());
  // Outside the window: nobody.
  assert.deepEqual(await peopleWithMaterialSince(new Date(Date.now() + 3600_000).toISOString(), { db: client }), []);

  // Code deployed before the SQL: the rows are paged instead, and still nobody is missed.
  const warnings: string[] = [];
  const noFunction = { from: client.from, rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'no function' } }) } as unknown as typeof supabase;
  assert.deepEqual((await peopleWithMaterialSince(since, { db: noFunction, warn: (w) => warnings.push(w) })).sort(), [backfilled, ...others].sort());
  assert.equal(warnings.length, 1);

  // Any other failure is an error, never "nobody".
  const down = { rpc: async () => ({ data: null, error: { code: '57014', message: 'timeout' } }) } as unknown as typeof supabase;
  await assert.rejects(peopleWithMaterialSince(since, { db: down }), /people_with_material_since failed code=57014/);
  await own.close();
});

test('C2: the onboarding tick lists new accounts and recent answerers past a page', async () => {
  const { db: own } = await freshDatabase();
  const client = supabaseOnPglite(own) as unknown as typeof supabase;
  await own.query(
    `INSERT INTO users (email, apple_user_id) SELECT 'bulk-' || g || '@test', 'apple-bulk-' || g FROM generate_series(1, $1::int) g`,
    [MAX_ROWS + 50],
  );
  const invitedLate = await insertUser(own);
  await own.query(`UPDATE users SET created_at = now() - interval '9 days' WHERE id = $1`, [invitedLate]);
  await own.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'onboarding_profile', 'answers')`, [invitedLate]);
  const people = await peopleMidOnboarding(new Date(Date.now() - 3 * 24 * 3600_000).toISOString(), client);
  assert.equal(people?.length, MAX_ROWS + 51);
  assert.ok(people?.includes(invitedLate));
  await own.close();
});

// ── C5 / B204 ───────────────────────────────────────────────────────────────

test('C5: the lease in the database: one holder, replaced only after it expires, renewed and released by its holder alone', async () => {
  const api = leasesInDb();
  assert.equal(await api.take('weekly-podcast', 'old-instance', 60), true);
  assert.equal(await api.take('weekly-podcast', 'new-instance', 60), false);
  assert.equal(await api.take('weekly-podcast', 'old-instance', 60), false, 'not even its own holder takes it twice');
  assert.equal(await api.take('daily-ingestion', 'new-instance', 60), true, 'another job is free');

  assert.equal(await api.renew('weekly-podcast', 'new-instance', 60), false);
  assert.equal(await api.renew('weekly-podcast', 'old-instance', 60), true);

  // The holder died: its time runs out and the next instance takes over.
  await db.query(`UPDATE job_leases SET expires_at = now() - interval '1 second' WHERE job = 'weekly-podcast'`);
  assert.equal(await api.take('weekly-podcast', 'new-instance', 60), true);
  assert.equal(await api.renew('weekly-podcast', 'old-instance', 60), false, 'the old holder learns it lost it');

  await api.release('weekly-podcast', 'old-instance');
  assert.equal(await api.take('weekly-podcast', 'third', 60), false, 'a release by someone else changes nothing');
  await api.release('weekly-podcast', 'new-instance');
  await api.release('daily-ingestion', 'new-instance');
  assert.equal((await db.query(`SELECT 1 FROM job_leases WHERE job IN ('weekly-podcast', 'daily-ingestion')`)).rows.length, 0, 'released leases leave no row');
});

test('C5: two instances fire the same tick; one runs it, the other steps aside, and the lease is free afterwards (also after a throw)', async () => {
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const job: CronJob = { name: 'weekly-podcast', flag: 'X', schedule: '0 6 * * 0', label: 'weekly', run: async () => { runs += 1; await gate; } };
  const logs: string[] = [];
  const first = runTick(job, { instance: 'srv-old', log: (l) => logs.push(l) });
  await until(() => runs === 1);
  assert.equal(await runTick(job, { instance: 'srv-new', log: (l) => logs.push(l) }), 'held_elsewhere');
  assert.equal(runs, 1, 'no second weekly episode');
  release();
  assert.equal(await first, 'ran');
  assert.ok(logs.includes('[cron] weekly-podcast fired instance=srv-old'), 'the instance is on the "fired" line');
  assert.ok(logs.includes('[cron] weekly-podcast fired instance=srv-new'));

  const failing: CronJob = { ...job, run: async () => { throw new Error('boom'); } };
  assert.equal(await runTick(failing, { log: () => {}, error: () => {} }), 'failed');
  assert.equal(await runTick(job, { log: () => {} }), 'ran', 'free again');
  assert.equal(heldLeases(), 0);
});

test('C5 (review of #175): only a MISSING lease table or function runs the job unguarded; any other failure to ask skips it, and says so every time', async () => {
  let runs = 0;
  const work = async () => { runs += 1; return 'done'; };
  for (const code of ['PGRST202', 'PGRST205', '42883', '42P01']) {
    const missing: LeaseApi = { take: async () => { throw new LeaseCallError('try_job_lease', code); }, renew: async () => true, release: async () => {} };
    assert.deepEqual(await withLease('daily-ingestion', work, { api: missing, log: () => {} }), { ran: true, value: 'done', guarded: false }, code);
  }
  assert.equal(runs, 4, 'code deployed before migration 166: the jobs run as they always did');

  const logs: string[] = [];
  for (const failing of [
    async () => { throw new LeaseCallError('try_job_lease', '57014'); }, // statement timeout
    async () => { throw new LeaseCallError('try_job_lease', 'unknown'); },
    async () => { throw new TypeError('fetch failed'); }, // the network
  ]) {
    const blip: LeaseApi = { take: failing, renew: async () => true, release: async () => {} };
    assert.deepEqual(await withLease('weekly-podcast', work, { api: blip, log: (l) => logs.push(l) }), { ran: false, why: 'unavailable' });
  }
  assert.equal(runs, 4, 'nothing ran on a blip: unguarded, both instances of a deploy would have run it');
  assert.equal(logs.length, 3, 'each skip is logged, not just the first');
  assert.ok(logs.every((l) => l.includes('not run this time')));

  const lines: string[] = [];
  const job: CronJob = { name: 'weekly-podcast', flag: 'X', schedule: '0 6 * * 0', label: 'weekly', run: async () => { runs += 1; } };
  const down: LeaseApi = { take: async () => { throw new LeaseCallError('try_job_lease', '57014'); }, renew: async () => true, release: async () => {} };
  assert.equal(await runTick(job, { instance: 'srv-a', lease: { api: down, log: () => {} }, log: (l) => lines.push(l) }), 'lease_unavailable');
  assert.ok(lines.includes('[cron] weekly-podcast skipped instance=srv-a: the lease could not be asked for'));
  assert.equal(runs, 4);

  // The same for one person's onboarding step: skipped this minute, tried again the next.
  const stepped: string[] = [];
  await runOnboardingPipeline(
    { loadFacts: async (id) => { stepped.push(id); return facts(); }, firstPass: async () => null, makeEpisode: async () => null, mayMakeEpisode: async () => false },
    { people: async () => ['someone'], settled: async () => new Set(), lease: { api: down, log: () => {} } },
  );
  assert.deepEqual(stepped, []);
});

test('C5: a long run renews its lease, and shutdown hands back what is still held', async () => {
  const calls: string[] = [];
  const api: LeaseApi = {
    take: async () => true,
    renew: async (job) => { calls.push(`renew ${job}`); return true; },
    release: async (job) => { calls.push(`release ${job}`); },
  };
  let finish!: () => void;
  const work = new Promise<void>((resolve) => { finish = resolve; });
  const running = withLease('material-arrivals', () => work, { api, renewMs: 5 });
  await until(() => calls.filter((c) => c === 'renew material-arrivals').length >= 2);
  assert.equal(heldLeases(), 1);
  assert.equal(await releaseHeldLeases(), 1);
  assert.ok(calls.includes('release material-arrivals'));
  finish();
  await running;
  assert.equal(heldLeases(), 0);
});

test('C5: stopping the crons stops the ticks (shutdown used to leave them firing), and drain waits for a short one', async () => {
  const ticks: Array<() => void> = [];
  const stopped: boolean[] = [];
  let runs = 0;
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const job: CronJob = { name: 'question-research', flag: 'X', schedule: '0 7 * * *', label: 'research', run: async () => { runs += 1; await gate; } };
  const runner = startCrons([job], {
    schedule: (_expr, tick) => { ticks.push(tick); return { stop: () => { stopped.push(true); } }; },
    log: () => {},
  });
  ticks[0]!();
  await until(() => runs === 1);
  assert.equal(runner.inFlight(), 1);
  assert.equal(await runner.drain(10), false, 'still running after 10 ms');

  runner.stop();
  assert.deepEqual(stopped, [true]);
  ticks[0]!(); // node-cron firing once more after stop: nothing starts
  await sleep(5);
  assert.equal(runs, 1);

  finish();
  assert.equal(await runner.drain(1000), true);
  assert.equal(runner.inFlight(), 0);
});

function facts(over: Partial<OnboardingFacts> = {}): OnboardingFacts {
  return {
    outstandingJobs: 0, outstandingRows: 0, lastArrivalAt: null, startedAt: new Date(Date.now() - 3600_000).toISOString(),
    answers: 0, firstPassRuns: 0, episodesReady: 0, episodeRunning: false, firstEpisodeQuiet: false, firstEpisodeTries24h: 0, access: 'member', ...over,
  };
}

test('C5: the onboarding tick leases each person, so the other instance of a deploy does not run their first pass too', async () => {
  assert.ok(GUARDS_ITSELF.has('onboarding-pipeline'), 'no tick-wide lease: one long episode must not hold everyone else up');
  const heldByOldInstance = await insertUser(db);
  const free = await insertUser(db);
  assert.equal(await leasesInDb().take(`onboarding:${heldByOldInstance}`, 'srv-old:tick', 300), true);

  const firstPasses: string[] = [];
  const deps: AdvanceDeps = {
    loadFacts: async () => facts(),
    firstPass: async (id) => { firstPasses.push(id); return null; },
    makeEpisode: async () => null,
    mayMakeEpisode: async () => false,
  };
  const tick = () => runOnboardingPipeline(deps, { people: async () => [heldByOldInstance, free], settled: async () => new Set() });
  await tick();
  assert.deepEqual(firstPasses, [free], 'the person the old instance is on is left to it');
  assert.equal((await db.query(`SELECT 1 FROM job_leases WHERE job = $1`, [`onboarding:${free}`])).rows.length, 0, 'their lease is given back when the step ends');

  await leasesInDb().release(`onboarding:${heldByOldInstance}`, 'srv-old:tick');
  await tick();
  assert.ok(firstPasses.includes(heldByOldInstance), 'stepped once the old instance let go');
});

// ── C11 ─────────────────────────────────────────────────────────────────────

test('C11: people with a ready episode, or a quiet first episode and nothing since, are dropped in one call; everyone else is stepped', async () => {
  const ready = await insertUser(db);
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd) VALUES ($1, 'first_pass', 0)`, [ready]);
  await db.query(`INSERT INTO podcast_episodes (user_id, title, status, script) VALUES ($1, 'first', 'ready', 's')`, [ready]);

  const quiet = await insertUser(db);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', 'x', now() - interval '2 hours')`, [quiet]);
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, model, at) VALUES ($1, 'first_pass', 0, NULL, now() - interval '90 minutes'), ($1, 'first_episode_try', 0, 'quiet_week', now() - interval '1 hour')`, [quiet]);

  // Quiet once, but something arrived since: the first episode is open again.
  const reopened = await insertUser(db);
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, model, at) VALUES ($1, 'first_pass', 0, NULL, now() - interval '90 minutes'), ($1, 'first_episode_try', 0, 'quiet_week', now() - interval '1 hour')`, [reopened]);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'new')`, [reopened]);

  // A ready episode (say the weekly one) but the first pass never ran: stageFor says "understanding", so they stay.
  const noFirstPass = await insertUser(db);
  await db.query(`INSERT INTO podcast_episodes (user_id, title, status, script) VALUES ($1, 'weekly', 'ready', 's')`, [noFirstPass]);

  // A failed try is not a quiet one.
  const failedTry = await insertUser(db);
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, model) VALUES ($1, 'first_pass', 0, NULL), ($1, 'first_episode_try', 0, 'failed')`, [failedTry]);

  const fresh = await insertUser(db);
  const everyone = [ready, quiet, reopened, noFirstPass, failedTry, fresh];
  assert.deepEqual([...(await settledPeople(everyone))].sort(), [ready, quiet].sort());

  const read: string[] = [];
  await runOnboardingPipeline(
    { loadFacts: async (id) => { read.push(id); return facts({ access: 'approved' }); }, firstPass: async () => null, makeEpisode: async () => null, mayMakeEpisode: async () => false },
    { people: async () => everyone },
  );
  assert.deepEqual(read.sort(), [reopened, noFirstPass, failedTry, fresh].sort(), 'no facts are loaded for the finished two');
});

test('C11: when "who is settled" cannot be asked, nobody is dropped', async () => {
  const broken = { rpc: async () => ({ data: null, error: { code: 'PGRST202' } }) } as unknown as typeof supabase;
  assert.equal((await settledPeople(['a', 'b'], broken)).size, 0);
  const noRpc = {} as unknown as typeof supabase;
  assert.equal((await settledPeople(['a'], noRpc)).size, 0);
});

// ── C9 / C19 ────────────────────────────────────────────────────────────────

const job = (id: string): IntegrationJob => ({ id, job_type: 'device_batch', payload: {}, connection_id: 'c', user_id: 'u', attempt_count: 1 } as unknown as IntegrationJob);

test('C9: a long backfill holds one slot; the other slots keep taking phone batches meanwhile', async () => {
  const queue = [job('backfill'), job('batch-1'), job('batch-2'), job('batch-3'), job('batch-4'), job('batch-5')];
  const asked: number[] = [];
  const finished: string[] = [];
  let endBackfill!: () => void;
  const backfill = new Promise<void>((resolve) => { endBackfill = resolve; });
  let most = 0;
  let now = 0;
  const worker = startIntegrationWorkerLoop({
    workerId: 'w', concurrency: 3, pollMs: 2, idleMaxMs: 4, leaseSeconds: 60,
    lease: async (_w, limit) => { asked.push(limit); return queue.splice(0, limit); },
    run: async (j) => {
      now += 1; most = Math.max(most, now);
      if (j.id === 'backfill') await backfill; else await sleep(3);
      now -= 1; finished.push(j.id);
    },
  });
  await until(() => finished.length === 5);
  assert.deepEqual(finished.sort(), ['batch-1', 'batch-2', 'batch-3', 'batch-4', 'batch-5'], 'every phone batch ran while the backfill was still going');
  assert.equal(asked[0], 3);
  assert.ok(asked.every((n) => n >= 1 && n <= 3), 'never asks for more than the free slots');
  assert.ok(asked.slice(1).some((n) => n === 2), 'two slots were refilled while the third was busy');
  assert.ok(most <= 3, 'never more than three at once');

  worker.stop();
  let done = false;
  void worker.done.then(() => { done = true; });
  await sleep(10);
  assert.equal(done, false, 'stopping waits for the job in hand');
  endBackfill();
  await worker.done;
  assert.ok(finished.includes('backfill'));
});

test('C9: a job whose failure could not be recorded does not take the worker down', async () => {
  const queue = [job('bad'), job('good')];
  const ran: string[] = [];
  const worker = startIntegrationWorkerLoop({
    workerId: 'w', concurrency: 1, pollMs: 2, idleMaxMs: 4, leaseSeconds: 60,
    lease: async (_w, limit) => queue.splice(0, limit),
    run: async (j) => { ran.push(j.id); if (j.id === 'bad') throw new Error('Fail integration job failed: lease lost for bad'); },
  });
  const realError = console.error;
  console.error = () => {};
  try {
    await until(() => ran.length === 2);
  } finally {
    console.error = realError;
  }
  worker.stop();
  await worker.done;
  assert.deepEqual(ran, ['bad', 'good']);
});

test('C19: an empty queue is asked less and less often, and a job brings the pace back', async () => {
  const at: number[] = [];
  const queue: IntegrationJob[] = [];
  const worker = startIntegrationWorkerLoop({
    workerId: 'w', concurrency: 3, pollMs: 10, idleMaxMs: 80, leaseSeconds: 60,
    lease: async (_w, limit) => { at.push(Date.now()); return queue.splice(0, limit); },
    run: async () => {},
  });
  await sleep(420);
  const idleAsks = at.length;
  // Every 10 ms would be about 42 asks; backing off to 80 ms it is 10, 20, 40, 80, 80, ... about 8.
  assert.ok(idleAsks >= 4 && idleAsks <= 14, `asked ${idleAsks} times in 420 ms`);
  const gaps = at.slice(1).map((t, i) => t - at[i]!);
  assert.ok(gaps[gaps.length - 1]! > gaps[0]! * 2, `the wait grew: ${gaps.join(', ')}`);

  queue.push(job('batch'));
  const before = at.length;
  await until(() => queue.length === 0, 500);
  await sleep(45);
  assert.ok(at.length - before >= 3, 'after a job the worker is back to its quick pace');
  worker.stop();
  await worker.done;
});

// ── C18 ─────────────────────────────────────────────────────────────────────

test('C18: one heartbeat that could not be sent is not a lost lease; a "no" from the database is', async () => {
  const beats: Beat[] = ['unknown', 'kept', 'unknown', 'unknown', 'kept'];
  let sent = 0;
  const flaky = watchLease({ id: 'j', job_type: 'oauth_sync' }, { workerId: 'w', leaseSeconds: 60, heartbeatMs: 2 }, {
    beat: async () => { sent += 1; return beats[Math.min(sent - 1, beats.length - 1)]!; },
  });
  await until(() => sent >= 5);
  assert.equal(flaky.lost(), false, 'the finished job is completed, not run again');
  flaky.stop();

  let asked = 0;
  const taken = watchLease({ id: 'j', job_type: 'oauth_sync' }, { workerId: 'w', leaseSeconds: 60, heartbeatMs: 2 }, { beat: async () => { asked += 1; return 'lost'; } });
  await until(() => asked >= 1);
  await sleep(2);
  assert.equal(taken.lost(), true);
  taken.stop();
});

test('C18: no heartbeat confirmed for as long as the lease lasts means it has run out', async () => {
  let clock = 0;
  let sent = 0;
  const silent = watchLease({ id: 'j', job_type: 'oauth_sync' }, { workerId: 'w', leaseSeconds: 60, heartbeatMs: 2 }, { beat: async () => { sent += 1; return 'unknown'; }, now: () => clock });
  await until(() => sent >= 2);
  clock = 59_000;
  assert.equal(silent.lost(), false);
  clock = 60_000;
  assert.equal(silent.lost(), true);
  silent.stop();
});

test('C18: the heartbeat against the database: kept for the holder, lost for anyone else, unknown when the call fails', async () => {
  const user = await insertUser(db);
  const conn = await connection(db, user, 'spotify');
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO integration_jobs (user_id, connection_id, job_type, status, lease_owner, leased_until) VALUES ($1, $2, 'oauth_sync', 'leased', 'worker-1', now() + interval '1 minute') RETURNING id`,
    [user, conn],
  );
  assert.equal(await beatOnce(rows[0]!.id, 'worker-1', 60), 'kept');
  assert.equal(await beatOnce(rows[0]!.id, 'worker-2', 60), 'lost');
  const down = { rpc: async () => ({ data: null, error: { code: '57014' } }) } as unknown as typeof supabase;
  assert.equal(await beatOnce(rows[0]!.id, 'worker-1', 60, down), 'unknown');
  const throwing = { rpc: async () => { throw new Error('fetch failed'); } } as unknown as typeof supabase;
  assert.equal(await beatOnce(rows[0]!.id, 'worker-1', 60, throwing), 'unknown');
});

// ── C10 / B213 ──────────────────────────────────────────────────────────────

test('C10: a person is claimed only when a reader is free: never more claimed than being read', async () => {
  const waiting: Claim[] = Array.from({ length: 7 }, (_, i) => ({ user_id: `p${i}`, claimed_at: 't', arrivals: 1 }));
  const limits: number[] = [];
  let claimedNotFinished = 0;
  let most = 0;
  const r = await handleArrivals({
    claim: async (limit = 20) => { limits.push(limit); const got = waiting.splice(0, limit); claimedNotFinished += got.length; most = Math.max(most, claimedNotFinished); return got; },
    mayRun: async () => true,
    read: async () => { await sleep(3); },
    research: async () => {},
    finish: async () => { claimedNotFinished -= 1; return 'done'; },
  }, { concurrency: 2 });
  assert.equal(r.length, 7);
  assert.ok(limits.every((l) => l === 1), 'one person per ask');
  assert.equal(most, 2, 'before this, 20 were claimed at once and the last waited for the other 19');
});

test('C10: a tick reads at most perTick people, and someone handled this tick is not read twice in it', async () => {
  const many: Claim[] = Array.from({ length: 30 }, (_, i) => ({ user_id: `q${i}`, claimed_at: 't', arrivals: 1 }));
  const bounded = await handleArrivals({
    claim: async (limit = 20) => many.splice(0, limit), mayRun: async () => true, read: async () => {}, research: async () => {}, finish: async () => 'done',
  }, { concurrency: 3, perTick: 5 });
  assert.ok(bounded.length >= 5 && bounded.length <= 7, `${bounded.length} read (the bound, plus readers already asking)`);

  // A reading fails and is released; the queue hands the same person straight back.
  const reads: string[] = [];
  const finishes: string[] = [];
  let handedOut = 0;
  const r = await handleArrivals({
    claim: async () => { handedOut += 1; return handedOut <= 3 ? [{ user_id: 'again', claimed_at: `t${handedOut}`, arrivals: 1 }] : []; },
    mayRun: async () => true,
    read: async (u) => { reads.push(u); throw new Error('boom'); },
    research: async () => {},
    finish: async (c, ok) => { finishes.push(`${c.claimed_at} ${ok}`); return 'released'; },
  }, { concurrency: 1 });
  assert.deepEqual(reads, ['again'], 'read once this tick');
  assert.deepEqual(finishes, ['t1 false', 't2 false', 't3 false'], 'every claim on them is given back, at the end of the tick');
  assert.deepEqual(r, [{ userId: 'again', outcome: 'released', error: 'boom' }]);
});

test('C10 (review of #175): one person whose reading always fails no longer stops the readers; everyone behind them is read in the same tick', async () => {
  // The queue as migration 132 had it: a released person goes straight back to the HEAD.
  const queue: Claim[] = [{ user_id: 'always-fails', claimed_at: 't', arrivals: 1 }, ...Array.from({ length: 12 }, (_, i) => ({ user_id: `ok${i}`, claimed_at: 't', arrivals: 1 }))];
  const reads: string[] = [];
  let releasedDuringTick = 0;
  let tickOver = false;
  const r = await handleArrivals({
    claim: async (limit = 20) => queue.splice(0, limit),
    mayRun: async () => true,
    read: async (u) => { reads.push(u); await sleep(1); if (u === 'always-fails') throw new Error('bad row'); },
    research: async () => {},
    finish: async (c, ok) => {
      if (ok) return 'done';
      if (!tickOver) releasedDuringTick += 1;
      queue.unshift(c);
      return 'released';
    },
  }, { concurrency: 2 }).finally(() => { tickOver = true; });
  assert.equal(reads.filter((u) => u === 'always-fails').length, 1, 'tried once');
  assert.equal(reads.length, 13, 'all 12 others were read; before, the tick stopped at about 2');
  assert.deepEqual(r.filter((x) => x.outcome === 'done').length, 12);
  assert.deepEqual(r.find((x) => x.userId === 'always-fails'), { userId: 'always-fails', outcome: 'released', error: 'bad row' });
  assert.deepEqual(queue.map((c) => c.user_id), ['always-fails'], 'released only once the readers were done');
  assert.equal(releasedDuringTick, 1);
});

test('C10 (review of #175): in the database a failed reading waits before the next try, longer each time, and a success clears the wait', async () => {
  const { db: own } = await freshDatabase();
  const client = supabaseOnPglite(own) as unknown as typeof supabase;
  const failing = await insertUser(own);
  const fine = await insertUser(own);
  for (const id of [failing, fine]) await own.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'x')`, [id]);
  await own.query(`UPDATE material_arrivals SET last_arrival_at = now() - interval '3 minutes', first_pending_at = now() - interval '3 minutes'`);
  // The failing person is first in line.
  await own.query(`UPDATE material_arrivals SET first_pending_at = now() - interval '9 minutes' WHERE user_id = $1`, [failing]);
  const row = async () => (await own.query<{ failures: number; wait: number | null; claimed_at: Date | null }>(
    `SELECT failures, EXTRACT(EPOCH FROM next_attempt_at - now())::float AS wait, claimed_at FROM material_arrivals WHERE user_id = $1`, [failing])).rows[0]!;

  const first = await claimFromDb(client, 1);
  assert.equal(first[0]!.user_id, failing);
  assert.equal(await finishInDb(first[0]!, false, client), 'released');
  let state = await row();
  assert.equal(state.failures, 1);
  assert.ok(state.wait! > 110 && state.wait! <= 120, `waits 2 minutes (${state.wait})`);
  assert.equal(state.claimed_at, null);

  // The very next ask goes to the person behind them, not back to them.
  const next = await claimFromDb(client, 1);
  assert.deepEqual(next.map((c) => c.user_id), [fine]);
  assert.deepEqual(await claimFromDb(client, 20), [], 'and the failing one is not handed out while they wait');

  // The wait passes; they fail again; the next wait is twice as long.
  await own.query(`UPDATE material_arrivals SET next_attempt_at = now() - interval '1 second' WHERE user_id = $1`, [failing]);
  const second = await claimFromDb(client, 1);
  assert.equal(second[0]!.user_id, failing);
  await finishInDb(second[0]!, false, client);
  state = await row();
  assert.equal(state.failures, 2);
  assert.ok(state.wait! > 230 && state.wait! <= 240, `then 4 minutes (${state.wait})`);

  // Many failures: never more than an hour.
  await own.query(`UPDATE material_arrivals SET failures = 40, next_attempt_at = NULL WHERE user_id = $1`, [failing]);
  const third = await claimFromDb(client, 1);
  await finishInDb(third[0]!, false, client);
  assert.ok((await row()).wait! <= 3600);

  // More arrives while a later reading succeeds: the wait and the count are cleared.
  await own.query(`UPDATE material_arrivals SET next_attempt_at = NULL WHERE user_id = $1`, [failing]);
  const fourth = await claimFromDb(client, 1);
  await own.query(`UPDATE material_arrivals SET last_arrival_at = now() + interval '1 second' WHERE user_id = $1`, [failing]);
  assert.equal(await finishInDb(fourth[0]!, true, client), 'more_arrived');
  state = await row();
  assert.deepEqual({ failures: state.failures, wait: state.wait }, { failures: 0, wait: null });
  await own.close();
});

// ── Weekly episode, resumable (review of #175) ──────────────────────────────

test('weekly: the week starts on the latest Sunday 06:00 UTC', () => {
  assert.equal(weekStart(new Date('2026-11-22T06:00:00Z')).toISOString(), '2026-11-22T06:00:00.000Z');
  assert.equal(weekStart(new Date('2026-11-22T15:30:00Z')).toISOString(), '2026-11-22T06:00:00.000Z');
  assert.equal(weekStart(new Date('2026-11-22T05:59:00Z')).toISOString(), '2026-11-15T06:00:00.000Z', 'before 6am on a Sunday it is still last week');
  assert.equal(weekStart(new Date('2026-11-25T12:00:00Z')).toISOString(), '2026-11-22T06:00:00.000Z');
  assert.equal(weekStart(new Date('2027-01-02T23:00:00Z')).toISOString(), '2026-12-27T06:00:00.000Z', 'across a year end');
});

test('weekly: who the run is finished with', () => {
  const now = new Date('2026-11-22T08:00:00Z');
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
  const done = doneThisWeek([
    { user_id: 'made', status: 'completed', started_at: at(100), notes: null },
    { user_id: 'in-progress', status: 'running', started_at: at(5), notes: null },
    { user_id: 'cut-off', status: 'running', started_at: at(45), notes: null },
    { user_id: 'failed-once', status: 'failed', started_at: at(90), notes: null },
    { user_id: 'failed-twice', status: 'failed', started_at: at(90), notes: null },
    { user_id: 'failed-twice', status: 'failed', started_at: at(30), notes: null },
    { user_id: 'first-episode-only', status: 'completed', started_at: at(20), notes: 'v2: first episode (onboarding pipeline)' },
  ], now);
  assert.deepEqual([...done].sort(), ['failed-twice', 'in-progress', 'made']);
});

test('weekly (review of #175): a run cut off by a deploy is finished by the next tick; people already done are skipped, and a complete week makes nothing more', async () => {
  const { db: own } = await freshDatabase();
  const fake = supabaseOnPglite(own);
  const real = { from: supabase.from, rpc: supabase.rpc };
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
  const realLog = console.log;
  console.log = () => {};
  try {
    const sunday6 = new Date('2026-11-22T06:00:00Z');
    const now = new Date('2026-11-22T07:00:00Z'); // the first catch-up tick
    const person = async (materialAt: string) => {
      const id = await insertUser(own);
      await own.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', 'x', $2)`, [id, materialAt]);
      return id;
    };
    const run = (id: string, status: string, startedAt: string, notes: string | null = null) => own.query(
      `INSERT INTO pipeline_run_traces (user_id, kind, status, triggered_by, started_at, notes) VALUES ($1, 'podcast', $2, 'cron', $3, $4)`, [id, status, startedAt, notes]);
    const lastWeek = '2026-11-18T10:00:00Z';

    // The 6am run got through two people, was on the third when the deploy killed it, and never reached the rest.
    const made = await person(lastWeek);
    const quietWeek = await person(lastWeek);
    const cutOff = await person(lastWeek);
    const neverReached = [await person(lastWeek), await person(lastWeek)];
    await run(made, 'completed', '2026-11-22T06:01:00Z');
    await run(quietWeek, 'completed', '2026-11-22T06:04:00Z');
    await run(cutOff, 'running', '2026-11-22T06:07:00Z');
    // Had an episode LAST week, and a first episode this morning: neither is this week's run.
    await run(neverReached[0]!, 'completed', '2026-11-15T06:02:00Z');
    await run(neverReached[1]!, 'completed', '2026-11-22T06:30:00Z', 'first episode (onboarding pipeline)');
    // Signed up after the run began: not this week's.
    const newToday = await person('2026-11-22T06:40:00Z');
    // Nothing new for three weeks.
    const dormant = await person('2026-10-28T10:00:00Z');

    const makes: string[] = [];
    const deps = {
      now: () => now,
      maySpend: async () => ({ allowed: true }),
      make: async (id: string) => { makes.push(id); await run(id, 'completed', now.toISOString()); return { episodeId: 'e', title: 't' }; },
    };
    assert.deepEqual(await runWeeklyPodcasts(deps), { eligible: 5, alreadyDone: 2, ran: 3 });
    assert.deepEqual([...makes].sort(), [cutOff, ...neverReached].sort(), 'the three the cut-off run left');
    assert.ok(!makes.includes(newToday) && !makes.includes(dormant) && !makes.includes(made) && !makes.includes(quietWeek));

    // The next hourly tick: the week is complete.
    makes.length = 0;
    assert.deepEqual(await runWeeklyPodcasts({ ...deps, now: () => new Date('2026-11-22T08:00:00Z') }), { eligible: 5, alreadyDone: 5, ran: 0 });
    assert.deepEqual(makes, []);

    // Next Sunday is a new week: everyone with material in its 14 days is due again.
    const nextWeek = await runWeeklyPodcasts({ ...deps, now: () => new Date(sunday6.getTime() + 7 * 24 * 3600_000) });
    assert.deepEqual({ eligible: nextWeek.eligible, alreadyDone: nextWeek.alreadyDone }, { eligible: 6, alreadyDone: 0 });
  } finally {
    console.log = realLog;
    Object.assign(supabase, real);
    await own.close();
  }
});

test('weekly: the catch-up is on the cron table for the rest of Sunday and shares the 6am job\'s lease, so the two never run at once', async () => {
  assert.equal(weeklyPodcastCatchUp.schedule, '0 7-23 * * 0');
  assert.equal(weeklyPodcastCatchUp.flag, weeklyPodcast.flag);
  assert.equal(weeklyPodcastCatchUp.lease, weeklyPodcast.name);

  let runs = 0;
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const main: CronJob = { ...weeklyPodcast, run: async () => { runs += 1; await gate; } };
  const catchUp: CronJob = { ...weeklyPodcastCatchUp, run: async () => { runs += 1; } };
  const sixAm = runTick(main, { log: () => {} });
  await until(() => runs === 1);
  assert.equal(await runTick(catchUp, { log: () => {} }), 'held_elsewhere', 'the 6am run is still going at 7');
  finish();
  await sixAm;
  assert.equal(await runTick(catchUp, { log: () => {} }), 'ran');
  assert.equal(runs, 2);
});

test('C10: against the database, an ask for one claims one and leaves the rest unclaimed', async () => {
  const { db: own } = await freshDatabase();
  const client = supabaseOnPglite(own) as unknown as typeof supabase;
  const people = [await insertUser(own), await insertUser(own), await insertUser(own)];
  for (const id of people) await own.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'x')`, [id]);
  await own.query(`UPDATE material_arrivals SET last_arrival_at = now() - interval '3 minutes'`);
  assert.equal((await claimFromDb(client, 1)).length, 1);
  assert.equal((await own.query(`SELECT 1 FROM material_arrivals WHERE claimed_at IS NULL`)).rows.length, 2);

  const read: string[] = [];
  const r = await handleArrivals({
    claim: (limit) => claimFromDb(client, limit ?? 1),
    finish: async (c, ok) => {
      const { data } = await client.rpc('finish_material_arrival', { p_user: c.user_id, p_claimed_at: c.claimed_at, p_succeeded: ok });
      return data as 'done';
    },
    mayRun: async () => true, read: async (u) => { read.push(u); }, research: async () => {},
  });
  assert.equal(r.length, 2, 'the two still waiting');
  assert.equal(new Set(read).size, 2);
  await own.close();
});

// ── C12 ─────────────────────────────────────────────────────────────────────

test('C12: a heartbeat ends itself once none of its rows is still being processed', async () => {
  const user = await insertUser(db);
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO raw_content (user_id, content_type, content, processing_status, processing_started_at) VALUES ($1, 'journal_entry', 'x', 'processing', now() - interval '5 minutes') RETURNING id`,
    [user],
  );
  const id = rows[0]!.id;
  const before = heartbeatsRunning();
  const beat = startHeartbeat([id], 5);
  assert.equal(heartbeatsRunning(), before + 1);
  const startedAt = async () => (await db.query<{ t: Date | null }>(`SELECT processing_started_at AS t FROM raw_content WHERE id = $1`, [id])).rows[0]!.t;
  const first = await startedAt();
  await sleep(40);
  assert.ok((await startedAt())!.getTime() > first!.getTime(), 'a live run keeps its lease fresh');
  assert.equal(heartbeatsRunning(), before + 1, 'and its heartbeat keeps going');

  // The run ended without calling stop(): the row is released, the timer notices and goes.
  await db.query(`UPDATE raw_content SET processing_status = 'pending', processing_started_at = NULL WHERE id = $1`, [id]);
  await until(() => heartbeatsRunning() === before);
  beat.stop(); // stopping twice is harmless
  assert.equal(heartbeatsRunning(), before);
});

test('C12: an ingest that fails leaves no heartbeat behind', async () => {
  const user = await insertUser(db);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, processing_status) VALUES ($1, 'journal_entry', 'Went for a long walk and thought about the launch.', 'pending')`, [user]);
  const before = heartbeatsRunning();
  const realFrom = supabase.from;
  // The first read after the claim fails outright.
  Object.assign(supabase, { from: (table: string) => {
    if (table === 'goals') throw new Error('database went away');
    return (realFrom as (t: string) => unknown)(table);
  } });
  const realError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(runIngest({ userId: user, triggeredBy: 'cron' }), /database went away/);
  } finally {
    console.error = realError;
    Object.assign(supabase, { from: realFrom });
  }
  assert.equal(heartbeatsRunning(), before, 'before this, every failed ingest left a timer updating its rows every minute for good');
  const { rows } = await db.query<{ processing_status: string }>(`SELECT processing_status FROM raw_content WHERE user_id = $1`, [user]);
  assert.notEqual(rows[0]!.processing_status, 'processing', 'and the claim was released as before');
});

// ── C15 ─────────────────────────────────────────────────────────────────────

test('C15: spend is summed in the database, to the same answer as reading every row, in one call', async () => {
  const { db: own } = await freshDatabase();
  const real = supabaseOnPglite(own);
  const user = await insertUser(own);
  const other = await insertUser(own);
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  await own.query(
    `INSERT INTO pipeline_run_traces (user_id, kind, status, started_at, cost_breakdown) VALUES
       ($1, 'podcast', 'completed', now() - interval '1 hour', '{"est_usd": 1.9}'),
       ($1, 'ingest', 'completed', now() - interval '2 hours', '{"est_usd": 0.3}'),
       ($1, 'ingest', 'completed', now() - interval '2 hours', '{"est_usd": "0.05"}'),
       ($1, 'ingest', 'running', now() - interval '3 hours', NULL),
       ($1, 'ingest', 'completed', now() - interval '3 hours', '{"est_usd": null}'),
       ($1, 'podcast', 'completed', now() - interval '30 hours', '{"est_usd": 7}'),
       ($2, 'podcast', 'completed', now() - interval '1 hour', '{"est_usd": 2}')`,
    [user, other],
  );
  await own.query(
    `INSERT INTO question_research_log (user_id, question_id, researched_at, material_until, items_read, outcome, cost_usd)
     VALUES ($1, 12, now() - interval '1 hour', now(), 1, 'unchanged', 0.4)`,
    [user],
  );
  // More ledger rows than one page: the old read needed several requests for these.
  await own.query(
    `INSERT INTO spend_ledger (user_id, at, kind, usd) SELECT $1, now() - interval '10 minutes', 'conversation', 0.001 FROM generate_series(1, $2::int)`,
    [user, MAX_ROWS + 500],
  );
  await own.query(`INSERT INTO spend_ledger (user_id, kind, usd) VALUES ($1, 'first_pass_try', 0)`, [user]);

  let calls = 0;
  const counted = { from: (t: string) => { calls += 1; return real.from(t); }, rpc: (f: string, a: Record<string, unknown>) => { calls += 1; return real.rpc(f, a); } } as unknown as typeof supabase;
  const summed = await spendSince(user, since, counted);
  assert.equal(calls, 1, 'one call, where reading the rows took one per page per table');
  assert.equal(Number(summed.totalUsd.toFixed(3)), 4.15);
  assert.deepEqual(Object.keys(summed.byKind).sort(), ['conversation', 'first_pass_try', 'ingest', 'podcast', 'research']);
  assert.equal(summed.byKind.first_pass_try, 0);

  // Code deployed before the SQL: the rows are read as before, and the answer is the same.
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    const noFunction = { from: real.from, rpc: async () => ({ data: null, error: { code: 'PGRST202' } }) } as unknown as typeof supabase;
    const byRow = await spendSince(user, since, noFunction);
    assert.equal(Number(byRow.totalUsd.toFixed(3)), 4.15);
    assert.deepEqual(Object.keys(byRow.byKind).sort(), Object.keys(summed.byKind).sort());
    for (const kind of Object.keys(summed.byKind)) assert.equal(Number(byRow.byKind[kind]!.toFixed(4)), Number(summed.byKind[kind]!.toFixed(4)), kind);
    // A client with no rpc at all (a hand-written test double) also falls back rather than throwing.
    const fromOnly = { from: real.from } as unknown as typeof supabase;
    assert.equal(Number((await spendSince(user, since, fromOnly)).totalUsd.toFixed(3)), 4.15);
  } finally {
    console.warn = realWarn;
  }

  // Everyone, for the staging cap.
  assert.equal(Number((await projectSpendSince(since, real as unknown as typeof supabase)).totalUsd.toFixed(3)), 6.15);
  // Someone with nothing: no kinds, not a research line at $0.
  const nobody = await insertUser(own);
  assert.deepEqual(await spendSince(nobody, since, real as unknown as typeof supabase), { userId: nobody, since, byKind: {}, totalUsd: 0 });
  await own.close();
});
