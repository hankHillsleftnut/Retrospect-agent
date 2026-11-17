import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { stageFor, advanceOnboarding, advanceTowardEpisode, loadOnboardingFacts, QUIET_MS, READING_TIMEOUT_MS, type OnboardingFacts, type AdvanceDeps } from '../src/onboarding/pipeline';
import { makeFirstPassStep, onePerPerson, runOnboardingPipeline, advanceOnce } from '../src/jobs/onboarding-pipeline';
import { runFirstPass } from '../src/questions/run-first-pass';
import { usageLines } from '../src/pipelines/spend-ledger';
import { supabase } from '../src/db/supabase';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';

/** From "just connected" to "first episode ready", one safe step at a time. */

const NOW = new Date('2026-10-19T22:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const facts = (over: Partial<OnboardingFacts> = {}): OnboardingFacts => ({
  outstandingJobs: 0, outstandingRows: 0, lastArrivalAt: ago(QUIET_MS + 1000), startedAt: ago(5 * 60 * 1000),
  answers: 0, firstPassRuns: 0, episodesReady: 0, episodeRunning: false, firstEpisodeQuiet: false, firstEpisodeTries24h: 0, access: 'member', ...over,
});

test('still reading while jobs or entries are outstanding', () => {
  assert.equal(stageFor(facts({ outstandingJobs: 3 }), NOW), 'reading');
  assert.equal(stageFor(facts({ outstandingRows: 12 }), NOW), 'reading');
});

test('still reading if material arrived moments ago, even with nothing queued', () => {
  assert.equal(stageFor(facts({ lastArrivalAt: ago(10_000) }), NOW), 'reading');
});

test('nobody waits on reading forever: after the timeout it moves on regardless', () => {
  assert.equal(stageFor(facts({ outstandingJobs: 3, startedAt: ago(READING_TIMEOUT_MS + 1) }), NOW), 'understanding');
});

test('read, then answered, then an episode: understanding -> making_episode -> ready', () => {
  assert.equal(stageFor(facts(), NOW), 'understanding');
  assert.equal(stageFor(facts({ answers: 28 }), NOW), 'making_episode');
  assert.equal(stageFor(facts({ answers: 28, episodesReady: 1 }), NOW), 'ready');
});

test('a first pass that answered nothing is not run again: the episode comes next', () => {
  assert.equal(stageFor(facts({ answers: 0, firstPassRuns: 1 }), NOW), 'making_episode');
  assert.equal(stageFor(facts({ answers: 0, firstPassRuns: 1, episodesReady: 1 }), NOW), 'ready');
  // Someone with answers behaves exactly as before, tried or not.
  assert.equal(stageFor(facts({ answers: 28, firstPassRuns: 0 }), NOW), 'making_episode');
  assert.equal(stageFor(facts({ answers: 28, firstPassRuns: 2 }), NOW), 'making_episode');
});

function steps(f: OnboardingFacts, mayMakeEpisode = true) {
  const done: string[] = [];
  const deps: AdvanceDeps = {
    loadFacts: async () => f,
    firstPass: async () => { done.push('first_pass'); },
    makeEpisode: async () => { done.push('episode'); },
    mayMakeEpisode: async () => mayMakeEpisode,
    now: () => NOW,
  };
  return { done, deps };
}

test('advance runs the first pass once reading is done, and nothing else', async () => {
  const { done, deps } = steps(facts());
  assert.deepEqual(await advanceOnboarding('u', deps), { stage: 'understanding', action: 'ran_first_pass' });
  assert.deepEqual(done, ['first_pass']);
});

test('advance makes the first episode after the first pass', async () => {
  const { done, deps } = steps(facts({ answers: 30 }));
  assert.equal((await advanceOnboarding('u', deps)).action, 'made_episode');
  assert.deepEqual(done, ['episode']);
});

test('never two episodes: one already being made is left alone', async () => {
  const { done, deps } = steps(facts({ answers: 30, episodeRunning: true }));
  assert.equal((await advanceOnboarding('u', deps)).action, 'episode_already_running');
  assert.deepEqual(done, []);
});

test('the spending ceiling is respected', async () => {
  const { done, deps } = steps(facts({ answers: 30 }), false);
  assert.equal((await advanceOnboarding('u', deps)).action, 'over_spending_limit');
  assert.deepEqual(done, []);
});

