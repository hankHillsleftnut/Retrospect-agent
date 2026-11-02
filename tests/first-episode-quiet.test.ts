import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { advanceOnboarding, loadOnboardingFacts, stageFor, QUIET_MS, FIRST_EPISODE_NOTE, type AdvanceDeps } from '../src/onboarding/pipeline';
import { makeEpisodeStep } from '../src/jobs/onboarding-pipeline';
import { runPodcast, type PodcastResult } from '../src/pipelines/podcast';
import { supabase } from '../src/db/supabase';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';

/**
 * BR.quiet: a quiet or failed first episode is recorded once and not re-made.
 *
 * Before this, stageFor answered `making_episode` while no episode was ready,
 * so a v2 quiet_week / nothing_safe_to_say result (no row written) and the
 * legacy thin-data throw both ran the writer again every tick until the daily
 * spending cap tripped (R2). Now every attempt that makes no episode leaves one
 * spend_ledger mark (kind first_episode_try, usd 0, model = the outcome or
 * 'failed'); a quiet mark ends the first episode, a failed one allows at most
 * three tries per rolling 24 hours.
 */

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  // users.access comes from the backend's migration 007 (shared database); mirrored as it is applied.
  await db.exec(`ALTER TABLE users ADD COLUMN IF NOT EXISTS access TEXT;
    UPDATE users SET access = 'member' WHERE access IS NULL;
    ALTER TABLE users ALTER COLUMN access SET DEFAULT 'waitlisted';
    ALTER TABLE users ALTER COLUMN access SET NOT NULL;`);
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

/** A member whose answers are in and read, with the first pass already tried: the episode comes next. */
async function readyForEpisode(): Promise<string> {
  const id = await insertUser(db);
  await db.query(`UPDATE users SET access = 'member', created_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [id]);
  await db.query(
    `INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, 'journal_entry', 'an answer', 'completed', NOW() - INTERVAL '10 minutes')`,
    [id],
  );
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, model) VALUES ($1, 'first_pass', 0, NULL)`, [id]);
  return id;
}

const marks = async (userId: string) => (await db.query<{ kind: string; usd: string; model: string | null }>(
  `SELECT kind, usd::text, model FROM spend_ledger WHERE user_id = $1 AND kind = 'first_episode_try' ORDER BY at`, [userId])).rows;

const quietRun = (outcome: 'quiet_week' | 'nothing_safe_to_say'): PodcastResult => ({
  outcome, traceId: null, episodeId: null, script: '', audioPath: null, audioUrl: null, summary: '', title: '', description: '',
  mood: 'reflective', durationSeconds: 0, cost: [],
});
const madeRun = (): PodcastResult => ({ ...quietRun('quiet_week'), outcome: 'made', episodeId: 'ep-1', script: 'hello', title: 'One' });

/** One pipeline tick for one person: real facts, the real episode step around a stubbed writer. */
function ticker(run: (userId: string) => Promise<PodcastResult>, mayMakeEpisode = true) {
  const runs: string[] = [];
  const deps: AdvanceDeps = {
    loadFacts: (id) => loadOnboardingFacts(id, supabase),
    firstPass: async () => { throw new Error('the first pass must not run: it was tried'); },
    makeEpisode: makeEpisodeStep({ run: async (id) => { runs.push(id); return run(id); } }),
    mayMakeEpisode: async () => mayMakeEpisode,
  };
  return { runs, tick: (id: string) => advanceOnboarding(id, deps) };
}

test('stageFor: a quiet mark ends the first episode; a ready episode (the weekly cron, later) still wins', () => {
  const now = new Date('2026-10-19T22:00:00Z');
  const base = {
    outstandingJobs: 0, outstandingRows: 0, lastArrivalAt: null, startedAt: '2026-10-19T21:00:00Z', answers: 28, firstPassRuns: 1,
    episodesReady: 0, episodeRunning: false, firstEpisodeQuiet: false, firstEpisodeTries24h: 0, access: 'member',
  };
  assert.equal(stageFor(base, now), 'making_episode');
  assert.equal(stageFor({ ...base, firstEpisodeQuiet: true }, now), 'quiet');
  assert.equal(stageFor({ ...base, firstEpisodeQuiet: true, firstEpisodeTries24h: 3 }, now), 'quiet');
  assert.equal(stageFor({ ...base, firstEpisodeQuiet: true, episodesReady: 1 }, now), 'ready');
  // Used-up tries are an action, not a stage: the stage stays making_episode and the tick says tries_used_today.
  assert.equal(stageFor({ ...base, firstEpisodeTries24h: 3 }, now), 'making_episode');
});

