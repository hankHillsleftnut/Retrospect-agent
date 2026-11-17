/**
 * BR.goals-bridge: goals appear by themselves. Stated goals from onboarding
 * and stated_goal facts from entries become goal rows; the existing lifecycle
 * job dedupes them; a quit closes one. No network: embeddings, the model and
 * the spend gate are injected fakes.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { bridgeGoals, MAX_FACT_GOALS_PER_RUN } from '../src/goals/bridge';
import { applyGoalLifecycle } from '../src/goals/lifecycle';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

const DIM = 3072;
/** A unit vector along axis k, nudged by j so two goals can be "nearly the same". */
const vec = (k: number, j = 0): number[] => Array.from({ length: DIM }, (_, d) => (d === k ? 1 : 0) + (d === k + 1 ? j : 0));

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

async function one<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0]!;
}

async function person() {
  const user = await insertUser(db);
  const { id: self } = await one<{ id: string }>(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'self') RETURNING id`, [user]);
  return { user, self };
}

/**
 * A fact as the extractor writes it: stated_goal with the person's words in object_value, resting on one
 * stored item. By default that item is a journal entry (said or typed to Retrospect); `from` makes it
 * something a connector brought in instead, and `from: null` leaves the fact with no evidence at all.
 */
async function fact(user: string, self: string, predicate: string, raw: string, extra: { status?: string; validTo?: string | null; from?: string | null; metadata?: Record<string, unknown> } = {}) {
  const key = `k-${Math.random().toString(36).slice(2)}`;
  const { id } = await one<{ id: string }>(
    `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, status, valid_to)
     VALUES ($1, $2, $3, $4, 0.8, $5, 'observed', $6, $7) RETURNING id`,
    [user, self, predicate, JSON.stringify({ raw, normalized: raw.toLowerCase() }), key, extra.status ?? 'active', extra.validTo ?? null],
  );
  if (extra.from !== null) await evidence(user, id, extra.from ?? 'journal_entry', raw, extra.metadata);
  return id;
}

/** One more stored item supporting a fact. Returns the item's id. */
async function evidence(user: string, factId: string, type: string, words: string, metadata: Record<string, unknown> = {}) {
  const item = await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, $2, $3, $4) RETURNING id`, [user, type, words, JSON.stringify(metadata)]);
  await db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, 'supports', $4)`, [user, factId, item.id, words]);
  return item.id;
}

async function supersede(user: string, from: string, to: string) {
  await db.query(`UPDATE assertions SET status = 'superseded', valid_to = now() WHERE id = $1`, [to]);
  await db.query(`INSERT INTO assertion_relations (user_id, from_assertion_id, to_assertion_id, relation_type) VALUES ($1, $2, $3, 'supersedes')`, [user, from, to]);
}

async function goals(user: string) {
  return (await db.query<{ id: string; title: string; origin_key: string | null; status: string; is_active: boolean; status_reason: string | null; merged_into: string | null; created_at: string }>(
    `SELECT id, title, origin_key, status, is_active, status_reason, merged_into, created_at FROM goals WHERE user_id = $1 ORDER BY created_at, title`, [user],
  )).rows;
}

/** Deps with counters; embeddings by title so a test can make two goals near-identical. */
function deps(opts: { vectors?: Record<string, number[]>; failEmbed?: boolean; failEmbedFor?: string[]; allowed?: boolean; goals?: Array<{ title: string; description: string; quote: string; why?: string; whyQuote?: string; doneLooksLike?: string; doneQuote?: string }> } = {}) {
  const calls = { model: 0, embed: 0, spend: 0 };
  let nextAxis = 100;
  return {
    calls,
    deps: {
      db: supabase,
      embed: async (text: string) => {
        calls.embed += 1;
        if (opts.failEmbed || opts.failEmbedFor?.includes(text)) throw new Error('embedding service down');
        return opts.vectors?.[text] ?? vec(nextAxis++);
      },
      statedGoalsModel: async () => {
        calls.model += 1;
        return { data: { goals: opts.goals ?? [] }, usage: { inputTokens: 100, outputTokens: 50 } };
      },
      checkSpend: async () => (opts.allowed === false
        ? { allowed: false as const, spentUsd: 9, capUsd: 1, scope: 'person' as const, message: 'over' }
        : { allowed: true as const, spentUsd: 0, capUsd: 1 }),
      recordSpend: async () => { calls.spend += 1; return 0.001; },
    },
  };
}

test('(a) two active stated_goal facts become two fact: rows; a second run inserts none', async () => {
  const { user, self } = await person();
  const a = await fact(user, self, 'stated_goal', 'Run a half marathon in spring');
  const b = await fact(user, self, 'stated_goal', 'Read one book a month');
  const d = deps();
  const first = await bridgeGoals(user, d.deps);
  assert.equal(first.facts, 2);
  const rows = await goals(user);
  assert.deepEqual(rows.map((r) => r.origin_key).sort(), [`fact:${a}`, `fact:${b}`].sort());
  assert.ok(rows.every((r) => r.status === 'active' && r.is_active === true));
  assert.deepEqual(rows.map((r) => r.title).sort(), ['Read one book a month', 'Run a half marathon in spring']);
  const second = await bridgeGoals(user, d.deps);
  assert.equal(second.facts, 0);
  assert.equal((await goals(user)).length, 2, 'origin_key is unique per person: no double insert');
  assert.equal(d.calls.embed, 2, 'embeddings only for what was inserted');
});

test('(b) a superseded stated_goal does not create a row', async () => {
  const { user, self } = await person();
  await fact(user, self, 'stated_goal', 'Learn to sail', { status: 'superseded', validTo: '2026-09-01T00:00:00Z' });
  await fact(user, self, 'felt', 'tired');
  const r = await bridgeGoals(user, deps().deps);
  assert.equal(r.facts, 0);
  assert.equal((await goals(user)).length, 0);
});

test('(c) a quit supersession closes the bridged goal; a refinement does not', async () => {
  const { user, self } = await person();
  const sail = await fact(user, self, 'stated_goal', 'Learn to sail');
  const paint = await fact(user, self, 'stated_goal', 'Paint every Sunday');
  await bridgeGoals(user, deps().deps);
  assert.equal((await goals(user)).length, 2);

  const quit = await fact(user, self, 'quit_or_stopped', 'stopped sailing lessons');
  await supersede(user, quit, sail);
  const refined = await fact(user, self, 'stated_goal', 'Paint every Sunday morning');
  await supersede(user, refined, paint);

  const r = await bridgeGoals(user, deps().deps);
  assert.equal(r.quit, 1);
  const rows = await goals(user);
  const closed = rows.find((g) => g.origin_key === `fact:${sail}`)!;
  assert.equal(closed.status, 'quit');
  assert.equal(closed.is_active, false);
  assert.equal(closed.status_reason, 'stopped: a later entry says you stopped');
  assert.ok(!/[0-9a-f]{8}-/.test(closed.status_reason ?? ''), 'plain words, no ids');
  const kept = rows.find((g) => g.origin_key === `fact:${paint}`)!;
  assert.equal(kept.status, 'active', 'a refinement closes nothing');
  assert.ok(rows.some((g) => g.origin_key === `fact:${refined}`), 'the refined goal is bridged as its own row; the lifecycle merges');
  assert.equal(rows.length, 3, 'nothing deleted');
  // Running again changes nothing.
  const again = await bridgeGoals(user, deps().deps);
  assert.deepEqual([again.facts, again.quit], [0, 0]);
});

test('(c2) a quit after a restatement closes the goal: merged by the lifecycle, and unmerged', async () => {
  // Merged: fact A restated as fact B, both bridged, the lifecycle merges B into A; a quit on B closes A.
  const m = await person();
  const vectors = { 'Paint every Sunday': vec(0), 'Paint every Sunday morning': vec(0, 0.01) };
  const a = await fact(m.user, m.self, 'stated_goal', 'Paint every Sunday');
  await bridgeGoals(m.user, deps({ vectors }).deps);
  const b = await fact(m.user, m.self, 'stated_goal', 'Paint every Sunday morning');
  await supersede(m.user, b, a);
  await bridgeGoals(m.user, deps({ vectors }).deps);
  assert.equal((await applyGoalLifecycle(m.user, { db: supabase })).merged, 1);
  const quit = await fact(m.user, m.self, 'quit_or_stopped', 'stopped painting');
  await supersede(m.user, quit, b);
  const r = await bridgeGoals(m.user, deps({ vectors }).deps);
  assert.equal(r.quit, 1);
  const rows = await goals(m.user);
  const kept = rows.find((g) => g.status !== 'merged')!;
  const merged = rows.find((g) => g.status === 'merged')!;
  assert.equal(kept.status, 'quit', 'the surviving row is closed by the quit on the merged copy\'s fact');
  assert.equal(kept.status_reason, 'stopped: a later entry says you stopped');
  assert.ok(merged, 'the merged copy keeps its status and reason');
  assert.equal(merged.merged_into, kept.id);
  assert.deepEqual([(await bridgeGoals(m.user, deps({ vectors }).deps)).quit], [0], 'nothing closes twice');

  // Unmerged: A restated as B, both active rows; a quit on B closes both.
  const u = await person();
  const a2 = await fact(u.user, u.self, 'stated_goal', 'Learn to sail');
  await bridgeGoals(u.user, deps().deps);
  const b2 = await fact(u.user, u.self, 'stated_goal', 'Learn to sail a dinghy');
  await supersede(u.user, b2, a2);
  await bridgeGoals(u.user, deps().deps);
  assert.ok((await goals(u.user)).every((g) => g.status === 'active'), 'a restatement closes nothing');
  const quit2 = await fact(u.user, u.self, 'quit_or_stopped', 'gave up sailing');
  await supersede(u.user, quit2, b2);
  assert.equal((await bridgeGoals(u.user, deps().deps)).quit, 2);
  assert.ok((await goals(u.user)).every((g) => g.status === 'quit' && g.is_active === false), 'the original and the restatement both close');
});

test('(c3) a quit never overwrites a goal that is no longer active', async () => {
  // Restated and merged (as in c2), then the surviving row expires; the quit on the restatement must leave it expired.
  const { user, self } = await person();
  const vectors = { 'Learn to sail': vec(0), 'Learn to sail a dinghy': vec(0, 0.01) };
  const a = await fact(user, self, 'stated_goal', 'Learn to sail');
  await bridgeGoals(user, deps({ vectors }).deps);
  const b = await fact(user, self, 'stated_goal', 'Learn to sail a dinghy');
  await supersede(user, b, a);
  await bridgeGoals(user, deps({ vectors }).deps);
  assert.equal((await applyGoalLifecycle(user, { db: supabase })).merged, 1);
  await db.query(`UPDATE goals SET status = 'expired', is_active = false, status_reason = 'stated long ago' WHERE user_id = $1 AND status = 'active'`, [user]);
  const quit = await fact(user, self, 'quit_or_stopped', 'stopped');
  await supersede(user, quit, b);
  assert.equal((await bridgeGoals(user, deps({ vectors }).deps)).quit, 0, 'counts rows actually changed');
  const rows = await goals(user);
  const kept = rows.find((g) => g.status !== 'merged')!;
  assert.deepEqual([kept.status, kept.status_reason], ['expired', 'stated long ago']);
  assert.equal(rows.filter((g) => g.status === 'merged').length, 1);
});

test('(d) onboarding answers -> rows once (verified quotes only); the model is called once across two runs; over cap, zero times', async () => {
  const { user } = await person();
  const answers = 'I want to get fitter this year. I also want to write a novel. And I want to call my parents more often.';
  await db.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'onboarding_profile', $2)`, [user, answers]);
  const stated = [
    { title: 'Get fitter', description: 'Fitness this year', quote: 'I want to get fitter this year' },
    { title: 'Write a novel', description: 'A book', quote: 'I also want to write a novel' },
    { title: 'Call your parents more', description: 'Family', quote: 'call my parents more often' },
    { title: 'Invented', description: 'x', quote: 'these words are not in the answers' },
    { title: 'Also invented', description: 'x', quote: 'nor are these' },
    { title: 'Sixth', description: 'x', quote: 'I want to get fitter' },
  ];
  const d = deps({ goals: stated });
  const r = await bridgeGoals(user, d.deps);
  assert.equal(r.onboarding, 4, 'verified quotes only; the two invented goals are dropped');
  assert.equal(d.calls.model, 1);
  assert.equal(d.calls.spend, 1, 'the model call is recorded as onboarding_goals spend');
  const rows = await goals(user);
  assert.equal(rows.length, 4);
  assert.ok(rows.every((g) => g.origin_key?.startsWith('onboarding:') && g.status === 'active'));
  assert.ok(rows.every((g) => /^onboarding:[0-9a-f]{40}$/.test(g.origin_key!)), 'the key is a hash, never the words');

  const r2 = await bridgeGoals(user, d.deps);
  assert.equal(r2.onboarding, 0);
  assert.equal(d.calls.model, 1, 'the answers are read once, ever');

  // A person over the daily cap: no model call, nothing inserted, tomorrow it retries.
  const { user: capped } = await person();
  await db.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'onboarding_profile', $2)`, [capped, answers]);
  const over = deps({ goals: stated, allowed: false });
  const r3 = await bridgeGoals(capped, over.deps);
  assert.equal(r3.onboarding, 0);
  assert.equal(over.calls.model, 0);
  assert.equal((await goals(capped)).length, 0);
});

async function bridgedAt(user: string): Promise<string | null> {
  const { metadata } = await one<{ metadata: Record<string, unknown> | null }>(`SELECT metadata FROM raw_content WHERE user_id = $1 AND content_type = 'onboarding_profile'`, [user]);
  const v = metadata?.goals_bridged_at;
  return typeof v === 'string' ? v : null;
}

test('(d2) one failed onboarding embedding inserts nothing and stamps nothing; the next run inserts all', async () => {
  const { user } = await person();
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, 'onboarding_profile', $2, $3)`, [user, 'I want to get fitter. I want to write a novel. I want to call my parents.', JSON.stringify({ source: 'app' })]);
  const stated = [
    { title: 'Get fitter', description: '', quote: 'I want to get fitter' },
    { title: 'Write a novel', description: '', quote: 'I want to write a novel' },
    { title: 'Call your parents', description: '', quote: 'I want to call my parents' },
  ];
  const first = deps({ goals: stated, failEmbedFor: ['Write a novel'] });
  const r = await bridgeGoals(user, first.deps);
  assert.deepEqual([r.onboarding, r.skipped], [0, 3], 'all or nothing: no goal is lost behind an onboarding: key');
  assert.equal((await goals(user)).length, 0);
  assert.equal(await bridgedAt(user), null, 'not stamped: the answers are read again tomorrow');
  const second = deps({ goals: stated });
  const r2 = await bridgeGoals(user, second.deps);
  assert.equal(second.calls.model, 1, 'the model is called again');
  assert.equal(r2.onboarding, 3);
  assert.deepEqual((await goals(user)).map((g) => g.title).sort(), ['Call your parents', 'Get fitter', 'Write a novel']);
  const { metadata } = await one<{ metadata: Record<string, unknown> }>(`SELECT metadata FROM raw_content WHERE user_id = $1`, [user]);
  assert.equal(metadata.source, 'app', 'the stamp keeps the row\'s other metadata');
  assert.ok(await bridgedAt(user));
});

