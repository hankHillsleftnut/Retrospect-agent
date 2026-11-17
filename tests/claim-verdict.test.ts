import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Router, type Request, type Response } from 'express';
import { makeClaimsRouter, makeUnderstandingRouter } from '../src/routes/understanding';
import { requireInternalSecret } from '../src/middleware/internal-auth';
import { readClaim, type NodeKind } from '../src/understanding/claims';
import { readUnderstanding } from '../src/understanding/read';
import type { supabase } from '../src/db/supabase';
import { Tables } from '../src/db/tables';
import { freshDatabase, insertUser } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ANSWER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FACT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const WORDS = 'fixture-private-answer-words';
const SECRET = 'claim-verdict-test-secret';
type Row = Record<string, any>;

function store() {
  const rows: Record<string, Row[]> = {
    [Tables.QUESTION_ANSWERS]: [{ id: ANSWER, user_id: A, question_id: 1, answer: WORDS, status: 'active', user_verdict: null, created_at: '2026-01-01T00:00:00Z' }],
    [Tables.ASSERTIONS]: [{ id: FACT, user_id: A, status: 'active', assertion_kind: 'inferred', confidence: 0.1, object_value: { text: WORDS } }],
    [Tables.CANONICAL_QUESTIONS]: [{ id: 1, domain_id: 'work', text: 'Fixture question' }],
    [Tables.QUESTION_DOMAINS]: [{ id: 'work', confidence_floor: 0.8 }],
    [Tables.DOMAIN_COVERAGE]: [{ user_id: A, domain_id: 'work', may_speak: true }],
  };
  const writes: Array<{ table: string; filters: Array<[string, unknown]>; values: Row; rpc?: { name: string; args: Row } }> = [];
  const failure = { read: false, write: false };
  const hooks: { beforeUpdate?: () => void } = {};
  const db = { from(table: string) {
    const filters: Array<[string, unknown]> = [];
    const predicates: Array<(r: Row) => boolean> = [];
    let values: Row | undefined, single = false;
    const query: any = {
      select() { return query; },
      eq(k: string, v: unknown) { filters.push([k, v]); predicates.push(r => r[k] === v); return query; },
      neq(k: string, v: unknown) { predicates.push(r => r[k] !== v); return query; },
      in(k: string, vs: unknown[]) { predicates.push(r => vs.includes(r[k])); return query; },
      gte() { return query; }, order() { return query; }, range() { return query; }, limit() { return query; },
      maybeSingle() { single = true; return query; },
      update(v: Row) { values = v; const h = hooks.beforeUpdate; hooks.beforeUpdate = undefined; h?.(); return query; },
      then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
        return Promise.resolve().then(() => {
          if (failure.read && !values) throw new Error(WORDS);
          if (failure.write && values) return { data: null, error: { message: WORDS } };
          const found = (rows[table] ?? []).filter(r => predicates.every(p => p(r)));
          if (values) {
            writes.push({ table, filters, values });
            found.forEach(r => Object.assign(r, values));
          }
          return { data: single ? found[0] ?? null : found, error: null };
        }).then(resolve, reject);
      },
    };
    return query;
  }, async rpc(name: string, args: Row) {
    // This fake has no brain 167: PostgREST's own answer for a function it doesn't have, so the read falls back to the views.
    if (name === 'understanding_scores') return { data: null, error: { code: 'PGRST202', message: 'function not found' } };
    assert.equal(name, 'record_answer_verdict');
    if (failure.write) return { data: null, error: { message: WORDS } };
    const found = rows[Tables.QUESTION_ANSWERS]!.find(r => r.user_id === args.p_user && r.id === args.p_answer);
    if (!found) return { data: null, error: { message: 'not found' } };
    const values = { user_verdict: args.p_verdict, verdict_at: new Date().toISOString() };
    writes.push({ table: Tables.QUESTION_ANSWERS, filters: [['user_id', args.p_user], ['id', args.p_answer]], values, rpc: { name, args } });
    Object.assign(found, values);
    return { data: null, error: null };
  } } as unknown as typeof supabase;
  return { db, rows, writes, failure, hooks };
}

