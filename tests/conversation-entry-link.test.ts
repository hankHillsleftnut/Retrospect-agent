/**
 * 1P review H1 (f288): a journal entry's words go to POST /conversation for Retro's reply. The brain
 * used to save them again as its own raw_content row, with the turns stamped by that copy, so deleting
 * the entry left the copy, the reply and anything learned from them. Now the backend names the entry
 * (rawContentId) and the brain reuses it: deleting the entry leaves nothing of it here.
 *
 * App deletion tombstones and brain forget share the atomic entry/reply boundary (044/160/165).
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { converse, NotTheirEntryError, ConversationPersistenceError } from '../src/conversation/reply';
import { makeConversationRouter } from '../src/routes/conversation';
import { forgetEntry, type ForgetDeps } from '../src/forget/entry';
import type { CostLine } from '../src/pipelines/trace';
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
  await db.exec(`CREATE TABLE entry_tombstones (user_id uuid NOT NULL REFERENCES users(id), entry_id uuid NOT NULL, client_entry_id text, deleted_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, entry_id))`);
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
const count = async (sql: string, params: unknown[]) => Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]!.n);
/** The entry as the backend stores it (POST /v2/entries, app migration 022). */
async function contextFor(user: string): Promise<UnderstandingContract> {
  const id = await one(`INSERT INTO behavior_patterns (user_id, slug, label, grouping_key) VALUES ($1, 'late-friday', 'Skips the Saturday run after a late Friday', 'late-friday') RETURNING id`, [user]);
  return { ...contract, userId: user, patterns: [{ ...contract.patterns[0]!, id }] };
}
const entry = (user: string) => one(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, 'journal_entry', $2, jsonb_build_object('client_entry_id', gen_random_uuid()::text)) RETURNING id`, [user, WORDS]);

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
  const r = await converse(user, WORDS, { now, contract: await contextFor(user), search: async () => [], guard: allSupported, model: replying, rawContentId: raw });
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
  await converse(user, WORDS, { now, contract: await contextFor(user), search: async () => [], guard: allSupported, model: replying, rawContentId: raw });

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
  await converse(user, WORDS, { now, contract: await contextFor(user), search: async () => [], guard: allSupported, model: replying, rawContentId: raw });

  await asServiceRole(() => forgetEntry(user, raw, forgetDeps()));

  const doc = (await db.query<{ document: { forgotten?: Array<{ at: string; reason: string; claims: string[] }> } }>(
    `SELECT document FROM user_understanding WHERE user_id = $1 ORDER BY version DESC LIMIT 1`, [user])).rows[0]!.document;
  const marks = doc.forgotten ?? [];
  assert.equal(marks.length, 1, 'retro remembers that something was removed');
  assert.equal(marks[0]!.reason, 'user_deleted_entry');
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
  const r = await converse(user, WORDS, { now, contract: await contextFor(user), search: async () => [], guard: allSupported, model, rawContentId: raw });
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


test('H1: forget sweeps every stamped reply even without a person turn or a positional match', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  await db.query(`INSERT INTO conversation_turns (user_id, role, text, raw_content_id) VALUES ($1, 'companion', $2, $3)`, [user, REPLY, raw]);
  await asServiceRole(() => forgetEntry(user, raw, forgetDeps()));
  assert.equal(await count('conversation_turns WHERE user_id = $1', [user]), 0, 'the reply is deleted, not retained with a NULL foreign key');
});

test('H1: two successful linked replies at the same timestamp are both forgotten', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const options = { now, contract: await contextFor(user), search: async () => [], guard: allSupported, model: replying, rawContentId: raw };
  const replies = await Promise.all([converse(user, WORDS, options), converse(user, WORDS, options)]);
  assert.deepEqual(replies.map((r) => r.reply), [REPLY, REPLY]);
  await asServiceRole(() => forgetEntry(user, raw, forgetDeps()));
  assert.equal(await count('conversation_turns WHERE user_id = $1', [user]), 0, 'ties in the person-turn order cannot strand either companion');
});

test('H1: a tombstone refuses reuse while the raw entry still exists, including legacy entries', async () => {
  for (const legacy of [false, true]) {
    const user = await insertUser(db);
    const raw = await entry(user);
    if (legacy) await db.query(`UPDATE raw_content SET metadata = '{}' WHERE id = $1`, [raw]);
    await db.query(`INSERT INTO entry_tombstones (user_id, entry_id) VALUES ($1, $2)`, [user, raw]);
    let asked = 0;
    await assert.rejects(converse(user, WORDS, { now, contract, search: async () => [], guard: allSupported, model: async () => { asked++; return replying(); }, rawContentId: raw }), NotTheirEntryError);
    assert.equal(asked, 0);
    assert.equal(await count('conversation_turns WHERE user_id = $1', [user]), 0);
    assert.equal(await count('raw_content WHERE id = $1', [raw]), 1, 'the tombstone is effective before forget has removed the row');
  }
});

test('H1: a tombstone committed during generation suppresses the reply even before forget', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const r = await converse(user, WORDS, { now, contract: await contextFor(user), search: async () => [], guard: allSupported, rawContentId: raw, model: async () => {
    await db.query(`INSERT INTO entry_tombstones (user_id, entry_id) VALUES ($1, $2)`, [user, raw]);
    return replying();
  } });
  assert.equal(r.reply, '');
  assert.equal(await count("conversation_turns WHERE user_id = $1 AND role = 'companion'", [user]), 0);
});

test('H1: an ownership-read database failure is retryable, not a confirmed ownership refusal', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const real = supabaseOnPglite(db);
  const failure = { data: null, error: { code: '40001', message: 'ownership read temporarily unavailable' } };
  const client = {
    from: (table: string) => table === 'raw_content' ? { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => failure }) }) }) } : real.from(table),
    rpc: async (name: string, args: Record<string, unknown>) => name === 'conversation_entry_begin' ? failure : real.rpc(name, args),
  } as unknown as typeof supabase;
  let asked = 0;
  await assert.rejects(converse(user, WORDS, { db: client, now, contract, search: async () => [], model: async () => { asked++; return replying(); }, rawContentId: raw }), (err: Error) => err instanceof ConversationPersistenceError && err.code === '40001' && err.cost.length === 0);
  assert.equal(asked, 0);
  assert.equal(await count('conversation_turns WHERE user_id = $1', [user]), 0);
  const app = express().use(express.json()).use('/conversation', makeConversationRouter({
    checkSpend: async () => ({ allowed: true }) as never,
    recordSpend: async () => undefined as never,
    converse: (id, text, opts) => converse(id, text, { ...opts, db: client, now, contract, search: async () => [], model: replying }),
  }));
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/conversation`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: user, text: WORDS, rawContentId: raw }) });
    assert.equal(response.status, 500, "a database read failure cannot become the backend's permanent invalid_request");
  } finally {
    server.close();
  }
});