/** The real db, except that inserting a goal with `title` fails once with a non-duplicate error. */
function dbFailingInsertOnce(title: string): typeof supabase {
  let armed = true;
  return {
    from(table: string) {
      const b = supabase.from(table) as unknown as { insert: (v: Record<string, unknown>) => unknown };
      if (table === 'goals') {
        const insert = b.insert.bind(b);
        b.insert = (v: Record<string, unknown>) => {
          if (armed && v.title === title) { armed = false; return Promise.resolve({ data: null, error: { code: '57P01', message: 'connection lost' } }); }
          return insert(v);
        };
      }
      return b;
    },
  } as unknown as typeof supabase;
}

test('(d3) an insert failing mid-batch stamps nothing; the next run inserts only the missing goals, then stamps', async () => {
  const { user, self } = await person();
  await db.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'onboarding_profile', $2)`, [user, 'I want to get fitter. I want to write a novel. I want to call my parents.']);
  await fact(user, self, 'stated_goal', 'learn the piano');
  const stated = [
    { title: 'Get fitter', description: '', quote: 'I want to get fitter' },
    { title: 'Write a novel', description: '', quote: 'I want to write a novel' },
    { title: 'Call your parents', description: '', quote: 'I want to call my parents' },
  ];
  const first = deps({ goals: stated });
  const r = await bridgeGoals(user, { ...first.deps, db: dbFailingInsertOnce('Write a novel') });
  assert.equal(r.onboarding, 1, 'the goal before the failure is in');
  assert.equal(r.facts, 1, 'Feed B still ran for this person');
  assert.deepEqual((await goals(user)).map((g) => g.title).sort(), ['Get fitter', 'learn the piano']);
  assert.equal(await bridgedAt(user), null, 'not stamped: the answers are read again tomorrow');

  const second = deps({ goals: stated });
  const r2 = await bridgeGoals(user, second.deps);
  assert.equal(second.calls.model, 1, 'the answers are read again, despite the onboarding: row already there');
  assert.equal(r2.onboarding, 2, 'only the two missing goals are inserted');
  assert.equal(second.calls.embed, 2, 'and only they are embedded');
  assert.deepEqual((await goals(user)).map((g) => g.title).sort(), ['Call your parents', 'Get fitter', 'Write a novel', 'learn the piano']);
  assert.ok(await bridgedAt(user), 'stamped once every goal is in');
  const r3 = await bridgeGoals(user, second.deps);
  assert.deepEqual([r3.onboarding, second.calls.model], [0, 1], 'read once after the stamp');
});

test('(d4) a model failure in Feed A is logged; fact goals and quits still run, and the answers retry tomorrow', async () => {
  const { user, self } = await person();
  await db.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'onboarding_profile', 'I want to run a marathon.')`, [user]);
  const a = await fact(user, self, 'stated_goal', 'swim every week');
  const b = await fact(user, self, 'stated_goal', 'read more');
  const first = deps();
  await bridgeGoals(user, { ...first.deps, statedGoalsModel: async () => { throw new Error('model down'); } });
  const quit = await fact(user, self, 'quit_or_stopped', 'I stopped swimming');
  await supersede(user, quit, a);
  const r = await bridgeGoals(user, { ...first.deps, statedGoalsModel: async () => { throw new Error('model down'); } });
  assert.equal(r.quit, 1, 'the quit pass ran');
  assert.equal((await goals(user)).filter((g) => g.origin_key === `fact:${b}`).length, 1, 'Feed B ran');
  assert.equal(await bridgedAt(user), null);
  const d = deps({ goals: [{ title: 'Run a marathon', description: '', quote: 'I want to run a marathon' }] });
  const r2 = await bridgeGoals(user, d.deps);
  assert.deepEqual([r2.onboarding, d.calls.model], [1, 1], 'the answers are read once the model is back');
  assert.ok(await bridgedAt(user));
});

