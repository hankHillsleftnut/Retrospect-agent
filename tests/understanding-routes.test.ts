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

test('a claim hidden from /understanding (open lint finding, silent domain) is hidden from /claims', async () => {
  const a = await person('lint words');
  await db.query(`INSERT INTO lint_findings (user_id, check_id, subject_kind, subject_ids, severity, resolution, fingerprint, prevents, suggested_remediation) VALUES ($1, 'x', 'question_answer', $2, 'bug', 'open', $3, 'p', 'r')`, [a.user, [a.answer], `f-${a.answer}`]);
  assert.equal((await get(`/claims/${a.user}/answer/${a.answer}`)).status, 404);
  assert.ok(!(await get(`/understanding/${a.user}`)).body.answers.some((x: any) => x.id === a.answer));
  const s = await person('silent words');
  await db.query(`UPDATE question_domains SET always_active = false, speak_coverage = 1`);
  try {
    assert.equal((await get(`/claims/${s.user}/answer/${s.answer}`)).status, 404);
  } finally { await db.query(`UPDATE question_domains SET always_active = true`); }
  const f = await person('fact lint words');
  await db.query(`INSERT INTO lint_findings (user_id, check_id, subject_kind, subject_ids, severity, resolution, fingerprint, prevents, suggested_remediation) VALUES ($1, 'x', 'assertion', $2, 'bug', 'open', $3, 'p', 'r')`, [f.user, [f.fact], `f-${f.fact}`]);
  assert.equal((await get(`/claims/${f.user}/fact/${f.fact}`)).status, 404);
});

test('more than 200 sources are all looked up and counted', async () => {
  const a = await person('many words');
  const ids: string[] = [];
  for (let i = 0; i < 230; i++) ids.push(await one(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', $2, NOW() - INTERVAL '1 day') RETURNING id`, [a.user, `m${i}`]));
  for (const id of ids) await db.query(`INSERT INTO answer_evidence (user_id, answer_id, stance, raw_content_id, kind_id, source_key, observed_at) SELECT $1, $2, 'supports', $3::uuid, kind_id, 'k-' || $3::uuid::text, NOW() FROM answer_evidence WHERE answer_id = $2 LIMIT 1`, [a.user, a.answer, id]);
  const r = await get(`/claims/${a.user}/answer/${a.answer}`);
  assert.equal(r.body.total, 231, 'every source counted, none lost past 200');
  assert.equal(r.body.evidence.length, 20);
});

test('a connected source older than 20 newer entries still shows in the evidence list', async () => {
  const a = await person('connected words');
  const conn = await one(`INSERT INTO integration_connections (user_id, provider_id, collection_mode) VALUES ($1, 'testprov', 'oauth_api') RETURNING id`, [a.user]);
  const item = await one(`INSERT INTO source_items (user_id, connection_id, provider_object_type, provider_object_id, canonical_type, normalizer_version, occurred_at) VALUES ($1, $2, 't', 'o1', 'calendar_event', 'v1', NOW() - INTERVAL '400 days') RETURNING id`, [a.user, conn]);
  await db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, source_item_id, evidence_role) VALUES ($1, $2, $3, 'supports')`, [a.user, a.fact, item]);
  for (let i = 0; i < 25; i++) {
    const raw = await one(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', $2, NOW()) RETURNING id`, [a.user, `c${i}`]);
    await db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role) VALUES ($1, $2, $3, 'supports')`, [a.user, a.fact, raw]);
  }
  const r = await get(`/claims/${a.user}/fact/${a.fact}`);
  assert.equal(r.body.total, 27);
  assert.ok(r.body.evidence.some((e: any) => e.kind === 'source_item' && e.id === item && e.contentType === 'calendar_event'), 'the connected source is kept');
  assert.equal(r.body.evidence.length, 20);
});

test('with only connected sources, all six show (unused places are filled from them)', async () => {
  const a = await person('six words');
  await db.query(`DELETE FROM assertion_evidence WHERE assertion_id = $1`, [a.fact]);
  const conn = await one(`INSERT INTO integration_connections (user_id, provider_id, collection_mode) VALUES ($1, 'testprov', 'oauth_api') RETURNING id`, [a.user]);
  for (let i = 0; i < 6; i++) {
    const item = await one(`INSERT INTO source_items (user_id, connection_id, provider_object_type, provider_object_id, canonical_type, normalizer_version, occurred_at) VALUES ($1, $2, 't', $3, 'calendar_event', 'v1', NOW() - make_interval(days => $4::int)) RETURNING id`, [a.user, conn, `o${i}`, i + 1]);
    await db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, source_item_id, evidence_role) VALUES ($1, $2, $3, 'supports')`, [a.user, a.fact, item]);
  }
  const r = await get(`/claims/${a.user}/fact/${a.fact}`);
  assert.equal(r.body.total, 6);
  assert.equal(r.body.evidence.length, 6);
});

test('an open lint finding past the first 1,000 rows still hides the claim', async () => {
  const a = await person('past the cap words');
  await db.query(`INSERT INTO lint_findings (user_id, check_id, subject_kind, subject_ids, severity, resolution, fingerprint, prevents, suggested_remediation)
    SELECT $1, 'x', 'question_answer', ARRAY[uuid_generate_v4()], 'bug', 'open', 'bulk-' || $2 || g, 'p', 'r' FROM generate_series(1, 1005) g`, [a.user, a.answer]);
  await db.query(`INSERT INTO lint_findings (id, user_id, check_id, subject_kind, subject_ids, severity, resolution, fingerprint, prevents, suggested_remediation) VALUES ('ffffffff-ffff-4fff-8fff-ffffffffffff', $1, 'x', 'question_answer', $2, 'bug', 'open', $3, 'p', 'r')`, [a.user, [a.answer], `last-${a.answer}`]);
  assert.equal((await get(`/claims/${a.user}/answer/${a.answer}`)).status, 404);
});

test('a lint read error hides the claim (fail closed)', async () => {
  const a = await person('fail closed words');
  const real = supabase.from;
  Object.assign(supabase, { from: (t: string) => t === 'lint_findings' ? { select: () => { const b: any = new Proxy({}, { get: (_t, k) => k === 'then' ? (res: any) => res({ data: null, error: { message: 'boom' } }) : () => b }); return b; } } : real(t) });
  try {
    assert.equal((await get(`/claims/${a.user}/answer/${a.answer}`)).status, 404);
  } finally { Object.assign(supabase, { from: real }); }
});