test('(a) a v2 quiet week: the writer runs once, ticks 2..5 run it no more, stage quiet, one mark', async () => {
  const userId = await readyForEpisode();
  const { runs, tick } = ticker(async () => quietRun('quiet_week'));
  assert.deepEqual(await tick(userId), { stage: 'making_episode', action: 'made_episode' });
  for (let i = 2; i <= 5; i++) {
    assert.deepEqual(await tick(userId), { stage: 'quiet', action: 'nothing_to_do' }, `tick ${i}`);
  }
  assert.equal(runs.length, 1, 'the writer ran once');
  assert.deepEqual(await marks(userId), [{ kind: 'first_episode_try', usd: '0.000000', model: 'quiet_week' }]);
});

test('(a2) nothing safe to say ends the first episode the same way', async () => {
  const userId = await readyForEpisode();
  const { runs, tick } = ticker(async () => quietRun('nothing_safe_to_say'));
  await tick(userId);
  assert.deepEqual(await tick(userId), { stage: 'quiet', action: 'nothing_to_do' });
  assert.equal(runs.length, 1);
  assert.deepEqual((await marks(userId)).map((m) => m.model), ['nothing_safe_to_say']);
});

test('(b) legacy writer on thin data: a quiet_week result (trace completed), recorded once, never retried', async () => {
  const userId = await readyForEpisode();
  delete process.env.EPISODE_PLANNER;
  delete process.env.EPISODE_PLANNER_V2_USERS;
  // The real legacy writer against a person with no insights, observations, profile or understanding.
  const { runs, tick } = ticker((id) => runPodcast({ userId: id, triggeredBy: 'cron', notes: 'test' }));
  assert.deepEqual(await tick(userId), { stage: 'making_episode', action: 'made_episode' });
  assert.deepEqual(await tick(userId), { stage: 'quiet', action: 'nothing_to_do' });
  assert.equal(runs.length, 1);
  assert.deepEqual((await marks(userId)).map((m) => m.model), ['quiet_week']);
  const traces = (await db.query<{ status: string }>(`SELECT status FROM pipeline_run_traces WHERE user_id = $1 AND kind = 'podcast'`, [userId])).rows;
  assert.deepEqual(traces.map((t) => t.status), ['completed'], 'thin data is a state, not a failure');
});

test('(c) a writer that throws: three tries, then the fourth tick answers tries_used_today and calls no model', async () => {
  const userId = await readyForEpisode();
  const { runs, tick } = ticker(async () => { throw new Error('writer broke'); });
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(tick(userId), /writer broke/, `try ${i} surfaces the failure`);
    assert.equal(stageFor(await loadOnboardingFacts(userId, supabase), new Date()), 'making_episode', `try ${i}: a failure allows retry`);
  }
  assert.deepEqual(await tick(userId), { stage: 'making_episode', action: 'tries_used_today' });
  assert.deepEqual(await tick(userId), { stage: 'making_episode', action: 'tries_used_today' });
  assert.equal(runs.length, 3, 'exactly three runs');
  assert.deepEqual((await marks(userId)).map((m) => m.model), ['failed', 'failed', 'failed']);
});

test('(c2) failed tries older than 24 hours do not count: the person is tried again', async () => {
  const userId = await readyForEpisode();
  await db.query(
    `INSERT INTO spend_ledger (user_id, kind, usd, model, at) VALUES ($1, 'first_episode_try', 0, 'failed', NOW() - INTERVAL '25 hours'), ($1, 'first_episode_try', 0, 'failed', NOW() - INTERVAL '25 hours'), ($1, 'first_episode_try', 0, 'failed', NOW() - INTERVAL '25 hours')`,
    [userId],
  );
  const f = await loadOnboardingFacts(userId, supabase);
  assert.equal(f.firstEpisodeTries24h, 0);
  const { runs, tick } = ticker(async () => madeRun());
  assert.equal((await tick(userId)).action, 'made_episode');
  assert.equal(runs.length, 1);
});