test('nothing happens while reading, or once ready', async () => {
  const reading = steps(facts({ outstandingJobs: 1 }));
  assert.equal((await advanceOnboarding('u', reading.deps)).action, 'waiting_for_reading');
  const ready = steps(facts({ answers: 30, episodesReady: 1 }));
  assert.equal((await advanceOnboarding('u', ready.deps)).action, 'nothing_to_do');
  assert.deepEqual([...reading.done, ...ready.done], []);
});

// ── The first pass runs once (BE2.5.guard), against a database built from the migrations ──

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  // users.access comes from the backend's migration 007 (the database is shared); mirrored here as it is applied.
  await db.exec(`ALTER TABLE users ADD COLUMN IF NOT EXISTS access TEXT;
    UPDATE users SET access = 'member' WHERE access IS NULL;
    ALTER TABLE users ALTER COLUMN access SET DEFAULT 'waitlisted';
    ALTER TABLE users ALTER COLUMN access SET NOT NULL;
    ALTER TABLE users ADD CONSTRAINT users_access_check CHECK (access IN ('waitlisted', 'approved', 'member', 'staff', 'suspended'));`);
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

/** A person who has finished the questions (POST /v2/onboarding/complete made them a member). */
const member = async (pg: PGlite) => {
  const id = await insertUser(pg);
  await setAccess(id, 'member');
  return id;
};
const setAccess = (id: string, access: string) => db.query(`UPDATE users SET access = $2 WHERE id = $1`, [id, access]);

/** What the pass cost or was marked as; the rows every START leaves (first_pass_try) are counted by `tries`. */
const ledger = async (userId: string) => (await db.query<{ kind: string; usd: string }>(
  `SELECT kind, usd::text FROM spend_ledger WHERE user_id = $1 AND kind <> 'first_pass_try' ORDER BY at`, [userId])).rows;
const tries = async (userId: string) => (await db.query<{ n: number }>(
  `SELECT count(*)::int n FROM spend_ledger WHERE user_id = $1 AND kind = 'first_pass_try'`, [userId])).rows[0]!.n;
const allowed = async () => ({ allowed: true });
/** Had material to read, answered nothing, cost nothing (every domain skipped). */
const nothingAnswered = async () => ({ poolSize: 3, cost: usageLines([{ model: 'claude-sonnet-5-5', usage: { inputTokens: 0, outputTokens: 0 } }]) });
const paidRun = async () => ({ poolSize: 3, cost: usageLines([{ model: 'claude-sonnet-5-5', usage: { inputTokens: 1000, outputTokens: 200 } }]) });

/** One pipeline tick for one person: real facts and the real first-pass step; the episode is a stub. */
async function tick(userId: string, firstPass: AdvanceDeps['firstPass'], done: string[], mayMakeEpisode = true) {
  return advanceOnboarding(userId, {
    loadFacts: (id) => loadOnboardingFacts(id, supabase),
    firstPass: async (id) => { done.push('first_pass'); return firstPass(id); },
    makeEpisode: async () => { done.push('episode'); },
    mayMakeEpisode: async () => mayMakeEpisode,
  });
}

test('a first pass that records no answers: the second tick makes the episode, not a second first pass', async () => {
  const userId = await member(db);
  const done: string[] = [];
  const step = makeFirstPassStep({ checkSpend: allowed, run: nothingAnswered });
  assert.equal((await tick(userId, step, done)).action, 'ran_first_pass');
  assert.deepEqual(await ledger(userId), [{ kind: 'first_pass', usd: '0.000000' }], 'the try is marked at $0');
  assert.equal((await tick(userId, step, done)).action, 'made_episode');
  assert.deepEqual(done, ['first_pass', 'episode']);
});

test('an empty pool (nothing arrived yet) calls no model, marks nothing, and waits for material', async () => {
  const userId = await member(db);
  const step = makeFirstPassStep({
    checkSpend: allowed,
    run: (id) => runFirstPass(id, { db: supabase, model: async () => { throw new Error('must not be called'); } }),
  });
  await step(userId);
  assert.deepEqual(await ledger(userId), [], 'no episode made from nothing: the first pass is still to come');
  const f = await loadOnboardingFacts(userId, supabase);
  assert.equal(f.firstPassRuns, 0);
  assert.equal(stageFor(f, new Date()), 'understanding');
});