test('(h) zero verified goals still stamps the answers as read: the model is not called again tomorrow', async () => {
  const { user } = await person();
  await db.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'onboarding_profile', 'Nothing in particular, just curious.')`, [user]);
  const d = deps({ goals: [{ title: 'Invented', description: '', quote: 'not in the answers' }] });
  const r = await bridgeGoals(user, d.deps);
  assert.deepEqual([r.onboarding, d.calls.model], [0, 1]);
  assert.equal((await goals(user)).length, 0);
  const at = await bridgedAt(user);
  assert.ok(at, 'metadata.goals_bridged_at is set with zero goals');
  await bridgeGoals(user, d.deps);
  await bridgeGoals(user, d.deps);
  assert.equal(d.calls.model, 1, 'read once, ever');
  assert.equal(await bridgedAt(user), at, 'the stamp is not rewritten');
  // Already stamped from elsewhere: never read.
  const { user: stamped } = await person();
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, 'onboarding_profile', 'I want to run', $2)`, [stamped, JSON.stringify({ goals_bridged_at: '2026-10-01T00:00:00Z' })]);
  const d2 = deps({ goals: [{ title: 'Run', description: '', quote: 'I want to run' }] });
  await bridgeGoals(stamped, d2.deps);
  assert.equal(d2.calls.model, 0);
});

