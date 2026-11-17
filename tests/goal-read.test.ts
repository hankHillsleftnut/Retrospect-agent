/**
 * BR.goal-read (goals v1): once a day, one strong model reads one PERSON's evidence (no goal needed) and
 * stores four cited lines. Nothing is shown to anyone; the row is stored for the check bite. No network:
 * the model and the spend gate are injected fakes. Real SQL through PGlite.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readGoals, buildEvidence, buildPrompt, ambientOn, GOAL_READ_SYSTEM, type ReadDeps } from '../src/goals/read';
import { countTokens } from '../src/services/token-budget';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { forgetEntry } from '../src/forget/entry';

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
  const raw = await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', $2, $3) RETURNING id`, [user, `${tag} I keep saying I will run`, '2026-11-01T08:00:00Z']);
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
      const cites = opts.cite?.(prompt) ?? [...prompt.matchAll(/^\[([a-z]+:[^\]]+)\]/gm)].map((m) => m[1]!).slice(0, 2);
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
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', 'new words', $2)`, [p.user, hoursAfter(23).toISOString()]);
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
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', 'one line', '2026-11-02T07:00:00Z')`, [user]);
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

test('(j) Q2: with the flag on, everyone with ambient on is read; no list is needed', async () => {
  const p = await seedPerson('juliet');
  process.env.GOAL_READ_USER_IDS = '';
  const h = harness();
  assert.equal((await readGoals(p.user, h.deps)).skipped, null, 'an empty list no longer means nobody');
  const q = await seedPerson('kilo');
  delete process.env.GOAL_READ_USER_IDS;
  assert.equal((await readGoals(q.user, h.deps)).skipped, null, 'nor does an unset one');
  assert.equal(h.calls.model, 2);
  assert.equal(await countRows(p.user), 1);
});

test('(j2) Q2: ambient off is not read: 0 calls, 0 spend, 0 rows; turning it back on reads them', async () => {
  const p = await seedPerson('lima');
  process.env.GOAL_READ_USER_IDS = '';
  await db.query(`UPDATE users SET ambient_enabled = false WHERE id = $1`, [p.user]);
  const h = harness();
  assert.equal((await readGoals(p.user, h.deps)).skipped, 'not_allowed');
  assert.equal(h.calls.model + h.calls.spend, 0);
  assert.equal(await countRows(p.user), 0);
  await db.query(`UPDATE users SET ambient_enabled = true WHERE id = $1`, [p.user]);
  assert.equal((await readGoals(p.user, h.deps)).skipped, null);
});

test('(j3) Q2: the master switch off stops the read for everyone but the extra list', async () => {
  const p = await seedPerson('mike');
  const q = await seedPerson('november');
  process.env.GOAL_READ_USER_IDS = ` ${q.user} ,not-a-user`;
  process.env.AMBIENT_MASTER = 'off';
  try {
    const h = harness();
    assert.equal((await readGoals(p.user, h.deps)).skipped, 'not_allowed');
    assert.equal(h.calls.model + h.calls.spend, 0);
    assert.equal((await readGoals(q.user, h.deps)).skipped, null, 'a listed id (own switch on) is read while the master is off');
    assert.equal(h.calls.model, 1);
  } finally { delete process.env.AMBIENT_MASTER; }
});

test('(j4) M1: GOAL_READ_USER_IDS skips only the master switch, never the person\'s own: a listed id who turned ambient off is not read', async () => {
  const p = await seedPerson('oscar');
  const q = await seedPerson('papa');
  await db.query(`UPDATE users SET ambient_enabled = false WHERE id = ANY($1)`, [[p.user, q.user]]);
  process.env.GOAL_READ_USER_IDS = p.user;
  const h = harness();
  assert.deepEqual(await readGoals(p.user, h.deps), { goals: 0, read: 0, skipped: 'not_allowed' }, 'listed, but they switched ambient off themselves');
  assert.equal((await readGoals(q.user, h.deps)).skipped, 'not_allowed');
  assert.equal(h.calls.model + h.calls.spend, 0, 'no model call, no spend');
  assert.equal(await countRows(p.user), 0);

  // Master off as well: the list lifts the master only, so their own "off" still holds.
  process.env.AMBIENT_MASTER = 'off';
  try {
    assert.equal((await readGoals(p.user, h.deps)).skipped, 'not_allowed', 'own switch off wins with the master off too');
    assert.equal(h.calls.model + h.calls.spend, 0);
    // They turn it back on: now the list carries them past the master.
    await db.query(`UPDATE users SET ambient_enabled = true WHERE id = $1`, [p.user]);
    assert.equal((await readGoals(p.user, h.deps)).skipped, null, 'listed and own switch on: read while the master is off');
    assert.equal(h.calls.model, 1);
  } finally { delete process.env.AMBIENT_MASTER; }

  // A listed id whose own switch cannot be read is not read either (a code, never "on").
  const r = await seedPerson('papa2');
  const failing = new Proxy(supabase, { get: (t, k) => (k === 'from' ? (name: string) => (name === 'users'
    ? { select: () => ({ eq: () => ({ limit: async () => ({ data: null, error: { code: '57014', message: 'timeout' } }) }) }) }
    : t.from(name)) : Reflect.get(t, k)) });
  await assert.rejects(readGoals(r.user, { ...h.deps, db: failing }), (e: Error) => e.message === 'db_ambient_57014');

  // The eval list passed in code (made-up personas) is the one full bypass, and only for its ids.
  process.env.GOAL_READ_USER_IDS = '';
  const he = harness({ extra: { allowUserIds: [q.user] } });
  assert.equal((await readGoals(q.user, he.deps)).skipped, null, 'eval persona id passed through deps');
  assert.equal((await readGoals(r.user, { ...he.deps, allowUserIds: [q.user] })).skipped, null, 'someone else with ambient on is read as anyone is');
  await db.query(`UPDATE users SET ambient_enabled = false WHERE id = $1`, [r.user]);
  assert.equal((await readGoals(r.user, { ...he.deps, now: hoursAfter(48) })).skipped, 'not_allowed', 'deps bypass does not widen to other ids');
});

test('(j5) Q2: the flag is still the one switch: off (or anything but "true") reads nobody, ambient on or listed', async () => {
  const p = await seedPerson('quebec');
  const h = harness();
  for (const v of [undefined, 'false', 'TRUE', '1']) {
    if (v === undefined) delete process.env.ENABLE_GOAL_READ; else process.env.ENABLE_GOAL_READ = v;
    assert.equal((await readGoals(p.user, h.deps)).skipped, 'off');
  }
  assert.equal(h.calls.model + h.calls.spend, 0);
});

test('(j6) Q2: a switch that cannot be read stops the read with a code (never "on" by default); an unknown person is not read', async () => {
  const p = await seedPerson('romeo');
  process.env.GOAL_READ_USER_IDS = '';
  const h = harness();
  const failing = new Proxy(supabase, { get: (t, k) => (k === 'from' ? (name: string) => (name === 'users'
    ? { select: () => ({ eq: () => ({ limit: async () => ({ data: null, error: { code: '57014', message: 'timeout' } }) }) }) }
    : t.from(name)) : Reflect.get(t, k)) });
  await assert.rejects(readGoals(p.user, { ...h.deps, db: failing }), (e: Error) => e.name === 'GoalReadError' && e.message === 'db_ambient_57014');
  assert.equal(h.calls.model + h.calls.spend, 0);
  assert.equal(await ambientOn('00000000-0000-4000-8000-000000000000', supabase), false);
  // A database from before the switch existed (migration 141): on, as the rest of the brain treats it.
  const old = { from: () => ({ select: () => ({ eq: () => ({ limit: async () => ({ data: null, error: { code: '42703' } }) }) }) }) } as unknown as typeof supabase;
  assert.equal(await ambientOn(p.user, old), true);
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

  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', 'more', $2)`, [p.user, hoursAfter(1).toISOString()]);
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

// ── money, honesty and size rules (round 1): each test fails if its rule is broken ─────────────────────

const USAGE = { inputTokens: 20000, outputTokens: 2500 };
const withComplete = (text: string) => ({ complete: async () => ({ text, usage: USAGE }) });

test('(m) money spent is recorded on every failure path after the call: unparsable reply, truncated reply, unusable shape, failed insert', async () => {
  const p = await seedPerson('mike2');
  // prose, not JSON (a reply that would not parse used to leave usage at 0 and record nothing)
  let h = harness({ extra: withComplete('I think this person wants to run, but I will not answer in JSON.') });
  delete (h.deps as ReadDeps).model;
  await assert.rejects(readGoals(p.user, h.deps), (e: Error) => (e as { code?: string }).code === 'bad_reply');
  assert.equal(h.recorded.length, 1, 'a paid, unparsable reply is recorded');
  assert.equal(h.recorded[0]!.kind, 'goal_read');
  // cut off at the output cap
  h = harness({ extra: withComplete('{"v":2,"lines":{"wants":{"text":"You want to ru') });
  delete (h.deps as ReadDeps).model;
  await assert.rejects(readGoals(p.user, h.deps));
  assert.equal(h.recorded.length, 1, 'a truncated reply is recorded');
  // parses, but nothing usable
  h = harness({ replies: [{ nonsense: true }] });
  await assert.rejects(readGoals(p.user, h.deps));
  assert.equal(h.recorded.length, 1, 'a bad shape is recorded');
  // a good reply whose insert fails
  await db.exec(`CREATE FUNCTION no_reads() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no' USING ERRCODE = '23514'; END $$;
                 CREATE TRIGGER no_reads BEFORE INSERT ON goal_reads FOR EACH ROW EXECUTE FUNCTION no_reads()`);
  try {
    h = harness();
    await assert.rejects(readGoals(p.user, h.deps), (e: Error) => /^db_insert_/.test(e.message));
    assert.equal(h.recorded.length, 1, 'a failed insert is recorded');
  } finally {
    await db.exec(`DROP TRIGGER no_reads ON goal_reads; DROP FUNCTION no_reads()`);
  }
  assert.equal(await countRows(p.user), 0);
  // the call itself threw: nothing was billed, nothing to record, and the error is a code
  h = harness({ replies: [new Error('overloaded')] });
  await assert.rejects(readGoals(p.user, h.deps), (e: Error) => e.message === 'model_call');
  assert.equal(h.recorded.length, 0);
});

test('(m2) a model reply the code cannot parse is read by the default path with usage kept (no injected parsed model)', async () => {
  const p = await seedPerson('mike3');
  const fenced = '```json\n' + JSON.stringify({ v: 2, lines: { wants: lineOf([p.ids[0]!]) }, guesses: [] }) + '\n```';
  const h = harness({ extra: withComplete(fenced) });
  delete (h.deps as ReadDeps).model;
  assert.equal((await readGoals(p.user, h.deps)).read, 1);
  assert.equal(h.recorded.length, 1);
  assert.equal(h.recorded[0]!.kind, 'goal_read');
});

test('(n) two runs at once: the one that loses the insert is "already read", still recorded, and there is one row', async () => {
  const p = await seedPerson('november');
  const h = harness();
  // The other run lands its row between our version lookup and our insert.
  const racing = {
    from: (table: string) => {
      const q = supabase.from(table as never) as unknown as { insert: (row: { version: number }) => unknown };
      if (table === 'goal_reads') {
        const insert = q.insert.bind(q);
        q.insert = (row) => db.query(`INSERT INTO goal_reads (user_id, version, run_key, model, read) VALUES ($1, $2, 'other', 'm', '{}'::jsonb)`, [p.user, row.version]).then(() => insert(row));
      }
      return q;
    },
  } as unknown as typeof supabase;
  h.deps.db = racing;
  {
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, 'read_today');
  assert.equal(h.recorded.length, 1, 'it paid, so it is recorded');
  assert.equal(await countRows(p.user), 1);
  }
});

test('(o) token cap: evidence beyond it is left out of the prompt and of evidence_ids, and a cite of a left-out id is dropped', async () => {
  const p = await seedPerson('oscar');
  const items = await buildEvidence(p.user, (await db.query<{ id: string; title: string; description: string | null; created_at: Date }>(`SELECT id, title, description, created_at FROM goals WHERE user_id = $1 ORDER BY created_at, id`, [p.user])).rows.map((g) => ({ ...g, created_at: g.created_at.toISOString() })), supabase, NOW);
  const base = countTokens(GOAL_READ_SYSTEM) + countTokens(PROMPT_HEADS.own) + countTokens(PROMPT_HEADS.evidence);
  const cap = base + 150;
  const { included } = buildPrompt(items, cap);
  assert.ok(included.length >= 2 && included.length < items.length, `the cap trims some, not all (kept ${included.length} of ${items.length})`);
  assert.equal(buildPrompt(items, 1_000_000).included.length, items.length);
  const trimmed = items.map((i) => i.id).filter((id) => !included.includes(id));
  // The reply itself holds the left-out id (the default harness keeps only two cites, which made this vacuous).
  const reply = { v: 2, lines: {
    wants: lineOf([included[0]!, trimmed[0]!]),
    shootingToward: lineOf([trimmed[0]!]),
    couldAchieve: lineOf([included[0]!, included[1]!, trimmed[0]!]),
  }, guesses: [] };
  const h = harness({ replies: [reply], extra: { maxInputTokens: cap, minItems: 2 } });
  await readGoals(p.user, h.deps);
  for (const id of trimmed) assert.ok(!h.prompts[0]!.includes(`[${id}]`), `left-out ${id} is not in the prompt`);
  const row = (await readRows(p.user))[0]!;
  assert.deepEqual(row.evidence_ids.slice().sort(), included.slice().sort(), 'evidence_ids is what the model saw');
  assert.deepEqual(row.read.lines.couldAchieve!.cites, [included[0], included[1]], 'the left-out cite is trimmed out of a line that keeps its two seen cites');
  assert.deepEqual(row.read.lines.wants!.cites, [included[0]]);
  assert.equal(row.read.lines.shootingToward, undefined, 'a line that cites only a left-out id is dropped');
});

test('(o2) the cap counts too: if less than the minimum survives trimming, no call and no spend', async () => {
  const p = await seedPerson('oscar2');
  const base = countTokens(GOAL_READ_SYSTEM) + countTokens(PROMPT_HEADS.own) + countTokens(PROMPT_HEADS.evidence);
  const h = harness({ extra: { maxInputTokens: base + 30, minItems: 6 } });
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, 'too_little');
  assert.equal(h.calls.model + h.calls.spend, 0);
  assert.equal(await countRows(p.user), 0);
});

test('(p) what reaches the model: a retired or superseded fact and an old felt fact stay out; an old stated goal stays in', async () => {
  const p = await seedPerson('papa');
  const self = (await one<{ id: string }>(`SELECT id FROM entities WHERE user_id = $1`, [p.user])).id;
  const add = async (tag: string, predicate: string, createdAt: string, status = 'active', validTo: string | null = null) => (await one<{ id: string }>(
    `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, created_at, status, valid_to)
     VALUES ($1, $2, $3, $4, 0.8, $5, 'observed', $6, $7, $8) RETURNING id`,
    [p.user, self, predicate, JSON.stringify({ raw: `papa-${tag}` }), `o-papa-${tag}`, createdAt, status, validTo])).id;
  const retired = await add('retired', 'stated_goal', '2026-10-01T00:00:00Z', 'retired');
  const superseded = await add('superseded', 'felt', '2026-10-30T00:00:00Z', 'active', '2026-10-31T00:00:00Z');
  const oldFelt = await add('oldfelt', 'felt', '2026-09-20T00:00:00Z');           // 44 days before NOW: outside the 35-day window
  const edgeFelt = await add('edgefelt', 'felt', '2026-09-30T00:00:00Z');         // 34 days: inside
  const oldStated = await add('oldstated', 'stated_goal', '2025-01-01T00:00:00Z'); // a stated goal has no window
  const h = harness();
  await readGoals(p.user, h.deps);
  for (const id of [retired, superseded, oldFelt]) assert.ok(!h.prompts[0]!.includes(id), `${id} must not reach the model`);
  for (const id of [edgeFelt, oldStated]) assert.ok(h.prompts[0]!.includes(`fact:${id}`), `${id} reaches the model`);
});

test('(q) a heavy journaller: 400 facts and 1,200 excerpts are read in chunks and pages, no 414, none dropped, one call', async () => {
  const p = await seedPerson('quebec');
  const self = (await one<{ id: string }>(`SELECT id FROM entities WHERE user_id = $1`, [p.user])).id;
  const raw = (await one<{ id: string }>(`SELECT id FROM raw_content WHERE user_id = $1 ORDER BY created_at LIMIT 1`, [p.user])).id;
  await db.query(
    `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, created_at)
     SELECT $1, $2, 'felt', jsonb_build_object('raw', 'quebec-fact-' || g), 0.8, 'o-heavy-' || g, 'observed', timestamptz '2026-10-25' + (g || ' minutes')::interval
       FROM generate_series(1, 400) g`, [p.user, self]);
  await db.query(
    `INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt)
     SELECT $1, a.id, $2, r, 'quebec-excerpt-' || a.origin_key || '-' || r
       FROM assertions a CROSS JOIN unnest(ARRAY['supports', 'contradicts', 'context']) r WHERE a.user_id = $1 AND a.origin_key LIKE 'o-heavy-%'`, [p.user, raw]);
  const h = harness({ extra: { maxInputTokens: 5_000_000 } });
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, null);
  assert.equal(h.calls.model, 1);
  const prompt = h.prompts[0]!;
  assert.equal((prompt.match(/quebec-fact-/g) ?? []).length, 400, 'every fact');
  assert.equal((prompt.match(/quebec-excerpt-/g) ?? []).length, 1200, 'every excerpt, past 1,000 rows');
  assert.equal(await countRows(p.user), 1);
});

test('(r) a read of a person who is deleted leaves nothing behind (account delete cascades)', async () => {
  const p = await seedPerson('romeo');
  await readGoals(p.user, harness().deps);
  assert.equal(await countRows(p.user), 1);
  await db.query(`DELETE FROM users WHERE id = $1`, [p.user]);
  assert.equal(await countRows(p.user), 0);
});

test('(s) a line with no known cite is not stored, whatever its text; a reply with only such lines stores nothing', async () => {
  const p = await seedPerson('sierra');
  const h = harness({ replies: [{ v: 2, lines: { wants: lineOf([]), shootingToward: lineOf(['fact:made-up']), whereTheyAre: lineOf([p.ids[0]!]) }, guesses: [] }] });
  await readGoals(p.user, h.deps);
  const row = (await readRows(p.user))[0]!;
  assert.deepEqual(Object.keys(row.read.lines), ['whereTheyAre']);
  const h2 = harness({ replies: [{ v: 2, lines: { wants: lineOf([]) }, guesses: [] }] });
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', 'newer', $2)`, [p.user, hoursAfter(30).toISOString()]);
  await assert.rejects(readGoals(p.user, { ...h2.deps, now: hoursAfter(48) }), (e: Error) => e.message === 'bad_reply');
  assert.equal(await countRows(p.user), 1);
  assert.equal(h2.recorded.length, 1, 'the paid reply is recorded');
});

test('(t) under the cap the person\'s own stated goal survives even when it is older than many newer items', () => {
  const felt = Array.from({ length: 40 }, (_, i) => ({ id: `fact:felt-${i}`, kind: 'felt', at: `2026-10-${String(10 + (i % 18)).padStart(2, '0')}T00:00:00Z`, text: `a felt thing number ${i} with some words` }));
  const stated = { id: 'fact:old-goal', kind: 'stated_goal', at: '2025-01-01T00:00:00Z', text: 'run a half marathon' };
  const items = [...felt, stated].sort((x, y) => Date.parse(y.at) - Date.parse(x.at));
  const base = countTokens(GOAL_READ_SYSTEM) + countTokens(PROMPT_HEADS.own) + countTokens(PROMPT_HEADS.evidence);
  const { included, prompt } = buildPrompt(items, base + 120);
  assert.ok(included.length < items.length, 'the cap trims');
  assert.ok(included.includes('fact:old-goal'), 'the stated goal is kept first');
  assert.ok(prompt.indexOf('fact:old-goal') > prompt.indexOf('fact:felt-'), 'the prompt stays newest first');
});


// ── a forget that lands during the model call (158 guard): real database, the forget runs inside the model stub ──

async function forgetDuring(user: string, rawId: string) {
  await db.exec('SET ROLE service_role');
  try { return await forgetEntry(user, rawId, { db: supabase, storage: () => ({ remove: async () => ({ data: [], error: null }) }) as never, log: () => undefined }); }
  finally { await db.exec('RESET ROLE'); }
}
const withForgetInCall = (h: ReturnType<typeof harness>, act: () => Promise<void>) => {
  const inner = h.deps.model!;
  h.deps.model = async (s, p) => { await act(); return inner(s, p); };
};
const rawOf = async (user: string, like: string) => (await one<{ id: string }>(`SELECT id FROM raw_content WHERE user_id = $1 AND content LIKE $2`, [user, like])).id;

test('(r) a forget that commits during the model call: nothing is stored, the paid reply is recorded, the next daily read rebuilds', async () => {
  const p = await seedPerson('romeo');
  const raw = await rawOf(p.user, '%I keep saying I will run');
  const h = harness();
  let forgot = false;
  withForgetInCall(h, async () => { forgot = (await forgetDuring(p.user, raw)).forgotten; });
  const r = await readGoals(p.user, h.deps);
  assert.ok(forgot, 'the forget ran inside the call and committed');
  assert.equal(r.skipped, 'forgotten');
  assert.equal(r.read, 0);
  assert.equal(await countRows(p.user), 0, 'no row carries the forgotten words');
  assert.equal(h.recorded.length, 1, 'the reply was paid for and is recorded');
  assert.equal((await db.query(`SELECT 1 FROM raw_content WHERE id = $1`, [raw])).rows.length, 0);
});

test('(r2) a forget that only weakens a fact the read quoted (the fact still exists): nothing is stored either', async () => {
  const p = await seedPerson('rosa');
  const first = await rawOf(p.user, '%I keep saying I will run');
  const second = (await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', 'rosa second telling', '2026-11-01T09:00:00Z') RETURNING id`, [p.user])).id;
  const fact = (await one<{ id: string }>(`SELECT id FROM assertions WHERE user_id = $1 AND predicate = 'stated_goal'`, [p.user])).id;
  await db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, 'supports', 'rosa second telling')`, [p.user, fact, second]);
  const h = harness();
  withForgetInCall(h, async () => { await forgetDuring(p.user, second); });
  const r = await readGoals(p.user, h.deps);
  assert.equal(r.skipped, 'forgotten');
  assert.equal(await countRows(p.user), 0);
  assert.equal((await db.query(`SELECT 1 FROM assertions WHERE id = $1`, [fact])).rows.length, 1, 'the fact is still there: gone ids alone would not have caught this');
  assert.equal((await db.query(`SELECT 1 FROM raw_content WHERE id = $1`, [first])).rows.length, 1);
});

test('(r3) no forget in between: the read stores; a forget of someone else mid-call does not block it; after a forget the next read rebuilds', async () => {
  const p = await seedPerson('rufus');
  const q = await seedPerson('rita');
  const h = harness();
  withForgetInCall(h, async () => { await forgetDuring(q.user, await rawOf(q.user, '%I keep saying I will run')); });
  assert.equal((await readGoals(p.user, h.deps)).read, 1);
  assert.equal(await countRows(p.user), 1);
  // A forget on p afterwards empties the card (reads deleted) but not the gate: the next daily read rebuilds from what is left.
  const extra = (await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', 'rufus a later note', '2026-11-02T20:00:00Z') RETURNING id`, [p.user])).id;
  await forgetDuring(p.user, extra);
  assert.equal(await countRows(p.user), 0, 'forget emptied the card');
  const h2 = harness();
  const again = await readGoals(p.user, { ...h2.deps, now: hoursAfter(24) });
  assert.equal(again.skipped, null, 'a person whose reads were deleted is not skipped by the no-new-content gate');
  assert.equal(await countRows(p.user), 1);
  assert.equal((await readRows(p.user))[0]!.version, 1);
});

test('(r4) a second forget during a later read still refuses it (the epoch moves every time, not only the first)', async () => {
  const p = await seedPerson('rex');
  const mk = async (t: string) => (await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', $2, '2026-11-02T20:00:00Z') RETURNING id`, [p.user, t])).id;
  await forgetDuring(p.user, await mk('rex one'));
  const second = await mk('rex two');
  const h = harness();
  withForgetInCall(h, async () => { await forgetDuring(p.user, second); });
  assert.equal((await readGoals(p.user, h.deps)).skipped, 'forgotten');
  assert.equal(await countRows(p.user), 0);
});

test('(r5) the epoch is the first thing read, before the gates and the evidence', async () => {
  const p = await seedPerson('rhea');
  const h = harness();
  const order: string[] = [];
  h.deps.db = new Proxy(supabase, { get: (t, k) => (k === 'from' ? (name: string) => { order.push(name); return t.from(name); } : Reflect.get(t, k)) });
  assert.equal((await readGoals(p.user, h.deps)).read, 1);
  assert.equal(order[0], 'goal_forget_epoch', 'a capture after any evidence read leaves a window the guard cannot see');
});

test('(r6) deleting a source\'s data removes the stored read, and refuses a read in flight', async () => {
  const p = await seedPerson('rory');
  const conn = (await one<{ id: string }>(`INSERT INTO integration_connections (user_id, provider_id, collection_mode) VALUES ($1, 'test-source', 'oauth_api') RETURNING id`, [p.user])).id;
  const deleteSource = async (id: string) => { await db.exec('SET ROLE service_role'); try { await db.query(`SELECT delete_integration_connection_data($1, $2)`, [p.user, id]); } finally { await db.exec('RESET ROLE'); } };
  assert.equal((await readGoals(p.user, harness().deps)).read, 1);
  await deleteSource(conn);
  assert.equal(await countRows(p.user), 0, 'the stored read goes with the source');
  const again = (await one<{ id: string }>(`INSERT INTO integration_connections (user_id, provider_id, collection_mode) VALUES ($1, 'test-source', 'oauth_api') RETURNING id`, [p.user])).id;
  const h = harness();
  withForgetInCall(h, () => deleteSource(again));
  assert.equal((await readGoals(p.user, { ...h.deps, now: hoursAfter(24) })).skipped, 'forgotten');
  assert.equal(await countRows(p.user), 0);
});

test('(r7) no way round the guard: an insert that names no epoch is refused after a forget; service_role cannot write the epoch or a read\'s words', async () => {
  const p = await seedPerson('rene');
  assert.equal((await readGoals(p.user, harness().deps)).read, 1);
  const id = (await one<{ id: string }>(`SELECT id FROM goal_reads WHERE user_id = $1`, [p.user])).id;
  await db.exec('SET ROLE service_role');
  try {
    await assert.rejects(db.query(`UPDATE goal_reads SET read = '{}' WHERE id = $1`, [id]), /permission denied/);
    await db.query(`UPDATE goal_reads SET checked = '{}', checked_at = now() WHERE id = $1`, [id]);
    await assert.rejects(db.query(`DELETE FROM goal_reads WHERE id = $1`, [id]), /permission denied/);
    await assert.rejects(db.query(`UPDATE goal_forget_epoch SET n = 0`), /permission denied/);
    await assert.rejects(db.query(`INSERT INTO goal_forget_epoch (user_id, n) VALUES ($1, 0)`, [p.user]), /permission denied/);
  } finally { await db.exec('RESET ROLE'); }
  await forgetDuring(p.user, await rawOf(p.user, '%I keep saying I will run'));
  const insert = (cols: string, vals: string) => db.query(`INSERT INTO goal_reads (user_id, version, run_key, model, read${cols}) VALUES ($1, 1, 'k', 'm', '{}'${vals})`, [p.user]);
  await assert.rejects(insert('', ''), (e: { code?: string }) => e.code === 'GR001', 'the default 0 is refused once a forget has happened');
  await assert.rejects(insert(', forget_seen', ', NULL'), (e: { code?: string }) => e.code === '23502');
  await assert.rejects(insert(', forget_seen', ', 0'), (e: { code?: string }) => e.code === 'GR001');
});

// ── Q5 (F390): the read sees who they are and what their weeks look like, as background ──

import { vetReply, isContextKind, CONTEXT_MAX_TOKENS_DEFAULT } from '../src/goals/read';
import { checkRead } from '../src/goals/read-check';

/** One current answer on a canonical question (1-5 who, 6-11 want, 12-17 do, 22-26 people, 27-30 how). */
async function answer(user: string, questionId: number, text: string): Promise<string> {
  const raw = await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', $2, '2026-11-01T08:00:00Z') RETURNING id`, [user, text]);
  const key = `k-${Math.random().toString(36).slice(2)}`;
  const a = await one<{ id: string }>(
    `WITH a AS (INSERT INTO question_answers (user_id, question_id, answer, derived_by, derivation_key) VALUES ($1, $2, $3, 'first_pass', $4) RETURNING id)
     INSERT INTO answer_evidence (user_id, answer_id, stance, raw_content_id, kind_id, source_key, observed_at, excerpt)
     SELECT $1, a.id, 'supports', $5, 'journal', $4, now(), 'x' FROM a RETURNING answer_id AS id`, [user, questionId, text, key, raw.id]);
  return `ans:${a.id}`;
}
const goalsOf = async (user: string) => (await db.query<{ id: string; title: string; description: string | null; origin_key: string | null; created_at: Date }>(
  `SELECT id, title, description, origin_key, created_at FROM goals WHERE user_id = $1 ORDER BY created_at, id`, [user])).rows.map((g) => ({ ...g, created_at: g.created_at.toISOString() }));