test('a first pass that cost money records its cost once, with no extra $0 row', async () => {
  const userId = await member(db);
  await makeFirstPassStep({ checkSpend: allowed, run: paidRun })(userId);
  assert.deepEqual(await ledger(userId), [{ kind: 'first_pass', usd: '0.004000' }]);
});

/** The real database, except that a write of money (usd > 0) to the ledger fails. */
function costWritesFail(): { client: typeof supabase; costWrites: number } {
  const state = { costWrites: 0 } as { client: typeof supabase; costWrites: number };
  state.client = { ...supabase, from: (table: string) => {
    const real = supabase.from(table) as unknown as Record<string, unknown>;
    if (table !== 'spend_ledger') return real;
    return new Proxy(real, { get: (t, k) => k === 'insert'
      ? (rows: unknown) => {
        const list = Array.isArray(rows) ? rows : [rows];
        if (list.some((r) => Number((r as { usd?: number }).usd) > 0)) { state.costWrites += 1; return Promise.resolve({ error: { code: 'XX000' } }); }
        return (t.insert as (r: unknown) => unknown).call(t, rows);
      }
      : typeof t[k as string] === 'function' ? (t[k as string] as (...a: unknown[]) => unknown).bind(t) : t[k as string] });
  } } as unknown as typeof supabase;
  return state;
}

test('a paid first pass whose cost could not be written is not passed off as a $0 try; the write is tried three times', async () => {
  const userId = await member(db);
  const failing = costWritesFail();
  await makeFirstPassStep({ checkSpend: allowed, run: paidRun, db: failing.client })(userId);
  assert.equal(failing.costWrites, 3, 'the cost write is tried again before it is given up on');
  assert.deepEqual(await ledger(userId), [], 'no first_pass mark, at $0 or otherwise');
  assert.equal(await tries(userId), 1, 'the start itself is on the ledger');
});

// ── PR #173 review, finding 1 (BLOCKER): a first pass that leaves no mark was run again in the same tick, and every minute ──

