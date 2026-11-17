/**
 * Q1 (F387/F390): the goals bridge and the goal read run at the end of the onboarding pipeline, not only in
 * the 05:00 UTC job. No network: the bridge's model and embeddings, the read's model and the spend gate are
 * injected fakes. Real SQL through PGlite.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeGoalsStep, withGoals, goalsStepPending, runOnboardingPipeline, oneGoalsStepPerPerson,
  ONBOARDING_GOALS_TRY, ONBOARDING_GOALS_DONE, ONBOARDING_GOALS_TRIES_PER_DAY, ONBOARDING_GOALS_BACKOFF_MS, ONBOARDING_GOALS_WAIT_MS,
} from '../src/jobs/onboarding-pipeline';
import type { AdvanceDeps, OnboardingFacts } from '../src/onboarding/pipeline';
import { bridgeGoals } from '../src/goals/bridge';
import { applyGoalLifecycle } from '../src/goals/lifecycle';
import { readGoals } from '../src/goals/read';
import { supabase } from '../src/db/supabase';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  await db.exec(`ALTER TABLE users ADD COLUMN IF NOT EXISTS access TEXT DEFAULT 'member';`);
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});
beforeEach(() => { process.env.ENABLE_GOAL_READ = 'true'; process.env.GOAL_READ_USER_IDS = ''; });

const NOW = new Date('2026-11-16T22:00:00Z');
const after = (ms: number) => () => new Date(NOW.getTime() + ms);
const marks = async (user: string) => (await db.query<{ kind: string; model: string | null; usd: string }>(
  `SELECT kind, model, usd::text FROM spend_ledger WHERE user_id = $1 AND kind IN ($2, $3) ORDER BY at, kind`, [user, ONBOARDING_GOALS_TRY, ONBOARDING_GOALS_DONE])).rows;
const kinds = async (user: string) => (await marks(user)).map((m) => m.kind);

function fakes(read: () => Promise<{ read: number; skipped: string | null }> = async () => ({ read: 1, skipped: null })) {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      db: supabase,
      bridge: async () => { calls.push('bridge'); },
      lifecycle: async () => { calls.push('lifecycle'); },
      read: async () => { calls.push('read'); return read(); },
    },
  };
}

test('Q1: the step makes the goal rows, merges, then reads, in the daily job\'s order, and is over after one run', async () => {
  const user = await insertUser(db);
  const f = fakes();
  const step = makeGoalsStep({ ...f.deps, now: () => NOW });
  assert.equal(await step(user), 'read');
  assert.deepEqual(f.calls, ['bridge', 'lifecycle', 'read']);
  assert.deepEqual(await marks(user), [
    { kind: ONBOARDING_GOALS_DONE, model: 'read', usd: '0.000000' },
    { kind: ONBOARDING_GOALS_TRY, model: null, usd: '0.000000' },
  ].sort((a, b) => a.kind.localeCompare(b.kind)));

  // Every minute after that, and a day later: nothing is called again. The daily job carries on from here.
  assert.equal(await makeGoalsStep({ ...f.deps, now: after(60_000) })(user), null);
  assert.equal(await makeGoalsStep({ ...f.deps, now: after(48 * 3600e3) })(user), null);
  assert.deepEqual(f.calls, ['bridge', 'lifecycle', 'read']);
});

test('Q1: a read the gates turned away (flag off, not allowed, read already) still ends the step: the daily job is the net', async () => {
  for (const skipped of ['off', 'not_allowed', 'read_today', 'no_new_content', 'forgotten']) {
    const user = await insertUser(db);
    const f = fakes(async () => ({ read: 0, skipped }));
    assert.equal(await makeGoalsStep({ ...f.deps, now: () => NOW })(user), skipped);
    assert.deepEqual((await marks(user)).find((m) => m.kind === ONBOARDING_GOALS_DONE)?.model, skipped);
    assert.equal(await makeGoalsStep({ ...f.deps, now: after(3600e3) })(user), null);
  }
});

test('Q1: the spend cap is kept: a refused read is not marked done, waits its back-off, and is tried at most three times a day', async () => {
  const user = await insertUser(db);
  const f = fakes(async () => ({ read: 0, skipped: 'spend' }));
  const at = (ms: number) => makeGoalsStep({ ...f.deps, now: after(ms) })(user);
  assert.equal(await at(0), 'spend');
  assert.deepEqual(await kinds(user), [ONBOARDING_GOALS_TRY], 'not done: the cap may allow it later');
  assert.equal(await at(60_000), null, 'the next minute: still inside the back-off');
  assert.equal(await at(ONBOARDING_GOALS_BACKOFF_MS), 'spend');
  assert.equal(await at(ONBOARDING_GOALS_BACKOFF_MS + 60_000), null, 'the second wait is twice the first');
  assert.equal(await at(ONBOARDING_GOALS_BACKOFF_MS * 3), 'spend');
  assert.equal(await at(ONBOARDING_GOALS_BACKOFF_MS * 30), null, `${ONBOARDING_GOALS_TRIES_PER_DAY} starts in 24 hours, no more`);
  assert.equal(f.calls.filter((c) => c === 'read').length, ONBOARDING_GOALS_TRIES_PER_DAY);
  assert.equal(await at(25 * 3600e3), 'spend', 'a day later it may try again');
});

test('Q1: a read that throws after its paid call cannot be re-run every minute; a failed bridge does not stop the read', async () => {
  const user = await insertUser(db);
  const f = fakes(async () => { throw Object.assign(new Error('bad_reply'), { name: 'GoalReadError' }); });
  assert.equal(await makeGoalsStep({ ...f.deps, now: () => NOW })(user), 'failed');
  assert.deepEqual(await kinds(user), [ONBOARDING_GOALS_TRY]);
  assert.equal(await makeGoalsStep({ ...f.deps, now: after(60_000) })(user), null);
  assert.equal(f.calls.filter((c) => c === 'read').length, 1);

  const other = await insertUser(db);
  const g = fakes();
  const step = makeGoalsStep({ ...g.deps, bridge: async () => { g.calls.push('bridge'); throw new Error('embedding service down'); }, now: () => NOW });
  assert.equal(await step(other), 'read');
  assert.deepEqual(g.calls, ['bridge', 'read'], 'the read still ran on what is already there');
  assert.deepEqual(await kinds(other), [ONBOARDING_GOALS_TRY], 'not done: the goal rows are still owed');
});

test('Q1: fail closed: when the ledger cannot be read or the try cannot be written, nothing is called', async () => {
  const f = fakes();
  const unreadable = { from: () => ({ select: () => ({ eq: () => ({ eq: async () => ({ count: null, error: { code: '57014' } }) }) }) }) } as unknown as typeof supabase;
  assert.equal(await makeGoalsStep({ ...f.deps, db: unreadable })('someone'), null);

  const user = await insertUser(db);
  const unwritable = { from: (t: string) => { const q = supabase.from(t); return Object.assign(q, { insert: async () => ({ error: { code: '42501' } }) }); } } as unknown as typeof supabase;
  assert.equal(await makeGoalsStep({ ...f.deps, db: unwritable })(user), null);
  assert.deepEqual(f.calls, []);
});

test('Q1: too little evidence yet is not the end: it is tried again after the back-off, with no model call in between', async () => {
  const user = await insertUser(db);
  let ready = false;
  const f = fakes(async () => (ready ? { read: 1, skipped: null } : { read: 0, skipped: 'too_little' }));
  assert.equal(await makeGoalsStep({ ...f.deps, now: () => NOW })(user), 'too_little');
  assert.deepEqual(await kinds(user), [ONBOARDING_GOALS_TRY]);
  ready = true;
  assert.equal(await makeGoalsStep({ ...f.deps, now: after(60_000) })(user), null);
  assert.equal(await makeGoalsStep({ ...f.deps, now: after(ONBOARDING_GOALS_BACKOFF_MS) })(user), 'read');
});

test('Q1: it waits for the onboarding answers to be read into facts, without using a try; a stuck old entry does not hold it back', async () => {
  const user = await insertUser(db);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, 'onboarding_profile', 'answers', 'processing', $2)`, [user, new Date(NOW.getTime() - 60_000).toISOString()]);
  // Mail still being read is not waited for: goals rest on their own words.
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, 'gmail', 'mail', 'pending', $2)`, [user, NOW.toISOString()]);
  const f = fakes();
  for (const ms of [0, 60_000, 120_000]) assert.equal(await makeGoalsStep({ ...f.deps, now: after(ms) })(user), 'waiting');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await kinds(user), [], 'waiting is free: no try is used up');
  await db.query(`UPDATE raw_content SET processing_status = 'completed' WHERE user_id = $1 AND content_type = 'onboarding_profile'`, [user]);
  assert.equal(await makeGoalsStep({ ...f.deps, now: after(180_000) })(user), 'read');

  const stuck = await insertUser(db);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, 'onboarding_profile', 'answers', 'pending', $2)`, [stuck, new Date(NOW.getTime() - ONBOARDING_GOALS_WAIT_MS - 1000).toISOString()]);
  assert.equal(await makeGoalsStep({ ...f.deps, now: () => NOW })(stuck), 'read');
});

test('Q1: beside the episode, a waiting goals step is asked again until the answers are read, and never holds the episode back', async () => {
  const outcomes: Array<'waiting' | 'read'> = ['waiting', 'waiting', 'read'];
  let asked = 0, finish!: () => void;
  const episodeRunning = new Promise<void>((resolve) => { finish = resolve; });
  const running = withGoals(async () => { await episodeRunning; return 'made'; }, async () => { asked += 1; const o = outcomes.shift()!; if (o === 'read') finish(); return o; }, 2)('p');
  assert.equal(await running, 'made');
  assert.equal(asked, 3);

  // The episode ends while the step is still waiting: it is not asked for a whole poll longer.
  let polls = 0;
  const started = Date.now();
  assert.equal(await withGoals(async () => 'made', async () => { polls += 1; return 'waiting'; }, 60_000)('p'), 'made');
  assert.ok(Date.now() - started < 5_000, 'the episode result is not held for the poll');
  assert.equal(polls, 1);
});

test('Q1: one goals step per person at a time in this process', async () => {
  let running = 0, most = 0, runs = 0;
  const step = oneGoalsStepPerPerson(async () => { running += 1; most = Math.max(most, running); runs += 1; await new Promise((r) => setTimeout(r, 5)); running -= 1; return 'read'; });
  const [a, b] = await Promise.all([step('p'), step('p')]);
  assert.deepEqual([a, b].sort(), [null, 'read'].sort());
  assert.equal(most, 1);
  assert.equal(runs, 1);
});

test('Q1: the goals step runs beside the first episode and can never fail it; an episode failure is still thrown', async () => {
  const order: string[] = [];
  const episode = withGoals(
    async () => { order.push('episode starts'); await new Promise((r) => setTimeout(r, 10)); order.push('episode ends'); return 'made'; },
    async () => { order.push('goals'); return 'read'; },
  );
  assert.equal(await episode('p'), 'made');
  assert.deepEqual(order.slice().sort(), ['episode ends', 'episode starts', 'goals']);
  assert.ok(order.indexOf('goals') < order.indexOf('episode ends'), 'the Goals tab does not wait for the episode');

  assert.equal(await withGoals(async () => 'made', async () => { throw new Error('boom'); })('p'), 'made');
  let goalsFinished = false;
  await assert.rejects(
    withGoals(async () => { throw new Error('writer down'); }, async () => { await new Promise((r) => setTimeout(r, 5)); goalsFinished = true; return 'read'; })('p'),
    /writer down/,
  );
  assert.ok(goalsFinished, 'the goals step is waited for, so the person\'s lease still covers it');
});

function facts(over: Partial<OnboardingFacts> = {}): OnboardingFacts {
  return {
    outstandingJobs: 0, outstandingRows: 0, lastArrivalAt: null, startedAt: new Date(Date.now() - 3600_000).toISOString(),
    answers: 0, firstPassRuns: 0, episodesReady: 0, episodeRunning: false, firstEpisodeQuiet: false, firstEpisodeTries24h: 0, access: 'member', ...over,
  };
}
const idle = (f: Partial<OnboardingFacts>): AdvanceDeps => ({ loadFacts: async () => facts(f), firstPass: async () => null, makeEpisode: async () => null, mayMakeEpisode: async () => false });

test('Q1: the tick runs the goals step only for people past the first pass, settled or not, and never twice once it is over', async () => {
  const reading = await insertUser(db), understanding = await insertUser(db), capped = await insertUser(db), ready = await insertUser(db), over = await insertUser(db);
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, model) VALUES ($1, $2, 0, 'read')`, [over, ONBOARDING_GOALS_DONE]);
  const everyone = [reading, understanding, capped, ready, over];
  assert.deepEqual([...(await goalsStepPending(everyone))].sort(), [reading, understanding, capped, ready].sort());

  const stepped: string[] = [];
  const factsFor: Record<string, Partial<OnboardingFacts>> = {
    [reading]: { access: 'approved' },
    [understanding]: {},
    // Past the first pass; the episode's tries are used up, so no episode step (and no withGoals) runs for them.
    [capped]: { firstPassRuns: 1, firstEpisodeTries24h: 3 },
  };
  const deps: AdvanceDeps = { ...idle({}), loadFacts: async (id) => facts(factsFor[id] ?? {}) };
  const tick = () => runOnboardingPipeline(deps, {
    people: async () => everyone,
    settled: async () => new Set([ready, over]),
    goals: async (id) => { stepped.push(id); return 'read'; },
  });
  await tick();
  assert.deepEqual(stepped.sort(), [capped, ready].sort(), 'still answering, or the first pass not yet marked: no goals step');
});

test('Q1: a suspended person who is already settled gets no goals step (no model spend for them)', async () => {
  const suspended = await insertUser(db);
  await db.query(`UPDATE users SET access = 'suspended' WHERE id = $1`, [suspended]);
  const stepped: string[] = [];
  await runOnboardingPipeline(idle({}), { people: async () => [suspended], settled: async () => new Set([suspended]), goals: async (id) => { stepped.push(id); return 'read'; } });
  assert.deepEqual(stepped, []);
});

test('Q1: when "whose goals step is over" cannot be asked, nobody is started', async () => {
  const broken = { from: () => ({ select: () => ({ eq: () => ({ in: async () => ({ data: null, error: { code: '57014' } }) }) }) }) } as unknown as typeof supabase;
  assert.equal((await goalsStepPending(['a', 'b'], broken)).size, 0);
  assert.equal((await goalsStepPending(['a'], {} as unknown as typeof supabase)).size, 0);
});

// ── The real bridge and the real read behind the step: idempotent, capped, and the forget guard still there ──

const DIM = 3072;
const vec = (k: number): number[] => Array.from({ length: DIM }, (_, d) => (d === k ? 1 : 0));
const ANSWERS = 'I want to get fitter this year. I also want to write a novel. And I want to call my parents more often. I keep putting the novel off because work eats my evenings.';

async function onboarded() {
  const user = await insertUser(db);
  const { id: self } = (await db.query<{ id: string }>(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'self') RETURNING id`, [user])).rows[0]!;
  const { id: raw } = (await db.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, processing_status) VALUES ($1, 'onboarding_profile', $2, 'completed') RETURNING id`, [user, ANSWERS])).rows[0]!;
  for (const [i, words] of ['fitter this year', 'write a novel', 'call my parents more often'].entries()) {
    const a = (await db.query<{ id: string }>(
      `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind)
       VALUES ($1, $2, 'stated_goal', $3, 0.8, $4, 'observed') RETURNING id`, [user, self, JSON.stringify({ raw: words }), `k-${user}-${i}`])).rows[0]!;
    await db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, 'supports', $4)`, [user, a.id, raw, `I want to ${words}`]);
  }
  return user;
}

function realStep(opts: { spendAllowed?: boolean; now?: Date } = {}) {
  const calls = { statedGoals: 0, read: 0, recorded: [] as string[] };
  let axis = 10;
  const now = opts.now ?? NOW;
  const checkSpend = async () => (opts.spendAllowed === false
    ? { allowed: false as const, spentUsd: 99, capUsd: 15, scope: 'person' as const, message: 'over' }
    : { allowed: true as const, spentUsd: 0, capUsd: 15 });
  const step = makeGoalsStep({
    db: supabase,
    now: () => now,
    bridge: (u) => bridgeGoals(u, {
      db: supabase, now, embed: async () => vec(axis++), checkSpend,
      recordSpend: async (_u, kind) => { calls.recorded.push(kind); return 0.01; },
      statedGoalsModel: async () => {
        calls.statedGoals += 1;
        return { data: { goals: [
          { title: 'Get fitter', description: 'Fitness this year', reasoning: '', quote: 'I want to get fitter this year' },
          { title: 'Write a novel', description: 'A book', reasoning: '', quote: 'I also want to write a novel' },
        ] }, usage: { inputTokens: 100, outputTokens: 50 } };
      },
    }),
    lifecycle: (u) => applyGoalLifecycle(u, { now, db: supabase }),
    read: (u) => readGoals(u, {
      db: supabase, now, modelName: 'claude-opus-5-5', checkSpend, allowUserIds: [u],
      recordSpend: async (_u, kind) => { calls.recorded.push(kind); return 0.1; },
      model: async (_system, prompt) => {
        calls.read += 1;
        const cites = [...prompt.matchAll(/^\[([a-z]+:[^\]]+)\]/gm)].map((m) => m[1]!).slice(0, 2);
        const line = { text: 'a plain sentence', cites: cites.slice(0, 1) };
        return { data: { lines: { wants: line, shootingToward: line, whereTheyAre: line, couldAchieve: { text: 'a guess', cites } }, guesses: ['wants', 'shootingToward', 'whereTheyAre'] } as never, usage: { inputTokens: 2000, outputTokens: 300 } };
      },
    }),
  });
  return { step, calls };
}
const count = async (sql: string, user: string) => (await db.query<{ n: number }>(sql, [user])).rows[0]!.n;

test('Q1: minutes after the last answer there are goal rows and one stored read; running it again changes nothing', async () => {
  const user = await onboarded();
  const a = realStep();
  assert.equal(await a.step(user), 'read');
  assert.equal(a.calls.statedGoals, 1);
  assert.equal(a.calls.read, 1);
  assert.deepEqual(a.calls.recorded, ['onboarding_goals', 'goal_read'], 'each call records its own spend, as in the daily job');
  const goals = await count(`SELECT count(*)::int n FROM goals WHERE user_id = $1 AND status = 'active'`, user);
  assert.equal(goals, 5, 'two from the onboarding answers, three from stated_goal facts');
  assert.equal(await count(`SELECT count(*)::int n FROM goal_reads WHERE user_id = $1`, user), 1);
  assert.equal(await count(`SELECT count(*)::int n FROM goal_reads WHERE user_id = $1 AND forget_seen = 0 AND checked IS NOT NULL`, user), 1, 'stored through the same guarded, checked insert');

  // The tick a minute later (and a second instance, and the 05:00 job's bridge): no model, no rows.
  const again = realStep({ now: new Date(NOW.getTime() + 60_000) });
  assert.equal(await again.step(user), null);
  assert.equal(again.calls.statedGoals + again.calls.read, 0);
  const daily = realStep({ now: new Date(NOW.getTime() + 7 * 3600e3) });
  await bridgeGoals(user, { db: supabase, embed: async () => vec(900), statedGoalsModel: async () => { daily.calls.statedGoals += 1; return { data: { goals: [] }, usage: { inputTokens: 0, outputTokens: 0 } }; } });
  assert.equal(daily.calls.statedGoals, 0, 'the answers are stamped: read once, ever');
  assert.equal(await count(`SELECT count(*)::int n FROM goals WHERE user_id = $1`, user), goals);
  assert.equal(await count(`SELECT count(*)::int n FROM goal_reads WHERE user_id = $1`, user), 1);
});

test('Q1: over the daily spend cap at onboarding: no model is called, nothing is stored, and the step stays open', async () => {
  const user = await onboarded();
  const capped = realStep({ spendAllowed: false });
  assert.equal(await capped.step(user), 'spend');
  assert.equal(capped.calls.statedGoals + capped.calls.read, 0);
  assert.equal(await count(`SELECT count(*)::int n FROM goal_reads WHERE user_id = $1`, user), 0);
  assert.equal(await count(`SELECT count(*)::int n FROM goals WHERE user_id = $1 AND origin_key LIKE 'onboarding:%'`, user), 0);
  assert.deepEqual(await kinds(user), [ONBOARDING_GOALS_TRY]);

  // Once the cap allows it (after the back-off), the same step finishes the job.
  const later = realStep({ now: new Date(NOW.getTime() + ONBOARDING_GOALS_BACKOFF_MS) });
  assert.equal(await later.step(user), 'read');
  assert.equal(later.calls.statedGoals, 1);
});

test('Q1: a forget that commits during the onboarding read: nothing is stored (the guard is the read\'s own)', async () => {
  const user = await onboarded();
  const calls = { read: 0 };
  const step = makeGoalsStep({
    db: supabase, now: () => NOW, bridge: async () => {}, lifecycle: async () => {},
    read: (u) => readGoals(u, {
      db: supabase, now: NOW, allowUserIds: [u], minItems: 1,
      checkSpend: async () => ({ allowed: true as const, spentUsd: 0, capUsd: 15 }), recordSpend: async () => 0.1,
      model: async (_s, prompt) => {
        calls.read += 1;
        await db.query(`INSERT INTO goal_forget_epoch (user_id, n) VALUES ($1, 1) ON CONFLICT (user_id) DO UPDATE SET n = goal_forget_epoch.n + 1`, [user]);
        const cites = [...prompt.matchAll(/^\[([a-z]+:[^\]]+)\]/gm)].map((m) => m[1]!).slice(0, 2);
        return { data: { lines: { couldAchieve: { text: 'a guess', cites } }, guesses: [] } as never, usage: { inputTokens: 10, outputTokens: 10 } };
      },
    }),
  });
  assert.equal(await step(user), 'forgotten');
  assert.equal(calls.read, 1);
  assert.equal(await count(`SELECT count(*)::int n FROM goal_reads WHERE user_id = $1`, user), 0);
});

// ── L2 (review of PR #176): the read beside the first episode cannot push the day one call over the cap ──

import { checkDailySpend } from '../src/pipelines/spend-guard';
import { ONBOARDING_EPISODE_RESERVE_USD } from '../src/jobs/onboarding-pipeline';

test('L2: beside the first episode the goal read counts the episode\'s expected cost as spent; after it, the plain cap', async () => {
  // The cap itself: $13 spent of $15 passes alone, and is refused with $3 promised to an episode still running.
  const user = await insertUser(db);
  await db.query(`INSERT INTO spend_ledger (user_id, at, kind, usd, model) VALUES ($1, $2, 'conversation', 13, 'm')`, [user, NOW.toISOString()]);
  const alone = await checkDailySpend(user, { capUsd: 15, now: NOW, db: supabase });
  assert.equal(alone.allowed, true);
  const beside = await checkDailySpend(user, { capUsd: 15, now: NOW, db: supabase, reserveUsd: 3 });
  assert.equal(beside.allowed, false);
  assert.equal(beside.spentUsd, 13, 'the figure answered is what was really spent');
  assert.equal((await checkDailySpend(user, { capUsd: 15, now: NOW, db: supabase, reserveUsd: 1 })).allowed, true);
  assert.equal((await checkDailySpend(user, { capUsd: 0, now: NOW, db: supabase, reserveUsd: 99 })).allowed, true, 'no cap, no reserve');

  // The goals step hands the reserve to the read only when it runs beside an episode.
  const seen: Array<{ reserveUsd?: number } | undefined> = [];
  const step = (ms: number) => makeGoalsStep({ db: supabase, now: after(ms), bridge: async () => undefined, lifecycle: async () => undefined, read: async (_u, o) => { seen.push(o); return { read: 0, skipped: 'spend' }; } });
  const person = await insertUser(db);
  assert.equal(await step(0)(person, { besideEpisode: true }), 'spend', 'refused: left open for the tick, after the episode has recorded its cost');
  assert.equal(await step(ONBOARDING_GOALS_BACKOFF_MS)(person), 'spend');
  assert.deepEqual(seen, [{ reserveUsd: ONBOARDING_EPISODE_RESERVE_USD }, undefined]);
  assert.ok(ONBOARDING_EPISODE_RESERVE_USD > 0);

  // withGoals says "beside an episode" while the episode is being made.
  const asked: Array<{ besideEpisode?: boolean } | undefined> = [];
  assert.equal(await withGoals(async () => 'made', async (_u, o) => { asked.push(o); return 'read'; })('p'), 'made');
  assert.deepEqual(asked, [{ besideEpisode: true }]);
});

test('L2: readGoals asks the cap with the reserve it was given, last, right before the call', async () => {
  const user = await onboarded();
  const order: string[] = [];
  const reserves: Array<number | undefined> = [];
  await bridgeGoals(user, { db: supabase, embed: async () => Array.from({ length: 3072 }, (_, i) => (i === 7 ? 1 : 0)), statedGoalsModel: async () => ({ data: { goals: [] }, usage: { inputTokens: 1, outputTokens: 1 } }), checkSpend: async () => ({ allowed: true as const, spentUsd: 0, capUsd: 15 }), recordSpend: async () => 0 });
  const r = await readGoals(user, {
    db: supabase, now: NOW, minItems: 1, reserveUsd: 3,
    checkSpend: async (_u, reserveUsd) => { order.push('cap'); reserves.push(reserveUsd); return { allowed: false as const, spentUsd: 13, capUsd: 15, scope: 'person' as const, message: 'over' }; },
    model: async () => { order.push('model'); throw new Error('must not be called'); },
    recordSpend: async () => 0,
  });
  assert.equal(r.skipped, 'spend');
  assert.deepEqual(order, ['cap'], 'refused: no model call');
  assert.deepEqual(reserves, [3]);
});