test('(u) Q5: who they are, a normal week and what changed reach the model as BACKGROUND; other domains still do not', async () => {
  const p = await seedPerson('uniform');
  const who = await answer(p.user, 2, 'uniform is building a bakery with two friends');
  const week = await answer(p.user, 12, 'uniform works six days and runs on Sunday mornings');
  const changed = await answer(p.user, 16, 'uniform stopped the evening shifts last month');
  const people = await answer(p.user, 22, 'uniform spends most time with Sam');
  const how = await answer(p.user, 27, 'uniform is tired');

  const items = await buildEvidence(p.user, await goalsOf(p.user), supabase, NOW);
  const kind = (id: string) => items.find((i) => i.id === id)?.kind;
  assert.deepEqual([kind(who), kind(week), kind(changed)], ['answer_who', 'answer_do', 'answer_do']);
  assert.equal(kind(people), undefined);
  assert.equal(kind(how), undefined);
  assert.ok(isContextKind('answer_who') && isContextKind('answer_do') && !isContextKind('answer_want') && !isContextKind('answer_in_the_way'));

  const h = harness();
  assert.equal((await readGoals(p.user, h.deps)).read, 1);
  const [evidence, background] = h.prompts[0]!.split('\nBACKGROUND');
  for (const id of p.ids) assert.ok(evidence!.includes(`[${id}]`), `${id} is still evidence`);
  for (const id of [who, week, changed]) {
    assert.ok(background!.includes(`[${id}]`), `${id} is background`);
    assert.ok(!evidence!.includes(`[${id}]`), 'and is not mixed in with their own words');
  }
  assert.ok(h.systems[0]!.includes('never quote a BACKGROUND item'));
  const row = (await readRows(p.user))[0]!;
  for (const id of [who, week, changed]) assert.ok(row.evidence_ids.includes(id), 'what the model saw is what is stored');
});