test('BLOCKER #173: a first pass that leaves no mark is run ONCE per go, then backs off, and at most three times a day', async () => {
  const userId = await member(db);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, processing_status) VALUES ($1, 'onboarding_profile', 'what are you working on right now: an app', 'pending')`, [userId]);
  const failing = costWritesFail();
  let runs = 0;
  let clock = new Date();
  const step = makeFirstPassStep({ checkSpend: allowed, run: async () => { runs += 1; return paidRun(); }, db: failing.client, now: () => clock });
  const go = () => advanceTowardEpisode(userId, {
    loadFacts: (id) => loadOnboardingFacts(id, supabase, clock), firstPass: step,
    makeEpisode: async () => { throw new Error('no episode before the first pass is marked'); }, mayMakeEpisode: async () => true, now: () => clock,
  });
  assert.equal((await go()).action, 'ran_first_pass');
  assert.equal(runs, 1, 'one go, one first pass: the second step in the same go did not run it again');
  // The cron ticks every minute: nothing runs inside the back-off.
  for (let minute = 1; minute <= 4; minute++) { clock = new Date(clock.getTime() + 60_000); await go(); }
  assert.equal(runs, 1, 'four more ticks inside five minutes: still one');
  clock = new Date(clock.getTime() + 2 * 60_000); await go(); // 6 minutes after the first
  assert.equal(runs, 2);
  clock = new Date(clock.getTime() + 9 * 60_000); await go(); // 9 minutes after the second: back-off is now 10
  assert.equal(runs, 2);
  clock = new Date(clock.getTime() + 2 * 60_000); await go();
  assert.equal(runs, 3);
  for (let hour = 1; hour <= 20; hour++) { clock = new Date(clock.getTime() + 3600_000); await go(); }
  assert.equal(runs, 3, 'three starts in 24 hours, however many ticks');
  assert.equal(await tries(userId), 3);
  clock = new Date(clock.getTime() + 5 * 3600_000); await go(); // the first start has aged out
  assert.equal(runs, 4);
});

test('BLOCKER #173: a start that cannot be marked does not run (fail closed); an empty pool takes its mark back', async () => {
  let runs = 0;
  const noMarks = { from: () => ({
    select: () => ({ eq: () => ({ eq: () => ({ gte: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }) }) }) }),
    insert: async () => ({ error: { code: 'XX000' } }),
  }) } as unknown as typeof supabase;
  await makeFirstPassStep({ checkSpend: allowed, run: async () => { runs += 1; return paidRun(); }, db: noMarks })('u-no-mark');
  assert.equal(runs, 0);
  const unreadable = { from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ gte: () => ({ order: () => ({ limit: async () => ({ data: null, error: { code: 'XX000' } }) }) }) }) }) }) }) } as unknown as typeof supabase;
  await makeFirstPassStep({ checkSpend: allowed, run: async () => { runs += 1; return paidRun(); }, db: unreadable })('u-unreadable');
  assert.equal(runs, 0);

  const userId = await member(db);
  const empty = makeFirstPassStep({ checkSpend: allowed, run: async () => { runs += 1; return { poolSize: 0, cost: [] }; } });
  await empty(userId); await empty(userId); await empty(userId); await empty(userId);
  assert.equal(runs, 4, 'nothing to read calls no model, so it is never a try');
  assert.equal(await tries(userId), 0);
});

test('#173 finding 7: one advance per person at a time, cron tick or request; the second starts nothing', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let runs = 0;
  const first = advanceOnce('u-advance', async () => { runs += 1; await gate; return 'ran'; }, () => 'busy');
  assert.equal(await advanceOnce('u-advance', async () => { runs += 1; return 'ran'; }, () => 'busy'), 'busy');
  assert.equal(await advanceOnce('u-other', async () => 'ran', () => 'busy'), 'ran', 'someone else is not held up');
  release();
  assert.equal(await first, 'ran');
  assert.equal(runs, 1);
  assert.equal(await advanceOnce('u-advance', async () => 'ran', () => 'busy'), 'ran', 'free again once it finished, also after a throw');
  await assert.rejects(advanceOnce('u-advance', async () => { throw new Error('x'); }, () => 'busy'));
  assert.equal(await advanceOnce('u-advance', async () => 'ran', () => 'busy'), 'ran');
});

test('two callers at once (cron tick and POST /onboarding/advance) pay for one first pass', async () => {
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const step = onePerPerson(async () => { runs += 1; await gate; return null; });
  const first = step('u-race');
  assert.equal(await step('u-race'), null, 'the second caller steps aside');
  release();
  await first;
  assert.equal(runs, 1);
  // Once finished, the person can be stepped again (the stage decides whether to).
  await step('u-race');
  assert.equal(runs, 2);
});

test('a first pass refused by the spending cap records nothing and is tried again next tick', async () => {
  const userId = await member(db);
  const ran: string[] = [];
  const run = async (id: string) => { ran.push(id); return nothingAnswered(); };
  const done: string[] = [];
  const refused = makeFirstPassStep({ checkSpend: async () => ({ allowed: false, message: 'limit' }), run });
  assert.equal((await tick(userId, refused, done)).action, 'ran_first_pass');
  assert.deepEqual(ran, [], 'no model was reached');
  assert.deepEqual(await ledger(userId), []);
  // The cap resets: it runs, once.
  const open = makeFirstPassStep({ checkSpend: allowed, run });
  assert.equal((await tick(userId, open, done)).action, 'ran_first_pass');
  assert.equal((await tick(userId, open, done)).action, 'made_episode');
  assert.equal(ran.length, 1);
});

test("one person's first pass never moves another person on", async () => {
  const a = await member(db), b = await member(db);
  await makeFirstPassStep({ checkSpend: allowed, run: nothingAnswered })(a);
  assert.equal((await loadOnboardingFacts(a, supabase)).firstPassRuns, 1);
  const fb = await loadOnboardingFacts(b, supabase);
  assert.equal(fb.firstPassRuns, 0);
  assert.equal(stageFor(fb, new Date()), 'understanding');
});

// ── Nothing is made until they finish the questions (BE2.5.wait) ──

test('still answering (approved or waitlisted): they wait, even with answers in and the reading timeout long past', () => {
  const old = ago(READING_TIMEOUT_MS * 10);
  for (const access of ['approved', 'waitlisted', 'suspended']) {
    assert.equal(stageFor(facts({ access }), NOW), 'reading', access);
    assert.equal(stageFor(facts({ access, startedAt: old, lastArrivalAt: null }), NOW), 'reading', access);
    assert.equal(stageFor(facts({ access, answers: 28, firstPassRuns: 1 }), NOW), 'reading', access);
  }
  // Members, staff and a database without the column behave exactly as before, old accounts included.
  for (const access of ['member', 'staff', null]) {
    assert.equal(stageFor(facts({ access, startedAt: old, lastArrivalAt: null }), NOW), 'understanding', String(access));
    assert.equal(stageFor(facts({ access, answers: 28 }), NOW), 'making_episode', String(access));
    assert.equal(stageFor(facts({ access, answers: 28, episodesReady: 1 }), NOW), 'ready', String(access));
  }
});

/** Their answers are in and read; the account is an hour old (they waited for an invite). */
async function answered(userId: string) {
  await db.query(`UPDATE users SET created_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [userId]);
  await db.query(
    `INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, 'journal_entry', 'an answer', 'completed', NOW() - INTERVAL '10 minutes')`,
    [userId],
  );
}

