import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { askGoalQuestion } from '../src/goals/question';
import { buildEvidence } from '../src/goals/read';
import { answerHypothesis, chooseOffer, DIAL_DEFAULT } from '../src/hypotheses/offer';
import { makeHypothesesRouter } from '../src/routes/hypotheses';
import type { UnderstandingContract } from '../src/understanding/read';
import { supabase } from '../src/db/supabase';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { forgetEntry } from '../src/forget/entry';

let db: PGlite;
const NOW = new Date('2026-11-03T10:00:00Z');
const day = (n: number) => new Date(NOW.getTime() + n * 864e5);
before(async () => {
  ({ db } = await freshDatabase());
  Object.assign(supabase, supabaseOnPglite(db));
});
after(async () => { await db?.close(); });
beforeEach(() => { process.env.ENABLE_GOAL_QUESTIONS = 'true'; process.env.GOAL_READ_USER_IDS = ''; });
async function person(titles = ['Run a marathon', 'Read more']) {
  const user = await insertUser(db);
  process.env.GOAL_READ_USER_IDS = user;
  const ids: string[] = [];
  for (const [i, title] of titles.entries()) {
    const r = await db.query<{ id: string }>(`INSERT INTO goals (user_id,title,status,created_at) VALUES ($1,$2,'active',$3) RETURNING id`, [user, title, day(-100 + i)]);
    ids.push(r.rows[0]!.id);
  }
  return { user, ids, titles };
}
const asks = async (user: string) => (await db.query<any>(`SELECT * FROM hypotheses WHERE user_id=$1 ORDER BY created_at`, [user])).rows;
async function prior(user: string, id: string, status: string, age: number, answeredAge = age) {
  await db.query(`INSERT INTO hypotheses (user_id,framework,question,supports,status,created_at,status_at) VALUES ($1,'goal.stillOnIt','earlier question',$2,$3,$4,$5)`,
    [user, JSON.stringify([{ kind: 'goal', id }]), status, day(-age), day(-answeredAge)]);
}
const ask = (user: string, now = NOW, dbOverride = supabase) => askGoalQuestion(user, { db: dbOverride, now });

test('one stored question, weekly gate including expired rows, then the never-asked goal on day 8', async () => {
  const { user, ids, titles } = await person();
  assert.deepEqual(await ask(user), { asked: true, skipped: null });
  const [h] = await asks(user);
  assert.equal(h.framework, 'goal.stillOnIt'); assert.equal(h.status, 'stored');
  assert.equal(h.question, 'is this goal still something you want?');
  assert.equal(h.rationale, 'you said this was on your mind'); assert.equal(h.domain_id, null);
  assert.equal(h.model_version, 'goal-question-v1');
  assert.deepEqual(h.supports, [{ kind: 'goal', id: ids[0] }]);
  await db.query(`UPDATE hypotheses SET status='expired' WHERE id=$1`, [h.id]);
  assert.deepEqual(await ask(user), { asked: false, skipped: 'asked_this_week' });
  assert.equal((await asks(user)).length, 1);
  assert.equal((await ask(user, day(8))).asked, true);
  assert.deepEqual((await asks(user))[1].supports, [{ kind: 'goal', id: ids[1] }]);
});

test('stored and offered questions older than a week block a new ask', async () => {
  for (const status of ['stored', 'offered']) {
    const { user, ids } = await person(); await prior(user, ids[0]!, status, 8);
    assert.deepEqual(await ask(user), { asked: false, skipped: 'open_one' });
  }
});

test('declined goals wait 60 days from the answer, then become askable', async () => {
  const { user, ids } = await person();
  await prior(user, ids[0]!, 'declined', 90, 30);
  assert.equal((await ask(user)).asked, true);
  assert.deepEqual((await asks(user))[1].supports, [{ kind: 'goal', id: ids[1] }]);
  const single = await person(['Learn to sail']);
  await prior(single.user, single.ids[0]!, 'declined', 61);
  assert.equal((await ask(single.user)).asked, true);
  const recent = await person(['Swim']); await prior(recent.user, recent.ids[0]!, 'declined', 30);
  assert.deepEqual(await ask(recent.user), { asked: false, skipped: 'no_goal' });
});