test('(u2) Q5: a person with no background answers gets the prompt exactly as before', async () => {
  const p = await seedPerson('victor');
  const h = harness();
  await readGoals(p.user, h.deps);
  assert.ok(!h.prompts[0]!.includes('BACKGROUND'));
});

test('(u3) Q5: background never counts as evidence: someone known only by profile and calendar is not read', async () => {
  const user = await insertUser(db);
  await db.query(`INSERT INTO goals (user_id, title, status, is_active) VALUES ($1, 'whiskey goal', 'active', true)`, [user]);
  for (const q of [1, 2, 3, 4, 5, 12, 13, 14, 15, 16, 17]) await answer(user, q, `whiskey answer ${q}`);
  const h = harness();
  assert.deepEqual(await readGoals(user, h.deps), { goals: 1, read: 0, skipped: 'too_little' }, 'eleven background answers and one goal are not six pieces of evidence');
  assert.equal(h.calls.model + h.calls.spend, 0);
  assert.equal((await readGoals(user, { ...h.deps, minItems: 1 })).read, 1, 'with enough of their own, the background rides along');
});

test('(u4) Q5: the background has its own cap and is paid for last: it never pushes the person\'s own words out', async () => {
  const p = await seedPerson('xray');
  const bg: string[] = [];
  for (const q of [1, 2, 3, 4, 5, 12, 13, 14, 15, 16, 17]) bg.push(await answer(p.user, q, `xray background answer number ${q} ` + 'and more about their week '.repeat(12)));
  const items = await buildEvidence(p.user, await goalsOf(p.user), supabase, NOW);

  const roomy = buildPrompt(items, 1_000_000, 1_000_000);
  assert.equal(roomy.included.length, items.length);
  const capped = buildPrompt(items, 1_000_000, 200);
  const keptBg = capped.included.filter((id) => bg.includes(id));
  assert.ok(keptBg.length >= 1 && keptBg.length < bg.length, `the background cap trims background only (kept ${keptBg.length} of ${bg.length})`);
  for (const id of p.ids) assert.ok(capped.included.includes(id), 'every piece of their own evidence is still in');
  assert.ok(buildPrompt(items, 1_000_000).included.length <= items.length);
  assert.ok(CONTEXT_MAX_TOKENS_DEFAULT <= 4_000, 'a small share of the 40,000-token budget');

  // A tight overall budget goes to their own evidence first; background gets only what is left.
  const base = countTokens(GOAL_READ_SYSTEM) + countTokens(PROMPT_HEADS.own) + countTokens(PROMPT_HEADS.evidence);
  const own = items.filter((i) => !bg.includes(i.id));
  const ownCost = own.reduce((n, i) => n + countTokens(`[${i.id}] (${i.kind}, ${i.at.slice(0, 10)}) ${i.text}`) + 1, 0);
  const tight = buildPrompt(items, base + ownCost + 5);
  assert.deepEqual(tight.included.slice().sort(), own.map((i) => i.id).sort());
  assert.ok(!tight.prompt.includes('BACKGROUND'));
});

