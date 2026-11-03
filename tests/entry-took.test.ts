/**
 * BE1.6 (brain): what Retro took from an entry, forward from the entry.
 * GET /lineage/:userId/entry/:rawContentId lists the live facts, answers and
 * patterns the entry supports, in the order Retro took them.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { readEntryTook, MAX_ITEMS } from '../src/brain/entry-took';
import { makeLineageRouter } from '../src/routes/lineage';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

let db: PGlite;
let server: Server;
let base = '';
/** Every select the brain ran while a test watched: table and whether it filtered user_id. */
let watched: Array<{ table: string; scoped: boolean }> | null = null;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  const from = (table: string) => {
    const q = fake.from(table) as any;
    let scoped = false;
    const eq = q.eq.bind(q), then = q.then.bind(q);
    q.eq = (c: string, v: unknown) => { if (c === 'user_id') scoped = true; return eq(c, v); };
    q.then = (...args: unknown[]) => { watched?.push({ table, scoped }); return then(...args); };
    return q;
  };
  Object.assign(supabase, { from, rpc: fake.rpc });
  const app = express();
  app.use(express.json());
  app.use('/lineage', makeLineageRouter());
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function one<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0]!;
}
const rnd = () => Math.random().toString(36).slice(2);

async function person() {
  const user = await insertUser(db);
  const { id: self } = await one<{ id: string }>(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'self') RETURNING id`, [user]);
  return { user, self };
}

async function entry(user: string, content: string, status = 'completed') {
  const { id } = await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, processing_status) VALUES ($1, 'journal_entry', $2, $3) RETURNING id`, [user, content, status]);
  return id;
}

async function fact(user: string, self: string, objectValue: Record<string, unknown>, createdAt: string, o: { status?: string; validTo?: string | null; confidence?: number } = {}) {
  const { id } = await one<{ id: string }>(
    `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, status, valid_to, created_at)
     VALUES ($1, $2, 'felt', $3, $4, $5, 'observed', $6, $7, $8) RETURNING id`,
    [user, self, JSON.stringify(objectValue), o.confidence ?? 0.8, `k-${rnd()}`, o.status ?? 'active', o.validTo ?? null, createdAt],
  );
  return id;
}