test('flag and allowlist gates never read the database; no active goal returns no_goal', async () => {
  const failDb = { from() { assert.fail('gated call read the database'); } } as unknown as typeof supabase;
  process.env.ENABLE_GOAL_QUESTIONS = 'false';
  assert.deepEqual(await ask('nobody', NOW, failDb), { asked: false, skipped: 'off' });
  process.env.ENABLE_GOAL_QUESTIONS = 'true';
  assert.deepEqual(await ask('nobody', NOW, failDb), { asked: false, skipped: 'not_allowed' });
  const { user } = await person([]);
  assert.deepEqual(await ask(user), { asked: false, skipped: 'no_goal' });
});

test('oldest last question wins; title is cut verbatim at 80 characters', async () => {
  const title = '  ' + 'x'.repeat(100);
  const { user, ids } = await person([title, 'Other']);
  await prior(user, ids[0]!, 'confirmed', 80); await prior(user, ids[1]!, 'expired', 70);
  assert.equal((await ask(user)).asked, true);
  const h = (await asks(user))[2];
  assert.equal(h.question, 'is this goal still something you want?');
  assert.deepEqual(h.supports, [{ kind: 'goal', id: ids[0] }]);
});

const contract = { answers: [], patterns: [], whys: [] } as unknown as UnderstandingContract;
async function route(path: string, params: Record<string, string>) {
  const router = makeHypothesesRouter({ readUnderstanding: async () => contract });
  const layer = (router as any).stack.find((l: any) => l.route?.path === path);
  let body: any; let status = 200;
  const res = { status(n: number) { status = n; return this; }, json(v: unknown) { body = v; return this; } };
  await layer.route.stack[0].handle({ params }, res);
  assert.equal(status, 200); return body;
}
test('pending and why resolve active goal support; lost supports have no text; episodes exclude goal questions', async () => {
  const { user, ids, titles } = await person(); await ask(user);
  const [h] = await asks(user);
  await db.query(`UPDATE product_dials SET value=jsonb_set(value,'{speak}','true') WHERE key='hypotheses'`);
  const pending = await route('/:userId/pending', { userId: user });
  assert.deepEqual(pending.guesses[0].restsOn, [{ kind: 'goal', id: ids[0], text: titles[0] }]);
  const why = () => route('/:userId/:id/why', { userId: user, id: h.id });
  assert.deepEqual((await why()).framework, { name: 'what you told me' });
  assert.deepEqual((await why()).restsOn, pending.guesses[0].restsOn);
  assert.equal(chooseOffer([h], contract, 10, { ...DIAL_DEFAULT, speak: true }, NOW), null);
  await db.query(`UPDATE goals SET status='quit' WHERE id=$1`, [ids[0]]);
  assert.deepEqual((await route('/:userId/pending', { userId: user })).guesses, []);
  assert.equal((await why()).restsOn[0].text, '');
  await db.query(`UPDATE goals SET status='active',user_id=$2 WHERE id=$1`, [ids[0], await insertUser(db)]);
  assert.equal((await why()).restsOn[0].text, '');
});

test('a no answer reaches the next goal read as evidence', async () => {
  const { user } = await person(); await ask(user); const [h] = await asks(user);
  await answerHypothesis(user, h.id, 'no', supabase, NOW);
  const evidence = await buildEvidence(user, [], supabase, NOW);
  assert.ok(evidence.some((e) => e.id === `hyp:${h.id}` && e.text === `${h.question} (they said no)`));
});