/** A first-pass step that counts the runs that reach the model. */
function countedStep() {
  const ran: string[] = [];
  const step = makeFirstPassStep({ checkSpend: allowed, run: async (id) => { ran.push(id); return paidRun(); } });
  return { ran, step };
}

test('an approved person with answers waits: no first pass, no model, no spend; once a member, first pass then episode', async () => {
  const userId = await insertUser(db);
  await setAccess(userId, 'approved');
  await answered(userId);
  const { ran, step } = countedStep();
  const done: string[] = [];
  assert.deepEqual(await tick(userId, step, done), { stage: 'reading', action: 'waiting_for_reading' });
  assert.deepEqual(await tick(userId, step, done), { stage: 'reading', action: 'waiting_for_reading' });
  assert.deepEqual([done, ran, await ledger(userId)], [[], [], []]);
  // POST /v2/onboarding/complete after the last answer: approved -> member.
  await setAccess(userId, 'member');
  assert.equal((await tick(userId, step, done)).action, 'ran_first_pass');
  assert.deepEqual(await ledger(userId), [{ kind: 'first_pass', usd: '0.004000' }]);
  assert.equal((await tick(userId, step, done)).action, 'made_episode');
  assert.deepEqual(done, ['first_pass', 'episode']);
  assert.equal(ran.length, 1, 'the first pass ran once');
});

test('a waitlisted person (the default for a new account) waits too', async () => {
  const userId = await insertUser(db);
  await answered(userId);
  const { ran, step } = countedStep();
  const done: string[] = [];
  assert.equal((await loadOnboardingFacts(userId, supabase)).access, 'waitlisted');
  assert.equal((await tick(userId, step, done)).action, 'waiting_for_reading');
  assert.deepEqual([done, ran, await ledger(userId)], [[], [], []]);
});

test("one person still answering never holds back another, and finishing moves only them on", async () => {
  const a = await insertUser(db), b = await member(db);
  await setAccess(a, 'approved');
  await answered(a);
  await answered(b);
  const { ran, step } = countedStep();
  const done: string[] = [];
  assert.equal((await tick(a, step, done)).action, 'waiting_for_reading');
  assert.equal((await tick(b, step, done)).action, 'ran_first_pass');
  assert.deepEqual(ran, [b]);
  assert.deepEqual(await ledger(a), []);
  await setAccess(a, 'member');
  assert.equal((await tick(a, step, done)).action, 'ran_first_pass');
  assert.deepEqual(ran, [b, a]);
  assert.equal((await ledger(b)).length, 1, "a's run is not counted against b");
});

