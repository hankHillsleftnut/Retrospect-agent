/**
 * BR.forget: the brain forgets one entry and everything it learned only from
 * it (the founder's rule K7: "deleting removes everything taken from it").
 *
 * Runs on the real migrations (PGlite) as service_role, the way production
 * calls it. Every test here fails on main: the route does not exist and the
 * function forget_entry is missing.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { forgetEntry, planForget, HANDLED_ON_FORGET, KEPT_ON_FORGET, GONE_BY_CASCADE, SWEPT_BY_HAND, CLAIM_TABLES, LINKED_NOT_DERIVED, type ForgetDeps, type ForgetPlan, type ForgetReport } from '../src/forget/entry';
import { currentEdges, inactiveClaims } from '../src/corrections/apply';
import { makeUsersRouter } from '../src/routes/users';
import { requireInternalSecret } from '../src/middleware/internal-auth';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

const key = () => Math.random().toString(36).slice(2);
const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
const count = async (sql: string, params: unknown[]) => Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]!.n);

async function asServiceRole<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('SET ROLE service_role');
  try {
    return await fn();
  } finally {
    await db.exec('RESET ROLE');
  }
}

/** A storage whose remove() can be told to fail; counts what it was asked to remove. */
function fakeStorage(opts: { fail?: boolean } = {}) {
  const removed: Array<{ bucket: string; paths: string[] }> = [];
  const storage: ForgetDeps['storage'] = (bucket) => ({
    remove: async (paths) => {
      if (opts.fail) return { data: null, error: { message: 'storage down' } };
      removed.push({ bucket, paths });
      return { data: paths.map((p) => ({ name: p })), error: null };
    },
  });
  return { storage, removed };
}

const logs: string[] = [];
function deps(storage = fakeStorage().storage): ForgetDeps {
  return { db: supabase, storage, log: (line) => logs.push(line) };
}

const forget = (user: string, raw: string, d: ForgetDeps = deps()) => asServiceRole(() => forgetEntry(user, raw, d));