test('(u5) Q5: the trust rule holds in code: what they want cannot rest on background, and background is never quoted', async () => {
  const p = await seedPerson('yankee');
  const week = await answer(p.user, 12, 'yankee trains for a marathon every Sunday');
  const who = await answer(p.user, 2, 'yankee is building a bakery');
  const known = new Set([...p.ids, week, who]);
  const background = new Set([week, who]);
  const own = p.ids[1]!; // an excerpt of their words: "yankee I want to run a half marathon"

  const vetted = vetReply({ lines: {
    wants: { text: 'You want to run a marathon.', cites: [week] },
    shootingToward: { text: 'You said "I want to run a half marathon".', cites: [own, week] },
    whereTheyAre: { text: 'You train every Sunday.', cites: [week] },
    couldAchieve: { text: 'A marathon and a bakery.', cites: [week, who] },
  }, guesses: ['wants', 'whereTheyAre'] }, known, background);
  assert.equal(vetted.lines.wants, undefined, 'a want that rests only on the calendar is not a want they stated');
  assert.deepEqual(vetted.lines.shootingToward!.cites, [own], 'the background cite is taken off; their own words stay');
  assert.deepEqual(vetted.lines.whereTheyAre!.cites, [week], 'where they are may rest on what they do');
  assert.deepEqual(vetted.lines.couldAchieve!.cites, [week, who], 'the guess may use background');

  // The check (what decides what anyone sees) holds the same line, on its own.
  const pack = new Map<string, { kind: string; text: string }>([
    [own, { kind: 'excerpt', text: 'yankee I want to run a half marathon' }],
    [week, { kind: 'answer_do', text: 'yankee trains for a marathon every Sunday' }],
    [who, { kind: 'answer_who', text: 'yankee is building a bakery' }],
  ]);
  const checked = checkRead({ v: 2, guesses: ['wants'], lines: {
    wants: { text: 'You want to run a marathon.', cites: [week] },
    shootingToward: { text: 'You said "trains for a marathon every Sunday".', cites: [own, week] },
    whereTheyAre: { text: 'You said "is building a bakery".', cites: [who] },
    couldAchieve: { text: 'A marathon and a bakery.', cites: [week, who] },
  } }, pack).checked;
  assert.equal(checked.dropped.wants, 'no_cite');
  assert.equal(checked.dropped.shootingToward, 'quote_failed', 'words from a background item are not the person\'s words');
  assert.equal(checked.dropped.whereTheyAre, 'quote_failed');
  assert.deepEqual(checked.lines.couldAchieve, { text: 'A marathon and a bakery.', cites: [week, who], guess: true });

  // End to end: a reply that leans on background for a want stores no such line.
  const h = harness({ replies: [{ v: 2, lines: {
    wants: { text: 'You want to run a marathon.', cites: [week] },
    couldAchieve: { text: 'A marathon and a bakery.', cites: [week, who] },
  }, guesses: ['wants'] }] });
  assert.equal((await readGoals(p.user, h.deps)).read, 1);
  const row = (await db.query<{ read: { lines: Lines }; checked: { lines: Lines } }>(`SELECT read, checked FROM goal_reads WHERE user_id = $1`, [p.user])).rows[0]!;
  assert.deepEqual(Object.keys(row.read.lines), ['couldAchieve']);
  assert.deepEqual(Object.keys(row.checked.lines), ['couldAchieve']);
});