test('material that arrives after a quiet mark reopens the first episode, bounded by the daily tries', async () => {
  const userId = await readyForEpisode();
  const quiet = ticker(async () => quietRun('quiet_week'));
  await quiet.tick(userId);
  assert.equal((await quiet.tick(userId)).stage, 'quiet');
  // A slow import lands after the mark (the reading timeout had moved them on).
  await db.query(
    `INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, 'journal_entry', 'late material', 'completed', NOW() + INTERVAL '1 second')`,
    [userId],
  );
  const f = await loadOnboardingFacts(userId, supabase, new Date(Date.now() + QUIET_MS + 2000));
  assert.equal(f.firstEpisodeQuiet, false);
  assert.equal(stageFor(f, new Date(Date.now() + QUIET_MS + 2000)), 'making_episode');
  assert.equal(f.firstEpisodeTries24h, 1, 'the quiet try still counts toward the day');
});

test('a mark that keeps failing to write cannot rerun the writer every tick: the trace the run wrote counts too', async () => {
  const userId = await readyForEpisode();
  for (let i = 0; i < 3; i++) {
    // Two legacy first-episode traces and one planner-v2 one (v2 prefixes its own tag).
    const notes = i === 2 ? `planner v2: ${FIRST_EPISODE_NOTE}` : FIRST_EPISODE_NOTE;
    await db.query(`INSERT INTO pipeline_run_traces (user_id, kind, status, triggered_by, notes) VALUES ($1, 'podcast', 'completed', 'cron', $2)`, [userId, notes]);
  }
  const f = await loadOnboardingFacts(userId, supabase);
  assert.equal(f.firstEpisodeTries24h, 3);
  const { runs, tick } = ticker(async () => quietRun('quiet_week'));
  assert.deepEqual(await tick(userId), { stage: 'making_episode', action: 'tries_used_today' });
  assert.equal(runs.length, 0);
});

test('weekly and manual podcast runs are not first-episode tries: three of them never use up the day', async () => {
  const userId = await readyForEpisode();
  await db.query(`INSERT INTO pipeline_run_traces (user_id, kind, status, triggered_by, notes) VALUES ($1, 'podcast', 'completed', 'cron', NULL)`, [userId]);
  await db.query(`INSERT INTO pipeline_run_traces (user_id, kind, status, triggered_by, notes) VALUES ($1, 'podcast', 'failed', 'http', 'POST /podcasts')`, [userId]);
  await db.query(`INSERT INTO pipeline_run_traces (user_id, kind, status, triggered_by, notes) VALUES ($1, 'podcast', 'completed', 'cron', 'planner v2')`, [userId]);
  const f = await loadOnboardingFacts(userId, supabase);
  assert.equal(f.firstEpisodeTries24h, 0);
  const { runs, tick } = ticker(async () => madeRun());
  assert.deepEqual(await tick(userId), { stage: 'making_episode', action: 'made_episode' });
  assert.equal(runs.length, 1);
});