async function person() {
  const user = await insertUser(db);
  const self = await one(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'Self') RETURNING id`, [user]);
  const item = (c: string, metadata: Record<string, unknown> = {}) =>
    one(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, 'journal_entry', $2, $3::jsonb) RETURNING id`, [user, c, JSON.stringify(metadata)]);
  const fact = (evidence: unknown[]) => one(`SELECT write_fact($1::jsonb) AS id`, [JSON.stringify({
    user_id: user, subject_entity_id: self, predicate: 'skipped_or_avoided', object_value: { normalized: `standup-${key()}` }, origin_key: `k-${key()}`, evidence })]);
  const answerPayload = (q: number, evidence: unknown[], text = 'an answer') => JSON.stringify({
    user_id: user, question_id: q, answer: text, derived_by: 'first_pass', derivation_key: `d-${key()}`, evidence });
  const answer = (q: number, evidence: unknown[], text?: string) => one(`SELECT record_answer($1::jsonb) AS id`, [answerPayload(q, evidence, text)]);
  const pattern = async (facts: string[], status = 'live') => {
    const id = await one(`INSERT INTO behavior_patterns (user_id, slug, label, status, grouping_key) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [user, `slug-${key()}`, 'skips standup', status, `g-${key()}`]);
    for (const f of facts) await db.query(`INSERT INTO behavior_pattern_facts (pattern_id, assertion_id, user_id) VALUES ($1, $2, $3)`, [id, f, user]);
    return id;
  };
  const why = (patternId: string, facts: string[]) => one(
    `INSERT INTO behavior_pattern_whys (pattern_id, user_id, mechanism, status, evidence_assertion_ids) VALUES ($1, $2, 'avoidance', 'live', $3::uuid[]) RETURNING id`,
    [patternId, user, facts]);
  const turn = (role: 'person' | 'companion', text: string, raw: string | null, at: string, used: Array<{ kind: string; id: string }> = []) => one(
    `INSERT INTO conversation_turns (user_id, role, text, raw_content_id, created_at, used) VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING id`,
    [user, role, text, raw, at, JSON.stringify(used)]);
  const trace = (kind: 'ingest' | 'podcast', snapshot: Record<string, unknown>) => one(
    `INSERT INTO pipeline_run_traces (user_id, kind, status, inputs_snapshot, user_understanding_document) VALUES ($1, $2, 'completed', $3::jsonb, '{"summary": "prose built from the entry"}'::jsonb) RETURNING id`,
    [user, kind, JSON.stringify(snapshot)]);
  const inference = (raws: string[]) => one(
    `INSERT INTO identity_inferences (user_id, content, domain, confidence_score, supporting_raw_content_ids) VALUES ($1, 'a careful planner', 'self_concept', 0.7, $2::uuid[]) RETURNING id`,
    [user, raws]);
  const action = (raw: string, status: string) => one(
    `INSERT INTO actions (user_id, action_class, preview, origin_raw_content_id, status) VALUES ($1, 'draft_reply', 'a preview', $2, $3) RETURNING id`, [user, raw, status]);
  return { user, self, item, fact, answer, answerPayload, pattern, why, turn, trace, inference, action };
}

/** The PGlite-backed client, typed as the shim answers (a Promise of { data, error }), not as the production builder. */
type FakeDb = { from: ForgetDeps['db']['from']; rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message: string } | null }> };
const fake = () => supabase as unknown as FakeDb;
const asDeps = (db: FakeDb) => db as unknown as ForgetDeps['db'];

/** forget_entry straight from the database, as production's PostgREST call does (service_role). */
const rpc = (user: string, raw: string, plan: { delete: ForgetPlan['delete']; weaken: ForgetPlan['weaken'] }) =>
  asServiceRole(() => fake().rpc('forget_entry', { p_user: user, p_raw: raw, p_delete: plan.delete, p_weaken: plan.weaken }));
const freshPlan = async (user: string, raw: string) => planForget(raw, await currentEdges(user, supabase), await inactiveClaims(user, supabase));
const noIds = (): ForgetPlan['delete'] => ({ facts: [], patterns: [], whys: [], answers: [] });

/** The row counts a cross-person or idempotency test compares before and after. */
async function snapshot(user: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of HANDLED_ON_FORGET) out[t] = await count(`${t} WHERE user_id = $1`, [user]);
  return out;
}

// ── (a) forgets what came only from it ───────────────────────────────────────

test('(a) forgetting an entry deletes the claims that rested only on it, and weakens the rest', async () => {
  const p = await person();
  const e = await p.item('I skipped standup again');
  const e2 = await p.item('I walked to work');
  const f1 = await p.fact([{ raw_content_id: e, excerpt: 'I skipped standup again' }]);
  const f2 = await p.fact([{ raw_content_id: e, excerpt: 'skipped standup' }, { raw_content_id: e2, excerpt: 'walked to work' }]);
  const pat = await p.pattern([f1]);
  const w = await p.why(pat, [f1]);
  const a = await p.answer(13, [{ raw_content_id: e, excerpt: 'I skipped standup again' }]);
  const t0 = '2026-11-01T09:00:00Z';
  const personTurn = await p.turn('person', 'I skipped standup again', e, t0);
  const reply = await p.turn('companion', 'What got in the way?', null, '2026-11-01T09:00:00.001Z');
  const later = await p.turn('person', 'unrelated, later', e2, '2026-11-01T10:00:00Z');
  const laterReply = await p.turn('companion', 'noted', null, '2026-11-01T10:00:00.001Z');

  const report = await forget(p.user, e);
  assert.equal(report.forgotten, true);
  assert.equal(report.alreadyGone, false);
  assert.deepEqual(report.deleted, { facts: 1, answers: 1, patterns: 1, whys: 1, turns: 2, inferences: 0, goals: 0, files: 0 });
  assert.equal(report.weakened, 1, 'F2 keeps E2');

  assert.equal(await count(`raw_content WHERE id = $1`, [e]), 0, 'the entry is gone');
  assert.equal(await count(`assertions WHERE id = $1`, [f1]), 0, 'F1 is gone, not retired');
  assert.equal(await count(`assertion_evidence WHERE assertion_id = $1`, [f1]), 0);
  assert.equal(await count(`behavior_patterns WHERE id = $1`, [pat]), 0, 'P is gone');
  assert.equal(await count(`behavior_pattern_whys WHERE id = $1`, [w]), 0, 'the why is gone');
  assert.equal(await count(`behavior_pattern_facts WHERE pattern_id = $1`, [pat]), 0);
  assert.equal(await count(`question_answers WHERE id = $1`, [a]), 0, 'A is gone');
  assert.equal(await count(`answer_evidence WHERE answer_id = $1`, [a]), 0);
  assert.equal(await count(`conversation_turns WHERE id IN ($1, $2)`, [personTurn, reply]), 0, 'the turn and its reply are gone');
  assert.equal(await count(`conversation_turns WHERE id IN ($1, $2)`, [later, laterReply]), 2, 'a later exchange stays');

  assert.equal(await count(`assertions WHERE id = $1 AND status = 'active'`, [f2]), 1, 'F2 survives');
  const left = await db.query<{ raw_content_id: string }>(`SELECT raw_content_id FROM assertion_evidence WHERE assertion_id = $1`, [f2]);
  assert.deepEqual(left.rows.map((r) => r.raw_content_id), [e2], 'F2 keeps exactly its E2 evidence');
  assert.equal(await count(`raw_content WHERE id = $1`, [e2]), 1);
});

test('(a) an upper-case entry id (Swift uuidString) forgets the same claims as the lower-case one', async () => {
  const p = await person();
  const e = await p.item('I skipped standup again');
  const f1 = await p.fact([{ raw_content_id: e, excerpt: 'I skipped standup again' }]);
  const a = await p.answer(18, [{ raw_content_id: e, excerpt: 'I skipped standup again' }]);
  const report = await forget(p.user.toUpperCase(), e.toUpperCase());
  assert.equal(report.alreadyGone, false);
  assert.deepEqual(report.deleted, { facts: 1, answers: 1, patterns: 0, whys: 0, turns: 0, inferences: 0, goals: 0, files: 0 });
  assert.equal(await count(`raw_content WHERE id = $1`, [e]), 0);
  assert.equal(await count(`assertions WHERE id = $1`, [f1]), 0, 'F1 is gone, not left with its words and no evidence');
  assert.equal(await count(`question_answers WHERE id = $1`, [a]), 0);
  assert.equal(await count(`assertions a WHERE a.user_id = $1 AND NOT EXISTS (SELECT 1 FROM assertion_evidence x WHERE x.assertion_id = a.id)`, [p.user]), 0, 'no orphan');
});

test('(a) a later companion reply that cited the entry or a deleted claim goes; one citing a surviving claim stays', async () => {
  const p = await person();
  const e = await p.item('I skipped standup again');
  const e2 = await p.item('I walked to work');
  const f1 = await p.fact([{ raw_content_id: e, excerpt: 'I skipped standup again' }]);
  const f2 = await p.fact([{ raw_content_id: e, excerpt: 'skipped standup' }, { raw_content_id: e2, excerpt: 'walked to work' }]);
  await p.turn('person', 'I skipped standup again', e, '2026-11-01T09:00:00Z');
  const reply = await p.turn('companion', 'What got in the way?', null, '2026-11-01T09:00:00.001Z', [{ kind: 'raw_content', id: e }]);
  await p.turn('person', 'how do you know', null, '2026-11-01T10:00:00Z');
  const citesEntry = await p.turn('companion', 'you said you skipped standup', null, '2026-11-01T10:00:00.001Z', [{ kind: 'raw_content', id: e.toUpperCase() }]);
  await p.turn('person', 'and', null, '2026-11-01T11:00:00Z');
  const citesF1 = await p.turn('companion', 'you skip standup', null, '2026-11-01T11:00:00.001Z', [{ kind: 'fact', id: f1 }]);
  await p.turn('person', 'anything else', null, '2026-11-01T12:00:00Z');
  const citesF2 = await p.turn('companion', 'you walked to work', null, '2026-11-01T12:00:00.001Z', [{ kind: 'fact', id: f2 }, { kind: 'raw_content', id: e2 }]);
  const plain = await p.turn('companion', 'noted', null, '2026-11-01T12:00:00.002Z');

  const report = await forget(p.user, e);
  assert.equal(report.deleted.turns, 4, 'the turn, its reply, and the two later replies that cited the entry or F1');
  assert.equal(await count(`conversation_turns WHERE id IN ($1, $2, $3)`, [reply, citesEntry, citesF1]), 0);
  assert.equal(await count(`conversation_turns WHERE id IN ($1, $2)`, [citesF2, plain]), 2, 'a reply resting on F2 (which survives) stays');
  assert.equal(await count(`conversation_turns WHERE user_id = $1 AND role = 'person'`, [p.user]), 3, 'the other person turns stay');
});

test('(a, 160) a companion turn stamped with the entry goes, even when neither the order rule nor `used` finds it', async () => {
  const p = await person();
  const e = await p.item('I shouldn\'t have written that');
  const other = await p.item('something else');
  await p.turn('person', 'I shouldn\'t have written that', e, '2026-11-01T09:00:00Z');
  // Another person turn lands between, so the order rule picks nothing for e; the stamped reply cites nothing.
  await p.turn('person', 'something else', other, '2026-11-01T09:00:01Z');
  const otherReply = await p.turn('companion', 'reply to something else', other, '2026-11-01T09:00:01.500Z');
  const stamped = await p.turn('companion', 'You said you shouldn\'t have written that.', e, '2026-11-01T09:00:02Z');
  const report = await forget(p.user, e);
  assert.equal(await count(`conversation_turns WHERE id = $1`, [stamped]), 0, 'the stamped reply goes, not kept with its id nulled');
  assert.equal(await count(`conversation_turns WHERE text LIKE '%shouldn''t have written%'`, []), 0);
  assert.equal(await count(`conversation_turns WHERE id = $1`, [otherReply]), 1, 'another entry\'s reply stays');
  assert.ok(report.deleted.turns >= 2);
});

test('(a, 160 H2) Retro\'s thread replies (the app\'s journal_messages) citing the entry or any claim deleted with it go; the message reads silent', async () => {
  // The app's table (app migration 041), as far as the sweep reads it.
  await db.exec(`CREATE TABLE IF NOT EXISTS journal_messages (id UUID PRIMARY KEY, user_id UUID NOT NULL, role TEXT NOT NULL, used JSONB NOT NULL DEFAULT '[]', reply_to UUID, reply_state TEXT, text TEXT)`);
  const p = await person();
  const e = await p.item('I feel bad about Sam');
  const e2 = await p.item('I walked to work');
  const f1 = await p.fact([{ raw_content_id: e, excerpt: 'feels bad about Sam' }]);
  const f2 = await p.fact([{ raw_content_id: e2, excerpt: 'walked to work' }]);
  const pat = await p.pattern([f1]);
  const ans = await p.answer(21, [{ raw_content_id: e, excerpt: 'I feel bad about Sam' }]);
  const msg = (n: number) => `50000000-0000-4000-8000-00000000000${n}`;
  for (const n of [1, 2, 3, 4, 5, 6]) await db.query(`INSERT INTO journal_messages (id, user_id, role, reply_state) VALUES ($1, $2, 'person', 'done')`, [msg(n), p.user]);
  const reply = (n: number, used: unknown[]) => db.query(`INSERT INTO journal_messages (id, user_id, role, used, reply_to, text) VALUES (gen_random_uuid(), $1, 'retro', $2::jsonb, $3, 'You feel bad about Sam.')`, [p.user, JSON.stringify(used), msg(n)]);
  await reply(1, [{ kind: 'fact', id: f1 }]);              // probe A: a fact learned from the entry
  await reply(5, [{ kind: 'pattern', id: pat }]);         // a pattern resting only on F1
  await reply(6, [{ kind: 'answer', id: ans }]);          // an answer resting only on the entry
  await reply(2, [{ kind: 'entry', id: e.toUpperCase() }]);
  await reply(3, [{ kind: 'fact', id: f2 }]);              // a surviving fact
  await reply(4, []);
  await forget(p.user, e);
  const left = (await db.query<{ reply_to: string }>(`SELECT reply_to FROM journal_messages WHERE role = 'retro' AND user_id = $1 ORDER BY reply_to`, [p.user])).rows.map((r) => r.reply_to);
  assert.deepEqual(left, [msg(3), msg(4)], 'the replies citing F1, the entry, the pattern on F1 or the answer on the entry are gone; the others stay');
  const states = (await db.query<{ id: string; reply_state: string }>(`SELECT id, reply_state FROM journal_messages WHERE role = 'person' AND user_id = $1 ORDER BY id`, [p.user])).rows.map((r) => r.reply_state);
  assert.deepEqual(states, ['silent', 'silent', 'done', 'done', 'silent', 'silent']);
  await db.exec(`DROP TABLE journal_messages`);
});

test('(a, 160 review 4 H3) a reply citing a saved link deleted with the entry goes: thread reply, companion turn; the message reads silent', async () => {
  await db.exec(`CREATE TABLE IF NOT EXISTS journal_messages (id UUID PRIMARY KEY, user_id UUID NOT NULL, role TEXT NOT NULL, used JSONB NOT NULL DEFAULT '[]', reply_to UUID, reply_state TEXT, text TEXT)`);
  const p = await person();
  const e = await p.item('https://example.com/ivf-clinics compare these');
  const e2 = await p.item('https://example.com/other');
  const ri = await one(`INSERT INTO reference_items (user_id, raw_content_id, url, title) VALUES ($1, $2, 'https://example.com/ivf-clinics', 'IVF clinics compared') RETURNING id`, [p.user, e]);
  const ri2 = await one(`INSERT INTO reference_items (user_id, raw_content_id, url, title) VALUES ($1, $2, 'https://example.com/other', 'Other') RETURNING id`, [p.user, e2]);
  const m1 = '50000000-0000-4000-8000-0000000000a1', m2 = '50000000-0000-4000-8000-0000000000a2';
  for (const m of [m1, m2]) await db.query(`INSERT INTO journal_messages (id, user_id, role, reply_state) VALUES ($1, $2, 'person', 'done')`, [m, p.user]);
  await db.query(`INSERT INTO journal_messages (id, user_id, role, used, reply_to, text) VALUES (gen_random_uuid(), $1, 'retro', $2::jsonb, $3, 'You saved IVF clinics compared.')`, [p.user, JSON.stringify([{ kind: 'saved', id: ri }]), m1]);
  await db.query(`INSERT INTO journal_messages (id, user_id, role, used, reply_to, text) VALUES (gen_random_uuid(), $1, 'retro', $2::jsonb, $3, 'Other.')`, [p.user, JSON.stringify([{ kind: 'saved', id: ri2 }]), m2]);
  await p.turn('person', 'what was that article', null, '2026-11-01T09:00:00Z');
  const turn = await p.turn('companion', 'You saved IVF clinics compared.', null, '2026-11-01T09:00:00.001Z', [{ kind: 'saved', id: ri }]);
  const report = await forget(p.user, e);
  assert.equal(await count(`reference_items WHERE id = $1`, [ri]), 0);
  assert.equal(await count(`conversation_turns WHERE id = $1`, [turn]), 0, 'the companion turn that quoted the link goes');
  assert.equal(await count(`journal_messages WHERE role = 'retro' AND text LIKE '%IVF%'`, []), 0, 'the thread reply that quoted it goes');
  assert.equal(await count(`journal_messages WHERE role = 'retro' AND user_id = $1`, [p.user]), 1, 'a reply citing another link stays');
  assert.deepEqual((await db.query<{ reply_state: string }>(`SELECT reply_state FROM journal_messages WHERE id IN ($1, $2) ORDER BY id`, [m1, m2])).rows.map((r) => r.reply_state), ['silent', 'done']);
  assert.ok(report.deleted.turns >= 1);
  await db.exec(`DROP TABLE journal_messages`);
});

test('(160 review 4 M5) deleting an integration source sweeps replies that quoted its items, links or orphaned facts', async () => {
  await db.exec(`CREATE TABLE IF NOT EXISTS journal_messages (id UUID PRIMARY KEY, user_id UUID NOT NULL, role TEXT NOT NULL, used JSONB NOT NULL DEFAULT '[]', reply_to UUID, reply_state TEXT, text TEXT)`);
  const p = await person();
  const conn = await one(`INSERT INTO integration_connections (user_id, provider_id, collection_mode) VALUES ($1, 'test-source', 'oauth_api') RETURNING id`, [p.user]);
  const si = await one(`INSERT INTO source_items (user_id, connection_id, provider_object_type, provider_object_id, canonical_type, normalizer_version) VALUES ($1, $2, 'email', 'x1', 'message', 'v1') RETURNING id`, [p.user, conn]);
  const item = await one(`INSERT INTO raw_content (user_id, content_type, content, source_item_id) VALUES ($1, 'email', 'Dr Lee: your results are in', $2) RETURNING id`, [p.user, si]);
  const kept = await p.item('my own journal words');
  const link = await one(`INSERT INTO reference_items (user_id, raw_content_id, url, title) VALUES ($1, $2, 'https://clinic.example/results', 'Your results') RETURNING id`, [p.user, item]);
  const orphan = await p.fact([{ raw_content_id: item, excerpt: 'results are in' }]);
  const m1 = '50000000-0000-4000-8000-0000000000b1', m2 = '50000000-0000-4000-8000-0000000000b2';
  const m3 = '50000000-0000-4000-8000-0000000000b3', m4 = '50000000-0000-4000-8000-0000000000b4';
  for (const m of [m1, m2, m3, m4]) await db.query(`INSERT INTO journal_messages (id, user_id, role, reply_state) VALUES ($1, $2, 'person', 'done')`, [m, p.user]);
  await db.query(`INSERT INTO journal_messages (id, user_id, role, used, reply_to, text) VALUES (gen_random_uuid(), $1, 'retro', $2::jsonb, $3, 'Dr Lee wrote that your results are in.')`, [p.user, JSON.stringify([{ kind: 'entry', id: item }]), m1]);
  await db.query(`INSERT INTO journal_messages (id, user_id, role, used, reply_to, text) VALUES (gen_random_uuid(), $1, 'retro', $2::jsonb, $3, 'Your own words.')`, [p.user, JSON.stringify([{ kind: 'entry', id: kept }]), m2]);
  await db.query(`INSERT INTO journal_messages (id, user_id, role, used, reply_to, text) VALUES (gen_random_uuid(), $1, 'retro', $2::jsonb, $3, 'You saved Your results.')`, [p.user, JSON.stringify([{ kind: 'saved', id: link }]), m3]);
  await db.query(`INSERT INTO journal_messages (id, user_id, role, used, reply_to, text) VALUES (gen_random_uuid(), $1, 'retro', $2::jsonb, $3, 'Your results are in.')`, [p.user, JSON.stringify([{ kind: 'fact', id: orphan }]), m4]);
  await p.turn('person', 'any news from the clinic', null, '2026-11-01T09:00:00Z');
  const turn = await p.turn('companion', 'Dr Lee wrote that your results are in.', null, '2026-11-01T09:00:00.001Z', [{ kind: 'item', id: item }]);
  await db.exec('SET ROLE service_role');
  try { await db.query(`SELECT delete_integration_connection_data($1, $2)`, [p.user, conn]); } finally { await db.exec('RESET ROLE'); }
  assert.equal(await count(`raw_content WHERE id = $1`, [item]), 0);
  assert.equal(await count(`conversation_turns WHERE id = $1`, [turn]), 0, 'the companion turn quoting the email goes');
  assert.equal(await count(`journal_messages WHERE role = 'retro' AND text LIKE '%Dr Lee%'`, []), 0, 'the thread reply quoting it goes');
  assert.equal(await count(`journal_messages WHERE role = 'retro' AND user_id = $1`, [p.user]), 1, 'a reply quoting their own entry stays');
  assert.equal(await count(`reference_items WHERE id = $1`, [link]), 0);
  assert.equal(await count(`assertions WHERE id = $1`, [orphan]), 0, 'the fact left with no evidence goes');
  assert.equal(await count(`journal_messages WHERE role = 'retro' AND (text LIKE '%results%')`, []), 0, 'the replies citing the link and the orphaned fact go');
  assert.deepEqual((await db.query<{ reply_state: string }>(`SELECT reply_state FROM journal_messages WHERE id IN ($1, $2, $3, $4) ORDER BY id`, [m1, m2, m3, m4])).rows.map((r) => r.reply_state), ['silent', 'done', 'silent', 'silent']);
  await db.exec(`DROP TABLE journal_messages`);
});

test('(a, 160 P2) the delete dialog\'s promise: "removes it and what retro learned only from it": people, hypotheses, legacy insights and patterns', async () => {
  const p = await person();
  const e = await p.item('Had coffee with Sam and Alex; Priya called. Jordan too.');
  const e2 = await p.item('Alex again at the gym');
  const ent = (name: string) => one(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'person', $2) RETURNING id`, [p.user, name]);
  const alias = (entity: string, ns: string, a: string) => db.query(`INSERT INTO entity_aliases (user_id, entity_id, namespace, alias) VALUES ($1, $2, $3, $4)`, [p.user, entity, ns, a]);
  const factAbout = (subject: string, raw: string, predicate = 'skipped_or_avoided', object: Record<string, unknown> = { normalized: `x-${Math.random()}` }) =>
    one(`SELECT write_fact($1::jsonb) AS id`, [JSON.stringify({ user_id: p.user, subject_entity_id: subject, predicate, object_value: object, origin_key: `k-${Math.random()}`, evidence: [{ raw_content_id: raw, excerpt: 'x' }] })]);
  const sam = await ent('Sam'); await alias(sam, 'journal:name', 'sam');
  const alex = await ent('Alex'); await alias(alex, 'journal:name', 'alex');
  const priya = await ent('Priya'); await alias(priya, 'journal:name', 'priya');
  const jordan = await ent('Jordan'); await alias(jordan, 'journal:name', 'jordan'); await alias(jordan, 'email', 'jordan@example.com');
  const fSam = await factAbout(sam, e);
  await factAbout(alex, e); const fAlex2 = await factAbout(alex, e2);
  await factAbout(p.self, e, 'mentioned_person', { text: 'Priya', normalized: 'priya' });
  await factAbout(jordan, e);
  // Hypotheses (149): one resting only on the entry's fact, one also on a fact from e2, one only on e2.
  const hyp = (supports: unknown[]) => one(`INSERT INTO hypotheses (user_id, framework, question, rationale, supports) VALUES ($1, 'attachment', 'Do you lean on Sam?', 'you mention Sam', $2::jsonb) RETURNING id`, [p.user, JSON.stringify(supports)]);
  const hOnly = await hyp([{ kind: 'fact', id: fSam }]);
  const hMixed = await hyp([{ kind: 'fact', id: fSam }, { kind: 'fact', id: fAlex2 }]);
  const hOther = await hyp([{ kind: 'fact', id: fAlex2 }]);
  // Legacy pipeline: observations from each entry, insights on them, a pattern on an insight.
  const goal = await one(`INSERT INTO goals (user_id, title) VALUES ($1, 'Be social') RETURNING id`, [p.user]);
  const obs = (raw: string) => one(`INSERT INTO observations (user_id, goal_id, raw_content_id, content, reason_why, observation_date) VALUES ($1, $2, $3, 'saw Sam', 'why', now()) RETURNING id`, [p.user, goal, raw]);
  const o1 = await obs(e), o2 = await obs(e2);
  const insight = (ids: string[]) => one(`INSERT INTO insights (user_id, goal_id, title, content, evidence_summary, supporting_observation_ids) VALUES ($1, $2, 'Sam matters', 'You see Sam', 'two coffees', $3::uuid[]) RETURNING id`, [p.user, goal, ids]);
  const i1 = await insight([o1]), i2 = await insight([o1, o2]);
  const pat = await one(`INSERT INTO patterns (user_id, title, description, pattern_type, supporting_insight_ids) VALUES ($1, 'Sam weekly', 'You see Sam weekly', 'habit', $2::uuid[]) RETURNING id`, [p.user, [i1]]);
  // A companion turn that cited the hypothesis: its id joins the swept set.
  const turn = await p.turn('companion', 'Do you lean on Sam?', null, '2026-11-01T09:00:00.001Z', [{ kind: 'hypothesis', id: hOnly }]);

  // An understanding document, so the forget leaves its tombstone (F265).
  await db.query(`INSERT INTO user_understanding (user_id, version, document, inference_ids_at_version, generation_notes) VALUES ($1, 1, '{"identity_core": "Likes coffee."}'::jsonb, '{}', 'v1')`, [p.user]);

  await forget(p.user, e);

  assert.equal(await count(`entities WHERE id = $1`, [sam]), 0, 'Sam, named only in the deleted entry, goes');
  assert.equal(await count(`entity_aliases WHERE entity_id = $1`, [sam]), 0);
  assert.equal(await count(`entities WHERE id = $1`, [priya]), 0, 'a mentioned person, found by the journal alias, goes');
  assert.equal(await count(`entities WHERE id = $1`, [alex]), 1, 'Alex, also in another live entry, stays');
  assert.equal(await count(`entities WHERE id = $1`, [jordan]), 1, 'Jordan, also known from an email source, stays');
  assert.equal(await count(`entity_aliases WHERE entity_id = $1`, [jordan]), 2);
  assert.equal(await count(`entities WHERE id = $1`, [p.self]), 1, 'the person themself stays');
  assert.equal(await count(`hypotheses WHERE id = $1`, [hOnly]), 0, 'a hypothesis resting only on the entry goes');
  assert.deepEqual((await db.query<{ supports: unknown }>(`SELECT supports FROM hypotheses WHERE id = $1`, [hMixed])).rows[0]!.supports, [{ kind: 'fact', id: fAlex2 }], 'a mixed one keeps only its live support');
  assert.equal(await count(`hypotheses WHERE id = $1`, [hOther]), 1);
  assert.equal(await count(`insights WHERE id = $1`, [i1]), 0, 'a legacy insight only on the entry\'s observation goes');
  assert.deepEqual((await db.query<{ ids: string[] }>(`SELECT supporting_observation_ids::text[] AS ids FROM insights WHERE id = $1`, [i2])).rows[0]!.ids, [o2]);
  assert.equal(await count(`patterns WHERE id = $1`, [pat]), 0, 'a legacy pattern only on that insight goes');
  assert.equal(await count(`conversation_turns WHERE id = $1`, [turn]), 0, 'a reply citing the deleted hypothesis is swept');
  // The promise as the dialog now makes it (F265): it's gone, and Retro remembers that it was removed.
  const doc = (await db.query<{ document: { forgotten: Array<{ at: string; reason: string; claims: string[] }> } }>(
    `SELECT document FROM user_understanding WHERE user_id = $1 ORDER BY version DESC LIMIT 1`, [p.user])).rows[0]!.document;
  const tomb = doc.forgotten.at(-1)!;
  assert.equal(tomb.reason, 'user_deleted_entry');
  assert.ok(!Number.isNaN(Date.parse(tomb.at)));
  assert.ok(tomb.claims.includes('Sam') && tomb.claims.includes('Priya'), 'the people that went are in the gist');
  assert.ok(tomb.claims.includes('Do you lean on Sam?'), 'so is the hypothesis that went');
  assert.ok(!tomb.claims.includes('Alex') && !tomb.claims.includes('Jordan'), 'nothing that stayed');
  assert.ok(!JSON.stringify(doc.forgotten).includes('Had coffee with Sam'), 'no entry text beyond the one-line gist');
});