test('forgotten marks exclude goal titles, choosing a remembered goal when available', async () => {
  const { user, ids, titles } = await person();
  const mark = { forgotten: [{ at: NOW.toISOString(), reason: 'deleted', claims: [titles[0]] }] };
  await db.query(`INSERT INTO user_understanding (user_id,version,document) VALUES ($1,1,$2)`, [user, JSON.stringify(mark)]);
  assert.equal((await ask(user)).asked, true);
  assert.deepEqual((await asks(user))[0].supports, [{ kind: 'goal', id: ids[1] }]);
  const single = await person(['Learn to sail every weekend']);
  mark.forgotten[0]!.claims = single.titles;
  await db.query(`INSERT INTO user_understanding (user_id,version,document) VALUES ($1,1,$2)`, [single.user, JSON.stringify(mark)]);
  assert.deepEqual(await ask(single.user), { asked: false, skipped: 'forgotten' });
  assert.equal((await asks(single.user)).length, 0);
});

test('forgetting a title source during selection returns forgotten without a question', async () => {
  const { user, ids } = await person(['From an entry']);
  const raw = (await db.query<{ id: string }>(`INSERT INTO raw_content (user_id,content_type,content) VALUES ($1,'onboarding_profile','fixture') RETURNING id`, [user])).rows[0]!.id;
  await db.query(`UPDATE goals SET origin_key='onboarding:fixture' WHERE id=$1`, [ids[0]]);
  let selected = false;
  const raceDb = { from(table: string) {
    if (table !== 'goals' || selected) return supabase.from(table);
    selected = true;
    return { select(columns: string) {
      const q = supabase.from(table).select(columns);
      const originalThen = q.then.bind(q);
      q.then = ((resolve: any, reject: any) => originalThen(async (result: any) => {
        await forgetEntry(user, raw, { db: supabase, storage: () => ({ remove: async () => ({ data: [], error: null }) }), log: () => {} });
        return resolve(result);
      }, reject)) as typeof q.then;
      return q;
    } };
  } } as unknown as typeof supabase;
  assert.deepEqual(await ask(user, NOW, raceDb), { asked: false, skipped: 'forgotten' });
  assert.equal((await asks(user)).length, 0);
});

test('daily ingestion continues after a question failure and logs only a code', async () => {
  const calls: string[] = []; const logs: string[] = [];
  const job = readFileSync(`${__dirname}/../src/jobs/daily-ingestion.ts`, 'utf8');
  const output = ts.transpileModule(job, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: any = {};
  runInNewContext(output, { exports, Date, Set, console: { log: (s: string) => logs.push(s), warn: (s: string) => logs.push(s), error: (s: string) => logs.push(s) }, require: (name: string) => {
    if (name === '../db/tables') return { Tables: { RAW_CONTENT: 'raw_content' } };
    if (name === '../db/supabase') return { supabase: { from: () => ({ select: () => ({ gte: async () => ({ data: [{ user_id: 'fixture-user' }], error: null }) }) }) } };
    // Who has new material is asked through one helper since audit C2 (every person, not the first 1,000 rows).
    if (name === './people-with-material') return { peopleWithMaterialSince: async () => ['fixture-user'] };
    return new Proxy({}, { get: (_target, key: string) => async () => {
      calls.push(key);
      if (key === 'askGoalQuestion') throw new Error('private fixture content');
      if (key === 'isAmbientOn') return true;
      if (key === 'readGoals') return { goals: 0, read: 0, skipped: 'off' };
      return {};
    } });
  } });
  await exports.runDailyIngestion();
  assert.equal(calls.filter((c) => c === 'askGoalQuestion').length, 1);
  assert.ok(calls.indexOf('askGoalQuestion') > calls.indexOf('readGoals'));
  assert.ok(calls.indexOf('embedMissing') > calls.indexOf('askGoalQuestion'));
  assert.ok(calls.includes('runLint'));
  assert.ok(logs.some((s) => s.includes('[goal-question]') && s.includes('code=failed')));
  assert.ok(logs.every((s) => !s.includes('private fixture content')));
});