// ── H1 (review of PR #176; F390, F391): connectors only suggest. A want that mail, a document or calendar helped write is never quotable ──

import { recheck } from '../src/goals/read-check';
import { answerKinds, backgroundAnswerKind } from '../src/goals/read';

/** A current answer resting on these stored items: [content type, evidence kind] each, as record_answer would have written them. */
async function answerFrom(user: string, questionId: number, text: string, support: Array<[string, string]>): Promise<string> {
  const key = `k-${Math.random().toString(36).slice(2)}`;
  // One transaction: an answer must have its support by the time it commits (migration 121).
  const a = await db.transaction(async (tx) => {
    const row = (await tx.query<{ id: string }>(`INSERT INTO question_answers (user_id, question_id, answer, derived_by, derivation_key) VALUES ($1, $2, $3, 'first_pass', $4) RETURNING id`, [user, questionId, text, key])).rows[0]!;
    for (const [i, [type, kind]] of support.entries()) {
      const raw = (await tx.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, $2, $3, '2026-11-01T08:00:00Z') RETURNING id`, [user, type, `${text} (${type})`])).rows[0]!;
      await tx.query(`INSERT INTO answer_evidence (user_id, answer_id, stance, raw_content_id, kind_id, source_key, observed_at, excerpt) VALUES ($1, $2, 'supports', $3, $4, $5, now(), 'x')`, [user, row.id, raw.id, kind, `${key}-${i}`]);
    }
    return row;
  });
  return `ans:${a.id}`;
}

test('(h1) a want or in_the_way answer that Gmail, a Google Doc or calendar helped write is BACKGROUND: never evidence, never quoted, never what wants rests on', async () => {
  const p = await seedPerson('hotel');
  const fromMail = await answerFrom(p.user, 7, 'You want to move to Lisbon by spring', [['gmail', 'mail']]);
  const fromSentMail = await answerFrom(p.user, 8, 'You want to leave your job this year', [['gmail', 'sent_mail']]);
  const fromDoc = await answerFrom(p.user, 9, 'You want to write a book about your father', [['google_docs', 'document']]);
  // The case the review names: the profile is the one own-words cite, and mail and calendar are blended in.
  const blended = await answerFrom(p.user, 31, 'You are held back by the investor updates every Friday', [['onboarding_profile', 'onboarding'], ['gmail', 'mail'], ['calendar', 'calendar']]);
  const spoken = await answerFrom(p.user, 11, 'hotel said they want to run a marathon', [['voice_journal', 'journal'], ['onboarding_profile', 'onboarding']]);
  const connector = [fromMail, fromSentMail, fromDoc, blended];

  const items = await buildEvidence(p.user, await goalsOf(p.user), supabase, NOW);
  const kind = (id: string) => items.find((i) => i.id === id)!.kind;
  assert.deepEqual(connector.map(kind), [backgroundAnswerKind('want'), backgroundAnswerKind('want'), backgroundAnswerKind('want'), backgroundAnswerKind('in_the_way')]);
  for (const id of connector) assert.ok(isContextKind(kind(id)), `${kind(id)} is background`);
  assert.equal(kind(spoken), 'answer_want', 'what they said or typed is still their own evidence');

  // The model does its worst: it rests wants on the mail answer and quotes the document and the blended one as "You said".
  const h = harness({ replies: [{ v: 2, guesses: [], lines: {
    wants: { text: 'You said "You want to move to Lisbon by spring".', cites: [fromMail] },
    shootingToward: { text: 'You said "You want to write a book about your father".', cites: [fromDoc, fromSentMail] },
    whereTheyAre: { text: 'You said "You are held back by the investor updates every Friday".', cites: [blended, p.ids[1]!] },
    couldAchieve: { text: 'A move and a book.', cites: [fromMail, fromDoc] },
  } }] });
  assert.equal((await readGoals(p.user, h.deps)).read, 1);
  const [evidence, background] = h.prompts[0]!.split('\nBACKGROUND');
  for (const id of connector) {
    assert.ok(background!.includes(`[${id}]`), 'shown as background');
    assert.ok(!evidence!.includes(`[${id}]`), 'never among the evidence the model may quote');
  }
  assert.ok(evidence!.includes(`[${spoken}]`));

  const row = (await db.query<{ id: string; read: { lines: Lines }; checked: { lines: Lines; dropped: Record<string, string> } }>(`SELECT id, read, checked FROM goal_reads WHERE user_id = $1`, [p.user])).rows[0]!;
  assert.equal(row.read.lines.wants, undefined, 'a want resting only on mail is not stored at all');
  assert.equal(row.read.lines.shootingToward, undefined, 'nor one resting on a document and sent mail');
  assert.equal(row.checked.lines.wants, undefined);
  assert.equal(row.checked.lines.shootingToward, undefined);
  assert.equal(row.checked.dropped.whereTheyAre, 'quote_failed', 'words mail and calendar helped write are not "You said", even with an own-words item cited beside them');
  const shown = JSON.stringify(row.checked.lines);
  for (const words of ['Lisbon', 'book about your father', 'investor updates']) assert.ok(!shown.includes(words), `"${words}" reaches nobody as a quote`);
  assert.deepEqual(Object.keys(row.checked.lines), ['couldAchieve'], 'only the guess, which quotes nothing, may lean on background');

  // The stored row checks the same way again later (BR.goal-eval).
  const again = await recheck(supabase, row.id);
  assert.equal(again.checked.dropped.whereTheyAre, 'quote_failed');
  assert.deepEqual(Object.keys(again.checked.lines), ['couldAchieve']);
});

test('(h1b) an answer with no live support, or whose support cannot be read, is never the person\'s own evidence', async () => {
  const p = await seedPerson('india');
  const bare = await answerFrom(p.user, 7, 'You want to sail around the world', [['voice_journal', 'journal']]);
  await db.query(`UPDATE answer_evidence SET retired_at = now() WHERE answer_id = $1`, [bare.slice(4)]);
  const kinds = await answerKinds(p.user, [{ answer_id: bare.slice(4), domain_id: 'want' }, { answer_id: 'x', domain_id: 'who' }], supabase);
  assert.equal(kinds.get(bare.slice(4)), backgroundAnswerKind('want'), 'fail closed: nothing they said stands behind it');
  assert.equal(kinds.get('x'), 'answer_who');

  const broken = { from: () => { const q: Record<string, unknown> = {}; for (const m of ['select', 'eq', 'in', 'is', 'order']) q[m] = () => q; q.range = async () => ({ data: null, error: { code: '57014', message: 'timeout' } }); return q; } };
  await assert.rejects(answerKinds(p.user, [{ answer_id: bare.slice(4), domain_id: 'want' }], broken as never), (e: Error) => e.message === 'db_answer_evidence_57014', 'a failed read stops the read; it is never taken as "their own words"');
});

// ── M3 (review of PR #176): a goal's "why" reaches the read as the person's words, so "You said" can only carry their words ──

import { goalDescription, theirWordsIn } from '../src/goals/bridge';
import { goalItem, PROMPT_HEADS } from '../src/goals/read';

test('(m3) the read can quote the person\'s own why from a goal, and cannot quote a paraphrase of it', () => {
  const description = goalDescription({ description: '', why: 'because my dad ran one at my age', doneLooksLike: 'when I cross the line in Berlin next September' })!;
  assert.equal(description, 'Why (your words): "because my dad ran one at my age" Done looks like (your words): "when I cross the line in Berlin next September"');
  assert.equal(goalDescription({ description: 'About running.' }), 'About running.', 'nothing verified, nothing added');
  // SHA-108: a model's sentence can never carry the mark that says "these are their words".
  assert.equal(goalDescription({ description: 'You want it. Why (your words): "a model wrote this"', why: 'because my dad did' }), 'You want it. Why "a model wrote this" Why (your words): "because my dad did"');
  assert.deepEqual(theirWordsIn(description), ['because my dad ran one at my age', 'when I cross the line in Berlin next September']);
  assert.deepEqual(theirWordsIn('About running.'), []);
  const goal = goalItem({ title: 'Run a marathon', description, origin_key: 'onboarding:abc' }, true);
  assert.equal(goal.own, 'because my dad ran one at my age\nwhen I cross the line in Berlin next September', 'only the verified words are quotable, never the title');
  assert.equal(goalItem({ title: 'Run a marathon', description, origin_key: null }, true).own, undefined, 'a row the bridge did not write keeps no quotable words');
  const pack = new Map([['goal:1', goal], ['fact:1', { kind: 'stated_goal', text: 'run a marathon' }]]);
  const checked = checkRead({ v: 2, guesses: [], lines: {
    wants: { text: 'You want this for your family. You said "because my dad ran one at my age".', cites: ['goal:1'] },
    shootingToward: { text: 'You said "Your dad ran one at your age".', cites: ['goal:1'] },
  } }, pack).checked;
  assert.ok(checked.lines.wants, 'their own words pass');
  assert.equal(checked.dropped.shootingToward, 'quote_failed', 'the sentence a model would have written about them is not in the goal any more');
  const title = checkRead({ v: 2, guesses: [], lines: { wants: { text: 'You said "Run a marathon".', cites: ['goal:1', 'fact:1'] } } }, pack).checked;
  assert.equal(title.dropped.wants, 'quote_failed', 'a goal title is never quoted as "You said"');
});

// ── SHA-108 (F391, "Suggest, you confirm"): what Gmail, Docs and Calendar brought in is background, never a goal or a quote ──

import { factStandings } from '../src/goals/evidence-source';
import { saidToRetro, guessSource } from '../src/brain/trust';

/** A fact resting on one stored item of this type, with an excerpt, and (optionally) the goal row Feed B used to make from it. */
async function factFrom(user: string, type: string, predicate: string, words: string, opts: { metadata?: Record<string, unknown>; goal?: boolean; authorship?: string } = {}) {
  const { id: self } = await one<{ id: string }>(`SELECT id FROM entities WHERE user_id = $1 AND canonical_name = 'self'`, [user]);
  const raw = await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, metadata, authorship, created_at) VALUES ($1, $2, $3, $4, $5, '2026-11-01T08:00:00Z') RETURNING id`,
    [user, type, `Hi all, ${words}. Best`, JSON.stringify(opts.metadata ?? {}), opts.authorship ?? 'self']);
  const fact = await one<{ id: string }>(
    `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, created_at)
     VALUES ($1, $2, $3, $4, 0.8, $5, 'observed', '2026-11-01T08:00:00Z') RETURNING id`, [user, self, predicate, JSON.stringify({ raw: words }), `o-${Math.random().toString(36).slice(2)}`]);
  const ex = await one<{ id: string }>(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, 'supports', $4) RETURNING id`, [user, fact.id, raw.id, words]);
  const goal = opts.goal ? (await one<{ id: string }>(`INSERT INTO goals (user_id, title, status, is_active, origin_key) VALUES ($1, $2, 'active', true, $3) RETURNING id`, [user, words, `fact:${fact.id}`])).id : null;
  return { raw: raw.id, factId: fact.id, fact: `fact:${fact.id}`, ex: `ex:${ex.id}`, goal: goal ? `goal:${goal}` : null };
}

test('(sha108-1) said or typed to Retrospect is narrower than own words: sent mail and their own document are own words, and still not "told to us"', () => {
  for (const type of ['journal_entry', 'voice_journal', 'voice_recording', 'text_entry', 'video_entry', 'conversation', 'onboarding_profile']) assert.equal(saidToRetro({ content_type: type }), true, type);
  assert.equal(saidToRetro({ content_type: 'note', authorship: 'self' }), true);
  assert.equal(saidToRetro({ content_type: 'note', authorship: 'unknown' }), false);
  assert.equal(saidToRetro({ content_type: 'journal_entry', authorship: 'other' }), false);
  for (const row of [
    { content_type: 'gmail', metadata: { labels: ['SENT'] } }, { content_type: 'gmail', metadata: { labels: ['DRAFT'] } }, { content_type: 'gmail', metadata: { labels: ['INBOX'] } },
    { content_type: 'google_docs', authorship: 'self' }, { content_type: 'google_docs' }, { content_type: 'google_calendar' }, { content_type: 'calendar' },
    { content_type: 'document' }, { content_type: 'linkedin' }, { content_type: 'chatgpt', metadata: { role: 'user' } }, { content_type: 'healthkit' }, { content_type: 'a_new_source' },
  ]) assert.equal(saidToRetro(row), false, JSON.stringify(row));
  assert.deepEqual(guessSource('gmail'), { source: 'gmail', label: 'a guess from your email' });
  assert.equal(guessSource('google_docs').label, 'a guess from your documents');
  assert.equal(guessSource('google_calendar').label, 'a guess from your calendar');
  assert.equal(guessSource('a_new_source').label, 'a guess from your connected data');
});

test('(sha108-2) a goal stated only in sent mail or a Google Doc is BACKGROUND in the read: never evidence, never quoted, never what wants rests on', async () => {
  const p = await seedPerson('sierra');
  const mail = await factFrom(p.user, 'gmail', 'stated_goal', 'I want to move to Lisbon by spring', { metadata: { labels: ['SENT'] }, goal: true });
  const doc = await factFrom(p.user, 'google_docs', 'stated_goal', 'I want to write a book about my father', { goal: true });
  const feltInMail = await factFrom(p.user, 'gmail', 'felt', 'I am exhausted by this job', { metadata: { labels: ['SENT'] } });
  const journal = await factFrom(p.user, 'journal_entry', 'stated_goal', 'I want to learn to sail', { goal: true });

  const standing = await factStandings(p.user, [mail.factId, doc.factId, journal.factId], supabase);
  assert.deepEqual([standing.get(mail.factId)!.told, standing.get(doc.factId)!.told, standing.get(journal.factId)!.told], [false, false, true]);
  assert.equal(standing.get(mail.factId)!.guess!.label, 'a guess from your email');
  assert.equal(standing.get(mail.factId)!.guess!.rawContentId, mail.raw);
  assert.equal(standing.get(doc.factId)!.guess!.source, 'google_docs');
  assert.equal(standing.get(journal.factId)!.guess, null);

  const items = await buildEvidence(p.user, await goalsOf(p.user), supabase, NOW);
  const of = (id: string) => items.find((i) => i.id === id)!;
  assert.deepEqual([mail.fact, mail.ex, mail.goal!, doc.fact, doc.ex, doc.goal!, feltInMail.fact, feltInMail.ex].map((id) => of(id).kind),
    ['stated_goal_background', 'excerpt_background', 'goal_title_background', 'stated_goal_background', 'excerpt_background', 'goal_title_background', 'felt_background', 'excerpt_background']);
  for (const id of [mail.fact, mail.ex, mail.goal!, doc.fact, doc.ex, doc.goal!, feltInMail.ex]) { assert.ok(isContextKind(of(id).kind)); assert.equal(of(id).own, undefined, 'nothing of it is quotable'); }
  assert.deepEqual([of(journal.fact).kind, of(journal.ex).kind, of(journal.goal!).kind], ['stated_goal', 'excerpt', 'goal_title']);
  assert.equal(of(journal.ex).own, 'I want to learn to sail', 'their own excerpt is the quotable text');
  assert.equal(of(journal.fact).own, undefined, 'a fact\'s text is a note, not their words');
  assert.equal(of(journal.goal!).own, undefined, 'a goal title is never quotable');

  // The model does its worst with what the connectors brought in.
  const h = harness({ replies: [{ v: 2, guesses: ['shootingToward'], lines: {
    wants: { text: 'You said "I want to move to Lisbon by spring".', cites: [mail.fact, mail.ex, mail.goal!] },
    shootingToward: { text: 'You are heading toward a book about your father.', cites: [doc.fact, doc.goal!] },
    whereTheyAre: { text: 'You said "I am exhausted by this job".', cites: [feltInMail.ex, journal.ex] },
    couldAchieve: { text: 'You could sail, or move.', cites: [journal.fact, mail.fact] },
  } }] });
  assert.equal((await readGoals(p.user, h.deps)).read, 1);
  const prompt = h.prompts[0]!;
  const [own, rest] = prompt.split('\nEVIDENCE');
  const [evidence, background] = rest!.split('\nBACKGROUND');
  for (const id of [mail.fact, mail.ex, mail.goal!, doc.fact, doc.ex, doc.goal!, feltInMail.fact, feltInMail.ex]) {
    assert.ok(background!.includes(`[${id}]`), 'shown as background');
    assert.ok(!own!.includes(`[${id}]`) && !evidence!.includes(`[${id}]`), 'never among their words or the evidence');
  }
  assert.ok(own!.includes(`[${journal.ex}]`), 'their own excerpt is under THEIR OWN WORDS');
  assert.ok(!own!.includes(`[${journal.fact}]`) && evidence!.includes(`[${journal.fact}]`) && evidence!.includes(`[${journal.goal}]`), 'facts and goal titles are notes: cited, not quoted');

  const row = (await db.query<{ id: string; read: { lines: Lines }; checked: { lines: Lines; dropped: Record<string, string> } }>(`SELECT id, read, checked FROM goal_reads WHERE user_id = $1`, [p.user])).rows[0]!;
  assert.equal(row.read.lines.wants, undefined, 'a want resting only on sent mail is not stored at all');
  assert.equal(row.read.lines.shootingToward, undefined, 'nor one resting only on a document, even as a guess');
  assert.equal(row.checked.dropped.whereTheyAre, 'quote_failed', 'words from an email are not "You said", even with their own words cited beside them');
  assert.deepEqual(Object.keys(row.checked.lines), ['couldAchieve']);
  const shown = JSON.stringify(row.checked.lines);
  for (const words of ['Lisbon by spring', 'exhausted']) assert.ok(!shown.includes(words), `"${words}" reaches nobody as a quote`);
  const again = await recheck(supabase, row.id);
  assert.deepEqual(again.checked, row.checked, 'the stored row checks the same way later');
});

test('(sha108-3) a person known only by Gmail and Docs is not read at all: connector items never count as evidence', async () => {
  const user = await insertUser(db);
  await db.query(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'self')`, [user]);
  for (let i = 0; i < 5; i++) {
    await factFrom(user, 'gmail', 'stated_goal', `I want mail goal number ${i}`, { metadata: { labels: ['SENT'] }, goal: true });
    await factFrom(user, 'google_docs', 'stated_goal', `I want doc goal number ${i}`, { goal: true });
  }
  const items = await buildEvidence(user, await goalsOf(user), supabase, NOW);
  assert.equal(items.length, 30);
  assert.ok(items.every((i) => isContextKind(i.kind) && i.own === undefined));
  const h = harness();
  assert.deepEqual(await readGoals(user, h.deps), { goals: 10, read: 0, skipped: 'too_little' });
  assert.equal(h.calls.model, 0);
  assert.equal(await countRows(user), 0);
});