test('(160 review 6 L19/G1, probe r6-2) a person kept only by a live mention stays, whatever whitespace the model put round the name', async () => {
  const p = await person();
  const e = await p.item('Priya called.');
  const e2 = await p.item('Lunch with Priya.');
  const priya = await one(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'person', 'Priya') RETURNING id`, [p.user]);
  await db.query(`INSERT INTO entity_aliases (user_id, entity_id, namespace, alias) VALUES ($1, $2, 'journal:name', 'priya')`, [p.user, priya]);
  const mention = (raw: string, text: string) => one(`SELECT write_fact($1::jsonb) AS id`, [JSON.stringify({ user_id: p.user, subject_entity_id: p.self, predicate: 'mentioned_person',
    object_value: { text, normalized: 'priya' }, origin_key: `k-${key()}`, evidence: [{ raw_content_id: raw, excerpt: 'x' }] })]);
  await mention(e, 'Priya');
  await mention(e2, 'Priya\n');            // the live mention, with a trailing newline (JS trim strips it; btrim did not)
  await forget(p.user, e);
  assert.equal(await count(`entities WHERE id = $1`, [priya]), 1, 'Priya stays: another live entry still mentions her');
  assert.equal(await count(`entity_aliases WHERE entity_id = $1`, [priya]), 1);
  // And with no live mention left, she goes.
  const q = await person();
  const e3 = await q.item('Priya called.');
  const solo = await one(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'person', 'Priya') RETURNING id`, [q.user]);
  await db.query(`INSERT INTO entity_aliases (user_id, entity_id, namespace, alias) VALUES ($1, $2, 'journal:name', 'priya')`, [q.user, solo]);
  await one(`SELECT write_fact($1::jsonb) AS id`, [JSON.stringify({ user_id: q.user, subject_entity_id: q.self, predicate: 'mentioned_person',
    object_value: { text: '\tPriya ', normalized: 'priya' }, origin_key: `k-${key()}`, evidence: [{ raw_content_id: e3, excerpt: 'x' }] })]);
  await forget(q.user, e3);
  assert.equal(await count(`entities WHERE id = $1`, [solo]), 0, 'found through the same key, so she goes when only the deleted entry named her');
});

