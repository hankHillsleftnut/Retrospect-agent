/**
 * BR.understanding: GET /understanding/:userId and GET /claims/:userId/:kind/:id,
 * through the real app (buildApp) against a database built from the migrations.
 * One person can never read another's, and nothing personal reaches a log.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { buildApp } from '../src/http/build-app';

const SECRET = 'test-secret';
const WORDS = 'zebracorn-private-words';
let db: PGlite, server: Server, base: string;
const logs: string[] = [];
const origLog = console.log, origErr = console.error;

before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
  await db.query(`UPDATE question_domains SET always_active = true`); // every domain may speak in this database
  process.env.INTERNAL_API_SECRET = SECRET;
  console.log = (...a: unknown[]) => { logs.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { logs.push(a.join(' ')); };
  server = buildApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { console.log = origLog; console.error = origErr; server.close(); });

const get = (path: string, secret: string | null = SECRET) =>
  fetch(base + path, { headers: secret ? { 'x-internal-secret': secret } : {} }).then(async (r) => ({ status: r.status, body: await r.json() as any }));
const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;

async function person(content: string) {
  const user = await insertUser(db);
  const self = await one(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'Self') RETURNING id`, [user]);
  const entry = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', $2) RETURNING id`, [user, content]);
  const fact = await one(`SELECT write_fact($1::jsonb) AS id`, [JSON.stringify({
    user_id: user, subject_entity_id: self, predicate: 'stated_goal', object_value: { normalized: content }, origin_key: `k-${user}`,
    evidence: [{ raw_content_id: entry, excerpt: content }],
  })]);
  const answer = await one(`SELECT record_answer($1::jsonb) AS id`, [JSON.stringify({
    user_id: user, question_id: 6, answer: content, derived_by: 'first_pass', derivation_key: `d-${user}`, evidence: [{ raw_content_id: entry, excerpt: content }],
  })]);
  return { user, entry, fact, answer };
}

test('a bad userId, kind or id is 400; a missing or wrong secret is 401', async () => {
  const a = await person(WORDS);
  assert.equal((await get('/understanding/nope')).status, 400);
  assert.equal((await get(`/understanding/${a.user}`, null)).status, 401);
  assert.equal((await get(`/claims/${a.user}/answer/nope`)).status, 400);
  assert.equal((await get(`/claims/nope/answer/${a.answer}`)).status, 400);
  assert.equal((await get(`/claims/${a.user}/theme/${a.answer}`)).status, 400);
  assert.equal((await get(`/claims/${a.user}/answer/${a.answer}`, 'wrong')).status, 401);
});

test('the understanding is the person\'s own, and a second person never sees it', async () => {
  const a = await person(`${WORDS} alpha`), b = await person('beta words');
  const ua = await get(`/understanding/${a.user}`);
  assert.equal(ua.status, 200);
  assert.equal(ua.body.userId, a.user);
  assert.deepEqual(ua.body.answers.map((x: any) => x.id), [a.answer]);
  const ub = await get(`/understanding/${b.user}`);
  assert.equal(ub.status, 200);
  assert.deepEqual(ub.body.answers.map((x: any) => x.id), [b.answer]);
  assert.ok(!JSON.stringify(ub.body).includes(WORDS), 'person B\'s understanding holds none of person A\'s words');
});

test('a claim reads with its evidence; another person\'s claim is the same 404 as a missing one', async () => {
  const a = await person(`${WORDS} gamma`), b = await person('delta words');
  const ans = await get(`/claims/${a.user}/answer/${a.answer}`);
  assert.equal(ans.status, 200);
  assert.equal(ans.body.claim.kind, 'answer');
  assert.equal(ans.body.claim.id, a.answer);
  assert.equal(ans.body.claim.questionId, 6);
  assert.equal(ans.body.total, 1);
  assert.deepEqual(ans.body.evidence.map((e: any) => [e.kind, e.id, e.contentType, e.stance]), [['raw_content', a.entry, 'journal_entry', 'supports']]);
  const fact = await get(`/claims/${a.user}/fact/${a.fact}`);
  assert.equal(fact.status, 200);
  assert.equal(fact.body.claim.kind, 'fact');
  assert.equal(fact.body.evidence[0].id, a.entry);

  // B asks for A's claims, with B's own id in the path.
  for (const [kind, id] of [['answer', a.answer], ['fact', a.fact]] as const) {
    const cross = await get(`/claims/${b.user}/${kind}/${id}`);
    assert.equal(cross.status, 404);
    assert.deepEqual(cross.body, { error: 'not found' });
  }
  const missing = await get(`/claims/${a.user}/answer/00000000-0000-4000-8000-000000000000`);
  assert.deepEqual([missing.status, missing.body], [404, { error: 'not found' }]);
});

test('a rejected or retired answer is a 404', async () => {
  const a = await person('rejected words');
  await db.query(`UPDATE question_answers SET user_verdict = 'rejected' WHERE id = $1`, [a.answer]);
  assert.equal((await get(`/claims/${a.user}/answer/${a.answer}`)).status, 404);
  const c = await person('retired words');
  await db.query(`UPDATE question_answers SET status = 'retired', retired_at = NOW() WHERE id = $1`, [c.answer]);
  assert.equal((await get(`/claims/${c.user}/answer/${c.answer}`)).status, 404);
});

test('logs are counts only: no words, ids or excerpts', async () => {
  const joined = logs.join('\n');
  assert.ok(joined.includes('[understanding] answers='));
  assert.ok(joined.includes('[claims] evidence='));
  assert.ok(!joined.includes(WORDS), 'no personal words in any log line');
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/.test(joined), 'no id in any log line');
});