test('(e) two people never see each other\'s rows', async () => {
  const p1 = await person();
  const p2 = await person();
  await fact(p1.user, p1.self, 'stated_goal', 'Climb a mountain');
  await fact(p2.user, p2.self, 'stated_goal', 'Bake bread');
  await db.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'onboarding_profile', 'I want to sleep more')`, [p2.user]);
  const d1 = deps({ goals: [{ title: 'Sleep more', description: '', quote: 'I want to sleep more' }] });
  await bridgeGoals(p1.user, d1.deps);
  assert.equal(d1.calls.model, 0, 'p1 has no onboarding row: no call');
  await bridgeGoals(p2.user, deps({ goals: [{ title: 'Sleep more', description: '', quote: 'I want to sleep more' }] }).deps);
  assert.deepEqual((await goals(p1.user)).map((g) => g.title), ['Climb a mountain']);
  assert.deepEqual((await goals(p2.user)).map((g) => g.title).sort(), ['Bake bread', 'Sleep more']);
  // A quit by p2 cannot close p1's goal.
  const quit = await fact(p2.user, p2.self, 'quit_or_stopped', 'stopped');
  const p1Goal = (await db.query<{ id: string }>(`SELECT id FROM assertions WHERE user_id = $1 AND predicate = 'stated_goal'`, [p1.user])).rows[0]!.id;
  await db.query(`INSERT INTO assertion_relations (user_id, from_assertion_id, to_assertion_id, relation_type) VALUES ($1, $2, $3, 'supersedes')`, [p2.user, quit, p1Goal]);
  await bridgeGoals(p2.user, deps().deps);
  assert.equal((await goals(p1.user))[0]!.status, 'active');
});

test('(f) a failed embedding inserts nothing; a later run does', async () => {
  const { user, self } = await person();
  await fact(user, self, 'stated_goal', 'Swim twice a week');
  const r = await bridgeGoals(user, deps({ failEmbed: true }).deps);
  assert.equal(r.facts, 0);
  assert.equal(r.skipped, 1);
  assert.equal((await goals(user)).length, 0, 'the origin key is not taken');
  const r2 = await bridgeGoals(user, deps().deps);
  assert.equal(r2.facts, 1);
  assert.equal((await goals(user)).length, 1);
});

test('(f2) at most 20 fact goals per run; the rest come the next day', async () => {
  const { user, self } = await person();
  for (let i = 0; i < MAX_FACT_GOALS_PER_RUN + 3; i++) await fact(user, self, 'stated_goal', `Goal number ${i}`);
  const r = await bridgeGoals(user, deps().deps);
  assert.equal(r.facts, MAX_FACT_GOALS_PER_RUN);
  const r2 = await bridgeGoals(user, deps().deps);
  assert.equal(r2.facts, 3);
});

test('(g) after the bridge, applyGoalLifecycle merges two near-identical bridged goals into the earliest', async () => {
  const { user, self } = await person();
  const a = await fact(user, self, 'stated_goal', 'Raise a seed round');
  const b = await fact(user, self, 'stated_goal', 'Raise the seed round');
  await bridgeGoals(user, deps({ vectors: { 'Raise a seed round': vec(0), 'Raise the seed round': vec(0, 0.01) } }).deps);
  const summary = await applyGoalLifecycle(user, { db: supabase });
  assert.equal(summary.merged, 1);
  const rows = await goals(user);
  assert.deepEqual(rows.map((g) => g.origin_key).sort(), [`fact:${a}`, `fact:${b}`].sort(), 'both bridged, nothing deleted');
  // Which one is "earliest" is the lifecycle's call (created_at, then id when two inserts share an instant).
  const kept = rows.find((g) => g.status === 'active')!;
  const merged = rows.find((g) => g.status === 'merged')!;
  assert.ok(kept && merged, 'one stays active, the other is merged');
  assert.equal(merged.merged_into, kept.id, 'the copy points at the one that stays');
  assert.equal(merged.is_active, false);
});

test('a title longer than 120 characters is trimmed; an empty one is skipped', async () => {
  const { user, self } = await person();
  await fact(user, self, 'stated_goal', 'x'.repeat(200));
  await fact(user, self, 'stated_goal', '   ');
  const r = await bridgeGoals(user, deps().deps);
  assert.equal(r.facts, 1);
  assert.equal((await goals(user))[0]!.title.length, 120);
});

// ── Q6 (F390): up to 8 stated goals, each with "why" and "what done looks like" when the person said so ──

test('(q6) eight onboarding goals become eight rows; a ninth is left out; why and done-looks-like ride in the description, in the person\'s own words (M3)', async () => {
  const { user } = await person();
  const wants = ['run a marathon', 'write a novel', 'learn Spanish', 'call my parents weekly', 'save for a flat', 'sleep eight hours', 'cook at home', 'read more books', 'paint again'];
  const answers = wants.map((w) => `I want to ${w}.`).join(' ') + ' The marathon is because my dad ran one at my age. I will know I got there when I cross the line in Berlin next September.';
  await db.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'onboarding_profile', $2)`, [user, answers]);
  const stated = wants.map((w, i) => ({ title: `Goal ${i}: ${w}`, description: `About ${w}.`, quote: `I want to ${w}` }));
  Object.assign(stated[0]!, {
    why: 'Your dad ran one at your age.', whyQuote: 'because my dad ran one at my age',
    doneLooksLike: 'You cross the line in Berlin next September.', doneQuote: 'when I cross the line in Berlin next September',
  });
  // A "why" the person never said: the goal is kept, the invented reason is not.
  Object.assign(stated[1]!, { why: 'You want to prove something.', whyQuote: 'to prove everyone wrong' });
  const d = deps({ goals: stated });
  const r = await bridgeGoals(user, d.deps);
  assert.equal(r.onboarding, 8);
  const rows = (await db.query<{ title: string; description: string | null }>(`SELECT title, description FROM goals WHERE user_id = $1 ORDER BY title`, [user])).rows;
  assert.equal(rows.length, 8);
  assert.ok(!rows.some((g) => g.title.includes('paint again')), 'the ninth is over the cap');
  // M3: the person's verified words, in quotation marks, never the model's sentence ("Your dad ran one at your age.").
  assert.equal(rows[0]!.description, 'About run a marathon. Why (your words): "because my dad ran one at my age" Done looks like (your words): "when I cross the line in Berlin next September"');
  assert.ok(!rows.some((g) => /Your dad ran one|You cross the line/.test(g.description ?? '')), 'no paraphrase of a why or a target is stored anywhere');
  assert.equal(rows[1]!.description, 'About write a novel.', 'no verified words, no "why"');
  assert.equal(rows[2]!.description, 'About learn Spanish.', 'a goal with neither reads exactly as it did before');
  assert.equal((await bridgeGoals(user, d.deps)).onboarding, 0);
  assert.equal(d.calls.model, 1, 'still read once, ever');
});