test('(160 review 6 L20, probe r6-3) a support with no id never counts as gone: unrelated hypotheses and insights stay, the malformed element is kept', async () => {
  const p = await person();
  const e = await p.item('anything');
  await p.fact([{ raw_content_id: e, excerpt: 'anything' }]);
  const h = await one(`INSERT INTO hypotheses (user_id, framework, question, supports) VALUES ($1, 'x', 'Unrelated question?', '[{"kind":"fact"}]'::jsonb) RETURNING id`, [p.user]);
  const goal = await one(`INSERT INTO goals (user_id, title) VALUES ($1, 'g') RETURNING id`, [p.user]);
  const o = await one(`INSERT INTO observations (user_id, goal_id, raw_content_id, content, reason_why, observation_date) VALUES ($1, $2, $3, 'x', 'y', now()) RETURNING id`, [p.user, goal, e]);
  const i = await one(`INSERT INTO insights (user_id, goal_id, title, content, evidence_summary, supporting_observation_ids) VALUES ($1, $2, 't', 'c', 'e', ARRAY[NULL, $3]::uuid[]) RETURNING id`, [p.user, goal, o]);
  await db.query(`INSERT INTO user_understanding (user_id, version, document, inference_ids_at_version, generation_notes) VALUES ($1, 1, '{}'::jsonb, '{}', 'v1')`, [p.user]);
  await forget(p.user, e);
  assert.deepEqual((await db.query<{ supports: unknown }>(`SELECT supports FROM hypotheses WHERE id = $1`, [h])).rows[0]?.supports, [{ kind: 'fact' }], 'the unrelated hypothesis stays, untouched');
  assert.deepEqual((await db.query<{ ids: Array<string | null> }>(`SELECT supporting_observation_ids::text[] AS ids FROM insights WHERE id = $1`, [i])).rows[0]?.ids, [null], 'the NULL is not "gone": the insight stays, the deleted observation leaves it');
  const doc = (await db.query<{ document: { forgotten?: Array<{ claims: string[] }> } }>(`SELECT document FROM user_understanding WHERE user_id = $1 ORDER BY version DESC LIMIT 1`, [p.user])).rows[0]!.document;
  assert.ok(!JSON.stringify(doc).includes('Unrelated question?'), 'and its question is not written into the tombstone');
});

test('(160 review 6 G2) the source delete locks its entries before it deletes anything that hangs off them (L16)', async () => {
  const { rows: [fn] } = await db.query<{ body: string }>(`SELECT pg_get_functiondef('delete_integration_connection_data'::regproc) AS body`);
  const lock = fn!.body.search(/FROM raw_content[^;]*ORDER BY id FOR UPDATE/);
  assert.ok(lock > 0, 'the entries are locked in id order');
  assert.ok(lock < fn!.body.indexOf('DELETE FROM'), 'before the first delete');
});

test('(a) a retired claim whose words came only from the entry goes too, and what rested on it', async () => {
  const p = await person();
  const e = await p.item('a thing I said once');
  const fr = await p.fact([{ raw_content_id: e, excerpt: 'a thing I said once' }]);
  await db.query(`UPDATE assertions SET status = 'retired' WHERE id = $1`, [fr]);
  const pat = await p.pattern([fr]);
  const report = await forget(p.user, e);
  assert.equal(report.deleted.facts, 1);
  assert.equal(report.deleted.patterns, 1);
  assert.equal(await count(`assertions WHERE id = $1`, [fr]), 0, 'the retired fact still held the words');
  assert.equal(await count(`behavior_patterns WHERE id = $1`, [pat]), 0);
});

