/**
 * 1P review H1 (f288): a journal entry's words go to POST /conversation for Retro's reply. The brain
 * used to save them again as its own raw_content row, with the turns stamped by that copy, so deleting
 * the entry left the copy, the reply and anything learned from them. Now the backend names the entry
 * (rawContentId) and the brain reuses it: deleting the entry leaves nothing of it here.
 *
 * Same shape as batch/T-threads' BR1 (rawContentId, NotTheirEntryError, the stamp on the reply).
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { converse, NotTheirEntryError } from '../src/conversation/reply';
import { makeConversationRouter } from '../src/routes/conversation';
import { forgetEntry, type ForgetDeps } from '../src/forget/entry';
import { FORGOTTEN_REASON } from '../src/forget/marks';
import type { UnderstandingContract } from '../src/understanding/read';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

const u = { inputTokens: 1, outputTokens: 1 };
const now = new Date('2026-11-15T18:00:00Z');
const WORDS = 'dentist at 3 today, dreading it';
const REPLY = 'That makes three Saturdays after a late Friday.';
const contract = {
  userId: 'u', asOf: '2026-11-15', silent: [], goals: [], whys: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] }, answers: [],
  patterns: [{ kind: 'pattern', id: 'p1', label: 'Skips the Saturday run after a late Friday', confidence: 0.8, instances: 3, firstSeenAt: null, lastSeenAt: null, trajectory: null, trajectoryDetail: null, register: 'stated' }],
} as unknown as UnderstandingContract;
const allSupported = async (_s: string, p: string) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u });
const replying = async () => ({ data: { intent: 'chat', sentences: [`${REPLY} [1]`] }, usage: u });

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
const count = async (sql: string, params: unknown[]) => Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]!.n);
/** The entry as the backend stores it (POST /v2/entries, app migration 022). */
const entry = (user: string) => one(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, 'journal_entry', $2, '{"client_entry_id":"00000000-0000-4000-8000-000000000901"}'::jsonb) RETURNING id`, [user, WORDS]);

async function asServiceRole<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('SET ROLE service_role');
  try {
    return await fn();
  } finally {
    await db.exec('RESET ROLE');
  }
}
const forgetDeps = (): ForgetDeps => ({
  db: supabase,
  storage: () => ({ remove: async (paths: string[]) => ({ data: paths.map((p) => ({ name: p })), error: null }) }),
  log: () => undefined,
}) as unknown as ForgetDeps;

test('H1: with the entry named, no copy is saved and both turns carry the entry id', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const r = await converse(user, WORDS, { now, contract, search: async () => [], guard: allSupported, model: replying, rawContentId: raw });
  assert.equal(r.reply, REPLY);
  assert.equal(await count('raw_content WHERE user_id = $1', [user]), 1, 'only the entry: no conversation copy');
  const turns = (await db.query<{ role: string; raw_content_id: string | null }>(`SELECT role, raw_content_id FROM conversation_turns WHERE user_id = $1 ORDER BY created_at`, [user])).rows;
  assert.deepEqual(turns, [{ role: 'person', raw_content_id: raw }, { role: 'companion', raw_content_id: raw }]);
});

test('H1, the dialog\'s promise: write, get a reply, delete; nothing from that entry remains in the brain', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  // An unrelated earlier reply of the same person stays (forget takes only this entry's).
  await db.query(`INSERT INTO conversation_turns (user_id, role, text, created_at) VALUES ($1, 'person', 'an older note', $2), ($1, 'companion', 'an older reply', $3)`,
    [user, new Date(now.getTime() - 3600e3).toISOString(), new Date(now.getTime() - 3600e3 + 1).toISOString()]);
  await converse(user, WORDS, { now, contract, search: async () => [], guard: allSupported, model: replying, rawContentId: raw });

  const report = await asServiceRole(() => forgetEntry(user, raw, forgetDeps()));
  assert.equal(report.forgotten, true);

  assert.equal(await count('raw_content WHERE user_id = $1 AND content = $2', [user, WORDS]), 0, 'no row holds the words');
  assert.equal(await count('conversation_turns WHERE user_id = $1 AND (text = $2 OR text = $3)', [user, WORDS, REPLY]), 0, 'neither their turn nor Retro\'s reply');
  assert.equal(await count('conversation_turns WHERE user_id = $1', [user]), 2, 'the older exchange stays');
});

test('H1 + F265/F279, the dialog\'s second line: "retro will remember you removed this": a mark (gist, time, reason) stays, never the words or the reply', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const GIST = 'dreads appointments the day before';
  const inf = await one(`INSERT INTO identity_inferences (user_id, content, domain, confidence_score, supporting_raw_content_ids) VALUES ($1, $2, 'self_concept', 0.7, $3::uuid[]) RETURNING id`, [user, GIST, [raw]]);
  await db.query(`INSERT INTO user_understanding (user_id, version, document, inference_ids_at_version, generation_notes) VALUES ($1, 1, '{"identity_core":"x"}'::jsonb, $2::uuid[], 'v1')`, [user, [inf]]);
  await converse(user, WORDS, { now, contract, search: async () => [], guard: allSupported, model: replying, rawContentId: raw });

  await asServiceRole(() => forgetEntry(user, raw, forgetDeps()));

  const doc = (await db.query<{ document: { forgotten?: Array<{ at: string; reason: string; claims: string[] }> } }>(
    `SELECT document FROM user_understanding WHERE user_id = $1 ORDER BY version DESC LIMIT 1`, [user])).rows[0]!.document;
  const marks = doc.forgotten ?? [];
  assert.equal(marks.length, 1, 'retro remembers that something was removed');
  assert.equal(marks[0]!.reason, FORGOTTEN_REASON);
  assert.ok(!Number.isNaN(Date.parse(marks[0]!.at)), 'and when');
  assert.deepEqual(marks[0]!.claims, [GIST], 'the gist of what it had learned, as one line');
  const everything = JSON.stringify(doc);
  assert.equal(everything.includes(WORDS), false, 'never the entry\'s words');
  assert.equal(everything.includes(REPLY), false, 'never the reply');
  assert.equal(await count('conversation_turns WHERE user_id = $1', [user]), 0);
  assert.equal(await count('raw_content WHERE user_id = $1', [user]), 0);
});

test('H1: another person\'s (or a deleted) entry id is refused before anything is written or asked', async () => {
  const alice = await insertUser(db);
  const bob = await insertUser(db);
  const hers = await entry(alice);
  let asked = 0;
  const model = async () => { asked += 1; return replying(); };
  await assert.rejects(converse(bob, WORDS, { now, contract, search: async () => [], guard: allSupported, model, rawContentId: hers }), NotTheirEntryError);
  await assert.rejects(converse(alice, WORDS, { now, contract, search: async () => [], guard: allSupported, model, rawContentId: '00000000-0000-4000-8000-0000000000ff' }), NotTheirEntryError);
  assert.equal(asked, 0);
  assert.equal(await count('raw_content WHERE user_id = $1', [bob]), 0);
  assert.equal(await count('conversation_turns WHERE user_id = ANY($1)', [[alice, bob]]), 0);
});

test('H1: an entry forgotten while the reply was written keeps no reply and says nothing', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const model = async () => {
    // The person deletes the entry while Retro is still writing.
    await asServiceRole(() => forgetEntry(user, raw, forgetDeps()));
    return replying();
  };
  const r = await converse(user, WORDS, { now, contract, search: async () => [], guard: allSupported, model, rawContentId: raw });
  assert.equal(r.reply, '', 'nothing is said about a deleted entry');
  assert.equal(await count('conversation_turns WHERE user_id = $1', [user]), 0, 'and no reply is kept');
});

test('H1: the route passes rawContentId through, refuses one that is not a uuid, and answers 400 for another person\'s entry', async () => {
  const seen: Array<{ rawContentId?: string }> = [];
  const app = express().use(express.json()).use('/conversation', makeConversationRouter({
    checkSpend: async () => ({ allowed: true }) as never,
    recordSpend: async () => undefined as never,
    converse: async (_u, _t, opts) => {
      seen.push({ ...(opts?.rawContentId ? { rawContentId: opts.rawContentId } : {}) });
      if (opts?.rawContentId === '00000000-0000-4000-8000-0000000000ee') throw new NotTheirEntryError();
      return { intent: 'chat', reply: '', cut: [], used: [], usage: u, cost: [] };
    },
  }));
  const server = app.listen(0);
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/conversation`;
    const post = (body: unknown) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const ID = '00000000-0000-4000-8000-000000000101';
    assert.equal((await post({ userId: 'u1', text: 'hi', rawContentId: ID })).status, 200);
    assert.equal((await post({ userId: 'u1', text: 'hi' })).status, 200);
    assert.equal((await post({ userId: 'u1', text: 'hi', rawContentId: 'not-a-uuid' })).status, 400);
    assert.equal((await post({ userId: 'u1', text: 'hi', rawContentId: '00000000-0000-4000-8000-0000000000ee' })).status, 400);
    assert.deepEqual(seen.slice(0, 2), [{ rawContentId: ID }, {}]);
  } finally {
    server.close();
  }
});