test('H1: a failed person insert aborts before model work and cannot leave an orphan reply', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  await db.exec(`CREATE FUNCTION fail_person_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.role = 'person' THEN RAISE EXCEPTION 'person insert temporarily unavailable' USING ERRCODE = '40001'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_person_insert BEFORE INSERT ON conversation_turns FOR EACH ROW EXECUTE FUNCTION fail_person_insert()`);
  let asked = 0;
  try {
    await assert.rejects(converse(user, WORDS, { now, contract: await contextFor(user), search: async () => [], guard: allSupported, model: async () => { asked++; return replying(); }, rawContentId: raw }), (err: Error) => err instanceof ConversationPersistenceError && err.code === '40001' && err.cost.length === 0);
    assert.equal(asked, 0);
    assert.equal(await count('conversation_turns WHERE user_id = $1', [user]), 0);
  } finally {
    await db.exec('DROP TRIGGER fail_person_insert ON conversation_turns; DROP FUNCTION fail_person_insert()');
  }
});

test('H1: a transient companion-save failure is not a successful silent reply', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  await db.exec(`CREATE FUNCTION fail_companion_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.role = 'companion' THEN RAISE EXCEPTION 'companion insert temporarily unavailable' USING ERRCODE = '40001'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_companion_insert BEFORE INSERT ON conversation_turns FOR EACH ROW EXECUTE FUNCTION fail_companion_insert()`);
  try {
    await assert.rejects(converse(user, WORDS, { now, contract: await contextFor(user), search: async () => [], guard: allSupported, model: replying, rawContentId: raw }), (err: Error) => err instanceof ConversationPersistenceError && err.code === '40001' && err.cost.length > 0);
    assert.equal(await count("conversation_turns WHERE user_id = $1 AND role = 'companion'", [user]), 0);
  } finally {
    await db.exec('DROP TRIGGER fail_companion_insert ON conversation_turns; DROP FUNCTION fail_companion_insert()');
  }
});