test('(a) inferences, actions, references and the day summary built from the entry', async () => {
  const p = await person();
  const e = await p.item('I want to run a marathon');
  const e2 = await p.item('I ran 5k');
  const onlyE = await p.inference([e]);
  const both = await p.inference([e, e2]);
  const proposed = await p.action(e, 'proposed');
  const done = await p.action(e, 'done');
  await db.query(`UPDATE actions SET params = '{"to": "coach", "body": "I want to run a marathon"}', result = '{"prepared": true, "draft": "I want to run a marathon", "sent": false}' WHERE id = $1`, [done]);
  const untouched = await p.action(e2, 'done');
  const ingestTrace = await p.trace('ingest', { raw_content_ids: [e, e2], daysBack: 7 });
  const otherIngest = await p.trace('ingest', { raw_content_ids: [e2], daysBack: 7 });
  const podcastTrace = await p.trace('podcast', { daysBack: 7, known_answers_block: 'marathon' });
  await db.query(`INSERT INTO reference_items (user_id, raw_content_id, url) VALUES ($1, $2, 'https://example.com/plan')`, [p.user, e]);
  await db.query(`INSERT INTO daily_summaries (user_id, day, domain, source_ids) VALUES ($1, '2026-11-01', 'own_words', $2::uuid[])`, [p.user, [e, e2]]);
  await db.query(`INSERT INTO daily_summaries (user_id, day, domain, source_ids) VALUES ($1, '2026-11-01', 'calendar', '{}')`, [p.user]);

  const report = await forget(p.user, e);
  assert.equal(report.deleted.inferences, 1);
  assert.equal(await count(`identity_inferences WHERE id = $1`, [onlyE]), 0, 'an inference left with no support is gone');
  const kept = await db.query<{ ids: string[] }>(`SELECT supporting_raw_content_ids AS ids FROM identity_inferences WHERE id = $1`, [both]);
  assert.deepEqual(kept.rows[0]!.ids, [e2], 'the entry is removed from the other inference');
  assert.equal(await count(`actions WHERE id = $1`, [proposed]), 0, 'an action proposed from the entry, not yet done, goes');
  const kept2 = await db.query<{ origin: string | null; status: string; preview: string; params: unknown; result: unknown; action_class: string }>(
    `SELECT origin_raw_content_id AS origin, status, preview, params, result, action_class FROM actions WHERE id = $1`, [done]);
  assert.equal(kept2.rows[0]!.origin, null, 'a done action keeps its ledger line, unlinked');
  assert.equal(kept2.rows[0]!.status, 'done');
  assert.equal(kept2.rows[0]!.action_class, 'draft_reply');
  assert.equal(kept2.rows[0]!.preview, '', 'its preview was the entry\'s words');
  assert.deepEqual(kept2.rows[0]!.params, {}, 'its params carried the entry\'s words');
  assert.deepEqual(kept2.rows[0]!.result, { forgotten: true }, 'result.draft carried the preview');
  assert.ok(!JSON.stringify(kept2.rows).includes('marathon'), 'no word of the entry on the kept row');
  const other = await db.query<{ preview: string; result: unknown }>(`SELECT preview, result FROM actions WHERE id = $1`, [untouched]);
  assert.equal(other.rows[0]!.preview, 'a preview', 'an action from another entry is untouched');
  assert.equal(await count(`pipeline_run_traces WHERE id = $1`, [ingestTrace]), 0, 'an ingest trace naming the entry held prose built from it');
  assert.equal(await count(`pipeline_run_traces WHERE id IN ($1, $2)`, [otherIngest, podcastTrace]), 2, 'other traces stay');
  assert.equal(await count(`reference_items WHERE raw_content_id = $1`, [e]), 0);
  assert.equal(await count(`daily_summaries WHERE user_id = $1 AND domain = 'own_words'`, [p.user]), 0, 'the day summary is rebuilt next run');
  assert.equal(await count(`daily_summaries WHERE user_id = $1 AND domain = 'calendar'`, [p.user]), 1);
});

// ── goals the bridge made from the entry (156, BR.goals-bridge) ──────────────