test('a failed latest-arrival read stops the tick instead of passing a quiet mark off as current', async () => {
  const userId = await readyForEpisode();
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, model) VALUES ($1, 'first_episode_try', 0, 'quiet_week')`, [userId]);
  // raw_content: the outstanding-rows count still works; the latest-arrival read (order/limit/maybeSingle) fails.
  const failing = {
    from: (table: string) => {
      if (table !== 'raw_content') return supabase.from(table as never);
      const real = supabase.from(table as never) as unknown as { select: (...a: unknown[]) => Record<string, unknown> };
      return {
        select: (...args: unknown[]) => {
          const q = real.select(...args);
          q.order = () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: { code: '57P01' } }) }) });
          return q;
        },
      };
    },
  } as unknown as typeof supabase;
  await assert.rejects(loadOnboardingFacts(userId, failing), /could not read the latest arrival code=57P01/);
});

test('the quiet mark carries the run start time: material arriving mid-run reopens the first episode', async () => {
  const userId = await readyForEpisode();
  // After the fixture's content (10 minutes ago), so the mark is current until something newer lands.
  const start = new Date();
  const step = makeEpisodeStep({ run: async () => quietRun('quiet_week'), now: () => start, db: supabase });
  await step(userId);
  const rows = (await db.query<{ at: string }>(`SELECT at FROM spend_ledger WHERE user_id = $1 AND kind = 'first_episode_try'`, [userId])).rows;
  assert.equal(rows.length, 1);
  assert.equal(new Date(rows[0]!.at).getTime(), start.getTime(), 'stamped with the start, not when the writer came back');
  assert.equal((await loadOnboardingFacts(userId, supabase, start)).firstEpisodeQuiet, true, 'nothing newer than the mark yet: it holds');
  // A row that arrived 30 seconds into the run is newer than the mark: the mark no longer holds.
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, 'journal_entry', 'late', 'completed', $2)`, [userId, new Date(start.getTime() + 30_000).toISOString()]);
  const f = await loadOnboardingFacts(userId, supabase, new Date(start.getTime() + 30 * 60 * 1000));
  assert.equal(f.firstEpisodeQuiet, false);
});

test('a failed ledger read stops the tick instead of counting as zero', async () => {
  const failing = {
    from: (table: string) => table === 'spend_ledger'
      ? { select: () => ({ eq: () => ({ eq: () => ({ gte: async () => ({ count: null, error: { code: 'XX000' } }), in: () => ({ order: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) }) }) }) }
      : supabase.from(table as never),
  } as unknown as typeof supabase;
  const userId = await readyForEpisode();
  await assert.rejects(loadOnboardingFacts(userId, failing), /could not count first-episode tries code=XX000/);
});

test("(d) another person's marks never stop a person", async () => {
  const a = await readyForEpisode(), b = await readyForEpisode(), c = await readyForEpisode();
  const quiet = ticker(async () => quietRun('quiet_week'));
  await quiet.tick(a);
  assert.equal((await quiet.tick(a)).stage, 'quiet');
  const failing = ticker(async () => { throw new Error('writer broke'); });
  for (let i = 0; i < 3; i++) await assert.rejects(failing.tick(c));
  assert.equal((await failing.tick(c)).action, 'tries_used_today');
  // b is untouched by a's quiet mark and c's three failures.
  const fb = await loadOnboardingFacts(b, supabase);
  assert.equal(fb.firstEpisodeQuiet, false);
  assert.equal(fb.firstEpisodeTries24h, 0);
  const made = ticker(async () => madeRun());
  assert.deepEqual(await made.tick(b), { stage: 'making_episode', action: 'made_episode' });
  assert.equal(made.runs.length, 1);
  assert.deepEqual(await marks(b), []);
});

test('(e) a made episode writes no mark', async () => {
  const userId = await readyForEpisode();
  const { tick } = ticker(async () => madeRun());
  assert.equal((await tick(userId)).action, 'made_episode');
  assert.deepEqual(await marks(userId), []);
});

test('the spending cap still comes first: refused, nothing runs and nothing is marked', async () => {
  const userId = await readyForEpisode();
  const { runs, tick } = ticker(async () => madeRun(), false);
  assert.deepEqual(await tick(userId), { stage: 'making_episode', action: 'over_spending_limit' });
  assert.equal(runs.length, 0);
  assert.deepEqual(await marks(userId), []);
});

test('a mark that cannot be written is logged by code and does not throw', async () => {
  const codes: string[] = [];
  const original = console.error;
  console.error = (msg: unknown) => { codes.push(String(msg)); };
  try {
    const failing = { from: () => ({ insert: async () => ({ error: { code: 'XX000' } }) }) } as unknown as typeof supabase;
    const step = makeEpisodeStep({ run: async () => quietRun('quiet_week'), db: failing });
    const result = await step('u-failing-write');
    assert.equal((result as PodcastResult).outcome, 'quiet_week');
  } finally {
    console.error = original;
  }
  assert.equal(codes.length, 1);
  assert.match(codes[0]!, /code=XX000/);
});