function harness(s = store()) {
  process.env.INTERNAL_API_SECRET = SECRET;
  const deps = {
    readClaim: (u: string, k: NodeKind, i: string) => readClaim(u, k, i, s.db),
    readUnderstanding: (u: string) => readUnderstanding(u, s.db),
    // Lazy load: on main the missing POST returns 404 before this is called.
    confirmClaim: (u: string, k: NodeKind, i: string) => require('../src/understanding/verdict').confirmClaim(u, k, i, s.db),
  };
  const router = Router();
  router.use(requireInternalSecret);
  router.use('/claims', makeClaimsRouter(deps));
  router.use('/understanding', makeUnderstandingRouter(deps));
  const request = (method: string, path: string, body: unknown = { verdict: 'confirmed' }, secret: string | null = SECRET) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      let status = 200;
      const res = { status(n: number) { status = n; return this; }, json(value: unknown) { resolve({ status, body: value }); return this; } };
      const req = { method, url: path, body, header: () => secret };
      (router as any).handle(req as unknown as Request, res as Response, (err?: unknown) => err ? reject(err) : resolve({ status: 404, body: { error: 'not found' } }));
    });
  const post = (user = A, kind = 'answer', id = ANSWER, body?: unknown, secret?: string | null) =>
    request('POST', `/claims/${user}/${kind}/${id}/verdict`, body, secret);
  return { ...s, post, request };
}

test('secret required; invalid user, id, kind and verdict are 400 without writes', async () => {
  const h = harness();
  assert.equal((await h.post(A, 'answer', ANSWER, undefined, null)).status, 401);
  assert.equal((await h.post(A, 'answer', ANSWER, undefined, 'wrong')).status, 401);
  assert.equal((await h.post('bad')).status, 400);
  assert.equal((await h.post(A, 'answer', 'bad')).status, 400);
  assert.equal((await h.post(A, 'theme')).status, 400);
  for (const body of [{ verdict: 'notRight' }, { verdict: true }, { verdict: null }, {}, null, { verdict: ['confirmed'] }]) {
    assert.equal((await h.post(A, 'answer', ANSWER, body)).status, 400);
  }
  assert.equal(h.writes.length, 0);
});

test('another user, missing, retired, rejected, lint flagged and silent claims get the same 404 with zero writes', async () => {
  const h = harness();
  const notFound = { status: 404, body: { error: 'not found' } };
  for (const [kind, id] of [['answer', ANSWER], ['fact', FACT]]) {
    assert.deepEqual(await h.post(B, kind, id), notFound);
    assert.deepEqual(await h.post(A, kind, MISSING), notFound);
    const row = h.rows[kind === 'answer' ? Tables.QUESTION_ANSWERS : Tables.ASSERTIONS]![0]!;
    row.status = 'retired';
    assert.deepEqual(await h.post(A, kind, id), notFound);
    row.status = 'active';
    h.rows[Tables.LINT_FINDINGS] = [{ user_id: A, subject_kind: kind === 'answer' ? 'question_answer' : 'assertion', subject_ids: [id], resolution: 'open', severity: 'bug' }];
    assert.deepEqual(await h.post(A, kind, id), notFound);
    h.rows[Tables.LINT_FINDINGS] = [];
  }
  h.rows[Tables.QUESTION_ANSWERS]![0]!.user_verdict = 'rejected';
  assert.deepEqual(await h.post(), notFound);
  h.rows[Tables.QUESTION_ANSWERS]![0]!.user_verdict = null;
  h.rows[Tables.DOMAIN_COVERAGE]![0]!.may_speak = false;
  assert.deepEqual(await h.post(), notFound);
  assert.equal(h.writes.length, 0);
  assert.equal(h.rows[Tables.QUESTION_ANSWERS]![0]!.user_verdict, null);
  assert.equal(h.rows[Tables.ASSERTIONS]![0]!.assertion_kind, 'inferred');
});

