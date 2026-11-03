/**
 * BR.goal-read: once a day, one strong model reads each goal's evidence. Nothing is shown to anyone;
 * the rows are stored for the check bite. No network: the model, the said-vs-did judge and the spend
 * gate are injected fakes. Real SQL through PGlite.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readGoals, type ReadDeps } from '../src/goals/read';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});
beforeEach(() => { process.env.ENABLE_GOAL_READ = 'true'; });

const NOW = new Date('2026-11-03T10:00:00Z');
const hoursAfter = (h: number) => new Date(NOW.getTime() + h * 3600e3);

async function one<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0]!;
}

interface Seeded { user: string; goalIds: string[]; titles: string[]; ids: string[] }

/** A person with two active goals and one of every kind of evidence. */
async function seedPerson(tag: string): Promise<Seeded> {
  const user = await insertUser(db);
  const { id: self } = await one<{ id: string }>(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'self') RETURNING id`, [user]);
  const titles = [`${tag} half marathon`, `${tag} read more`];
  const goalIds: string[] = [];
  const raw = await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal', $2, $3) RETURNING id`, [user, `${tag} I keep saying I will run`, '2026-11-01T08:00:00Z']);
  const stated = await one<{ id: string }>(
    `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, created_at)
     VALUES ($1, $2, 'stated_goal', $3, 0.8, $4, 'observed', '2026-10-20T00:00:00Z') RETURNING id`,
    [user, self, JSON.stringify({ raw: titles[0] }), `o-${tag}-1`]);
  const ex1 = await one<{ id: string }>(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, 'supports', $4) RETURNING id`, [user, stated.id, raw.id, `${tag} I want to run a half marathon`]);
  for (const [i, t] of titles.entries()) {
    const g = await one<{ id: string }>(`INSERT INTO goals (user_id, title, status, is_active, origin_key) VALUES ($1, $2, 'active', true, $3) RETURNING id`, [user, t, i === 0 ? `fact:${stated.id}` : `onboarding:${tag}`]);
    goalIds.push(g.id);
  }
  const felt = await one<{ id: string }>(
    `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, created_at)
     VALUES ($1, $2, 'felt', $3, 0.8, $4, 'observed', '2026-10-30T00:00:00Z') RETURNING id`,
    [user, self, JSON.stringify({ raw: `${tag} flat and tired` }), `o-${tag}-2`]);
  const ex2 = await one<{ id: string }>(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, 'supports', $4) RETURNING id`, [user, felt.id, raw.id, `${tag} I feel flat`]);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'calendar', 'Long run', '2026-11-02T07:00:00Z'), ($1, 'youtube', 'Marathon training', '2026-11-02T09:00:00Z')`, [user]);
  const ans = await one<{ id: string }>(
    `WITH a AS (INSERT INTO question_answers (user_id, question_id, answer, derived_by, derivation_key) VALUES ($1, 6, $2, 'quote', $3) RETURNING id)
     INSERT INTO answer_evidence (user_id, answer_id, stance, raw_content_id, kind_id, source_key, observed_at, excerpt)
     SELECT $1, a.id, 'supports', $4, 'journal', $3, now(), 'x' FROM a RETURNING answer_id AS id`, [user, `${tag} wants to run`, `k-${tag}`, raw.id]);
  const hyp = await one<{ id: string }>(`INSERT INTO hypotheses (user_id, framework, question, status) VALUES ($1, 'f', $2, 'declined') RETURNING id`, [user, `${tag} Is running about your father?`]);
  return {
    user, goalIds, titles,
    ids: [`fact:${stated.id}`, `ex:${ex1.id}`, `fact:${felt.id}`, `ex:${ex2.id}`, `ans:${ans.id}`, `hyp:${hyp.id}`, `svd:${goalIds[0]}`, `svd:${goalIds[1]}`],
  };
}

function harness(opts: { allowed?: boolean; replies?: Array<unknown | Error>; cite?: (prompt: string) => string[] } = {}) {
  const calls = { model: 0, judge: 0, spend: 0 };
  const prompts: string[] = [];
  const recorded: Array<{ kind: string; models: Array<string | undefined> }> = [];
  const replies = [...(opts.replies ?? [])];
  const deps: ReadDeps = {
    db: supabase,
    now: NOW,
    modelName: 'claude-opus-5-5',
    model: async (_s, prompt) => {
      calls.model += 1; prompts.push(prompt);
      const next = replies.length ? replies.shift() : undefined;
      if (next instanceof Error) throw next;
      const cites = opts.cite?.(prompt) ?? [];
      const body = next ?? { goals: [1, 2].map((n) => ({ goal: n, said: 's', did: 'd', gap: 'g', wantOrShould: 'unclear', why: 'w', unnamed: null, inTheWay: null, question: null, cites, guesses: [] })) };
      return { data: body as never, usage: { inputTokens: 20000, outputTokens: 2500 } };
    },
    saidVsDid: async (userId) => {
      calls.judge += 1;
      const { rows } = await db.query<{ id: string; title: string }>(`SELECT id, title FROM goals WHERE user_id = $1 AND status = 'active' ORDER BY title`, [userId]);
      return { goals: rows.map((g) => ({ goalId: g.id, title: g.title, said: { statedAt: '2026-10-20', lastMentionedAt: null }, did: { hoursThisWeek: 2, hoursUsualWeek: 5, events: 1, contentItems: 1, patterns: [] }, evidence: [] })), usage: { inputTokens: 500, outputTokens: 100 } };
    },
    checkSpend: async () => (opts.allowed === false
      ? { allowed: false as const, spentUsd: 99, capUsd: 15, scope: 'person' as const, message: 'over' }
      : { allowed: true as const, spentUsd: 0, capUsd: 15 }),
    recordSpend: async (_u, kind, lines) => { calls.spend += 1; recorded.push({ kind, models: lines.map((l) => l.model) }); return 0.1; },
  };
  return { deps, calls, prompts, recorded };
}

const readRows = async (user: string) => (await db.query<{ goal_id: string; version: number; evidence_ids: string[]; read: { cites: string[] }; model: string }>(
  `SELECT goal_id, version, evidence_ids, read, model FROM goal_reads WHERE user_id = $1 ORDER BY version, goal_id`, [user])).rows;

test('(a) the prompt names both goals and every evidence id; two version-1 rows store only known cites', async () => {
  const p = await seedPerson('alpha');
  const h = harness({ cite: () => [p.ids[0]!, 'fact:not-in-the-pack'] });
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, null);
  assert.equal(r.read, 2);
  const prompt = h.prompts[0]!;
  for (const t of p.titles) assert.ok(prompt.includes(t), `goal ${t} named`);
  for (const id of p.ids) assert.ok(prompt.includes(id), `evidence id ${id} in the prompt`);
  const rows = await readRows(p.user);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((x) => x.version === 1 && x.model === 'claude-opus-5-5'));
  for (const row of rows) {
    for (const id of p.ids) assert.ok(row.evidence_ids.includes(id), `evidence_ids covers ${id}`);
    assert.deepEqual(row.read.cites, [p.ids[0]], 'unknown cite dropped');
  }
});

test('(b) same day again: no model call, no rows; new content a day later: version 2, version 1 kept', async () => {
  const p = await seedPerson('bravo');
  const h = harness();
  await readGoals(p.user, h.deps);
  const again = await readGoals(p.user, { ...h.deps, now: hoursAfter(2) });
  assert.equal(again.skipped, 'read_today');
  assert.equal(h.calls.model, 1);
  assert.equal((await readRows(p.user)).length, 2);

  const next = hoursAfter(24);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal', 'new words', $2)`, [p.user, hoursAfter(23).toISOString()]);
  const third = await readGoals(p.user, { ...h.deps, now: next });
  assert.equal(third.skipped, null);
  const rows = await readRows(p.user);
  assert.deepEqual(rows.map((x) => x.version), [1, 1, 2, 2]);

  const quiet = await readGoals(p.user, { ...h.deps, now: hoursAfter(72) });
  assert.equal(quiet.skipped, 'no_new_content', 'a day with nothing new is not read');
  assert.equal(h.calls.model, 2);
});

