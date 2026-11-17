/**
 * Performance audit 16 Nov, batch P2 (brain request paths): C3 (B202), C6, C7 (B210), C13, C14, C16.
 * Against a real database (brain 167 applied by the migration replay) and stub models; no network.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { JsonReplyError } from '../src/services/anthropic';
import { converse, replyWriterOptions, REPLY_MAX_TOKENS } from '../src/conversation/reply';
import { handleCorrection, targetOptions, TARGET_MAX_TOKENS, type Candidate } from '../src/corrections/target';
import { MAX_TOKENS as TEASER_MAX } from '../src/notifications/teaser';
import { readUnderstanding, type UnderstandingContract } from '../src/understanding/read';
import { rowsWithFacts } from '../src/pipelines/claim-work';
import { contentKeys } from '../src/brain/run-promoter';
import { consolidateFacts, portraitUnchanged, sameDocument, PORTRAIT_RESTAMP_MS } from '../src/pipelines/after-reading';
import type { Trace } from '../src/pipelines/trace';
import { runPodcast, type PodcastDeps } from '../src/pipelines/podcast';
import type { OutlineV2 } from '../src/types';
import { saveEmbeddings, EMBEDDING_SAVE_ROWS } from '../src/pipelines/batch-outputs';
import { storeItems } from '../src/pipelines/integration-sync';

let db: PGlite;
let fake: ReturnType<typeof supabaseOnPglite>;
before(async () => {
  ({ db } = await freshDatabase());
  fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

const one = async (sql: string, p: unknown[]) => (await db.query<{ id: string }>(sql, p)).rows[0]!.id;
const u = { inputTokens: 10, outputTokens: 5 };
const MISSING = { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };

// ── C3 (B202): the writer's budget and thinking ─────────────────────────────

test('C3: the reply and correction writers are asked not to think first, and the cap leaves room if one does', () => {
  // The teaser measured 440 to 550 thinking tokens on this model: the old caps (500 and 120) could not hold an answer as well.
  assert.deepEqual(replyWriterOptions('claude-sonnet-5-5'), { model: 'claude-sonnet-5-5', maxTokens: REPLY_MAX_TOKENS, thinking: { type: 'between_tools' } });
  assert.deepEqual(targetOptions('claude-sonnet-5-5'), { model: 'claude-sonnet-5-5', maxTokens: TARGET_MAX_TOKENS, thinking: { type: 'between_tools' } });
  // A model the switch does not know keeps its default thinking: no field is sent, and the cap still fits thinking plus the answer.
  assert.deepEqual(replyWriterOptions('claude-some-later-model'), { model: 'claude-some-later-model', maxTokens: REPLY_MAX_TOKENS });
  assert.ok(!('thinking' in targetOptions('claude-some-later-model')));
  const thinking = 550, replyAnswer = 400, pickAnswer = 60;
  assert.ok(REPLY_MAX_TOKENS >= thinking + replyAnswer + 500, 'room for thinking, six sentences of JSON, and slack');
  assert.ok(TARGET_MAX_TOKENS >= thinking + pickAnswer + 300, 'room for thinking and the small pick');
  assert.ok(REPLY_MAX_TOKENS > 500 && TARGET_MAX_TOKENS > 120 && REPLY_MAX_TOKENS > TEASER_MAX.writer, 'never back to the old caps');
});

const cands: Candidate[] = [{ n: 1, kind: 'fact', id: 'f1', text: 'you live in Lisbon' }];

test('C3: a correction read that could not be parsed is still counted as spending, and the retry\'s answer is used', async () => {
  let calls = 0;
  const r = await handleCorrection('u', 'Loved it', { candidates: cands, model: async () => {
    calls += 1;
    if (calls === 1) throw new JsonReplyError({ inputTokens: 100, outputTokens: 120 }, 300);
    return { data: { correction: false }, usage: u };
  } });
  assert.equal(calls, 2);
  assert.equal(r.outcome, 'not_a_correction');
  assert.deepEqual(r.usage, { inputTokens: 110, outputTokens: 125 }, 'the cut-off first call is in the usage');

  const twice = await handleCorrection('u', 'wrong', { candidates: cands, model: async () => { throw new JsonReplyError({ inputTokens: 100, outputTokens: 120 }, 300); } });
  assert.equal(twice.outcome, 'confirm');
  assert.deepEqual(twice.usage, { inputTokens: 200, outputTokens: 240 }, 'two paid calls, both counted (they were recorded as zero)');
});

const contract = {
  userId: 'u', asOf: '2026-11-16', silent: [], goals: [], whys: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] }, answers: [], patterns: [],
} as unknown as UnderstandingContract;
const allSupported = async (_s: string, p: string) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: { inputTokens: 0, outputTokens: 0 } });

test('C3 + F358: a writer reply cut off once is retried, answered, and both calls are in the cost', async () => {
  const user = await insertUser(db);
  let calls = 0;
  const r = await converse(user, 'Had lunch with Maya and finally told her about the move.', { contract, search: async () => [], guard: allSupported, tombstones: [],
    model: async () => {
      calls += 1;
      if (calls === 1) throw new JsonReplyError({ inputTokens: 900, outputTokens: 500 }, 1200);
      return { data: { intent: 'fyi', sentences: ['Telling Maya about the move sounds like a weight off.'] }, usage: { inputTokens: 900, outputTokens: 40 } };
    } });
  assert.equal(calls, 2);
  assert.equal(r.intent, 'fyi');
  assert.equal(r.reply, 'Telling Maya about the move sounds like a weight off.', 'F358: a journal entry is acknowledged in its own terms');
  assert.deepEqual(r.usage, { inputTokens: 1800, outputTokens: 540 }, 'the cut-off call was billed, so it is counted');
});

// ── C6: the reply's reads run together ──────────────────────────────────────

test('C6: search, the understanding read and the tombstone read start together, not one after another', async () => {
  const user = await insertUser(db);
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const real = { from: supabase.from, rpc: supabase.rpc };
  Object.assign(supabase, {
    rpc: (fn: string, args: Record<string, unknown>) => {
      if (fn !== 'understanding_scores') return fake.rpc(fn, args);
      started.push('understanding');
      return gate.then(() => fake.rpc(fn, args));
    },
  });
  try {
    const done = converse(user, 'What did I say about the move?', { guard: allSupported, tombstones: [],
      search: async () => { started.push('search'); return []; },
      model: async () => ({ data: { intent: 'question', sentences: [] }, usage: u }) });
    // The understanding read is held open; search must already have started without waiting for it.
    for (let i = 0; i < 200 && started.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual([...started].sort(), ['search', 'understanding']);
    release();
    assert.ok((await done).reply.length > 0, 'F358: never an empty reply');
  } finally {
    release();
    Object.assign(supabase, real);
  }
});

// ── C7: the per-person scores equal the views ───────────────────────────────

async function seedAnswers(user: string): Promise<void> {
  const entry = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'Be blunt with me. I want to build my own thing.') RETURNING id`, [user]);
  const other = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'Honestly, be direct. I keep saying I will build it.') RETURNING id`, [user]);
  const qs = (await db.query<{ id: number }>(`SELECT q.id FROM canonical_questions q JOIN question_domains d ON d.id = q.domain_id ORDER BY d.always_active DESC, q.id LIMIT 4`)).rows.map((r) => Number(r.id));
  const answer = (q: number, text: string, key: string, evidence: string[]) => one(`SELECT record_answer($1::jsonb) AS id`, [JSON.stringify({ user_id: user, question_id: q, answer: text, derived_by: 'quote', derivation_key: key, evidence: evidence.map((id) => ({ raw_content_id: id })) })]);
  await answer(qs[0]!, 'Bluntly', `k1-${user}`, [entry, other]);
  await answer(qs[0]!, 'Gently', `k2-${user}`, [entry]);
  const confirmed = await answer(qs[1]!, 'To build their own thing', `k3-${user}`, [other]);
  await db.query(`UPDATE question_answers SET user_verdict = 'confirmed' WHERE id = $1`, [confirmed]);
  const rejected = await answer(qs[2]!, 'Nothing', `k4-${user}`, [entry]);
  await db.query(`UPDATE question_answers SET user_verdict = 'rejected' WHERE id = $1`, [rejected]);
}

const round = (x: unknown) => Math.round(Number(x) * 1e6) / 1e6;

test('C7: understanding_scores answers what answer_confidence and domain_coverage answer, for that person only', async () => {
  const user = await insertUser(db);
  const someoneElse = await insertUser(db);
  await seedAnswers(user);
  await seedAnswers(someoneElse);

  const { data, error } = await fake.rpc('understanding_scores', { p_user: user });
  assert.equal(error, null);
  const got = data as { scores: Array<{ answer_id: string; confidence: number; independent_sources: number }>; coverage: Array<{ domain_id: string; label: string; may_speak: boolean }> };

  const viewScores = (await db.query<{ answer_id: string; confidence: string; independent_sources: string }>(`SELECT answer_id, confidence, independent_sources FROM answer_confidence WHERE user_id = $1`, [user])).rows;
  const viewCoverage = (await db.query<{ domain_id: string; label: string; may_speak: boolean }>(`SELECT domain_id, label, may_speak FROM domain_coverage WHERE user_id = $1`, [user])).rows;
  assert.equal(viewScores.length, 4, 'four answers of theirs, none of the other person\'s');
  assert.ok(viewScores.some((s) => Number(s.confidence) > 0), 'the fixture has real evidence');
  assert.ok(viewCoverage.length > 0);

  const byId = <T extends { answer_id: string }>(xs: T[]) => [...xs].sort((a, b) => a.answer_id.localeCompare(b.answer_id));
  assert.deepEqual(
    byId(got.scores).map((s) => [s.answer_id, round(s.confidence), Number(s.independent_sources)]),
    byId(viewScores).map((s) => [s.answer_id, round(s.confidence), Number(s.independent_sources)]),
  );
  const byDomain = <T extends { domain_id: string }>(xs: T[]) => [...xs].sort((a, b) => a.domain_id.localeCompare(b.domain_id));
  assert.deepEqual(byDomain(got.coverage), byDomain(viewCoverage));
  assert.ok(viewCoverage.some((c) => c.may_speak) && viewCoverage.some((c) => !c.may_speak), 'both kinds of domain are compared');

  // Someone who is not a user has no coverage row in the view, and none here.
  const nobody = (await fake.rpc('understanding_scores', { p_user: '00000000-0000-4000-8000-000000000000' })).data as { scores: unknown[]; coverage: unknown[] };
  assert.deepEqual(nobody, { scores: [], coverage: [] });
});

test('C7: service_role only', async () => {
  for (const fn of ['understanding_scores(uuid)', 'raw_ids_with_facts(uuid, jsonb)', 'raw_content_hashes(uuid, jsonb)', 'raw_content_set_embeddings(uuid, jsonb)']) {
    const { rows } = await db.query<{ anon: boolean; authed: boolean; service: boolean }>(
      `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon, has_function_privilege('authenticated', $1, 'EXECUTE') AS authed, has_function_privilege('service_role', $1, 'EXECUTE') AS service`, [fn]);
    assert.deepEqual(rows[0], { anon: false, authed: false, service: true }, fn);
  }
});

test('C7: the contract is the same through the function and through the views (167 not applied yet)', async () => {
  const user = await insertUser(db);
  await seedAnswers(user);
  const now = new Date();
  const calls: string[] = [];
  const through = (rpc: typeof fake.rpc) => ({
    from: (t: string) => { calls.push(t); return fake.from(t); },
    rpc,
  }) as unknown as typeof supabase;

  const withFn = await readUnderstanding(user, through(fake.rpc), now);
  assert.ok(!calls.includes('answer_confidence') && !calls.includes('domain_coverage'), 'the everyone-wide views are not read on the reply path');
  assert.ok(withFn.answers.length >= 1);

  calls.length = 0;
  let asked = 0;
  const before167 = through((async (fn: string, args: Record<string, unknown>) => { if (fn === 'understanding_scores') { asked += 1; return MISSING; } return fake.rpc(fn, args); }) as typeof fake.rpc);
  const withViews = await readUnderstanding(user, before167, now);
  assert.ok(calls.includes('answer_confidence') && calls.includes('domain_coverage'), 'falls back to the views');
  const flat = (c: UnderstandingContract) => ({ ...c, answers: c.answers.map((a) => ({ ...a, confidence: round(a.confidence) })) });
  assert.deepEqual(flat(withFn), flat(withViews));

  // Missing is remembered for a while (no failing call on every reply); the question bank is read once per client.
  calls.length = 0;
  await readUnderstanding(user, before167, now);
  assert.equal(asked, 1, 'the missing function is not asked for again straight away');
  // (answer-moves still reads both tables once for its own columns; the contract's own read is the one cached.)
  for (const t of ['question_domains', 'canonical_questions']) assert.equal(calls.filter((c) => c === t).length, 1, `${t}: the contract's read is cached in process`);

  // Any other error is an error, never a silent fallback to a different read.
  await assert.rejects(readUnderstanding(user, through((async () => ({ data: null, error: { code: '57014', message: 'canceling statement' } })) as unknown as typeof fake.rpc), now), /readUnderstanding scores/);
});

// ── C13: which claimed rows already have facts ──────────────────────────────

test('C13: rowsWithFacts answers in one call, by the journal origin-key prefix, for that person only', async () => {
  const user = await insertUser(db);
  const other = await insertUser(db);
  const self = await one(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'Self') RETURNING id`, [user]);
  const otherSelf = await one(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'Self') RETURNING id`, [other]);
  const entry = (owner: string, text: string) => one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', $2) RETURNING id`, [owner, text]);
  const [withFact, without, theirs] = [await entry(user, 'I skipped standup.'), await entry(user, 'Nothing yet.'), await entry(other, 'I skipped standup.')];
  const fact = (owner: string, subject: string, raw: string, key: string) => one(`SELECT write_fact($1::jsonb) AS id`, [JSON.stringify({ user_id: owner, subject_entity_id: subject, predicate: 'skipped_or_avoided', object_value: { normalized: 'standup' }, origin_key: key, evidence: [{ raw_content_id: raw, excerpt: 'I skipped standup' }] })]);
  await fact(user, self, withFact, `journal:${withFact}:skipped_or_avoided:standup`);
  await fact(other, otherSelf, theirs, `journal:${theirs}:skipped_or_avoided:standup`);
  // A key that only looks close is not this row's: a different prefix, and one with the id inside it.
  await fact(user, self, withFact, `gmail:${without}:x`);
  await fact(user, self, withFact, `journal:x${without}:y`);

  let calls = 0;
  const counting = { rpc: ((fn: string, args: Record<string, unknown>) => { calls += 1; return fake.rpc(fn, args); }) as unknown as typeof supabase.rpc };
  assert.deepEqual([...await rowsWithFacts(user, [withFact, without, theirs], counting)], [withFact]);
  assert.equal(calls, 1, 'one round trip for the whole claim');
  assert.deepEqual([...await rowsWithFacts(user, [], counting)], []);
  assert.equal(calls, 1, 'nothing to ask about, nothing asked');

  // Before 167 is applied the per-row check answers the same.
  assert.deepEqual([...await rowsWithFacts(user, [withFact, without, theirs], { rpc: (async () => MISSING) as unknown as typeof supabase.rpc })], [withFact]);
});

// ── C14: hashes computed where the text is; an unchanged portrait is not rewritten ──

test('C14: raw_content_hashes is the sha256 the brain computed, without the text leaving the database', async () => {
  const user = await insertUser(db);
  const other = await insertUser(db);
  const texts = ['Plain text.', 'Unicode: café, naïve, 東京, 🙂', ''];
  const ids: string[] = [];
  for (const t of texts) ids.push(await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', $2) RETURNING id`, [user, t]));
  const copy = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', $2) RETURNING id`, [user, texts[1]]);
  const theirs = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'not yours') RETURNING id`, [other]);

  const reads: string[] = [];
  const watching = { rpc: fake.rpc, from: (t: string) => { reads.push(t); return fake.from(t); } } as unknown as typeof supabase;
  const keys = await contentKeys([...ids, copy, theirs, ids[0]!], user, watching);
  texts.forEach((t, i) => assert.equal(keys.get(ids[i]!), createHash('sha256').update(t).digest('hex'), `text ${i}`));
  assert.equal(keys.get(copy), keys.get(ids[1]!), 'a copy of one upload is one source');
  assert.equal(keys.has(theirs), false, 'another person\'s row is not read');
  assert.deepEqual(reads, [], 'no full text was fetched');

  // Before 167: read and hashed here, the same keys.
  const old = await contentKeys([...ids, copy], user, { rpc: (async () => MISSING) as unknown as typeof supabase.rpc, from: fake.from } as unknown as typeof supabase);
  for (const id of [...ids, copy]) assert.equal(old.get(id), keys.get(id));
});

test('C14: an unchanged portrait is the same document whatever its key order', () => {
  const a = { identity_core: 'x', active_goals: [{ title: 'run', n: 1 }], portrait: { slots: ['a', 'b'], empty: null }, gone: undefined };
  const b = { portrait: { empty: null, slots: ['a', 'b'] }, active_goals: [{ n: 1, title: 'run' }], identity_core: 'x' };
  assert.equal(sameDocument(a, b), true, 'jsonb does not keep key order, and undefined is not stored');
  assert.equal(sameDocument(a, { ...b, identity_core: 'y' }), false);
  assert.equal(sameDocument(a, { ...b, portrait: { empty: null, slots: ['b', 'a'] } }), false, 'array order is content');
  assert.equal(sameDocument(null, b), false);
});

// ── C16: batches, not one call per row ──────────────────────────────────────

test('C16: a batch of embeddings is saved in one call per 25 rows, for that person\'s rows only', async () => {
  const user = await insertUser(db);
  const other = await insertUser(db);
  const vector = (seed: number) => Array.from({ length: 3072 }, (_x, i) => ((i + seed) % 7) / 10);
  const ids: string[] = [];
  for (let i = 0; i < EMBEDDING_SAVE_ROWS + 2; i++) ids.push(await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', $2) RETURNING id`, [user, `entry ${i}`]));
  const theirs = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'theirs') RETURNING id`, [other]);

  let calls = 0;
  const counting = { rpc: ((fn: string, args: Record<string, unknown>) => { calls += 1; return fake.rpc(fn, args); }) as unknown as typeof supabase.rpc, from: fake.from } as unknown as typeof supabase;
  const saved = await saveEmbeddings([
    ...ids.map((id, i) => ({ id, userId: user, embedding: i === 3 ? null : vector(i) })),
    // A row filed under the wrong person is not written.
    { id: theirs, userId: user, embedding: vector(99) },
  ], counting);
  assert.equal(saved, ids.length - 1);
  assert.equal(calls, 2, `${ids.length} vectors in 2 calls, not ${ids.length}`);
  const { rows } = await db.query<{ id: string; has: boolean; first: string | null }>(`SELECT id, embedding IS NOT NULL AS has, (embedding::text) AS first FROM raw_content WHERE id = ANY($1::uuid[])`, [[...ids, theirs]]);
  const by = new Map(rows.map((r) => [r.id, r]));
  ids.forEach((id, i) => assert.equal(by.get(id)!.has, i !== 3, `row ${i}`));
  assert.equal(by.get(theirs)!.has, false);
  assert.deepEqual(JSON.parse(by.get(ids[5]!)!.first!).slice(0, 7).map((x: number) => Math.round(x * 10) / 10), vector(5).slice(0, 7), 'the vector stored is the vector sent');

  // Before 167: one by one, as before.
  const late = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'late') RETURNING id`, [user]);
  assert.equal(await saveEmbeddings([{ id: late, userId: user, embedding: vector(1) }], { rpc: (async () => MISSING) as unknown as typeof supabase.rpc, from: fake.from } as unknown as typeof supabase), 1);
  assert.equal((await db.query<{ has: boolean }>(`SELECT embedding IS NOT NULL AS has FROM raw_content WHERE id = $1`, [late])).rows[0]!.has, true);
});

test('C16: items are stored a few at a time, in order for the same object, and answered in the batch\'s order', async () => {
  const items = [{ k: 'a', n: 1 }, { k: 'b', n: 2 }, { k: 'a', n: 3 }, { k: 'c', n: 4 }, { k: 'd', n: 5 }, { k: 'e', n: 6 }, { k: 'a', n: 7 }];
  let running = 0, most = 0;
  const order: number[] = [];
  const out = await storeItems(items, async (item) => {
    running += 1; most = Math.max(most, running);
    await new Promise((r) => setTimeout(r, item.k === 'a' ? 15 : 5));
    order.push(item.n);
    running -= 1;
    return item.n * 10;
  }, (item) => item.k, 3);
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70], 'answers line up with the items');
  assert.ok(most > 1 && most <= 3, `at most 3 at once (saw ${most})`);
  assert.deepEqual(order.filter((n) => [1, 3, 7].includes(n)), [1, 3, 7], 'the same object keeps its order');

  // A throw rejects the call, after what was running has settled; nothing new starts.
  let started = 0;
  await assert.rejects(storeItems([1, 2, 3, 4, 5, 6], async (n) => { started += 1; await new Promise((r) => setTimeout(r, 5)); if (n === 2) throw new Error('boom'); return n; }, (n) => String(n), 2), /boom/);
  assert.ok(started < 6, 'the rest of the batch is not started after a failure');
  assert.deepEqual(await storeItems([], async (n: number) => n, String), []);
});

// ── PR #174 review: M1 (the portrait skip must really fire) and L1 (no audio for an episode that fails) ──

test('M1: the time stamp is not a change; a week-old stamp is written again', () => {
  const now = Date.parse('2026-11-16T12:00:00Z');
  const stored = { identity_core: 'x', portrait_blocks: { current_goals: { lines: ['run'] } }, portrait_built_at: '2026-11-16T09:00:00.000Z' };
  const patched = { ...stored, portrait_built_at: '2026-11-16T12:00:00.000Z' };
  assert.equal(sameDocument(stored, patched), false, 'the stamp alone made every document different (the bug)');
  assert.equal(portraitUnchanged(stored, patched, now), true);
  assert.equal(portraitUnchanged(stored, { ...patched, portrait_blocks: { current_goals: { lines: ['run', 'read'] } } }, now), false);
  assert.equal(portraitUnchanged({ ...stored, portrait_built_at: new Date(now - PORTRAIT_RESTAMP_MS).toISOString() }, patched, now), false, 'lint\'s "portrait last built" stays true');
  const { portrait_built_at: _gone, ...unstamped } = stored;
  assert.equal(portraitUnchanged(unstamped, patched, now), false, 'a document never stamped is stamped');
  assert.equal(portraitUnchanged(null, patched, now), false);
});

test('M1: an ingest that changes nothing writes no new user_understanding version (the real call path)', async () => {
  const user = await insertUser(db);
  const self = await one(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'Self') RETURNING id`, [user]);
  const entry = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'I want to run a half marathon. I felt tired but hopeful.') RETURNING id`, [user]);
  const fact = (predicate: string, object: string, excerpt: string) => one(`SELECT write_fact($1::jsonb) AS id`, [JSON.stringify({ user_id: user, subject_entity_id: self, predicate, object_value: { text: object, normalized: object.replace(/ /g, '_') }, origin_key: `journal:${entry}:${predicate}:${object}`, metadata: { raw_content_id: entry }, evidence: [{ raw_content_id: entry, excerpt }] })]);
  await fact('stated_goal', 'run a half marathon', 'I want to run a half marathon');
  const trace = { id: null } as unknown as Trace;
  const versions = async () => (await db.query<{ version: number }>(`SELECT version FROM user_understanding WHERE user_id = $1 ORDER BY version`, [user])).rows.map((r) => Number(r.version));

  await consolidateFacts(user, trace);
  assert.deepEqual(await versions(), [1], 'the first build is written');
  await new Promise((r) => setTimeout(r, 5)); // a later stamp, as every real run has
  await consolidateFacts(user, trace);
  await consolidateFacts(user, trace);
  assert.deepEqual(await versions(), [1], 'nothing changed: no version 2 or 3 (a mailbox backfill wrote one per message)');

  await fact('felt', 'tired but hopeful', 'I felt tired but hopeful');
  await consolidateFacts(user, trace);
  assert.deepEqual(await versions(), [1, 2], 'a real change is written');
});

test('L1: when the title or the summary fails, no audio is made or paid for', async () => {
  const outline: OutlineV2 = {
    theme: 'The late friday', estimatedMinutes: 3, historicalConnections: [], notRealizedYet: [], researchFindings: [],
    segments: [{ title: 'Friday', type: 'pattern', insightIds: [], goalIds: [], talkingPoints: ['the run'], estimatedSeconds: 60 }],
  };
  let ttsCalls = 0, started = 0;
  const ok = { usage: { promptTokens: 1, completionTokens: 1 } };
  const deps = (over: Partial<PodcastDeps>): PodcastDeps => ({
    script: async () => 'You skip the run after a late Friday.',
    titleDesc: async () => { started += 1; return { data: { title: 'The late friday', description: 'A short week.', mood: 'reflective' }, ...ok }; },
    summarise: async () => { started += 1; return { text: 'A week about one run.', ...ok }; },
    embed: async () => Array.from({ length: 3072 }, () => 0),
    tts: async () => { ttsCalls += 1; throw new Error('tts must not start'); },
    ...over,
  } as PodcastDeps);
  for (const failing of ['titleDesc', 'summarise'] as const) {
    const userId = await insertUser(db);
    started = 0;
    await assert.rejects(runPodcast({ userId, outlineV1: outline, outlineV2: outline }, deps({ [failing]: async () => { started += 1; throw new Error(`${failing} down`); } })), new RegExp(`${failing} down`));
    assert.equal(started, 2, 'the title and the summary still run together');
    assert.equal(ttsCalls, 0, `${failing} failed: the audio never started`);
    assert.equal((await db.query(`SELECT 1 FROM podcast_episodes WHERE user_id = $1`, [userId])).rows.length, 0);
  }
});