test('H1: earlier turns cite their real entry, so forgetting that entry also sweeps a later reply', async () => {
  const user = await insertUser(db);
  const earlier = await entry(user);
  const raw = await entry(user);
  await db.query(`INSERT INTO conversation_turns (user_id, role, text, raw_content_id, created_at) VALUES ($1, 'person', 'I stayed up late last Friday', $2, $3)`, [user, earlier, new Date(now.getTime() - 60000).toISOString()]);
  const r = await converse(user, WORDS, { now, contract: await contextFor(user), search: async () => [], guard: allSupported, rawContentId: raw, model: async (_s, prompt) => {
    assert.match(prompt, /\[2\] \(they said today\) I stayed up late last Friday/);
    return { data: { intent: 'chat', sentences: [`${REPLY} [2]`] }, usage: u };
  } });
  assert.equal(r.reply, REPLY);
  assert.deepEqual(r.used, [{ kind: 'entry', id: earlier }]);
  await asServiceRole(() => forgetEntry(user, earlier, forgetDeps()));
  assert.equal(await count("conversation_turns WHERE user_id = $1 AND role = 'companion'", [user]), 0, 'the later reply cannot retain the earlier entry\'s words');
  assert.equal(await count('raw_content WHERE id = $1', [raw]), 1, 'the answered entry itself remains');
});

test('H1: an earlier entry removed during generation cannot be returned through a later reply', async () => {
  for (const tombstoneOnly of [false, true]) {
    const user = await insertUser(db);
    const earlier = await entry(user);
    const raw = await entry(user);
    await db.query(`INSERT INTO conversation_turns (user_id, role, text, raw_content_id, created_at) VALUES ($1, 'person', 'I stayed up late last Friday', $2, $3)`, [user, earlier, new Date(now.getTime() - 60000).toISOString()]);
    const r = await converse(user, WORDS, { now, contract: await contextFor(user), search: async () => [], guard: allSupported, rawContentId: raw, model: async () => {
      if (tombstoneOnly) await db.query(`INSERT INTO entry_tombstones (user_id, entry_id) VALUES ($1, $2)`, [user, earlier]);
      else await asServiceRole(() => forgetEntry(user, earlier, forgetDeps()));
      return { data: { intent: 'chat', sentences: [`${REPLY} [2]`] }, usage: u };
    } });
    assert.equal(r.reply, '');
    assert.equal(await count("conversation_turns WHERE user_id = $1 AND role = 'companion'", [user]), 0);
  }
});