// ── SHA-108 (F391, "Suggest, you confirm"): what a connector brought in is never a goal; it is a guess to confirm ──

import { SET_ASIDE_REASON, CONFIRMED_REASON, RESTATED_REASON } from '../src/goals/bridge';
import { forgetEntry } from '../src/forget/entry';

const SENT = { labels: ['SENT'] };
async function suggestions(user: string) {
  return (await db.query<{ id: string; title: string; suggested: boolean; source: string; source_label: string; origin_key: string; assertion_id: string; source_raw_content_id: string; status: string; goal_id: string | null; decided_at: string | null }>(
    `SELECT id, title, suggested, source, source_label, origin_key, assertion_id, source_raw_content_id, status, goal_id, decided_at FROM goal_suggestions WHERE user_id = $1 ORDER BY created_at, title`, [user])).rows;
}

test('(sha108-a) a goal stated only in Gmail (sent mail included), a Google Doc or a calendar entry never becomes a goal row; each becomes a suggestion that carries its source', async () => {
  const { user, self } = await person();
  const mail = await fact(user, self, 'stated_goal', 'Move to Lisbon by spring', { from: 'gmail', metadata: SENT });
  const draft = await fact(user, self, 'stated_goal', 'Quit my job this year', { from: 'gmail', metadata: { labels: ['DRAFT'] } });
  const inbox = await fact(user, self, 'stated_goal', 'Join the board', { from: 'gmail', metadata: { labels: ['INBOX'], from: 'Sam <sam@example.com>' } });
  const doc = await fact(user, self, 'stated_goal', 'Write a book about my father', { from: 'google_docs' });
  const cal = await fact(user, self, 'stated_goal', 'Run the Berlin marathon', { from: 'google_calendar' });
  const said = await fact(user, self, 'stated_goal', 'Learn to sail');
  const d = deps();
  const first = await bridgeGoals(user, d.deps);
  assert.deepEqual({ facts: first.facts, suggested: first.suggested, setAside: first.setAside }, { facts: 1, suggested: 5, setAside: 0 });

  const rows = await goals(user);
  assert.deepEqual(rows.map((g) => [g.title, g.origin_key, g.status]), [['Learn to sail', `fact:${said}`, 'active']], 'only what they told Retrospect is a goal');
  assert.equal(d.calls.embed, 1, 'no embedding is paid for a guess');

  const sg = await suggestions(user);
  const by = (id: string) => sg.find((x) => x.assertion_id === id)!;
  assert.equal(sg.length, 5);
  assert.ok(sg.every((x) => x.suggested === true && x.status === 'suggested' && x.goal_id === null && x.source_raw_content_id), 'each is marked a guess and points at the item it came from');
  assert.deepEqual([by(mail).source, by(mail).source_label, by(mail).title, by(mail).origin_key], ['gmail', 'a guess from your email', 'Move to Lisbon by spring', `fact:${mail}`]);
  assert.equal(by(draft).source_label, 'a guess from your email');
  assert.equal(by(inbox).source_label, 'a guess from your email');
  assert.deepEqual([by(doc).source, by(doc).source_label], ['google_docs', 'a guess from your documents']);
  assert.deepEqual([by(cal).source, by(cal).source_label], ['google_calendar', 'a guess from your calendar']);

  // A second run: nothing new, and still no goal row.
  const second = await bridgeGoals(user, d.deps);
  assert.deepEqual({ facts: second.facts, suggested: second.suggested }, { facts: 0, suggested: 0 });
  assert.equal((await goals(user)).length, 1);
  assert.equal((await suggestions(user)).length, 5);
});