/** Evidence row: the fact rests on the entry. `asUser` lets a test plant a row under another person's id. */
async function evidence(user: string, assertion: string, rawContentId: string, role = 'supports') {
  await db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, $4, 'x')`, [user, assertion, rawContentId, role]);
}

async function pattern(user: string, label: string, createdAt: string, o: { status?: string; facts?: string[]; role?: string; confidence?: number } = {}) {
  const { id } = await one<{ id: string }>(
    `INSERT INTO behavior_patterns (user_id, slug, label, status, confidence, grouping_key, promoter_version, created_at) VALUES ($1, $2, $3, $4, $5, $6, 'v1', $7) RETURNING id`,
    [user, `p-${rnd()}`, label, o.status ?? 'live', o.confidence ?? 0.7, `g-${rnd()}`, createdAt],
  );
  for (const f of o.facts ?? []) await db.query(`INSERT INTO behavior_pattern_facts (pattern_id, assertion_id, user_id, role) VALUES ($1, $2, $3, $4)`, [id, f, user, o.role ?? 'supports']);
  return id;
}

async function answer(user: string, question: number, text: string, rawContentId: string, createdAt: string, o: { status?: string; verdict?: string | null } = {}) {
  const { id } = await one<{ id: string }>(`SELECT record_answer($1::jsonb) AS id`, [JSON.stringify({
    user_id: user, question_id: question, answer: text, derived_by: 'first_pass', derivation_key: `d-${rnd()}`, evidence: [{ raw_content_id: rawContentId, excerpt: 'x' }] })]);
  await db.query(`UPDATE question_answers SET created_at = $2, status = $3, user_verdict = $4 WHERE id = $1`, [id, createdAt, o.status ?? 'active', o.verdict ?? null]);
  return id;
}

const call = async (path: string) => {
  const res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } });
  return { status: res.status, body: (await res.json()) as { reading?: string; items?: Array<{ kind: string; id: string; text: string; confidence: number }> } };
};

test('(a) an entry still being read answers waiting with no items', async () => {
  const { user, self } = await person();
  const e = await entry(user, 'unread', 'pending');
  const f = await fact(user, self, { text: 'x' }, '2026-03-01T00:00:00Z');
  await evidence(user, f, e);
  assert.deepEqual(await readEntryTook(user, e), { reading: 'waiting', items: [] });
  const failed = await entry(user, 'failed', 'failed');
  assert.deepEqual(await readEntryTook(user, failed), { reading: 'waiting', items: [] });
});

test('(b) a read entry lists its facts, answers and patterns in take order, text and confidence per kind', async () => {
  const { user, self } = await person();
  const e = await entry(user, 'I ran at dawn, tired but hopeful');
  const f1 = await fact(user, self, { raw: 'tired but hopeful', normalized: 'tired', text: 't' }, '2026-03-01T00:00:00Z', { confidence: 0.9 });
  const f2 = await fact(user, self, { normalized: 'ran at dawn', text: 'ran' }, '2026-03-04T00:00:00Z', { confidence: 0.6 });
  const f3 = await fact(user, self, { text: 'plain' }, '2026-03-05T00:00:00Z');
  for (const f of [f1, f2, f3]) await evidence(user, f, e);
  const p = await pattern(user, 'Runs early', '2026-03-02T00:00:00Z', { facts: [f1], confidence: 0.75 });
  const a = await answer(user, 6, 'to run more', e, '2026-03-03T00:00:00Z');

  const r = await readEntryTook(user, e);
  assert.equal(r.reading, 'read');
  assert.deepEqual(r.items.map((i) => [i.kind, i.id]), [['fact', f1], ['pattern', p], ['answer', a], ['fact', f2], ['fact', f3]], 'claim created_at ascending, across kinds');
  assert.deepEqual(r.items.map((i) => i.text), ['tired but hopeful', 'Runs early', 'to run more', 'ran at dawn', 'plain'], 'raw ?? normalized ?? text; label; answer');
  assert.equal(r.items[0]!.confidence, 0.9);
  assert.equal(r.items[1]!.confidence, 0.75);
  assert.equal(r.items[3]!.confidence, 0.6);
  const c = r.items[2]!.confidence;
  assert.ok(typeof c === 'number' && c > 0 && c < 1, `answer confidence from answer_confidence, got ${c}`);

  const http = await call(`/lineage/${user.toUpperCase()}/entry/${e.toUpperCase()}`);
  assert.equal(http.status, 200);
  // An answer's confidence decays with the clock, so it is compared apart.
  const steady = (x: typeof r) => ({ reading: x.reading, items: x.items.map((i) => (i.kind === 'answer' ? { ...i, confidence: 'decays' } : i)) });
  assert.deepEqual(steady(http.body as typeof r), steady(r), 'the route lower-cases ids and answers the same');
  assert.ok(Math.abs(http.body.items![2]!.confidence - c) < 0.01);
  assert.equal((await call(`/lineage/${user}/entry/not-a-uuid`)).status, 400);
  assert.equal((await call(`/lineage/nope/entry/${e}`)).status, 400);
});

test('(c) retired or superseded facts, rejected or retired answers and non-live patterns do not appear', async () => {
  const { user, self } = await person();
  const e = await entry(user, 'a day');
  const live = await fact(user, self, { text: 'live' }, '2026-03-01T00:00:00Z');
  const retired = await fact(user, self, { text: 'retired' }, '2026-03-01T00:00:01Z', { status: 'retired' });
  const superseded = await fact(user, self, { text: 'superseded' }, '2026-03-01T00:00:02Z', { validTo: '2026-03-02T00:00:00Z' });
  const contradicted = await fact(user, self, { text: 'contradicted' }, '2026-03-01T00:00:03Z', { status: 'contradicted' });
  for (const f of [live, retired, superseded, contradicted]) await evidence(user, f, e);
  // Live facts the entry argues against or only frames: not what Retro took from it.
  const arguedAgainst = await fact(user, self, { text: 'argued against' }, '2026-03-01T00:00:04Z');
  await evidence(user, arguedAgainst, e, 'contradicts');
  const framed = await fact(user, self, { text: 'framed' }, '2026-03-01T00:00:05Z');
  await evidence(user, framed, e, 'context');
  const p = await pattern(user, 'Live', '2026-03-02T00:00:00Z', { facts: [live] });
  await pattern(user, 'Candidate', '2026-03-02T00:00:01Z', { facts: [live], status: 'candidate' });
  await pattern(user, 'Retired', '2026-03-02T00:00:02Z', { facts: [live], status: 'retired' });
  await pattern(user, 'Rejected', '2026-03-02T00:00:03Z', { facts: [live], status: 'user_rejected' });
  await pattern(user, 'Counter', '2026-03-02T00:00:04Z', { facts: [live], role: 'counter_evidence' });
  await pattern(user, 'On a retired fact', '2026-03-02T00:00:05Z', { facts: [retired] });
  const ok = await answer(user, 6, 'kept', e, '2026-03-03T00:00:00Z');
  await answer(user, 7, 'rejected', e, '2026-03-03T00:00:01Z', { verdict: 'rejected' });
  await answer(user, 8, 'retired', e, '2026-03-03T00:00:02Z', { status: 'retired' });
  const confirmed = await answer(user, 9, 'confirmed', e, '2026-03-03T00:00:03Z', { verdict: 'confirmed' });
  // A live answer this entry contradicts (supported by another entry): planted
  // by hand, in one transaction, since record_answer only writes support.
  const other = await entry(user, 'another day');
  await db.transaction(async (tx) => {
    const against = (await tx.query<{ id: string }>(`INSERT INTO question_answers (user_id, question_id, answer, derived_by, derivation_key, created_at) VALUES ($1, 7, 'argued against', 'first_pass', $2, '2026-03-03T00:00:04Z') RETURNING id`, [user, `d-${rnd()}`])).rows[0]!.id;
    await tx.query(`INSERT INTO answer_evidence (user_id, answer_id, stance, raw_content_id, kind_id, source_key, observed_at, excerpt) VALUES ($1, $2, 'supports', $3, 'record', 'rc-s', NOW(), 'x')`, [user, against, other]);
    await tx.query(`INSERT INTO answer_evidence (user_id, answer_id, stance, raw_content_id, kind_id, source_key, observed_at, excerpt) VALUES ($1, $2, 'contradicts', $3, 'record', 'rc-c', NOW(), 'x')`, [user, against, e]);
  });

  const r = await readEntryTook(user, e);
  assert.deepEqual(r.items.map((i) => i.id), [live, p, ok, confirmed], 'contradicts and context evidence rows list nothing');
  assert.deepEqual(r.items.map((i) => i.text), ['live', 'Live', 'kept', 'confirmed']);
});

test('(d) at most MAX_ITEMS, the first in take order', async () => {
  const { user, self } = await person();
  const e = await entry(user, 'long');
  const ids: string[] = [];
  for (let i = 0; i < MAX_ITEMS + 3; i++) {
    const f = await fact(user, self, { text: `f${i}` }, `2026-03-01T00:00:${String(i).padStart(2, '0')}Z`);
    await evidence(user, f, e);
    ids.push(f);
  }
  const r = await readEntryTook(user, e);
  assert.equal(r.items.length, MAX_ITEMS);
  assert.deepEqual(r.items.map((i) => i.id), ids.slice(0, MAX_ITEMS));
});

test('(e) two people: another person\'s entry answers nothing, and every query the brain runs filters user_id', async () => {
  const alice = await person(), bob = await person();
  const ea = await entry(alice.user, 'alice');
  const fa = await fact(alice.user, alice.self, { text: 'alice fact' }, '2026-03-01T00:00:00Z');
  await evidence(alice.user, fa, ea);
  await pattern(alice.user, 'Alice pattern', '2026-03-02T00:00:00Z', { facts: [fa] });
  await answer(alice.user, 6, 'alice answer', ea, '2026-03-03T00:00:00Z');
  // Bob's claims planted on Alice's entry under Bob's own id: never hers.
  const fb = await fact(bob.user, bob.self, { text: 'bob fact' }, '2026-03-01T00:00:00Z');
  await evidence(bob.user, fb, ea);
  await pattern(bob.user, 'Bob pattern', '2026-03-02T00:00:00Z', { facts: [fb] });
  // record_answer refuses another person's entry, so Bob's answer is planted by
  // hand, in one transaction (the support check is a deferred constraint trigger).
  await db.transaction(async (tx) => {
    const ab = (await tx.query<{ id: string }>(`INSERT INTO question_answers (user_id, question_id, answer, derived_by, derivation_key) VALUES ($1, 7, 'bob answer', 'first_pass', 'd-bob') RETURNING id`, [bob.user])).rows[0]!.id;
    await tx.query(`INSERT INTO answer_evidence (user_id, answer_id, stance, raw_content_id, kind_id, source_key, observed_at, excerpt) VALUES ($1, $2, 'supports', $3, 'record', 'rc', NOW(), 'x')`, [bob.user, ab, ea]);
  });

  assert.deepEqual(await readEntryTook(bob.user, ea), { reading: 'waiting', items: [] }, 'not his entry');
  assert.equal((await call(`/lineage/${bob.user}/entry/${ea}`)).body.items!.length, 0);

  watched = [];
  const r = await readEntryTook(alice.user, ea);
  const ran = watched; watched = null;
  assert.deepEqual(r.items.map((i) => i.text), ['alice fact', 'Alice pattern', 'alice answer']);
  const tables = new Set(ran.map((q) => q.table));
  for (const t of ['raw_content', 'claim_edges', 'assertions', 'behavior_pattern_facts', 'behavior_patterns', 'question_answers', 'answer_confidence']) {
    assert.ok(tables.has(t), `reads ${t}`);
  }
  const unscoped = ran.filter((q) => !q.scoped).map((q) => q.table);
  assert.deepEqual(unscoped, [], 'every query filters user_id (BEA.2)');
});