test('(c) spend gate over: zero calls, zero rows', async () => {
  const p = await seedPerson('charlie');
  const h = harness({ allowed: false });
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, 'spend');
  assert.equal(h.calls.model, 0);
  assert.equal(h.calls.judge, 0);
  assert.equal((await readRows(p.user)).length, 0);
});

test('(d) a thrown call stores nothing and later days retry; an unknown cite is dropped', async () => {
  const p = await seedPerson('delta');
  const h = harness({ replies: [new Error('overloaded'), { goals: [{ goal: 1, said: 'a', cites: [`fact:${'0'.repeat(8)}`, 'x'], guesses: [] }, { goal: 9, said: 'ghost', cites: [] }] }] });
  await assert.rejects(readGoals(p.user, h.deps));
  assert.equal((await readRows(p.user)).length, 0);
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, null);
  const rows = await readRows(p.user);
  assert.equal(rows.length, 1, 'unknown goal number 9 dropped');
  assert.deepEqual(rows[0]!.read.cites, [], 'unknown ids dropped from cites');
});

test('(e) two people: neither prompt carries the other person\'s goals or ids', async () => {
  const a = await seedPerson('echoa');
  const b = await seedPerson('echob');
  const ha = harness(); const hb = harness();
  await readGoals(a.user, ha.deps);
  await readGoals(b.user, hb.deps);
  for (const s of [...b.titles, ...b.goalIds, ...b.ids, 'echob']) assert.ok(!ha.prompts[0]!.includes(s), `A never sees ${s}`);
  for (const s of [...a.titles, ...a.goalIds, ...a.ids, 'echoa']) assert.ok(!hb.prompts[0]!.includes(s), `B never sees ${s}`);
});

test('(f) flag unset: zero calls, zero rows', async () => {
  const p = await seedPerson('foxtrot');
  delete process.env.ENABLE_GOAL_READ;
  const h = harness();
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, 'off');
  assert.equal(h.calls.model + h.calls.judge + h.calls.spend, 0);
  assert.equal((await readRows(p.user)).length, 0);
});

test('(g) spend recorded once per run as goal_read with the Opus model name', async () => {
  const p = await seedPerson('golf');
  const h = harness();
  await readGoals(p.user, h.deps);
  assert.equal(h.recorded.length, 1);
  assert.equal(h.recorded[0]!.kind, 'goal_read');
  assert.ok(h.recorded[0]!.models.includes('claude-opus-5-5'));
});

test('(h) a person with no active goals is skipped before any model call', async () => {
  const user = await insertUser(db);
  const h = harness();
  const r = await readGoals(user, h.deps);
  assert.equal(r.skipped, 'no_goals');
  assert.equal(h.calls.model + h.calls.judge, 0);
});
