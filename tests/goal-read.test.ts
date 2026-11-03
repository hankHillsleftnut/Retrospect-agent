/**
 * BR.goal-read (goals v1): once a day, one strong model reads one PERSON's evidence (no goal needed) and
 * stores four cited lines. Nothing is shown to anyone; the row is stored for the check bite. No network:
 * the model and the spend gate are injected fakes. Real SQL through PGlite.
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
beforeEach(() => { process.env.ENABLE_GOAL_READ = 'true'; process.env.GOAL_READ_USER_IDS = ''; });
const allow = (...ids: string[]) => { process.env.GOAL_READ_USER_IDS = [process.env.GOAL_READ_USER_IDS, ...ids].filter(Boolean).join(', '); };

const NOW = new Date('2026-11-03T10:00:00Z');
const hoursAfter = (h: number) => new Date(NOW.getTime() + h * 3600e3);

async function one<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0]!;
}

type Lines = Record<string, { text: string; cites: string[] }>;
interface Seeded { user: string; goalIds: string[]; titles: string[]; ids: string[] }

/** A person with two active goals and one of every kind of evidence. */
async function seedPerson(tag: string): Promise<Seeded> {
  const user = await insertUser(db);
  allow(user);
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
    ids: [`fact:${stated.id}`, `ex:${ex1.id}`, `fact:${felt.id}`, `ex:${ex2.id}`, `ans:${ans.id}`, `hyp:${hyp.id}`, `goal:${goalIds[0]}`, `goal:${goalIds[1]}`],
  };
}

const lineOf = (cites: string[]) => ({ text: 'a plain sentence', cites });

function harness(opts: { allowed?: boolean; replies?: Array<unknown | Error>; cite?: (prompt: string) => string[]; extra?: Partial<ReadDeps> } = {}) {
  const calls = { model: 0, spend: 0 };
  const prompts: string[] = [];
  const systems: string[] = [];
  const recorded: Array<{ kind: string; models: Array<string | undefined> }> = [];
  const replies = [...(opts.replies ?? [])];
  const deps: ReadDeps = {
    db: supabase,
    now: NOW,
    modelName: 'claude-opus-5-5',
    model: async (system, prompt) => {
      calls.model += 1; prompts.push(prompt); systems.push(system);
      const next = replies.length ? replies.shift() : undefined;
      if (next instanceof Error) throw next;
      const cites = opts.cite?.(prompt) ?? [];
      const body = next ?? { v: 2, lines: { wants: lineOf(cites.slice(0, 1)), shootingToward: lineOf(cites.slice(0, 1)), whereTheyAre: lineOf(cites.slice(0, 1)), couldAchieve: lineOf(cites.slice(0, 2)) }, guesses: [] };
      return { data: body as never, usage: { inputTokens: 20000, outputTokens: 2500 } };
    },
    checkSpend: async () => (opts.allowed === false
      ? { allowed: false as const, spentUsd: 99, capUsd: 15, scope: 'person' as const, message: 'over' }
      : { allowed: true as const, spentUsd: 0, capUsd: 15 }),
    recordSpend: async (_u, kind, lines) => { calls.spend += 1; recorded.push({ kind, models: lines.map((l) => l.model) }); return 0.1; },
    ...opts.extra,
  };
  return { deps, calls, prompts, systems, recorded };
}

interface Row { goal_id: string | null; version: number; evidence_ids: string[]; read: { v: number; lines: Lines; guesses: string[] }; model: string }
const readRows = async (user: string) => (await db.query<Row>(
  `SELECT goal_id, version, evidence_ids, read, model FROM goal_reads WHERE user_id = $1 ORDER BY version`, [user])).rows;
const countRows = async (user: string) => (await readRows(user)).length;