test('(sha108-b) "you confirm": a yes makes the goal row and links it; a no is never suggested again; a fact that is gone withdraws its open suggestion', async () => {
  const { user, self } = await person();
  const yes = await fact(user, self, 'stated_goal', 'Move to Lisbon by spring', { from: 'gmail', metadata: SENT });
  const no = await fact(user, self, 'stated_goal', 'Write a book about my father', { from: 'google_docs' });
  const gone = await fact(user, self, 'stated_goal', 'Run the Berlin marathon', { from: 'google_calendar' });
  const d = deps();
  await bridgeGoals(user, d.deps);
  assert.equal((await goals(user)).length, 0, 'nothing counts as their goal without their yes');

  // What the app's API does on a tap.
  await db.query(`UPDATE goal_suggestions SET status = 'accepted', decided_at = now() WHERE user_id = $1 AND assertion_id = $2`, [user, yes]);
  await db.query(`UPDATE goal_suggestions SET status = 'dismissed', decided_at = now() WHERE user_id = $1 AND assertion_id = $2`, [user, no]);
  await db.query(`UPDATE assertions SET status = 'superseded', valid_to = now() WHERE id = $1`, [gone]);

  const r = await bridgeGoals(user, d.deps);
  assert.deepEqual({ facts: r.facts, suggested: r.suggested }, { facts: 1, suggested: 0 });
  const rows = await goals(user);
  assert.deepEqual(rows.map((g) => [g.title, g.origin_key, g.status]), [['Move to Lisbon by spring', `fact:${yes}`, 'active']]);
  const sg = await suggestions(user);
  const by = (id: string) => sg.find((x) => x.assertion_id === id)!;
  assert.equal(by(yes).goal_id, rows[0]!.id, 'the accepted suggestion points at its goal');
  assert.equal(by(no).status, 'dismissed');
  assert.equal(by(gone).status, 'withdrawn');
  assert.ok(by(gone).decided_at);

  // Later runs change nothing: the no stays a no, the yes is one goal.
  await bridgeGoals(user, d.deps);
  assert.equal((await goals(user)).length, 1);
  assert.deepEqual((await suggestions(user)).map((x) => x.status).sort(), ['accepted', 'dismissed', 'withdrawn']);
  // The set-aside pass leaves an accepted goal alone.
  assert.equal((await goals(user))[0]!.status, 'active');
});

test('(sha108-c) a goal row an earlier version made from mail is set aside (kept, not deleted) and suggested; their own goals and rows of unknown source are left alone; a yes brings it back', async () => {
  const { user, self } = await person();
  const mail = await fact(user, self, 'stated_goal', 'Move to Lisbon by spring', { from: 'gmail', metadata: SENT });
  const said = await fact(user, self, 'stated_goal', 'Learn to sail');
  const unknown = await fact(user, self, 'stated_goal', 'Climb a mountain', { from: null });
  // As Feed B wrote them before this change: one active goal row per fact.
  for (const [id, title] of [[mail, 'Move to Lisbon by spring'], [said, 'Learn to sail'], [unknown, 'Climb a mountain']] as const) {
    await db.query(`INSERT INTO goals (user_id, title, status, is_active, origin_key) VALUES ($1, $2, 'active', true, $3)`, [user, title, `fact:${id}`]);
  }
  const d = deps();
  const r = await bridgeGoals(user, d.deps);
  assert.deepEqual({ facts: r.facts, suggested: r.suggested, setAside: r.setAside }, { facts: 0, suggested: 1, setAside: 1 });
  const status = async () => Object.fromEntries((await goals(user)).map((g) => [g.title, [g.status, g.is_active, g.status_reason]]));
  assert.deepEqual(await status(), {
    'Move to Lisbon by spring': ['expired', false, SET_ASIDE_REASON],
    'Learn to sail': ['active', true, null],
    'Climb a mountain': ['active', true, null],
  });
  assert.deepEqual((await suggestions(user)).map((x) => [x.title, x.source_label, x.status]), [['Move to Lisbon by spring', 'a guess from your email', 'suggested']]);
  assert.equal((await bridgeGoals(user, d.deps)).setAside, 0, 'once');

  await db.query(`UPDATE goal_suggestions SET status = 'accepted', decided_at = now() WHERE user_id = $1`, [user]);
  await bridgeGoals(user, d.deps);
  const back = (await goals(user)).find((g) => g.title === 'Move to Lisbon by spring')!;
  assert.deepEqual([back.status, back.is_active, back.status_reason], ['active', true, CONFIRMED_REASON]);
  assert.equal((await suggestions(user))[0]!.goal_id, back.id);
  assert.equal((await goals(user)).length, 3, 'the same row came back; no second one was made');
  assert.equal((await bridgeGoals(user, d.deps)).setAside, 0, 'an accepted goal is not set aside again');
  assert.equal(d.calls.embed, 0);
});

test('(sha108-d) a fact that mail AND something they said to us support is theirs: a goal, no suggestion; a set-aside row comes back once they say it themselves', async () => {
  const { user, self } = await person();
  const both = await fact(user, self, 'stated_goal', 'Open a bakery', { from: 'gmail', metadata: SENT });
  await evidence(user, both, 'voice_journal', 'I want to open a bakery');
  const later = await fact(user, self, 'stated_goal', 'Move to Lisbon by spring', { from: 'gmail', metadata: SENT });
  await db.query(`INSERT INTO goals (user_id, title, status, is_active, origin_key) VALUES ($1, 'Move to Lisbon by spring', 'active', true, $2)`, [user, `fact:${later}`]);
  const d = deps();
  const r = await bridgeGoals(user, d.deps);
  assert.deepEqual({ facts: r.facts, suggested: r.suggested, setAside: r.setAside }, { facts: 1, suggested: 1, setAside: 1 });
  assert.deepEqual((await suggestions(user)).map((x) => x.assertion_id), [later]);

  await evidence(user, later, 'journal_entry', 'I want to move to Lisbon by spring');
  await bridgeGoals(user, d.deps);
  const back = (await goals(user)).find((g) => g.origin_key === `fact:${later}`)!;
  assert.deepEqual([back.status, back.status_reason], ['active', RESTATED_REASON]);
});

