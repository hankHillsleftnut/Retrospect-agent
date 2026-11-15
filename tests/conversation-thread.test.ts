/**
 * BR1 (app changes 6 and 36): the reply for a journal thread message.
 *   - rawContentId: the entry the backend stored is used; no second raw_content row; another
 *     person's entry is refused before anything is written;
 *   - thread: the prompt's history is that thread's turns (app migration 041's thread_context),
 *     each marked THEM or YOU; the person's turns may be cited (kind 'turn', the message id);
 *     Retro's turns are NEVER numbered context, never guard evidence, never "their words";
 *   - before 041 is applied the reply falls back to today's working memory;
 *   - the budget; the route's validation; no other module reads journal threads.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import { converse, NotTheirEntryError, rpcThreadContext } from '../src/conversation/reply';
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

test('Retro\'s turns are never numbered context or guard evidence; the person\'s turns are, cited as the message id', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'Should I take Friday off?');
  let prompt = '';
  const evidence: string[] = [];
  const r = await converse(user, 'Should I take Friday off?', {
    now, contract, rawContentId: entry, thread: { id: THREAD, beforePosition: 3 }, threadContext: async () => turns, search: async () => [],
    model: async (_s, p) => { prompt = p; return { data: { intent: 'question', sentences: ['You said the launch left you exhausted [1].', 'You crash after launches [2].'] }, usage: u }; },
    guard: async (_s, p) => { evidence.push(p); return { data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u }; },
  });
  const context = prompt.split('CONTEXT\n')[1]!.split('\n\nTHEIR NEW MESSAGE')[0]!;
  assert.match(context, /^\[1\] \(they said earlier in this thread\) Launch went out today/);
  assert.ok(!context.includes(RETRO_WORDS), 'Retro\'s words are not context');
  assert.ok(evidence.every((e) => !e.includes(RETRO_WORDS)), 'and never evidence for the guard');
  assert.deepEqual(r.used, [{ kind: 'entry', id: E1 }], 'a cited person turn is named by its entry id (so forgetting the entry finds this reply); [2] points at nothing');
});

test('restating Retro\'s own earlier words is not "restating their words"; restating theirs is cut', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'Anyway, back to work tomorrow.');
  const r = await converse(user, 'Anyway, back to work tomorrow.', {
    now, contract, rawContentId: entry, thread: { id: THREAD, beforePosition: 3 }, threadContext: async () => turns, search: async () => [],
    model: async () => ({ data: { intent: 'chat', sentences: ['It sounds like you are exhausted because the launch went out today.'] }, usage: u }),
    guard: async (_s, p) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u }),
  });
  assert.equal(r.reply, '');
  assert.match(r.cut[0]!.reason, /restates their own words/);
});

test('before migration 041 (no thread_context function): today\'s working memory, as before', async () => {
  const user = await insertUser(db);
  await db.query(`INSERT INTO conversation_turns (user_id, role, text, created_at) VALUES ($1, 'person', 'Dentist at 3 today', $2)`, [user, new Date(now.getTime() - 3600e3).toISOString()]);
  assert.equal(await rpcThreadContext(supabase)(user, { id: THREAD, beforePosition: 2 }), null, 'the function is missing on this database');
  let prompt = '';
  const r = await converse(user, 'How did it go?', { now, contract, thread: { id: THREAD, beforePosition: 2 }, search: async () => [], model: async (_s, p) => { prompt = p; return { data: { intent: 'question', sentences: [] }, usage: u }; } });
  assert.match(prompt, /EARLIER TODAY\nTHEM: Dentist at 3 today/);
  assert.equal(r.historyTruncated, undefined);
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

test('a 041 without entry ids: the person turn is cited by its message id', async () => {
  const user = await insertUser(db);
  const entry = await storedEntry(user, 'x y z w');
  const r = await converse(user, 'x y z w', { now, contract, rawContentId: entry, thread: { id: THREAD, beforePosition: 3 }, search: async () => [],
    threadContext: async () => [{ ...turns[0]!, entryId: undefined }, turns[1]!],
    model: async () => ({ data: { intent: 'chat', sentences: ['You were tired [1].'] }, usage: u }),
    guard: async (_s, p) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u }) });
  assert.deepEqual(r.used, [{ kind: 'turn', id: M1 }]);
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