test('(a) one read per person: prompt carries goal titles and every evidence id; one version-1 row, no goal_id, four lines with only known cites', async () => {
  const p = await seedPerson('alpha');
  const h = harness({ cite: () => [p.ids[0]!, p.ids[1]!, 'fact:not-in-the-pack'] });
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, null);
  assert.equal(r.read, 1);
  assert.equal(h.calls.model, 1);
  for (const id of p.ids) assert.ok(h.prompts[0]!.includes(id), `evidence id ${id} in the prompt`);
  for (const t of p.titles) assert.ok(h.prompts[0]!.includes(t), `active goal title ${t} is plain evidence`);
  const rows = await readRows(p.user);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.goal_id, null);
  assert.equal(row.version, 1);
  assert.equal(row.model, 'claude-opus-5-5');
  assert.equal(row.read.v, 2);
  assert.deepEqual(Object.keys(row.read.lines).sort(), ['couldAchieve', 'shootingToward', 'wants', 'whereTheyAre']);
  for (const id of p.ids) assert.ok(row.evidence_ids.includes(id), `evidence_ids covers ${id}`);
  for (const l of Object.values(row.read.lines)) for (const c of l.cites) assert.ok(p.ids.includes(c), 'only pack ids cited');
  assert.deepEqual(row.read.lines.couldAchieve!.cites, [p.ids[0], p.ids[1]]);
  assert.ok(row.read.guesses.includes('couldAchieve'), 'couldAchieve is always a guess');
});

test('(a2) the prompt asks the four plain questions and carries no verdict or advice wording', async () => {
  const p = await seedPerson('alpha2');
  const h = harness();
  await readGoals(p.user, h.deps);
  const sys = h.systems[0]!.toLowerCase();
  for (const w of ['want', 'shooting', 'where they', 'achieve']) assert.ok(sys.includes(w), `asks about ${w}`);
  for (const w of ['said vs', 'gap', 'should', 'unnamed', 'inTheWay'.toLowerCase()]) assert.ok(!sys.includes(w), `old field ${w} is out`);
  assert.ok(sys.includes('no advice') && sys.includes('no verdict'));
});

test('(b) same day again: no model call, no row; new content a day later: version 2, version 1 kept', async () => {
  const p = await seedPerson('bravo');
  const h = harness();
  await readGoals(p.user, h.deps);
  const again = await readGoals(p.user, { ...h.deps, now: hoursAfter(2) });
  assert.equal(again.skipped, 'read_today');
  assert.equal(h.calls.model, 1);
  assert.equal(await countRows(p.user), 1);

  const next = hoursAfter(24);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal', 'new words', $2)`, [p.user, hoursAfter(23).toISOString()]);
  const third = await readGoals(p.user, { ...h.deps, now: next });
  assert.equal(third.skipped, null);
  assert.deepEqual((await readRows(p.user)).map((x) => x.version), [1, 2]);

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
  assert.equal(await countRows(p.user), 0);
});

test('(d) a thrown call stores nothing and later days retry; unknown cites are dropped; a reply with no usable line stores nothing', async () => {
  const p = await seedPerson('delta');
  const known = p.ids[0]!;
  const h = harness({ replies: [new Error('overloaded')] });
  await assert.rejects(readGoals(p.user, h.deps));
  assert.equal(await countRows(p.user), 0);

  const h2 = harness({ replies: [{ nonsense: true }] });
  await assert.rejects(readGoals(p.user, h2.deps));
  assert.equal(await countRows(p.user), 0, 'bad shape stores nothing');

  const h3 = harness({ replies: [{ v: 2, lines: { wants: lineOf([known, `fact:${'0'.repeat(8)}`, 'x']), ghost: lineOf([known]) }, guesses: ['wants', 'ghost'] }] });
  const r = await readGoals(p.user, h3.deps);
  assert.equal(r.skipped, null);
  const rows = await readRows(p.user);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.read.lines.wants!.cites, [known], 'unknown ids dropped from cites');
  assert.equal(rows[0]!.read.lines.ghost, undefined, 'unknown line keys dropped');
  assert.deepEqual(rows[0]!.read.guesses, ['wants']);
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
  assert.equal(h.calls.model + h.calls.spend, 0);
  assert.equal(await countRows(p.user), 0);
});

test('(g) spend recorded once per run as goal_read with the Opus model name', async () => {
  const p = await seedPerson('golf');
  const h = harness();
  await readGoals(p.user, h.deps);
  assert.equal(h.recorded.length, 1);
  assert.equal(h.recorded[0]!.kind, 'goal_read');
  assert.ok(h.recorded[0]!.models.includes('claude-opus-5-5'));
});