test('goals keyed to a deleted fact or to the forgotten onboarding profile go (with their words and embedding); the step is guarded on 156', async () => {
  const p = await person();
  // Before 156: no origin_key column. The function must run without planning the goals step.
  await db.exec(`DROP INDEX IF EXISTS idx_goals_user_origin_key; ALTER TABLE goals DROP COLUMN IF EXISTS origin_key`);
  const e0 = await p.item('before the bridge');
  await p.fact([{ raw_content_id: e0, excerpt: 'before the bridge' }]);
  const r0 = await forget(p.user, e0);
  assert.deepEqual([r0.forgotten, r0.deleted.facts, r0.deleted.goals], [true, 1, 0], 'works with no origin_key column');

  // As 156 adds it (idempotent once #152 is merged and the migration runs here).
  await db.exec(`ALTER TABLE goals ADD COLUMN IF NOT EXISTS origin_key TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_goals_user_origin_key ON goals(user_id, origin_key) WHERE origin_key IS NOT NULL`);
  const e = await p.item('I want to run a marathon');
  const e2 = await p.item('I want to read more');
  const f1 = await p.fact([{ raw_content_id: e, excerpt: 'run a marathon' }]);
  const f2 = await p.fact([{ raw_content_id: e2, excerpt: 'read more' }]);
  const goal = (title: string, key: string | null) => one(`INSERT INTO goals (user_id, title, origin_key) VALUES ($1, $2, $3) RETURNING id`, [p.user, title, key]);
  const fromF1 = await goal('run a marathon', `fact:${f1}`);
  const fromF2 = await goal('read more', `fact:${f2}`);
  const legacy = await goal('a goal the backend made', null);
  const onboarding = await goal('get fit', 'onboarding:abc123');
  const candidate = await one(`INSERT INTO goal_candidates (user_id, title, reasoning, status, accepted_as_goal_id) VALUES ($1, 'c', 'r', 'accepted', $2) RETURNING id`, [p.user, fromF1]);

  const report = await forget(p.user, e);
  assert.equal(report.deleted.facts, 1);
  assert.equal(report.deleted.goals, 1, 'the goal keyed to F1');
  assert.equal(await count(`goals WHERE id = $1`, [fromF1]), 0, 'its title held the entry\'s words');
  assert.equal(await count(`goals WHERE id IN ($1, $2, $3)`, [fromF2, legacy, onboarding]), 3, 'other goals stay');
  const c = await db.query<{ accepted: string | null; status: string }>(`SELECT accepted_as_goal_id AS accepted, status FROM goal_candidates WHERE id = $1`, [candidate]);
  assert.deepEqual(c.rows, [{ accepted: null, status: 'accepted' }], 'the candidate accepted as it is unlinked, not deleted');

  // The onboarding profile row: the goals bridged from its answers go with it.
  const profile = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'onboarding_profile', '{"goals": "get fit"}') RETURNING id`, [p.user]);
  const r2 = await forget(p.user, profile);
  assert.equal(r2.deleted.goals, 1);
  assert.equal(await count(`goals WHERE id = $1`, [onboarding]), 0);
  assert.equal(await count(`goals WHERE id IN ($1, $2)`, [fromF2, legacy]), 2);
});

// ── (b) no cross-person deletion, no existence oracle ────────────────────────

test("(b) person B forgetting A's entry changes nothing of A's and answers like an absent row", async () => {
  const alice = await person(), bob = await person();
  const e = await alice.item('mine');
  const f = await alice.fact([{ raw_content_id: e, excerpt: 'mine' }]);
  await alice.answer(14, [{ assertion_id: f }]);
  await alice.turn('person', 'mine', e, '2026-11-01T09:00:00Z');
  const before = await snapshot(alice.user);
  const asBob = await forget(bob.user, e);
  const absent = await forget(bob.user, '00000000-0000-4000-8000-000000000000');
  assert.deepEqual(asBob, absent, "someone else's row answers exactly like a row that never existed");
  assert.equal(asBob.alreadyGone, true);
  assert.deepEqual(await snapshot(alice.user), before);
});

// ── (c) idempotent ───────────────────────────────────────────────────────────

test('(c) forgetting twice: the second call says already gone, zeros, no error', async () => {
  const p = await person();
  const e = await p.item('twice');
  await p.fact([{ raw_content_id: e, excerpt: 'twice' }]);
  const first = await forget(p.user, e);
  assert.equal(first.alreadyGone, false);
  const second = await forget(p.user, e);
  assert.deepEqual(second, {
    forgotten: true, alreadyGone: true, weakened: 0, failedSteps: [],
    deleted: { facts: 0, answers: 0, patterns: 0, whys: 0, turns: 0, inferences: 0, goals: 0, files: 0 },
  });
});

// ── (d) all or nothing ───────────────────────────────────────────────────────

test('(d) a failure after the claim deletes leaves every row in place', async () => {
  const p = await person();
  const e = await p.item('all or nothing');
  const f = await p.fact([{ raw_content_id: e, excerpt: 'all or nothing' }]);
  const pat = await p.pattern([f]);
  const a = await p.answer(15, [{ raw_content_id: e, excerpt: 'all or nothing' }]);
  await p.turn('person', 'all or nothing', e, '2026-11-01T09:00:00Z');
  const before = await snapshot(p.user);
  await db.exec(`
    CREATE OR REPLACE FUNCTION fail_raw_delete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'forced failure'; END $$;
    CREATE TRIGGER t_fail_raw_delete BEFORE DELETE ON raw_content FOR EACH ROW EXECUTE FUNCTION fail_raw_delete();`);
  try {
    await assert.rejects(forget(p.user, e));
  } finally {
    await db.exec('DROP TRIGGER t_fail_raw_delete ON raw_content; DROP FUNCTION fail_raw_delete();');
  }
  assert.deepEqual(await snapshot(p.user), before);
  assert.equal(await count(`assertions WHERE id = $1 AND status = 'active'`, [f]), 1);
  assert.equal(await count(`behavior_patterns WHERE id = $1`, [pat]), 1);
  assert.equal(await count(`question_answers WHERE id = $1`, [a]), 1);
});

// ── stale plan: the plan is made outside the transaction ─────────────────────

test('stale plan: two plans made before either applies: the second is refused (40001), and the re-plan never leaves F2 an orphan', async () => {
  const p = await person();
  const e = await p.item('E');
  const e2 = await p.item('E2');
  const f1 = await p.fact([{ raw_content_id: e, excerpt: 'E' }]);
  const f2 = await p.fact([{ raw_content_id: e, excerpt: 'E' }, { raw_content_id: e2, excerpt: 'E2' }]);
  const f3 = await p.fact([{ raw_content_id: e2, excerpt: 'E2' }]);
  const edges = await currentEdges(p.user, supabase), inactive = await inactiveClaims(p.user, supabase);
  const plan1 = planForget(e, edges, inactive), plan2 = planForget(e2, edges, inactive);
  assert.deepEqual(plan1.weaken.facts, [f2]);
  assert.deepEqual(plan2.weaken.facts, [f2], 'both plans only weaken F2');

  const first = await rpc(p.user, e, plan1);
  assert.equal(first.error, null);
  assert.equal(await count(`assertions WHERE id = $1`, [f1]), 0);

  const second = await rpc(p.user, e2, plan2);
  assert.equal(second.error?.code, '40001', 'F2 would be left with no evidence: the stale plan is refused');
  assert.equal(await count(`raw_content WHERE id = $1`, [e2]), 1, 'nothing of the refused plan was written');
  assert.equal(await count(`assertions WHERE id IN ($1, $2)`, [f2, f3]), 2);
  assert.equal(await count(`assertion_evidence WHERE assertion_id = $1`, [f2]), 1);

  logs.length = 0;
  const report = await forget(p.user, e2);
  assert.equal(report.deleted.facts, 2, 'F2 (now only E2) and F3');
  assert.equal(await count(`assertions a WHERE a.user_id = $1 AND NOT EXISTS (SELECT 1 FROM assertion_evidence x WHERE x.assertion_id = a.id)`, [p.user]), 0, 'no claim keeps its words with no evidence');
  assert.ok(!logs.some((l) => l.includes('stale')), 'a fresh plan is not stale');
});

test('stale plan: a fact written from the entry after the plan was read is refused; forgetEntry re-plans once and deletes it too', async () => {
  const p = await person();
  const e = await p.item('late');
  const f1 = await p.fact([{ raw_content_id: e, excerpt: 'late' }]);
  let calls = 0;
  let late = '';
  const db = asDeps({
    from: fake().from,
    rpc: async (fn, args) => {
      // Between the plan and the apply: a cook run writes one more fact from the entry.
      if (++calls === 1) late = await p.fact([{ raw_content_id: e, excerpt: 'late, again' }]);
      return fake().rpc(fn, args);
    },
  });
  logs.length = 0;
  const report = await forget(p.user, e, { ...deps(), db });
  assert.equal(calls, 2, 'refused once, re-planned once');
  assert.equal(report.forgotten, true);
  assert.equal(report.deleted.facts, 2);
  assert.equal(await count(`assertions WHERE id IN ($1, $2)`, [f1, late]), 0, 'the late fact went with the entry');
  assert.ok(logs.some((l) => l.includes('plan stale')));
  assert.ok(!logs.some((l) => l.includes(late) || l.includes('late')), 'the log carries no id and no text');
});

test('stale plan: refused twice, forgetEntry gives up with 40001 and nothing was written', async () => {
  const p = await person();
  const e = await p.item('always late');
  const f1 = await p.fact([{ raw_content_id: e, excerpt: 'always late' }]);
  let calls = 0;
  const db = asDeps({
    from: fake().from,
    rpc: async (fn, args) => {
      calls++;
      await p.fact([{ raw_content_id: e, excerpt: `late ${calls}` }]);
      return fake().rpc(fn, args);
    },
  });
  await assert.rejects(forget(p.user, e, { ...deps(), db }), (err: Error) => err.message === 'forgetEntry: 40001');
  assert.equal(calls, 2, 'one retry, not a loop');
  assert.equal(await count(`raw_content WHERE id = $1`, [e]), 1);
  assert.equal(await count(`assertions WHERE id = $1`, [f1]), 1);
  assert.equal(await count(`assertions WHERE user_id = $1`, [p.user]), 3, 'every row still present');
});

test('stale plan: the plan must name every claim an edge from the entry reaches (pattern, why, answer), not only facts', async () => {
  const p = await person();
  const e = await p.item('reach');
  const f1 = await p.fact([{ raw_content_id: e, excerpt: 'reach' }]);
  const pat = await p.pattern([f1]);
  const w = await p.why(pat, [f1]);
  const a = await p.answer(19, [{ assertion_id: f1 }]);
  const full = await freshPlan(p.user, e);
  assert.deepEqual(full.delete, { facts: [f1], patterns: [pat], whys: [w], answers: [a] });
  for (const bucket of ['patterns', 'whys', 'answers'] as const) {
    const partial = { delete: { ...full.delete, [bucket]: [] }, weaken: full.weaken };
    const r = await rpc(p.user, e, partial);
    assert.equal(r.error?.code, '40001', `a plan missing the ${bucket} is refused`);
  }
  const ok = await rpc(p.user, e, full);
  assert.equal(ok.error, null);
});

// ── (b) every statement scoped to p_user ─────────────────────────────────────

test("(b) forget_entry scopes every statement to p_user: a plan naming another person's rows changes nothing of theirs", async () => {
  const alice = await person(), bob = await person();
  const eb = await bob.item("bob's entry");
  const fb = await bob.fact([{ raw_content_id: eb, excerpt: "bob's entry" }]);

  // Alice's own claims, and Alice's rows that point at Bob's entry id (no FK stops a cross-person id).
  const ea = await alice.item("alice's entry");
  const fa = await alice.fact([{ raw_content_id: ea, excerpt: "alice's entry" }]);
  const pa = await alice.pattern([fa]);
  const wa = await alice.why(pa, [fa]);
  const aa = await alice.answer(20, [{ raw_content_id: ea, excerpt: "alice's entry" }]);
  const turnA = await alice.turn('person', 'alice', eb, '2026-11-01T09:00:00Z');
  const replyA = await alice.turn('companion', 'alice reply', null, '2026-11-01T09:00:00.001Z', [{ kind: 'raw_content', id: eb }, { kind: 'fact', id: fb }]);
  const infA = await alice.inference([eb]);
  const actA = await alice.action(eb, 'proposed');
  const doneA = await alice.action(eb, 'done');
  // (reference_items cascades from raw_content by FK (142), so a row of Alice's on Bob's entry would go with it regardless: hers points at her own.)
  await db.query(`INSERT INTO reference_items (user_id, raw_content_id, url) VALUES ($1, $2, 'https://example.com/a')`, [alice.user, ea]);
  await db.query(`INSERT INTO daily_summaries (user_id, day, domain, source_ids) VALUES ($1, '2026-11-01', 'own_words', $2::uuid[])`, [alice.user, [eb]]);
  await db.query(`INSERT INTO insight_units (user_id, raw_content_id, content, primary_category, insight_date) VALUES ($1, $2, 'c', 'cat', now())`, [alice.user, eb]);
  await db.query(`INSERT INTO pipeline_runs (user_id, run_type, raw_content_ids) VALUES ($1, 'full_pipeline', $2::uuid[])`, [alice.user, [eb]]);
  await alice.trace('ingest', { raw_content_ids: [eb] });
  const before = await snapshot(alice.user);
  // (origin_raw_content_id is SET NULL by 151's FK on the raw_content delete, for any person's row: the text fields are the probe.)
  const rowsBefore = await db.query(`SELECT preview, params, result FROM actions WHERE id = $1`, [doneA]);
  const infBefore = await db.query(`SELECT supporting_raw_content_ids FROM identity_inferences WHERE id = $1`, [infA]);

  const plan = { delete: { facts: [fb, fa], patterns: [pa], whys: [wa], answers: [aa] }, weaken: noIds() };
  const r = await rpc(bob.user, eb, plan);
  assert.equal(r.error, null);
  assert.equal((r.data as { already_gone: boolean; facts: number }).already_gone, false);
  assert.equal((r.data as { facts: number }).facts, 1, "only Bob's fact");
  assert.equal(await count(`assertions WHERE id = $1`, [fb]), 0);

  assert.deepEqual(await snapshot(alice.user), before, "no row of Alice's went");
  assert.equal(await count(`assertions WHERE id = $1 AND status = 'active'`, [fa]), 1);
  assert.equal(await count(`conversation_turns WHERE id IN ($1, $2)`, [turnA, replyA]), 2);
  assert.equal(await count(`actions WHERE id = $1`, [actA]), 1);
  assert.deepEqual((await db.query(`SELECT preview, params, result FROM actions WHERE id = $1`, [doneA])).rows, rowsBefore.rows, "Alice's done action is not scrubbed");
  assert.deepEqual((await db.query(`SELECT supporting_raw_content_ids FROM identity_inferences WHERE id = $1`, [infA])).rows, infBefore.rows);
  assert.deepEqual((await db.query<{ ids: string[] }>(`SELECT raw_content_ids AS ids FROM pipeline_runs WHERE user_id = $1`, [alice.user])).rows[0]!.ids, [eb]);
});

// ── (e) no resurrection ──────────────────────────────────────────────────────

test('(e) after forgetting, a writer citing the entry writes nothing', async () => {
  const p = await person();
  const e = await p.item('forgotten words');
  await forget(p.user, e);
  const factsBefore = await count(`assertions WHERE user_id = $1`, [p.user]);
  await assert.rejects(p.fact([{ raw_content_id: e, excerpt: 'forgotten words' }]), (err: { code?: string }) => err.code === '42501');
  assert.equal(await count(`assertions WHERE user_id = $1`, [p.user]), factsBefore, 'write_fact wrote no claim');
  await assert.rejects(p.answer(16, [{ raw_content_id: e, excerpt: 'forgotten words' }]), (err: { code?: string }) => err.code === '42501');
  assert.equal(await count(`question_answers WHERE user_id = $1`, [p.user]), 0, 'record_answer wrote no claim');
  assert.equal(await count(`answer_evidence WHERE user_id = $1`, [p.user]), 0);
});

// ── (f) schema sweep ─────────────────────────────────────────────────────────

test('(f) every table that references raw_content is handled by forget_entry or kept by rule', async () => {
  const { rows } = await db.query<{ t: string }>(`
    SELECT DISTINCT c.conrelid::regclass::text AS t
      FROM pg_constraint c
     WHERE c.contype = 'f' AND c.confrelid = 'public.raw_content'::regclass
    UNION
    SELECT c.table_name
      FROM information_schema.columns c
      JOIN information_schema.tables t USING (table_schema, table_name)
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
       AND (c.column_name LIKE '%raw_content_id%' OR c.column_name LIKE '%raw_content_ids%')`);
  const referencing = rows.map((r) => r.t.replace(/^public\./, '')).sort();
  assert.ok(referencing.length >= 8, `expected the known referencing tables, found ${referencing.length}`);
  const handled = new Set(HANDLED_ON_FORGET);
  const kept = new Set(Object.keys(KEPT_ON_FORGET));
  // A table may also go by itself: every foreign key it holds to raw_content or a claim table cascades (checked, not trusted).
  const cascades = new Set(Object.keys(GONE_BY_CASCADE));
  for (const [t, reason] of Object.entries(GONE_BY_CASCADE)) {
    assert.ok(reason.length > 10 && !handled.has(t) && !kept.has(t), `${t} needs a reason and one list only`);
    const { rows: fks } = await db.query<{ target: string; del: string }>(
      `SELECT c.confrelid::regclass::text AS target, c.confdeltype AS del FROM pg_constraint c
        WHERE c.contype = 'f' AND c.conrelid = ('public.' || $1)::regclass AND c.confrelid::regclass::text = ANY($2)`, [t, ['raw_content', ...CLAIM_TABLES]]);
    assert.ok(fks.some((f) => f.target === 'raw_content'), `${t} has no foreign key to raw_content`);
    for (const f of fks) {
      // goal_suggestions keeps an accepted yes when its item goes (review L1 of PR #177): the link is nulled and
      // a trigger deletes every row that is not accepted. Allowed only with that trigger really there.
      if (t === 'goal_suggestions' && f.target === 'raw_content' && f.del === 'n') {
        const { rows: trg } = await db.query(`SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.goal_suggestions'::regclass AND tgname = 'goal_suggestions_drop_unaccepted'`);
        assert.equal(trg.length, 1, 'goal_suggestions nulls its raw_content link only with the trigger that deletes unaccepted rows');
        continue;
      }
      assert.equal(f.del, 'c', `${t} -> ${f.target} must be ON DELETE CASCADE`);
    }
  }
  const unhandled = referencing.filter((t) => !handled.has(t) && !kept.has(t) && !cascades.has(t));
  assert.deepEqual(unhandled, [], `tables referencing raw_content that forget_entry neither handles nor keeps by rule: ${unhandled.join(', ')}`);
  for (const t of HANDLED_ON_FORGET) assert.ok(!kept.has(t), `${t} is both handled and kept`);
  // The handled list is not a promise on paper: the function body names every table in it.
  const { rows: [fn] } = await db.query<{ body: string }>(`SELECT pg_get_functiondef('forget_entry'::regproc) AS body`);
  for (const t of HANDLED_ON_FORGET) assert.ok(new RegExp(`\\b${t}\\b`).test(fn!.body), `forget_entry does not touch ${t}`);
  assert.ok(handled.has('raw_content'));
  for (const [t, reason] of Object.entries(KEPT_ON_FORGET)) assert.ok(reason.length > 10, `${t} needs a reason`);
  // References the sweep cannot see (jsonb, uuid[], un-keyed ids) are listed by hand; the function body names each column.
  for (const ref of SWEPT_BY_HAND) {
    const [table, column] = ref.split('.') as [string, string];
    assert.ok(handled.has(table), `${ref}: its table is not handled`);
    assert.ok(new RegExp(`\\b${column}\\b`).test(fn!.body), `forget_entry does not touch ${ref}`);
  }
  // The prose tables the scope's rule does not cover are kept, with the question carried to the founder.
  assert.ok(kept.has('user_understanding') && /BR\.forget-mark/.test(KEPT_ON_FORGET.user_understanding!), 'user_understanding is marked, not deleted (159)');
  assert.ok(kept.has('goal_candidates') && /founder question/.test(KEPT_ON_FORGET.goal_candidates!), 'goal_candidates is neither kept with the founder question nor handled');
});