test('owner confirms answer and fact once, scoped by user and id; both reads reflect confirmation', async () => {
  const h = harness();
  const start = Date.now();
  for (const [kind, id, table] of [['answer', ANSWER, Tables.QUESTION_ANSWERS], ['fact', FACT, Tables.ASSERTIONS]]) {
    const before = h.writes.length;
    assert.deepEqual(await h.post(A.toUpperCase(), kind, id!.toUpperCase()), { status: 200, body: { confirmed: true } });
    assert.equal(h.writes.length, before + 1);
    const write = h.writes[before]!;
    assert.equal(write.table, table);
    assert.ok(write.filters.some(([k, v]) => k === 'user_id' && v === A));
    assert.ok(write.filters.some(([k, v]) => k === 'id' && v === id));
    if (kind === 'answer') {
      assert.deepEqual(write.rpc, { name: 'record_answer_verdict', args: { p_user: A, p_answer: ANSWER, p_verdict: 'confirmed' } });
      assert.equal(write.values.user_verdict, 'confirmed');
      assert.ok(Date.parse(write.values.verdict_at) >= start && Date.parse(write.values.verdict_at) <= Date.now());
    } else assert.deepEqual(write.values, { assertion_kind: 'user_confirmed' });
    const claim = await h.request('GET', `/claims/${A}/${kind}/${id}`);
    assert.equal(claim.status, 200);
    assert.equal(claim.body.claim.confirmed, true);
    assert.equal(claim.body.claim.register, 'stated');
    assert.deepEqual(await h.post(A, kind, id), { status: 200, body: { confirmed: true } });
    assert.equal(h.writes.length, before + 1);
  }
  const understanding = await h.request('GET', `/understanding/${A}`);
  assert.equal(understanding.status, 200);
  assert.equal(understanding.body.answers[0].confirmed, true);
});

test('a fact retired between the read and the write is not confirmed: 404, row untouched', async () => {
  const h = harness();
  h.hooks.beforeUpdate = () => { h.rows[Tables.ASSERTIONS]![0]!.status = 'retired'; };
  assert.deepEqual(await h.post(A, 'fact', FACT), { status: 404, body: { error: 'not found' } });
  assert.equal(h.rows[Tables.ASSERTIONS]![0]!.assertion_kind, 'inferred');
});

test('read throws and database write errors never expose private text in responses or logs', async () => {
  const output: string[] = [];
  const log = console.log, error = console.error;
  console.log = console.error = (...args: unknown[]) => { output.push(args.join(' ')); };
  try {
    for (const failure of ['read', 'write'] as const) {
      const h = harness();
      h.failure[failure] = true;
      const result = await h.post();
      assert.equal(result.status, 500);
      assert.equal(typeof result.body.error, 'string');
      assert.ok(!JSON.stringify(result).includes(WORDS));
    }
    assert.ok(!output.join(' ').includes(WORDS));
    assert.ok(!output.join(' ').includes(A));
    assert.ok(!output.join(' ').includes(ANSWER));
  } finally { console.log = log; console.error = error; }
});

test('answer confirmation works under service_role without direct answer UPDATE permission', async () => {
  const { db } = await freshDatabase();
  try {
    const user = await insertUser(db);
    await db.exec('UPDATE question_domains SET always_active = true');
    const { rows: [entry] } = await db.query<{ id: string }>(
      `INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', $2) RETURNING id`, [user, WORDS]);
    const { rows: [answer] } = await db.query<{ id: string }>(`SELECT record_answer($1::jsonb) AS id`, [JSON.stringify({
      user_id: user, question_id: 6, answer: WORDS, derived_by: 'first_pass', derivation_key: 'claim-verdict-service-role',
      evidence: [{ raw_content_id: entry!.id, excerpt: WORDS }],
    })]);
    const client = supabaseOnPglite(db) as unknown as typeof supabase;
    await db.exec('SET ROLE service_role');
    try {
      await assert.rejects(
        db.query(`UPDATE question_answers SET user_verdict = 'confirmed' WHERE user_id = $1 AND id = $2`, [user, answer!.id]),
        (err: any) => err.code === '42501');
      const { confirmClaim } = require('../src/understanding/verdict');
      assert.deepEqual(await confirmClaim(user, 'answer', answer!.id, client), { confirmed: true });
      const { rows: [confirmed] } = await db.query<{ user_verdict: string; verdict_at: Date | null }>(
        `SELECT user_verdict, verdict_at FROM question_answers WHERE user_id = $1 AND id = $2`, [user, answer!.id]);
      assert.equal(confirmed!.user_verdict, 'confirmed');
      assert.ok(confirmed!.verdict_at);
    } finally { await db.exec('RESET ROLE'); }
  } finally { await db.close(); }
});