test('(h) too little evidence: skipped before any model call or spend, nothing stored', async () => {
  const user = await insertUser(db);
  allow(user);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal', 'one line', '2026-11-02T07:00:00Z')`, [user]);
  const h = harness();
  const r = await readGoals(user, h.deps);
  assert.equal(r.skipped, 'too_little');
  assert.equal(h.calls.model + h.calls.spend, 0);
  assert.equal(await countRows(user), 0);
  const h2 = harness({ extra: { minItems: 1 } });
  assert.equal((await readGoals(user, h2.deps)).skipped, 'too_little', 'zero items is still too little at a minimum of 1');
});

test('(i) a person with no goals is read when the evidence is enough', async () => {
  const p = await seedPerson('india');
  await db.query(`UPDATE goals SET status = 'quit', is_active = false WHERE user_id = $1`, [p.user]);
  await db.query(`UPDATE assertions SET predicate = 'felt' WHERE user_id = $1 AND predicate = 'stated_goal'`, [p.user]);
  const h = harness({ extra: { minItems: 3 } });
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, null);
  assert.equal(h.calls.model, 1);
  assert.equal(await countRows(p.user), 1);
});

test('(j) allowlist: empty or unset is nobody; a person off the list gets 0 calls, 0 spend, 0 rows; deps bypass is for listed ids only', async () => {
  const p = await seedPerson('juliet');
  const q = await seedPerson('kilo');
  process.env.GOAL_READ_USER_IDS = '';
  const h = harness();
  assert.equal((await readGoals(p.user, h.deps)).skipped, 'not_allowed', 'empty means nobody');
  delete process.env.GOAL_READ_USER_IDS;
  assert.equal((await readGoals(p.user, h.deps)).skipped, 'not_allowed', 'unset means nobody');
  process.env.GOAL_READ_USER_IDS = ` ${q.user} ,not-a-user`;
  assert.equal((await readGoals(p.user, h.deps)).skipped, 'not_allowed', 'only listed ids');
  assert.equal(h.calls.model + h.calls.spend, 0);
  assert.equal(await countRows(p.user), 0);
  assert.equal((await readGoals(q.user, h.deps)).skipped, null, 'a listed id is read');
  assert.equal(h.calls.model, 1);

  process.env.GOAL_READ_USER_IDS = '';
  const he = harness({ extra: { allowUserIds: [p.user] } });
  assert.equal((await readGoals(p.user, he.deps)).skipped, null, 'eval persona id passed through deps');
  assert.equal((await readGoals(q.user, { ...he.deps, now: hoursAfter(48) })).skipped, 'not_allowed', 'deps bypass does not widen to other ids');
});

test('(k) couldAchieve needs two different known cites; with fewer the line is dropped; it is always listed as a guess', async () => {
  const p = await seedPerson('lima');
  const [a, b] = [p.ids[0]!, p.ids[1]!];
  const h = harness({ replies: [{ v: 2, lines: { wants: lineOf([a]), couldAchieve: lineOf([a, a, 'fact:nope']) }, guesses: [] }] });
  await readGoals(p.user, h.deps);
  let rows = await readRows(p.user);
  assert.equal(rows[0]!.read.lines.couldAchieve, undefined, 'one distinct cite is not enough');
  assert.ok(rows[0]!.read.lines.wants);
  assert.ok(!rows[0]!.read.guesses.includes('couldAchieve'));

  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal', 'more', $2)`, [p.user, hoursAfter(1).toISOString()]);
  const h2 = harness({ replies: [{ v: 2, lines: { couldAchieve: lineOf([a, b]) }, guesses: [] }] });
  await readGoals(p.user, { ...h2.deps, now: hoursAfter(24) });
  rows = await readRows(p.user);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1]!.read.lines.couldAchieve!.cites, [a, b]);
  assert.deepEqual(rows[1]!.read.guesses, ['couldAchieve']);
});

test('(l) counts-only: the failure error carries a code, never words', async () => {
  const p = await seedPerson('mike');
  const h = harness({ replies: [new Error('my private words')] });
  await assert.rejects(readGoals(p.user, h.deps), (e: Error) => e.name === 'GoalReadError' && !e.message.includes('private'));
});