test('(sha108-e) a set-aside pass never strands their own words: a connector goal that one of their own goals was merged into is left alone', async () => {
  const { user, self } = await person();
  const mail = await fact(user, self, 'stated_goal', 'Run a half marathon', { from: 'gmail', metadata: SENT });
  const keep = await one<{ id: string }>(`INSERT INTO goals (user_id, title, status, is_active, origin_key) VALUES ($1, 'Run a half marathon', 'active', true, $2) RETURNING id`, [user, `fact:${mail}`]);
  const own = await fact(user, self, 'stated_goal', 'Run a half-marathon');
  await db.query(`INSERT INTO goals (user_id, title, status, is_active, origin_key, merged_into) VALUES ($1, 'Run a half-marathon', 'merged', false, $2, $3)`, [user, `fact:${own}`, keep.id]);
  const r = await bridgeGoals(user, deps().deps);
  assert.equal(r.setAside, 0);
  assert.equal((await goals(user)).find((g) => g.id === keep.id)!.status, 'active');
});

test('(sha108-f) before migration 168 is applied: nothing is suggested, the connector fact still never becomes a goal, and the rest of the bridge runs', async () => {
  const fresh = await freshDatabase();
  try {
    await fresh.db.query('DROP TABLE goal_suggestions');
    const client = supabaseOnPglite(fresh.db) as unknown as typeof supabase;
    const user = await insertUser(fresh.db);
    const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[]) => (await fresh.db.query<T>(sql, params)).rows[0]!;
    const { id: self } = await q<{ id: string }>(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'self') RETURNING id`, [user]);
    for (const [type, words] of [['gmail', 'Move to Lisbon by spring'], ['journal_entry', 'Learn to sail']] as const) {
      const f = await q<{ id: string }>(`INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind) VALUES ($1, $2, 'stated_goal', $3, 0.8, $4, 'observed') RETURNING id`, [user, self, JSON.stringify({ raw: words }), `k-${type}`]);
      const item = await q<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, $2, $3, $4) RETURNING id`, [user, type, words, JSON.stringify(SENT)]);
      await fresh.db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, 'supports', $4)`, [user, f.id, item.id, words]);
    }
    const r = await bridgeGoals(user, { ...deps().deps, db: client });
    assert.deepEqual({ facts: r.facts, suggested: r.suggested, setAside: r.setAside }, { facts: 1, suggested: 0, setAside: 0 });
    const titles = (await fresh.db.query<{ title: string }>(`SELECT title FROM goals WHERE user_id = $1`, [user])).rows.map((g) => g.title);
    assert.deepEqual(titles, ['Learn to sail']);
  } finally { await fresh.db.close(); }
});

test('(sha108-g) forgetting the email removes the suggestion made from it (the row carries its words)', async () => {
  const { user, self } = await person();
  const mail = await fact(user, self, 'stated_goal', 'Move to Lisbon by spring', { from: 'gmail', metadata: SENT });
  await bridgeGoals(user, deps().deps);
  const [sg] = await suggestions(user);
  assert.equal(sg!.assertion_id, mail);
  // The real forget (forget_entry), not a bare delete.
  const report = await forgetEntry(user, sg!.source_raw_content_id, { db: supabase, storage: () => ({ remove: async () => ({ data: [], error: null }) }) as never, log: () => undefined });
  assert.equal(report.forgotten, true);
  assert.equal((await suggestions(user)).length, 0, 'the item went, and the guess with it');
  assert.equal((await db.query(`SELECT 1 FROM goal_suggestions WHERE user_id = $1`, [user])).rows.length, 0, 'none of its words are left in the table for this person');
  const again = await fact(user, self, 'stated_goal', 'Write a book', { from: 'google_docs' });
  await bridgeGoals(user, deps().deps);
  await db.query(`DELETE FROM assertions WHERE id = $1`, [again]);
  assert.equal((await suggestions(user)).length, 0, 'the fact went, and the guess with it');
});

// ── Review of PR #177: M1 (a goal the person touched is theirs), L1 (forget keeps a yes), L3 (status guard) ──

import { touchedByPerson } from '../src/goals/bridge';

/** What the app's API writes when the person turns a goal back on (backend goal-lifecycle.ts lifecycleFor(true)). */
async function turnBackOn(goalId: string) {
  await db.query(`UPDATE goals SET status = 'active', is_active = true, merged_into = NULL, status_reason = 'turned back on by you', status_at = now() WHERE id = $1`, [goalId]);
}

test('(m1-a) only an untouched connector goal is set aside; one they edited, restated or turned on stays, and its yes is recorded', async () => {
  const { user, self } = await person();
  const untouched = await fact(user, self, 'stated_goal', 'Move to Lisbon by spring', { from: 'gmail', metadata: SENT });
  const edited = await fact(user, self, 'stated_goal', 'Write a book', { from: 'google_docs' });
  const described = await fact(user, self, 'stated_goal', 'Run the Berlin marathon', { from: 'google_calendar' });
  const restated = await fact(user, self, 'stated_goal', 'Join the board', { from: 'gmail', metadata: SENT });
  const ins = async (id: string, title: string, col?: string, val?: string) =>
    (await one<{ id: string }>(col
      ? `INSERT INTO goals (user_id, title, status, is_active, origin_key, ${col}) VALUES ($1, $2, 'active', true, $3, $4) RETURNING id`
      : `INSERT INTO goals (user_id, title, status, is_active, origin_key) VALUES ($1, $2, 'active', true, $3) RETURNING id`,
    col ? [user, title, `fact:${id}`, val] : [user, title, `fact:${id}`])).id;
  await ins(untouched, 'Move to Lisbon by spring');
  const e = await ins(edited, 'Write a book about my father');
  await ins(described, 'Run the Berlin marathon', 'description', 'under four hours');
  await ins(restated, 'Join the board', 'status_reason', 'stated again');

  const r = await bridgeGoals(user, deps().deps);
  assert.equal(r.setAside, 1);
  const by = Object.fromEntries((await goals(user)).map((g) => [g.origin_key, g.status]));
  assert.deepEqual(by, { [`fact:${untouched}`]: 'expired', [`fact:${edited}`]: 'active', [`fact:${described}`]: 'active', [`fact:${restated}`]: 'active' });
  const sg = Object.fromEntries((await suggestions(user)).map((x) => [x.assertion_id, x]));
  assert.equal(sg[untouched]!.status, 'suggested');
  for (const id of [edited, described, restated]) assert.equal(sg[id]!.status, 'accepted', 'touching it was their yes');
  assert.equal(sg[edited]!.goal_id, e);
  assert.ok(sg[edited]!.decided_at);
  assert.equal((await bridgeGoals(user, deps().deps)).setAside, 0, 'and nothing changes on the next run');
});

test('(m1-b) a set-aside goal the person turned back on stays on: the next run and the one after leave it active', async () => {
  const { user, self } = await person();
  const mail = await fact(user, self, 'stated_goal', 'Move to Lisbon by spring', { from: 'gmail', metadata: SENT });
  const g = await one<{ id: string }>(`INSERT INTO goals (user_id, title, status, is_active, origin_key) VALUES ($1, 'Move to Lisbon by spring', 'active', true, $2) RETURNING id`, [user, `fact:${mail}`]);
  const d = deps();
  assert.equal((await bridgeGoals(user, d.deps)).setAside, 1, 'untouched: set aside on the first run');
  await turnBackOn(g.id);

  for (const run of ['the next daily run', 'the daily run after that']) {
    const r = await bridgeGoals(user, d.deps);
    assert.equal(r.setAside, 0, run);
    const row = (await goals(user)).find((x) => x.id === g.id)!;
    assert.deepEqual([row.status, row.is_active, row.status_reason], ['active', true, 'turned back on by you'], run);
  }
  const [sg] = await suggestions(user);
  assert.deepEqual([sg!.status, sg!.goal_id], ['accepted', g.id], 'their yes is on record');
  // Even if the row loses its reason later (any future writer), the recorded yes keeps it.
  await db.query(`UPDATE goals SET status_reason = NULL WHERE id = $1`, [g.id]);
  assert.equal((await bridgeGoals(user, d.deps)).setAside, 0);
});

test('(m1-c) touchedByPerson: only the bridge\'s own untouched shape is untouched', () => {
  assert.equal(touchedByPerson({ title: 'Run', description: null, status_reason: null }, 'Run'), false);
  assert.equal(touchedByPerson({ title: 'Run far', description: null, status_reason: null }, 'Run'), true);
  assert.equal(touchedByPerson({ title: 'Run', description: ' x ', status_reason: null }, 'Run'), true);
  assert.equal(touchedByPerson({ title: 'Run', description: null, status_reason: 'turned back on by you' }, 'Run'), true);
  assert.equal(touchedByPerson({ title: 'Run', description: null, status_reason: null }, null), true, 'unknown fact title: never assume untouched');
});

test('(l1) forgetting the first email behind an accepted goal keeps the yes (only the link goes); an open guess from it still goes', async () => {
  const { user, self } = await person();
  const kept = await fact(user, self, 'stated_goal', 'Move to Lisbon by spring', { from: 'gmail', metadata: SENT });
  await evidence(user, kept, 'gmail', 'Lisbon by spring, really', SENT);
  const open = await fact(user, self, 'stated_goal', 'Write a book', { from: 'google_docs' });
  await evidence(user, open, 'google_docs', 'Write a book, draft two');
  const d = deps();
  await bridgeGoals(user, d.deps);
  await db.query(`UPDATE goal_suggestions SET status = 'accepted', decided_at = now() WHERE user_id = $1 AND assertion_id = $2`, [user, kept]);
  await bridgeGoals(user, d.deps);
  const before = Object.fromEntries((await suggestions(user)).map((x) => [x.assertion_id, x]));
  const forget = (id: string) => forgetEntry(user, id, { db: supabase, storage: () => ({ remove: async () => ({ data: [], error: null }) }) as never, log: () => undefined });
  assert.equal((await forget(before[kept]!.source_raw_content_id)).forgotten, true);
  assert.equal((await forget(before[open]!.source_raw_content_id)).forgotten, true);

  const after = await suggestions(user);
  assert.deepEqual(after.map((x) => [x.assertion_id, x.status, x.source_raw_content_id]), [[kept, 'accepted', null]]);
  await bridgeGoals(user, d.deps);
  const row = (await goals(user)).find((g) => g.origin_key === `fact:${kept}`)!;
  assert.equal(row.status, 'active', 'the goal is not set aside or asked about again');
  assert.equal((await suggestions(user)).filter((x) => x.assertion_id === kept).length, 1);
});

test('(l3) the database allows only suggested -> accepted | dismissed | withdrawn, with decided_at', async () => {
  const { user, self } = await person();
  await fact(user, self, 'stated_goal', 'Move to Lisbon by spring', { from: 'gmail', metadata: SENT });
  await bridgeGoals(user, deps().deps);
  const [sg] = await suggestions(user);
  await assert.rejects(db.query(`UPDATE goal_suggestions SET status = 'accepted' WHERE id = $1`, [sg!.id]), /decided_at/);
  await db.query(`UPDATE goal_suggestions SET status = 'dismissed', decided_at = now() WHERE id = $1`, [sg!.id]);
  await assert.rejects(db.query(`UPDATE goal_suggestions SET status = 'suggested', decided_at = NULL WHERE id = $1`, [sg!.id]), /not allowed/);
  await assert.rejects(db.query(`UPDATE goal_suggestions SET status = 'accepted', decided_at = now() WHERE id = $1`, [sg!.id]), /not allowed/);
  await db.query(`UPDATE goal_suggestions SET goal_id = NULL WHERE id = $1`, [sg!.id]);
});