test('(f, security sweep P2) tables derived by evidence links, not only by foreign keys to raw_content, are handled or kept by rule', async () => {
  // (1) a jsonb / uuid[] column that holds the ids something rests on;
  const { rows: linkCols } = await db.query<{ t: string }>(`
    SELECT DISTINCT c.table_name AS t FROM information_schema.columns c
      JOIN information_schema.tables t USING (table_schema, table_name)
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.data_type IN ('jsonb', 'ARRAY')
       AND c.column_name ~ '(support|used|evidence|source_ids|cites|raw_content_ids|assertion_ids|observation_ids|insight_ids)'`);
  // (2) a table a claim table references (an entity a fact names, built with it), and (3) a table that keeps
  // a non-cascading reference to a claim (it outlives the claim).
  const { rows: fks } = await db.query<{ a: string; b: string; del: string }>(`
    SELECT c.conrelid::regclass::text AS a, c.confrelid::regclass::text AS b, c.confdeltype::text AS del FROM pg_constraint c WHERE c.contype = 'f'`);
  const bare = (t: string) => t.replace(/^public\./, '');
  const claims = new Set(CLAIM_TABLES);
  const derived = new Set<string>(linkCols.map((r) => r.t));
  for (const f of fks) {
    if (claims.has(bare(f.a))) derived.add(bare(f.b));
    if (claims.has(bare(f.b)) && f.del !== 'c') derived.add(bare(f.a));
  }
  for (const c of claims) derived.add(c);
  const handled = new Set(HANDLED_ON_FORGET), kept = new Set(Object.keys(KEPT_ON_FORGET)), linked = new Set(Object.keys(LINKED_NOT_DERIVED));
  const unclassified = [...derived].filter((t) => !handled.has(t) && !kept.has(t) && !linked.has(t)).sort();
  assert.deepEqual(unclassified, [], `derived by an evidence link but neither handled, kept by rule nor listed as not derived: ${unclassified.join(', ')}`);
  for (const t of ['entities', 'entity_aliases', 'hypotheses']) assert.ok(handled.has(t), `${t} is handled (security sweep P2)`);
  for (const [t, reason] of Object.entries(LINKED_NOT_DERIVED)) assert.ok(reason.length > 10 && !handled.has(t), `${t} needs a reason`);
  // A future table with an evidence column is caught too.
  await db.exec(`CREATE TABLE forget_link_probe (id serial PRIMARY KEY, user_id uuid, supports jsonb)`);
  try {
    const { rows } = await db.query<{ t: string }>(`SELECT DISTINCT table_name AS t FROM information_schema.columns WHERE table_schema = 'public' AND data_type = 'jsonb' AND column_name ~ 'support'`);
    assert.ok(rows.some((r) => r.t === 'forget_link_probe'));
  } finally {
    await db.exec('DROP TABLE forget_link_probe');
  }
});

test('(f) a future table referencing raw_content fails the sweep until it is handled', async () => {
  await db.exec(`CREATE TABLE forget_sweep_probe (id serial PRIMARY KEY, raw_content_id uuid REFERENCES raw_content(id))`);
  try {
    const { rows } = await db.query<{ t: string }>(`
      SELECT DISTINCT c.conrelid::regclass::text AS t FROM pg_constraint c
       WHERE c.contype = 'f' AND c.confrelid = 'public.raw_content'::regclass`);
    const names = rows.map((r) => r.t.replace(/^public\./, ''));
    assert.ok(names.includes('forget_sweep_probe'), 'the sweep sees a new referencing table');
    assert.ok(!HANDLED_ON_FORGET.includes('forget_sweep_probe') && !(('forget_sweep_probe') in KEPT_ON_FORGET));
  } finally {
    await db.exec('DROP TABLE forget_sweep_probe');
  }
});

// ── (g) counts only ──────────────────────────────────────────────────────────

test('(g) the report carries counts only: no text, no ids', async () => {
  const p = await person();
  const e = await p.item('a secret sentence');
  await p.fact([{ raw_content_id: e, excerpt: 'a secret sentence' }]);
  logs.length = 0;
  const report = await forget(p.user, e);
  assert.deepEqual(Object.keys(report).sort(), ['alreadyGone', 'deleted', 'failedSteps', 'forgotten', 'weakened']);
  assert.deepEqual(Object.keys(report.deleted).sort(), ['answers', 'facts', 'files', 'goals', 'inferences', 'patterns', 'turns', 'whys']);
  for (const v of Object.values(report.deleted)) assert.equal(typeof v, 'number');
  assert.equal(typeof report.weakened, 'number');
  assert.equal(typeof report.forgotten, 'boolean');
  assert.equal(typeof report.alreadyGone, 'boolean');
  const text = JSON.stringify(report) + logs.join('\n');
  assert.ok(!text.includes('secret'), 'no content');
  assert.ok(!text.includes(e), 'no entry id');
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(JSON.stringify(report)), 'no ids in the report');
});

// ── files ────────────────────────────────────────────────────────────────────

