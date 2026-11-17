/**
 * BR1 (app changes 6 and 36): the reply for a journal thread message.
 *   - rawContentId: the entry the backend stored is used; no second raw_content row; another
 *     person's entry is refused before anything is written;
 *   - thread: the prompt's history is that thread's turns (app migration 041's thread_context),
 *     each marked THEM or YOU; the person's turns may be cited (kind 'entry', their raw_content id);
 *     Retro's turns are NEVER numbered context, never guard evidence, never "their words";
 *   - a thread whose turns can't be read is refused before anything is written (never the 18-hour memory);
 *   - an entry deleted while the reply is written: the reply is not saved (review H1b);
 *   - the total deadline: past it nothing is saved (review L7);
 *   - the budget; the route's validation; no other module reads journal threads.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import { converse, NotTheirEntryError, rpcThreadContext, ThreadContextUnavailableError, tombstoneBlock, TOMBSTONE_LINES, lastWords } from '../src/conversation/reply';
import { threadHistory, parseThreadTurns, THREAD_BUDGET, type ThreadTurn } from '../src/conversation/history';
import { makeConversationRouter } from '../src/routes/conversation';
import type { UnderstandingContract } from '../src/understanding/read';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

const u = { inputTokens: 1, outputTokens: 1 };
const now = new Date('2026-11-14T18:00:00Z');
const contract = { userId: 'u', asOf: '2026-11-14', silent: [], goals: [], whys: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] }, answers: [], patterns: [] } as unknown as UnderstandingContract;
const THREAD = '10000000-0000-4000-8000-000000000001';
const M1 = '20000000-0000-4000-8000-000000000001';
const M2 = '20000000-0000-4000-8000-000000000002';
const RETRO_WORDS = 'You always crash after big launches.';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  // The app's deletion tombstones (app 034/044), which brain 165's linked begin and save read.
  await db.exec(`CREATE TABLE entry_tombstones (user_id uuid NOT NULL REFERENCES users(id), entry_id uuid NOT NULL, client_entry_id text, deleted_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, entry_id))`);
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

async function storedEntry(user: string, text: string): Promise<string> {
  return (await db.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, authorship, trust_class) VALUES ($1, 'journal_entry', $2, 'self', 'own_words') RETURNING id`, [user, text])).rows[0]!.id;
}
const E1 = '30000000-0000-4000-8000-0000000000e1';
const turns: ThreadTurn[] = [
  { id: M1, position: 1, role: 'person', text: 'Launch went out today, I am exhausted.', at: '2026-11-14T17:00:00Z', entryId: E1 },
  { id: '20000000-0000-4000-8000-0000000000r1', position: 2, role: 'retro', text: RETRO_WORDS, at: '2026-11-14T17:00:05Z' },
];

test('rawContentId: the stored entry is used, no second raw_content row, and the turn points at it', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'Slept twelve hours.');
  await converse(user, 'Slept twelve hours.', { now, contract, rawContentId: entry, search: async () => [], model: async () => ({ data: { intent: 'fyi', sentences: [] }, usage: u }) });
  const rows = await db.query(`SELECT id FROM raw_content WHERE user_id = $1`, [user]);
  assert.equal(rows.rows.length, 1, 'one copy of their words');
  const turn = await db.query<{ raw_content_id: string }>(`SELECT raw_content_id FROM conversation_turns WHERE user_id = $1 AND role = 'person'`, [user]);
  assert.equal(turn.rows[0]!.raw_content_id, entry);
});

test('rawContentId of another person: refused before anything is written or any model is asked', async () => {
  const alice = await insertUser(db);
  const bob = await insertUser(db);
  const bobs = await storedEntry(bob, 'bob\'s words');
  let asked = false;
  await assert.rejects(converse(alice, 'hello there', { now, contract, rawContentId: bobs, search: async () => [], model: async () => { asked = true; return { data: { intent: 'chat', sentences: [] }, usage: u }; } }), NotTheirEntryError);
  assert.equal(asked, false);
  assert.equal((await db.query(`SELECT 1 FROM conversation_turns WHERE user_id = $1`, [alice])).rows.length, 0);
  assert.equal((await db.query(`SELECT 1 FROM raw_content WHERE user_id = $1`, [alice])).rows.length, 0);
});

test('a thread: its turns are the history (THEM / YOU), not the last 18 hours across everything', async () => {
  const user = await insertUser(db);
  await db.query(`INSERT INTO conversation_turns (user_id, role, text, created_at) VALUES ($1, 'person', 'Something from another thread today', $2)`, [user, new Date(now.getTime() - 3600e3).toISOString()]);
  const entry = await storedEntry(user, 'Should I take Friday off?');
  let prompt = '';
  const r = await converse(user, 'Should I take Friday off?', {
    now, contract, rawContentId: entry, thread: { id: THREAD, beforePosition: 3 }, threadContext: async () => turns, search: async () => [],
    model: async (_s, p) => { prompt = p; return { data: { intent: 'question', sentences: [] }, usage: u }; },
  });
  assert.match(prompt, /EARLIER IN THIS THREAD\nTHEM: Launch went out today, I am exhausted\.\nYOU: You always crash after big launches\./);
  assert.doesNotMatch(prompt, /Something from another thread/);
  assert.doesNotMatch(prompt, /EARLIER TODAY/);
  assert.equal(r.historyTruncated, false);
});

test('Retro\'s turns are never numbered context or guard evidence; the person\'s turns are, cited as their entry id', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'Should I take Friday off?');
  const e1 = await storedEntry(user, turns[0]!.text);
  let prompt = '';
  const evidence: string[] = [];
  const r = await converse(user, 'Should I take Friday off?', {
    now, contract, rawContentId: entry, thread: { id: THREAD, beforePosition: 3 }, threadContext: async () => [{ ...turns[0]!, entryId: e1 }, turns[1]!], search: async () => [],
    model: async (_s, p) => { prompt = p; return { data: { intent: 'question', sentences: ['You said the launch left you exhausted [1].', 'You crash after launches [2].'] }, usage: u }; },
    guard: async (_s, p) => { evidence.push(p); return { data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u }; },
  });
  const context = prompt.split('CONTEXT\n')[1]!.split('\n\nTHEIR NEW MESSAGE')[0]!;
  assert.match(context, /^\[1\] \(they said earlier in this thread\) Launch went out today/);
  assert.ok(!context.includes(RETRO_WORDS), 'Retro\'s words are not context');
  assert.ok(evidence.every((e) => !e.includes(RETRO_WORDS)), 'and never evidence for the guard');
  assert.deepEqual(r.used, [{ kind: 'entry', id: e1 }], 'a cited person turn is named by its entry id (so forgetting the entry finds this reply); [2] points at nothing');
});

test('restating Retro\'s own earlier words is not "restating their words"; restating theirs is cut', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'Anyway, back to work tomorrow.');
  const r = await converse(user, 'Anyway, back to work tomorrow.', {
    now, contract, rawContentId: entry, thread: { id: THREAD, beforePosition: 3 }, threadContext: async () => turns, search: async () => [],
    model: async () => ({ data: { intent: 'chat', sentences: ['It sounds like you are exhausted because the launch went out today.'] }, usage: u }),
    guard: async (_s, p) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u }),
  });
  // F358: the restating sentence is cut, and the reply is still never empty: the net line, which claims and cites nothing.
  assert.doesNotMatch(r.reply, /exhausted|launch/);
  assert.equal(r.reply, lastWords('chat', 'Anyway, back to work tomorrow.'));
  assert.deepEqual(r.used, []);
  assert.match(r.cut[0]!.reason, /restates their own words/);
});

test('M3: a thread whose turns can\'t be read (041 missing, a database error) is refused before anything is written; never the 18-hour memory', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'How did it go?');
  await db.query(`INSERT INTO conversation_turns (user_id, role, text, created_at) VALUES ($1, 'person', 'Dentist at 3 today', $2)`, [user, new Date(now.getTime() - 3600e3).toISOString()]);
  assert.equal(await rpcThreadContext(supabase)(user, { id: THREAD, beforePosition: 2 }), null, 'the function is missing on this database');
  for (const threadContext of [undefined, async () => { throw new Error('connection reset'); }, async () => null]) {
    let asked = false;
    await assert.rejects(converse(user, 'How did it go?', { now, contract, rawContentId: entry, thread: { id: THREAD, beforePosition: 2 }, ...(threadContext ? { threadContext } : {}), search: async () => [],
      model: async () => { asked = true; return { data: { intent: 'question', sentences: [] }, usage: u }; } }), ThreadContextUnavailableError);
    assert.equal(asked, false, 'no model asked');
  }
  assert.equal((await db.query(`SELECT 1 FROM conversation_turns WHERE user_id = $1`, [user])).rows.length, 1, 'nothing written: only the older turn is there, so the backend\'s retry finds no turn and calls again');
});

test('M3: today\'s working memory cites their earlier words by entry id; a turn with no entry is not numbered', async () => {
  const user = await insertUser(db);
  const earlier = await storedEntry(user, 'Dentist at 3 today');
  await db.query(`INSERT INTO conversation_turns (user_id, role, text, raw_content_id, created_at) VALUES ($1, 'person', 'Dentist at 3 today', $2, $3)`, [user, earlier, new Date(now.getTime() - 3600e3).toISOString()]);
  await db.query(`INSERT INTO conversation_turns (user_id, role, text, created_at) VALUES ($1, 'person', 'An unstamped old turn', $2)`, [user, new Date(now.getTime() - 1800e3).toISOString()]);
  let prompt = '';
  const r = await converse(user, 'How did it go?', { now, contract, search: async () => [],
    model: async (_s, p) => { prompt = p; return { data: { intent: 'question', sentences: ['The dentist was at 3 [1].', 'Something [2].'] }, usage: u }; },
    guard: async (_s, p) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u }) });
  const context = prompt.split('CONTEXT\n')[1]!.split('\n\nTHEIR NEW MESSAGE')[0]!;
  assert.match(context, /^\[1\] \(they said today\) Dentist at 3 today$/);
  assert.ok(!context.includes('unstamped'), 'an earlier turn no forget can find is never citable');
  assert.deepEqual(r.used, [{ kind: 'entry', id: earlier }]);
  assert.ok(r.used.every((x) => x.kind !== 'said_today' && x.kind !== 'turn'));
});

test('budget: newest turns under 12,000 characters, the first always kept, one long turn clipped to 2,000', () => {
  const long: ThreadTurn[] = Array.from({ length: 20 }, (_, i) => ({ id: `m${i + 1}`, position: i + 1, role: i % 2 ? 'retro' : 'person', text: `${i + 1} `.padEnd(i === 10 ? 9000 : 1990, 'x'), at: '' }));
  const h = threadHistory(long);
  assert.equal(h.truncated, true);
  assert.equal(h.turns[0]!.id, 'm1', 'the first message is kept');
  assert.equal(h.turns[h.turns.length - 1]!.id, 'm20', 'the newest is kept');
  assert.ok(h.turns.reduce((n, t) => n + t.text.length, 0) <= THREAD_BUDGET.totalChars);
  assert.ok(h.turns.every((t) => t.text.length <= THREAD_BUDGET.turnChars));
  const short = threadHistory(turns);
  assert.deepEqual([short.truncated, short.turns.length], [false, 2]);
  assert.deepEqual(threadHistory([]), { turns: [], truncated: false });
});

test('M1: the reply is stamped with the entry it answers, so a lost answer is found by that id', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'Is the reply stamped?');
  await converse(user, 'Is the reply stamped?', { now, contract, rawContentId: entry, search: async () => [],
    model: async () => ({ data: { intent: 'question', sentences: ['Yes.'] }, usage: u }),
    guard: async (_s, p) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u }) });
  const rows = await db.query<{ role: string; raw_content_id: string }>(`SELECT role, raw_content_id FROM conversation_turns WHERE user_id = $1 ORDER BY created_at`, [user]);
  assert.deepEqual(rows.rows.map((r) => [r.role, r.raw_content_id]), [['person', entry], ['companion', entry]]);
});

test('M3: a thread turn without an entry id is never numbered context (no message-id citation)', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'x y z w');
  let prompt = '';
  const r = await converse(user, 'x y z w', { now, contract, rawContentId: entry, thread: { id: THREAD, beforePosition: 3 }, search: async () => [],
    threadContext: async () => [{ ...turns[0]!, entryId: undefined }, turns[1]!],
    model: async (_s, p) => { prompt = p; return { data: { intent: 'chat', sentences: ['You were tired [1].'] }, usage: u }; },
    guard: async (_s, p) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u }) });
  assert.match(prompt, /CONTEXT\n\(nothing relevant\)/);
  assert.deepEqual(r.used, []);
});

const okGuard = async (_s: string, p: string) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u });

test('H1b: an entry deleted while the reply is written: the reply is not saved and comes back empty; nothing in the brain quotes it', async () => {
  const user = await insertUser(db);
  const e1 = await storedEntry(user, 'M1 secret: I shouldn\'t have written that.');
  const e2 = await storedEntry(user, 'M2 anyway');
  const thread: ThreadTurn[] = [{ id: M1, position: 1, role: 'person', text: 'M1 secret: I shouldn\'t have written that.', at: '2026-11-14T17:00:00Z', entryId: e1 }];
  const r = await converse(user, 'M2 anyway', { now, contract, rawContentId: e2, thread: { id: THREAD, beforePosition: 2 }, threadContext: async () => thread, search: async () => [],
    model: async () => {
      // The person deletes M1 while the writer runs (the brain's forget deletes the raw row).
      await db.query(`DELETE FROM raw_content WHERE id = $1`, [e1]);
      return { data: { intent: 'chat', sentences: ['You said M1 secret [1].'] }, usage: u };
    },
    guard: okGuard });
  assert.equal(r.reply, '', 'the backend gets an empty reply and stores the message as silent');
  assert.deepEqual(r.used, []);
  const turnsNow = await db.query<{ role: string; text: string }>(`SELECT role, text FROM conversation_turns WHERE user_id = $1`, [user]);
  assert.deepEqual(turnsNow.rows.map((t) => t.role), ['person'], 'no companion turn saved');
  assert.ok(turnsNow.rows.every((t) => !t.text.includes('M1 secret')));
});

test('H1b: the entry being answered deleted mid-reply: nothing saved either; a live citation is saved as before', async () => {
  const user = await insertUser(db);
  const e1 = await storedEntry(user, 'Earlier words');
  const e2 = await storedEntry(user, 'Being answered');
  const thread: ThreadTurn[] = [{ id: M1, position: 1, role: 'person', text: 'Earlier words', at: '2026-11-14T17:00:00Z', entryId: e1 }];
  const gone = await converse(user, 'Being answered', { now, contract, rawContentId: e2, thread: { id: THREAD, beforePosition: 2 }, threadContext: async () => thread, search: async () => [],
    model: async () => { await db.query(`DELETE FROM raw_content WHERE id = $1`, [e2]); return { data: { intent: 'chat', sentences: ['Take the day.'] }, usage: u }; }, guard: okGuard });
  assert.equal(gone.reply, '');
  assert.equal((await db.query(`SELECT 1 FROM conversation_turns WHERE user_id = $1 AND role = 'companion'`, [user])).rows.length, 0);
  const e3 = await storedEntry(user, 'Still here');
  const kept = await converse(user, 'Still here', { now, contract, rawContentId: e3, thread: { id: THREAD, beforePosition: 2 }, threadContext: async () => thread, search: async () => [],
    model: async () => ({ data: { intent: 'chat', sentences: ['You said earlier words [1].'] }, usage: u }), guard: okGuard });
  assert.equal(kept.reply, 'You said earlier words.');
  assert.deepEqual(kept.used, [{ kind: 'entry', id: e1 }]);
  assert.equal((await db.query(`SELECT 1 FROM conversation_turns WHERE user_id = $1 AND role = 'companion'`, [user])).rows.length, 1);
});

test('M4 (probe B): M1 cited as a search item and forgotten mid-writer: no companion turn is saved, with or without brain 160', async () => {
  for (const before160 of [false, true]) {
    const user = await insertUser(db);
    const e1 = await storedEntry(user, 'M1 secret words');
    const e2 = await storedEntry(user, 'M2 about the secret words');
    const fake = supabaseOnPglite(db);
    const dbClient = (before160
      ? { from: fake.from, rpc: async (fn: string, args: Record<string, unknown>) => (fn === 'conversation_reply_save' ? { data: null, error: { code: '42883' } } : fake.rpc(fn, args)) }
      : fake) as unknown as typeof supabase;
    const r = await converse(user, 'M2 about the secret words', { now, contract, db: dbClient, rawContentId: e2, thread: { id: THREAD, beforePosition: 2 }, threadContext: async () => [],
      search: async () => [{ kind: 'item', id: e1, snippet: 'M1 secret words', happened_at: null, score: 1 }],
      model: async () => { await db.query(`DELETE FROM raw_content WHERE id = $1`, [e1]); return { data: { intent: 'chat', sentences: ['You said M1 secret [1].'] }, usage: u }; },
      guard: okGuard });
    assert.equal(r.reply, '', before160 ? 'fallback check covers item' : 'the atomic save refuses it');
    assert.equal((await db.query(`SELECT 1 FROM conversation_turns WHERE user_id = $1 AND role = 'companion'`, [user])).rows.length, 0);
  }
});

test('M4: conversation_reply_save checks every cited kind under the forget lock, then saves in the same transaction', async () => {
  const user = await insertUser(db);
  const e = await storedEntry(user, 'live words');
  const save = async (used: unknown[], raw: string | null = e) => (await db.query<{ r: { saved: boolean; id?: string } }>(
    `SELECT conversation_reply_save($1, 'a reply', $2::jsonb, $3, now()) AS r`, [user, JSON.stringify(used), raw])).rows[0]!.r;
  const gone = '40000000-0000-4000-8000-0000000000ff';
  for (const kind of ['entry', 'item', 'fact', 'answer', 'pattern']) assert.equal((await save([{ kind, id: gone }])).saved, false, `a gone ${kind}`);
  assert.equal((await save([{ kind: 'turn', id: 'x' }])).saved, false, 'a turn citation no forget can match');
  assert.equal((await save([{ kind: 'saved', id: gone }])).saved, false, 'a gone saved link (review 4 H3)');
  assert.equal((await save([{ kind: 'some_new_kind', id: e }])).saved, false, 'an unknown kind fails closed');
  assert.equal((await save([{ id: e }])).saved, false, 'no kind at all fails closed');
  const link = (await db.query<{ id: string }>(`INSERT INTO reference_items (user_id, raw_content_id, url) VALUES ($1, $2, 'https://example.com') RETURNING id`, [user, e])).rows[0]!.id;
  assert.equal((await save([{ kind: 'saved', id: link }])).saved, true, 'a live saved link');
  assert.equal((await save([], gone)).saved, false, 'the answered entry is gone');
  const ok = await save([{ kind: 'item', id: e.toUpperCase() }]);
  assert.equal(ok.saved, true);
  const row = (await db.query<{ role: string; raw_content_id: string }>(`SELECT role, raw_content_id FROM conversation_turns WHERE id = $1`, [ok.id])).rows[0]!;
  assert.deepEqual([row.role, row.raw_content_id], ['companion', e]);
  const other = await insertUser(db);
  assert.equal((await db.query<{ r: { saved: boolean } }>(`SELECT conversation_reply_save($1, 'x', $2::jsonb, NULL, now()) AS r`, [other, JSON.stringify([{ kind: 'entry', id: e }])])).rows[0]!.r.saved, false, 'someone else\'s entry');
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`SET ROLE ${role}`);
    try { await assert.rejects(db.query(`SELECT conversation_reply_save($1, 'x', '[]'::jsonb, NULL, now())`, [user]), /permission denied/); } finally { await db.exec('RESET ROLE'); }
  }
});

test('F265: what they removed is a read-only signal: shown unnumbered, never cited or guard evidence, never repeated; read from the understanding document', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'How am I doing with Sam?');
  const gist = 'guilty about Sam'; // a substring match: a paraphrase is not caught (the redaction's limit too)
  await db.query(`INSERT INTO user_understanding (user_id, version, document, inference_ids_at_version, generation_notes) VALUES ($1, 1, $2::jsonb, '{}', 'v1')`,
    [user, JSON.stringify({ forgotten: [{ at: '2026-11-14T10:00:00.000Z', reason: 'user_deleted_entry', claims: [gist, 'Sam'] }] })]);
  let prompt = '';
  const evidence: string[] = [];
  const r = await converse(user, 'How am I doing with Sam?', { now, contract, rawContentId: entry, search: async () => [],
    model: async (_s, p) => { prompt = p; return { data: { intent: 'question', sentences: ['You feel guilty about Sam [1].', 'It sounds like a lot this week.'] }, usage: u }; },
    guard: async (_s, p) => { evidence.push(p); return okGuard(_s, p); } });
  const context = prompt.split('CONTEXT\n')[1]!.split('\n\nTHEY REMOVED')[0]!;
  assert.ok(!context.includes(gist), 'not numbered context');
  assert.match(prompt, /THEY REMOVED \(a signal[^\n]*\n- \(user_deleted_entry, 2026-11-14\) something you once concluded: "guilty about Sam"\n- and 1 shorter item\(s\) they removed/);
  assert.ok(!prompt.includes('"Sam"'), 'a bare name is counted, not shown');
  assert.ok(evidence.every((e) => !e.includes('once concluded') && !e.includes('THEY REMOVED')), 'never guard evidence');
  assert.ok(!r.reply.toLowerCase().includes('guilty'), 'a sentence repeating it is cut');
  assert.ok(r.cut.some((c) => /repeats something they removed/.test(c.reason)));
  assert.ok(r.used.every((x) => x.id !== gist));
  assert.deepEqual(tombstoneBlock([]), { block: '', gists: [] });
});

test('review 6 L21: the removed block is capped by lines (newest first), not by marks of up to 50 gists each', () => {
  const marks = Array.from({ length: 20 }, (_, i) => ({ at: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00Z`, reason: 'user_deleted_entry', claims: Array.from({ length: 50 }, (_, j) => `mark ${i} gist number ${j}`) }));
  const { block, gists } = tombstoneBlock(marks);
  const shown = block.split('\n').filter((l) => l.includes('once concluded'));
  assert.equal(shown.length, TOMBSTONE_LINES);
  assert.match(shown[0]!, /2026-11-20.*mark 19 gist number 0/, 'the newest first');
  assert.ok(!block.includes('mark 0 gist'), 'the oldest are counted, not shown');
  assert.match(block, new RegExp(`and ${1000 - TOMBSTONE_LINES} older item\\(s\\)`));
  assert.ok(block.length < 10_000, 'bounded in size');
  assert.equal(gists.length, 1000, 'every gist is still checked against the reply');
});

test('L7: the reply has a total deadline; a writer or guard that runs past it saves nothing', async () => {
  const user = await insertUser(db);
  const e = await storedEntry(user, 'Slow day');
  const started = Date.now();
  const hung = await converse(user, 'Slow day', { now, contract, rawContentId: e, search: async () => [], deadlineMs: 50,
    model: () => new Promise(() => undefined), guard: okGuard });
  assert.equal(hung.reply, '');
  assert.ok(Date.now() - started < 2000, 'returns at the deadline, not when the model gives up');
  const slowGuard = await converse(user, 'Slow day', { now, contract, rawContentId: e, search: async () => [], deadlineMs: 50,
    model: async () => ({ data: { intent: 'chat', sentences: ['Take the day.'] }, usage: u }),
    guard: async (s, p) => { await new Promise((r) => setTimeout(r, 120)); return okGuard(s, p); } });
  assert.equal(slowGuard.reply, '');
  assert.equal((await db.query(`SELECT 1 FROM conversation_turns WHERE user_id = $1 AND role = 'companion'`, [user])).rows.length, 0);
});

test('thread_context rows are checked for shape; not_found is an empty thread', () => {
  assert.deepEqual(parseThreadTurns({ turns: [{ id: 'p', position: 1, role: 'person', text: 'x', at: 't', entry_id: 'e' }, { id: 'r', position: 2, role: 'retro', text: 'y', at: 't', entry_id: 'e' }] }),
    [{ id: 'p', position: 1, role: 'person', text: 'x', at: 't', entryId: 'e' }, { id: 'r', position: 2, role: 'retro', text: 'y', at: 't' }]);
  assert.deepEqual(parseThreadTurns({ outcome: 'not_found' }), []);
  assert.equal(parseThreadTurns(null), null);
  assert.deepEqual(parseThreadTurns({ turns: [{ id: 'a', position: 1, role: 'person', text: 'x', at: 't' }, { id: 'b', position: 2, role: 'system', text: 'y' }, { position: 3, role: 'retro', text: 'z' }] }), [{ id: 'a', position: 1, role: 'person', text: 'x', at: 't' }]);
});

test('the route: rawContentId and thread are checked and passed on; another person\'s entry is a 400', async () => {
  const seen: unknown[] = [];
  const app = express();
  app.use(express.json());
  app.use('/conversation', makeConversationRouter({
    checkSpend: async () => ({ allowed: true }) as never,
    recordSpend: async () => undefined as never,
    converse: async (_userId, _text, opts) => {
      seen.push(opts);
      if (opts?.rawContentId === '30000000-0000-4000-8000-000000000009') throw new NotTheirEntryError();
      if (opts?.rawContentId === '30000000-0000-4000-8000-000000000008') throw new ThreadContextUnavailableError();
      return { intent: 'chat', reply: 'ok', cut: [], used: [], usage: u, cost: [], historyTruncated: false };
    },
  }));
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  const port = (server.address() as { port: number }).port;
  const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/conversation`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const ok = await post({ userId: 'u1', text: 'hi', rawContentId: '30000000-0000-4000-8000-000000000001', thread: { id: THREAD, beforePosition: 4, turns: 40 } });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { historyTruncated: boolean }).historyTruncated, false);
    assert.deepEqual(seen[0], { rawContentId: '30000000-0000-4000-8000-000000000001', thread: { id: THREAD, beforePosition: 4, turns: 40 } });
    const plain = await post({ userId: 'u1', text: 'hi' });
    assert.equal(plain.status, 200);
    assert.deepEqual(seen[1], {}, 'today\'s callers are unchanged');
    for (const bad of [{ rawContentId: 'nope' }, { thread: { id: THREAD } }, { thread: { id: 'x', beforePosition: 1 } }, { thread: { id: THREAD, beforePosition: 0 } }, { thread: { id: THREAD, beforePosition: 2, turns: 500 } }]) {
      assert.equal((await post({ userId: 'u1', text: 'hi', ...bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await post({ userId: 'u1', text: 'hi', rawContentId: '30000000-0000-4000-8000-000000000009' })).status, 400);
    const unread = await post({ userId: 'u1', text: 'hi', rawContentId: '30000000-0000-4000-8000-000000000008', thread: { id: THREAD, beforePosition: 2 } });
    assert.equal(unread.status, 503, 'the thread could not be read: retryable, nothing written');
    assert.equal(((await unread.json()) as { code: string }).code, 'thread_unreadable');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('nothing else in the brain reads journal threads: Retro\'s words there can only reach the reply\'s history', () => {
  const files: string[] = [];
  const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p); } };
  walk(join(__dirname, '..', 'src'));
  const readers = files.filter((f) => /journal_messages|thread_context/.test(readFileSync(f, 'utf8'))).map((f) => f.split('/src/')[1]).sort();
  assert.deepEqual(readers, ['conversation/history.ts', 'conversation/reply.ts']);
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CLIENT_TURN = '40000000-0000-4000-8000-000000000001';
const personTurn = async (user: string, raw: string) => (await db.query<{ reply_state: string | null; reply_turn_id: string | null }>(
  `SELECT reply_state, reply_turn_id FROM conversation_turns WHERE user_id = $1 AND raw_content_id = $2 AND role = 'person'`, [user, raw])).rows[0]!;

test('merge with main (brain 165): a thread reply with a request key is saved and marks the person\'s turn complete; a deadline miss marks it complete with no reply', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'Should I take Friday off?');
  const said = await converse(user, 'Should I take Friday off?', {
    now, contract, rawContentId: entry, clientTurnId: CLIENT_TURN, thread: { id: THREAD, beforePosition: 3 }, threadContext: async () => turns, search: async () => [],
    model: async () => ({ data: { intent: 'question', sentences: ['Take the day.'] }, usage: u }), guard: okGuard });
  assert.equal(said.reply, 'Take the day.');
  const done = await personTurn(user, entry);
  assert.equal(done.reply_state, 'complete');
  assert.ok(done.reply_turn_id, 'the saved reply is linked to the turn it answers');

  const slow = await storedEntry(user, 'Slow day');
  const hung = await converse(user, 'Slow day', { now, contract, rawContentId: slow, clientTurnId: '40000000-0000-4000-8000-000000000002', search: async () => [], deadlineMs: 50,
    model: () => new Promise(() => undefined), guard: okGuard });
  assert.equal(hung.reply, '');
  assert.deepEqual(await personTurn(user, slow), { reply_state: 'complete', reply_turn_id: null }, 'silence is a finished outcome, not an unfinished save');
});

test('PR #172 review: a deadline miss still counts what the model calls cost, on time and after the answer', async () => {
  const user = await insertUser(db);
  const e = await storedEntry(user, 'Slow day');
  const r = await converse(user, 'Slow day', { now, contract, rawContentId: e, search: async () => [], deadlineMs: 50,
    model: async () => ({ data: { intent: 'chat', sentences: ['Take the day.'] }, usage: { inputTokens: 7, outputTokens: 3 } }),
    guard: async (s, p) => { await wait(120); return { ...(await okGuard(s, p)), usage: { inputTokens: 5, outputTokens: 2 } }; } });
  assert.equal(r.reply, '');
  assert.deepEqual(r.usage, { inputTokens: 7, outputTokens: 3 }, 'the writer finished before the deadline: its tokens are on the answer');
  assert.equal(r.cost.length, 1);
  const late = await r.lateCost!;
  assert.equal(late.length, 1, 'the guard finished after the answer: its tokens arrive late, once');
  assert.deepEqual([late[0]!.inputTokens, late[0]!.outputTokens], [5, 2]);

  // The route records both.
  const recorded: unknown[][] = [];
  const app = express();
  app.use(express.json());
  app.use('/conversation', makeConversationRouter({
    checkSpend: async () => ({ allowed: true }) as never,
    recordSpend: async (_u, _k, cost) => { recorded.push(cost as unknown[]); return undefined as never; },
    converse: async () => ({ intent: 'chat', reply: '', cut: [], used: [], usage: u, cost: r.cost, lateCost: Promise.resolve(late) }),
  }));
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try {
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/conversation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: user, text: 'Slow day' }) });
    assert.equal('lateCost' in ((await res.json()) as object), false, 'never part of the answer');
    await wait(20);
    assert.deepEqual(recorded, [r.cost, late]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('PR #172 review: a correction is never raced against the deadline: applied and echoed, or never started', async () => {
  const user = await insertUser(db);
  const applied = { outcome: 'applied' as const, target: { n: 1, kind: 'pattern' as const, id: 'p1', text: 'x' }, retired: 1, echo: 'Got it. I\'ll stop saying that.', usage: u };
  const correction = async () => ({ data: { intent: 'correction', sentences: [] }, usage: u });

  // It runs past the deadline once started: the change happened, so the echo is saved and returned.
  const e1 = await storedEntry(user, 'That is wrong about me.');
  let ran = 0;
  const late = await converse(user, 'That is wrong about me.', { now, contract, rawContentId: e1, search: async () => [], deadlineMs: 80,
    model: correction, correct: async () => { ran += 1; await wait(200); return applied; } });
  assert.equal(ran, 1);
  assert.equal(late.reply, applied.echo);
  assert.equal((await db.query(`SELECT 1 FROM conversation_turns WHERE user_id = $1 AND role = 'companion' AND text = $2`, [user, applied.echo])).rows.length, 1);

  // Too little time left when the writer answers: the correction never starts, and nothing is said.
  const e2 = await storedEntry(user, 'That is also wrong.');
  const never = await converse(user, 'That is also wrong.', { now, contract, rawContentId: e2, search: async () => [], deadlineMs: 400,
    model: async () => { await wait(370); return correction(); }, correct: async () => { ran += 1; return applied; } });
  assert.equal(ran, 1, 'not started');
  assert.equal(never.reply, '');
});

test('PR #172 review: a full page from thread_context means older turns were cut in SQL: the history is truncated', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'And another thing.');
  const base = { now, contract, threadContext: async () => turns, search: async () => [], model: async () => ({ data: { intent: 'fyi', sentences: [] }, usage: u }) };
  const full = await converse(user, 'And another thing.', { ...base, rawContentId: entry, thread: { id: THREAD, beforePosition: 9, turns: 2 } });
  assert.equal(full.historyTruncated, true, 'it asked for 2 and got 2: the opening may be gone');
  const entry2 = await storedEntry(user, 'One more.');
  const room = await converse(user, 'One more.', { ...base, rawContentId: entry2, thread: { id: THREAD, beforePosition: 9, turns: 3 } });
  assert.equal(room.historyTruncated, false);
});