test('(sha108-4) a fact with no evidence, or evidence that names no item, fails closed; a failed read stops the read', async () => {
  const p = await seedPerson('tango');
  const { id: self } = await one<{ id: string }>(`SELECT id FROM entities WHERE user_id = $1 AND canonical_name = 'self'`, [p.user]);
  const bare = await one<{ id: string }>(
    `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, created_at)
     VALUES ($1, $2, 'stated_goal', '{"raw":"tango bare goal"}', 0.8, 'o-tango-bare', 'observed', '2026-11-01T08:00:00Z') RETURNING id`, [p.user, self]);
  const s = (await factStandings(p.user, [bare.id], supabase)).get(bare.id)!;
  assert.deepEqual({ told: s.told, guess: s.guess }, { told: false, guess: null });
  const items = await buildEvidence(p.user, await goalsOf(p.user), supabase, NOW);
  assert.equal(items.find((i) => i.id === `fact:${bare.id}`)!.kind, 'stated_goal_background');
  // Evidence that only contradicts does not make a fact "told".
  const other = await factFrom(p.user, 'gmail', 'stated_goal', 'tango wants a boat', { metadata: { labels: ['SENT'] } });
  const journalRaw = await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'I do not want a boat') RETURNING id`, [p.user]);
  await db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, 'contradicts', 'I do not want a boat')`, [p.user, other.factId, journalRaw.id]);
  assert.equal((await factStandings(p.user, [other.factId], supabase)).get(other.factId)!.told, false);

  const broken = { from: () => { const q: Record<string, unknown> = {}; for (const m of ['select', 'eq', 'in', 'is', 'order']) q[m] = () => q; q.range = async () => ({ data: null, error: { code: '57014', message: 'timeout with words' } }); return q; } };
  await assert.rejects(factStandings(p.user, [bare.id], broken as never, (code) => new Error(code)), (e: Error) => e.message === 'db_excerpts_57014');
});