test('H1 completion: the route validates optional request keys and passes them only with linked entries', async () => {
  const key = '00000000-0000-4000-8000-000000000991';
  const raw = '00000000-0000-4000-8000-000000000992';
  const seen: Array<{ rawContentId?: string; clientTurnId?: string }> = [];
  const app = express().use(express.json()).use('/conversation', makeConversationRouter({
    checkSpend: async () => ({ allowed: true }) as never,
    recordSpend: async () => 0,
    converse: async (_u, _text, opts) => { seen.push(opts ?? {}); return { intent: 'fyi', reply: '', cut: [], used: [], usage: u, cost: [] }; },
  }));
  const server = app.listen(0);
  try {
    const post = (body: unknown) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/conversation`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ userId: 'u', text: 'hi', rawContentId: raw, clientTurnId: key })).status, 200);
    assert.equal((await post({ userId: 'u', text: 'hi', clientTurnId: key })).status, 200);
    assert.equal((await post({ userId: 'u', text: 'hi', rawContentId: raw, clientTurnId: 'not-a-uuid' })).status, 400);
    assert.deepEqual(seen, [{ rawContentId: raw, clientTurnId: key }, {}]);
  } finally { server.close(); }
});

test('H1 completion + F358: a writer that returns no sentences still leaves a saved reply and a completed turn, never pending or silent', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const key = '00000000-0000-4000-8000-000000000991';
  const r = await converse(user, WORDS, { now, contract, search: async () => [], rawContentId: raw, clientTurnId: key, model: async () => ({ data: { intent: 'fyi', sentences: [] }, usage: u }) });
  assert.ok(r.reply.length > 0, 'F358: never silent');
  assert.deepEqual(r.used, []);
  const rows = (await db.query<{ client_turn_id: string | null; reply_state: string | null; reply_turn_id: string | null; role: string }>(`SELECT client_turn_id, reply_state, reply_turn_id, role FROM conversation_turns WHERE user_id = $1 ORDER BY created_at`, [user])).rows;
  const person = rows.find((x) => x.role === 'person')!;
  assert.equal(person.client_turn_id, key);
  assert.equal(person.reply_state, 'complete');
  assert.ok(person.reply_turn_id, 'the acknowledgement is linked to the turn it answers');
});

test('H1 completion: transient save failure returns only a fixed code and records known model spending once', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const key = '00000000-0000-4000-8000-000000000991';
  const real = supabaseOnPglite(db);
  let throwTransport = false, throwLedger = false;
  const client = { from: real.from, rpc: async (name: string, args: Record<string, unknown>) => {
    if (name !== 'conversation_entry_reply_save') return real.rpc(name, args);
    if (throwTransport) throw new Error(`private transport detail: ${WORDS}`);
    return { data: null, error: { code: '40001', message: `database rejected private words: ${WORDS}; ${REPLY}` } };
  } } as unknown as typeof supabase;
  const known = { inputTokens: 1000, outputTokens: 200 };
  const context = await contextFor(user);
  const spent: CostLine[][] = [];
  const app = express().use(express.json()).use('/conversation', makeConversationRouter({
    checkSpend: async () => ({ allowed: true }) as never,
    recordSpend: async (_u, _kind, lines) => { spent.push(lines); if (throwLedger) throw new Error(WORDS); return 1; },
    converse: async (id, text, opts) => converse(id, text, { ...opts, db: client, now, contract: context, search: async () => [], guard: async (system, prompt) => ({ ...await allSupported(system, prompt), usage: known }), model: async () => ({ ...await replying(), usage: known }) }),
  }));
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/conversation`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: user, text: WORDS, rawContentId: raw, clientTurnId: key }) });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'conversation_persistence_failed' });
    assert.equal(spent.length, 1);
    assert.equal(spent[0]!.length, 2, 'known writer and guard costs survive the persistence failure');
    assert.ok(spent[0]!.every((line) => line.usd > 0));
    const marker = (await db.query<{ reply_state: string; reply_turn_id: string | null }>(`SELECT reply_state, reply_turn_id FROM conversation_turns WHERE user_id = $1`, [user])).rows;
    assert.deepEqual(marker, [{ reply_state: 'pending', reply_turn_id: null }]);
    throwTransport = true;
    for (const ledgerFails of [false, true]) {
      throwLedger = ledgerFails;
      const retry = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/conversation`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: user, text: WORDS, rawContentId: raw, clientTurnId: key }) });
      assert.equal(retry.status, 500);
      assert.deepEqual(await retry.json(), { error: 'conversation_persistence_failed' }, 'transport and ledger exceptions never disclose private details');
    }
    assert.equal(spent.length, 3, 'one best-effort ledger attempt for each actual generation');
  } finally { server.close(); }
});