test('a stored file the row names is removed under the person\'s own prefix; a storage failure answers failedSteps and deletes no row', async () => {
  const p = await person();
  const path = `${p.user}/voice/${key()}.m4a`;
  const e = await p.item('(voice)', { storage_bucket: 'integration-media', storage_path: path });
  const other = await p.item('(voice, not mine)', { storage_bucket: 'integration-media', storage_path: `someone-else/voice/x.m4a` });

  const down = fakeStorage({ fail: true });
  const failed = await forget(p.user, e, deps(down.storage));
  assert.equal(failed.forgotten, false);
  assert.deepEqual(failed.failedSteps, ['files']);
  assert.equal(await count(`raw_content WHERE id = $1`, [e]), 1, 'nothing in the database went');

  const up = fakeStorage();
  const ok = await forget(p.user, e, deps(up.storage));
  assert.equal(ok.forgotten, true);
  assert.equal(ok.deleted.files, 1);
  assert.deepEqual(up.removed, [{ bucket: 'integration-media', paths: [path] }]);
  assert.equal(await count(`raw_content WHERE id = $1`, [e]), 0);

  const skipped = fakeStorage();
  const r2 = await forget(p.user, other, deps(skipped.storage));
  assert.equal(r2.forgotten, true);
  assert.equal(r2.deleted.files, 0, 'a path outside the person\'s folder is never removed');
  assert.deepEqual(skipped.removed, []);
});

// ── the plan is pure ─────────────────────────────────────────────────────────

test('planForget: claims supported only through the entry are deleted; the rest lose only those edges', () => {
  const E = { kind: 'raw_content' as const, id: 'E' }, E2 = { kind: 'raw_content' as const, id: 'E2' };
  const f1 = { kind: 'fact' as const, id: 'f1' }, f2 = { kind: 'fact' as const, id: 'f2' }, pat = { kind: 'pattern' as const, id: 'p' };
  const edges = [
    { claim: f1, evidence: E, role: 'supports' },
    { claim: f2, evidence: E, role: 'supports' }, { claim: f2, evidence: E2, role: 'supports' },
    { claim: pat, evidence: f1, role: 'supports' }, { claim: pat, evidence: f2, role: 'supports' },
  ];
  const plan = planForget('E', edges, new Set());
  assert.deepEqual(plan.delete, { facts: ['f1'], patterns: [], whys: [], answers: [] });
  assert.deepEqual(plan.weaken, { facts: ['f2'], patterns: ['p'], whys: [], answers: [] });
});

// ── the door ─────────────────────────────────────────────────────────────────

let server: Server;
let base: string;
const calls: Array<[string, string]> = [];
const reasons: Array<string | undefined> = [];
let next: ForgetReport;
before(async () => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
  const app = express();
  app.use(express.json());
  app.use('/users', requireInternalSecret, makeUsersRouter({
    forgetEntry: async (userId, rawId, reason) => { calls.push([userId, rawId]); reasons.push(reason); return next; },
  }));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const USER = '6f1c2b8e-3d4a-4e5f-9a0b-1c2d3e4f5a6b';
const RAW = '0a1b2c3d-4e5f-4a6b-8c7d-9e8f7a6b5c4d';
const zeros = { facts: 0, answers: 0, patterns: 0, whys: 0, turns: 0, inferences: 0, goals: 0, files: 0 };
const post = async (path: string, body: unknown, secret: string | null = 'test-secret') => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (secret !== null) headers['x-internal-secret'] = secret;
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

test('the door refuses a caller without the internal secret', async () => {
  calls.length = 0;
  assert.equal((await post(`/users/${USER}/entries/${RAW}/forget`, { confirm: 'forget' }, null)).status, 401);
  assert.equal((await post(`/users/${USER}/entries/${RAW}/forget`, { confirm: 'forget' }, 'wrong')).status, 401);
  assert.deepEqual(calls, []);
});

test('the door refuses a bad uuid or a missing confirm', async () => {
  calls.length = 0;
  assert.equal((await post(`/users/${USER}/entries/${RAW}/forget`, {})).status, 400);
  assert.equal((await post(`/users/${USER}/entries/${RAW}/forget`, { confirm: 'delete' })).status, 400);
  assert.equal((await post(`/users/not-a-uuid/entries/${RAW}/forget`, { confirm: 'forget' })).status, 400);
  assert.equal((await post(`/users/${USER}/entries/not-a-uuid/forget`, { confirm: 'forget' })).status, 400);
  assert.deepEqual(calls, []);
});

test('the door answers 200 with counts, and 500 with failedSteps when the files did not go', async () => {
  calls.length = 0;
  next = { forgotten: true, alreadyGone: false, deleted: { ...zeros, facts: 2 }, weakened: 1, failedSteps: [] };
  const ok = await post(`/users/${USER}/entries/${RAW}/forget`, { confirm: 'forget' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { forgotten: true, alreadyGone: false, deleted: { ...zeros, facts: 2 }, weakened: 1 });
  assert.deepEqual(calls, [[USER, RAW]]);
  next = { forgotten: false, alreadyGone: false, deleted: zeros, weakened: 0, failedSteps: ['files'] };
  const failed = await post(`/users/${USER}/entries/${RAW}/forget`, { confirm: 'forget' });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body.failedSteps, ['files']);
});

// ── goal_reads (158): a read is prose a model wrote from the evidence ───────────

async function seedRead(user: string, evidenceIds: string[], words: string, checked = false) {
  return one(
    `INSERT INTO goal_reads (user_id, version, run_key, model, evidence_ids, read, checked, checked_at)
     VALUES ($1, 1 + (SELECT count(*)::int FROM goal_reads WHERE user_id = $1 AND goal_id IS NULL), 'k', 'm', $2::jsonb, $3::jsonb, $4::jsonb, $5) RETURNING id`,
    [user, JSON.stringify(evidenceIds), JSON.stringify({ v: 2, lines: { wants: { text: words, cites: [] } }, guesses: [] }),
      checked ? JSON.stringify({ lines: { wants: { text: words } } }) : null, checked ? new Date().toISOString() : null]);
}

test('(goal_reads) forgetting an entry removes the person\'s reads, checked or not, even when the read cites nothing from it; other people\'s reads stay', async () => {
  const p = await person();
  const other = await person();
  const e = await p.item('I keep avoiding the long run');
  const f = await p.fact([{ raw_content_id: e, excerpt: 'avoiding the long run' }]);
  // The read repeats the entry's words but cites an unrelated id and not the fact: the link is unreliable, so every read goes.
  await seedRead(p.user, [`fact:${f}`], 'you keep avoiding the long run');
  await seedRead(p.user, ['fact:unrelated'], 'you keep avoiding the long run', true);
  await seedRead(other.user, ['fact:x'], 'someone else, untouched');

  const report = await forget(p.user, e);
  assert.equal(report.forgotten, true);
  assert.equal(await count(`goal_reads WHERE user_id = $1`, [p.user]), 0, 'no read of the person survives');
  assert.equal(await count(`goal_reads WHERE read::text LIKE '%long run%'`, []), 0, 'no stored read keeps the words');
  assert.equal(await count(`goal_reads WHERE user_id = $1`, [other.user]), 1, 'another person\'s read is untouched');
  assert.ok(logs.some((l) => l.includes(`user=${p.user}`) && l.includes('reads=2')), 'the count (not the words) is logged');
});

test('(goal_reads) forgetting an id that is absent or another person\'s deletes no read (no oracle, no collateral)', async () => {
  const p = await person();
  const q = await person();
  const theirs = await q.item('theirs');
  await seedRead(p.user, ['fact:a'], 'kept');
  assert.equal((await forget(p.user, theirs)).alreadyGone, true);
  assert.equal((await forget(p.user, '00000000-0000-4000-8000-000000000000')).alreadyGone, true);
  assert.equal(await count(`goal_reads WHERE user_id = $1`, [p.user]), 1);
  assert.equal(await count(`raw_content WHERE id = $1`, [theirs]), 1);
});

test('(goal_reads) the read goes in the same transaction: a failure after it rolls the read back with everything else', async () => {
  const p = await person();
  const e = await p.item('words to forget');
  await seedRead(p.user, ['fact:a'], 'words to forget');
  await db.exec(`CREATE FUNCTION boom_raw() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$;
                 CREATE TRIGGER boom_raw BEFORE DELETE ON raw_content FOR EACH ROW EXECUTE FUNCTION boom_raw()`);
  try {
    await assert.rejects(forget(p.user, e));
  } finally {
    await db.exec(`DROP TRIGGER boom_raw ON raw_content; DROP FUNCTION boom_raw()`);
  }
  assert.equal(await count(`goal_reads WHERE user_id = $1`, [p.user]), 1, 'all or nothing: the read is back with the entry');
  assert.equal(await count(`raw_content WHERE id = $1`, [e]), 1);
  assert.equal((await forget(p.user, e)).forgotten, true);
  assert.equal(await count(`goal_reads WHERE user_id = $1`, [p.user]), 0);
});

test('(goal_reads) deleting the whole person (account delete) leaves no read', async () => {
  const p = await person();
  await seedRead(p.user, ['fact:a'], 'all gone');
  await db.query(`DELETE FROM users WHERE id = $1`, [p.user]);
  assert.equal(await count(`goal_reads WHERE user_id = $1`, [p.user]), 0);
});

test('(F265) the door passes the tombstone reason; none named is the default; an unknown one is a 400', async () => {
  calls.length = 0; reasons.length = 0;
  next = { forgotten: true, alreadyGone: false, deleted: { ...zeros }, weakened: 0, failedSteps: [] };
  assert.equal((await post(`/users/${USER}/entries/${RAW}/forget`, { confirm: 'forget' })).status, 200);
  assert.equal((await post(`/users/${USER}/entries/${RAW}/forget`, { confirm: 'forget', reason: 'user_said_wrong' })).status, 200);
  assert.equal((await post(`/users/${USER}/entries/${RAW}/forget`, { confirm: 'forget', reason: 'because I said so' })).status, 400);
  assert.deepEqual(reasons, [undefined, 'user_said_wrong']);
});