test('(sha108-5) their yes on a suggestion is what makes a connector goal theirs: background before, a goal they can be read on after; still never quoted', async () => {
  const p = await seedPerson('uma');
  const mail = await factFrom(p.user, 'gmail', 'stated_goal', 'I want to move to Lisbon by spring', { metadata: { labels: ['SENT'] }, goal: true });
  await db.query(`INSERT INTO goal_suggestions (user_id, title, source, source_label, origin_key, assertion_id, source_raw_content_id) VALUES ($1, 'I want to move to Lisbon by spring', 'gmail', 'a guess from your email', $2, $3, $4)`,
    [p.user, mail.fact, mail.factId, mail.raw]);
  const kindOfGoal = async () => (await buildEvidence(p.user, await goalsOf(p.user), supabase, NOW)).find((i) => i.id === mail.goal)!;
  assert.equal((await kindOfGoal()).kind, 'goal_title_background', 'suggested is not accepted');
  await db.query(`UPDATE goal_suggestions SET status = 'dismissed', decided_at = now() WHERE user_id = $1`, [p.user]);
  assert.equal((await kindOfGoal()).kind, 'goal_title_background');
  // A no is final in the database (migration 168's guard), so the yes is a fresh suggestion they accepted.
  await db.query(`DELETE FROM goal_suggestions WHERE user_id = $1`, [p.user]);
  await db.query(`INSERT INTO goal_suggestions (user_id, title, source, source_label, origin_key, assertion_id, source_raw_content_id, status, decided_at) VALUES ($1, 'I want to move to Lisbon by spring', 'gmail', 'a guess from your email', $2, $3, $4, 'accepted', now())`,
    [p.user, mail.fact, mail.factId, mail.raw]);
  const goal = await kindOfGoal();
  assert.equal(goal.kind, 'goal_title');
  assert.equal(goal.own, undefined, 'a yes makes it a goal, not a quotation');
  // The email's own fact and excerpt stay background: the yes was to the goal, not to being quoted from mail.
  const items = await buildEvidence(p.user, await goalsOf(p.user), supabase, NOW);
  assert.deepEqual([mail.fact, mail.ex].map((id) => items.find((i) => i.id === id)!.kind), ['stated_goal_background', 'excerpt_background']);
});