test('someone invited after waiting more than three days is still stepped once they answer; an old account with no answers is not', async () => {
  const invitedLate = await member(db), oldQuiet = await member(db);
  await db.query(`UPDATE users SET created_at = NOW() - INTERVAL '5 days' WHERE id = ANY($1)`, [[invitedLate, oldQuiet]]);
  await db.query(
    `INSERT INTO raw_content (user_id, content_type, content, processing_status) VALUES ($1, 'onboarding_profile', 'their answers', 'completed'), ($1, 'onboarding_profile', 'their answers, later', 'completed')`,
    [invitedLate],
  );
  const stepped: string[] = [];
  await runOnboardingPipeline({
    // Already listening: one look per person per tick (a first pass is followed by a second look, F341).
    loadFacts: async (id) => { stepped.push(id); return facts({ answers: 1, episodesReady: 1 }); },
    firstPass: async () => null, makeEpisode: async () => null, mayMakeEpisode: async () => false, now: () => NOW,
  });
  assert.ok(stepped.includes(invitedLate), 'their answers are recent, so they are in');
  assert.ok(!stepped.includes(oldQuiet), 'old members with nothing new are left alone');
  assert.equal(stepped.filter((id) => id === invitedLate).length, 1, 'once per tick, though they have several answer rows');
});

// ── F341 / B08 (16 Nov 2026): the first episode took 18 minutes waiting on 150 mails ──

test('F341: answers on record and past the questions: the first episode never waits on mail still being read', () => {
  const syncing = { outstandingJobs: 2, outstandingRows: 150, lastArrivalAt: ago(3_000), startedAt: ago(60_000), hasOwnAnswers: true };
  assert.equal(stageFor(facts(syncing), NOW), 'understanding');
  assert.equal(stageFor(facts({ ...syncing, firstPassRuns: 1 }), NOW), 'making_episode');
  assert.equal(stageFor(facts({ ...syncing, firstPassRuns: 1, episodesReady: 1 }), NOW), 'ready');
});

test('F341: still answering the questions is still "reading", answers on record or not', () => {
  assert.equal(stageFor(facts({ access: 'approved', hasOwnAnswers: true }), NOW), 'reading');
  assert.equal(stageFor(facts({ access: 'waitlisted', hasOwnAnswers: true }), NOW), 'reading');
  assert.equal(stageFor(facts({ access: 'suspended', hasOwnAnswers: true }), NOW), 'reading');
});

test('F341: no answers on record (or an old database with no access column) waits for reading as before', () => {
  assert.equal(stageFor(facts({ outstandingRows: 150, hasOwnAnswers: false }), NOW), 'reading');
  assert.equal(stageFor(facts({ outstandingRows: 150 }), NOW), 'reading');
  assert.equal(stageFor(facts({ outstandingRows: 150, access: null, hasOwnAnswers: true }), NOW), 'reading');
});

test('F341: loadOnboardingFacts sees the composed profile, whatever its reading status', async () => {
  const userId = await member(db);
  assert.equal((await loadOnboardingFacts(userId, supabase)).hasOwnAnswers, false);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, processing_status) VALUES ($1, 'onboarding_profile', 'what are you working on right now: an app', 'pending')`, [userId]);
  const f = await loadOnboardingFacts(userId, supabase);
  assert.equal(f.hasOwnAnswers, true);
  assert.equal(stageFor(f, new Date()), 'understanding', 'a pending profile and a fresh arrival no longer hold the first pass back');
});

test('F341: the first pass and the episode happen in one go, not a tick apart', async () => {
  const done: string[] = [];
  let f = facts({ hasOwnAnswers: true });
  const deps: AdvanceDeps = {
    loadFacts: async () => f,
    firstPass: async () => { done.push('first_pass'); f = { ...f, firstPassRuns: 1 }; },
    makeEpisode: async () => { done.push('episode'); },
    mayMakeEpisode: async () => true,
    now: () => NOW,
  };
  assert.deepEqual(await advanceTowardEpisode('u', deps), { stage: 'making_episode', action: 'made_episode' });
  assert.deepEqual(done, ['first_pass', 'episode']);
});

test('F341 + #173: a first pass that left no mark is run once in one go, and no episode is made', async () => {
  const done: string[] = [];
  const { deps } = steps(facts());
  const result = await advanceTowardEpisode('u', { ...deps, firstPass: async () => { done.push('first_pass'); }, makeEpisode: async () => { done.push('episode'); } });
  assert.equal(result.action, 'ran_first_pass');
  assert.deepEqual(done, ['first_pass']);
});
