/** Gate F-V (goal 18): continuous across a day, quiet when it should be, bounded, honest. */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { converse, buildContext, citable, lastWords, stockAck, WRITER_DOWN, CONVERSE_SYSTEM, CITATION_KINDS } from '../src/conversation/reply';
import type { UnderstandingContract } from '../src/understanding/read';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

const u = { inputTokens: 1, outputTokens: 1 };
const now = new Date('2026-10-20T18:00:00Z');
const contract = {
  userId: 'u', asOf: '2026-10-20', silent: [], goals: [], whys: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] }, answers: [],
  patterns: [{ kind: 'pattern', id: 'p1', label: 'Skips the Saturday run after a late Friday', confidence: 0.8, instances: 3, firstSeenAt: null, lastSeenAt: null, trajectory: null, trajectoryDetail: null, register: 'stated' }],
} as unknown as UnderstandingContract;
const allSupported = async (_s: string, p: string) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u });

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

test("earlier today reaches the reply; yesterday's doesn't", async () => {
  const user = await insertUser(db);
  await db.query(`INSERT INTO conversation_turns (user_id, role, text, created_at) VALUES ($1, 'person', 'Dentist at 3 today, dreading it', $2), ($1, 'person', 'Old thing from yesterday', $3)`,
    [user, new Date(now.getTime() - 5 * 3600e3).toISOString(), new Date(now.getTime() - 26 * 3600e3).toISOString()]);
  let prompt = '';
  await converse(user, 'How did it go?', { now, contract, search: async () => [], guard: allSupported, model: async (_s, p) => { prompt = p; return { data: { intent: 'question', sentences: [] }, usage: u }; } });
  assert.match(prompt, /EARLIER TODAY\nTHEM: Dentist at 3 today/);
  assert.match(prompt, /THEIR NEW MESSAGE, THE ONE TO REPLY TO\nHow did it go\?/);
  assert.doesNotMatch(prompt, /Old thing from yesterday/);
});

// ── F358 (16 Nov 2026): answer a question; acknowledge a journal entry in its own terms; never a fixed line, never silence ──

/** What the backend can store (backend/src/conversation/doors.ts sourceKindOf + storableUsed): one unmappable citation silences the reply. */
const BACKEND_KINDS = new Set(['entry', 'fact', 'answer', 'pattern', 'saved', 'turn', 'item', 'raw_content', 'said_today']);
const mappable = (used: Array<{ kind: unknown; id: unknown }>) => used.every((x) => BACKEND_KINDS.has(String(x.kind)) && typeof x.id === 'string' && x.id.length > 0);

test('F358 fyi: a journal entry gets a specific acknowledgement, saved as Retro\'s turn; what they just wrote is evidence for it', async () => {
  const user = await insertUser(db);
  let evidence = '';
  const r = await converse(user, 'Had lunch with Maya and finally told her about the move.', { now, contract, search: async () => [],
    guard: async (s, p) => { evidence = p; return allSupported(s, p); },
    model: async () => ({ data: { intent: 'fyi', sentences: ['Telling Maya about the move sounds like a weight off.'] }, usage: u }) });
  assert.equal(r.intent, 'fyi');
  assert.equal(r.reply, 'Telling Maya about the move sounds like a weight off.');
  assert.match(evidence, /\(they just wrote, in their own words\) Had lunch with Maya and finally told her about the move\./);
  assert.deepEqual(r.used, [], 'their new message is evidence, never a citation');
  const n = (await db.query<{ n: number }>(`SELECT count(*)::int n FROM conversation_turns WHERE user_id = $1 AND role = 'companion'`, [user])).rows[0]!.n;
  assert.equal(n, 1);
});

test('F358: the system prompt asks for an answer to a question and a specific acknowledgement of an entry, and bans the stock lines', () => {
  assert.match(CONVERSE_SYSTEM, /"question": they are asking you something\. Answer it in your first sentence/);
  assert.match(CONVERSE_SYSTEM, /"fyi": a journal entry/);
  assert.match(CONVERSE_SYSTEM, /Always reply with at least one sentence/);
  assert.match(CONVERSE_SYSTEM, /never "Got it\.", "Kept\."/);
  assert.doesNotMatch(CONVERSE_SYSTEM, /say nothing/i);
});

test('F358: a stock acknowledgement from the writer is cut, for every intent, and the reply is still not empty', async () => {
  for (const line of ['Got it.', 'Kept.', 'Noted.', 'Okay.', 'Thank you for sharing that.', 'Thanks for sharing!', 'Ok, got it.']) {
    assert.ok(stockAck(line), line);
    for (const intent of ['fyi', 'question', 'chat'] as const) {
      const user = await insertUser(db);
      const r = await converse(user, 'Long day, the demo slipped again', { now, contract, search: async () => [], guard: allSupported, model: async () => ({ data: { intent, sentences: [line] }, usage: u }) });
      assert.ok(r.reply.trim().length > 0, `${intent}: never silent`);
      assert.notEqual(r.reply.trim().toLowerCase(), line.toLowerCase());
      assert.equal(stockAck(r.reply), null, 'the net line is not itself a stock line');
      assert.match(r.cut[0]!.reason, /stock acknowledgement/);
    }
  }
  for (const fine of ['Take the day.', 'Telling Maya sounds like a weight off.', 'Thanks for telling me about Maya; that took some nerve.']) assert.equal(stockAck(fine), null, fine);
});

test('#173 thread: with the writer down twice the intent is unknown, so the line claims no action, even for a correction', async () => {
  for (const text of ['That is wrong, I never said I quit the gym.', 'How am I doing?', 'Went for a run before work.']) {
    const user = await insertUser(db);
    let corrected = false;
    const r = await converse(user, text, { now, contract, search: async () => [], guard: allSupported, model: async () => { throw new Error('down'); },
      correct: async () => { corrected = true; throw new Error('must not run'); } });
    assert.equal(r.reply, WRITER_DOWN);
    assert.equal(r.intent, 'chat');
    assert.deepEqual(r.used, []);
    assert.equal(corrected, false);
    assert.doesNotMatch(r.reply, /taken|read this|kept|changed that|glad you wrote|stays with me|noted/i);
    assert.match(r.reply, /Nothing has been changed/);
  }
});

test('F358: no reply is ever empty, whatever the writer does: no sentences or every sentence cut', async () => {
  const cases: Array<{ name: string; text: string; model: () => Promise<{ data: { intent?: string; sentences?: string[] }; usage: typeof u }>; intent: string }> = [
    { name: 'fyi, no sentences', text: 'sending you this article', model: async () => ({ data: { intent: 'fyi', sentences: [] }, usage: u }), intent: 'fyi' },
    { name: 'question, no sentences', text: 'What did I say about the move?', model: async () => ({ data: { intent: 'question', sentences: [] }, usage: u }), intent: 'question' },
    { name: 'chat, all cut', text: 'hey', model: async () => ({ data: { intent: 'chat', sentences: ['Be kind to yourself.'] }, usage: u }), intent: 'chat' },
  ];
  for (const c of cases) {
    const user = await insertUser(db);
    const r = await converse(user, c.text, { now, contract, search: async () => [], guard: allSupported, model: c.model as never });
    assert.ok(r.reply.trim().length > 0, c.name);
    assert.equal(r.intent, c.intent, c.name);
    assert.equal(r.reply, lastWords(r.intent, c.text), c.name);
    assert.deepEqual(r.used, [], `${c.name}: the net cites nothing`);
    assert.equal(mappable(r.used), true);
  }
  // A question that can't be answered is told so, not acknowledged like an entry.
  assert.match(lastWords('question', 'x'), /don't know enough|can't answer/);
});

test('F358: a journal entry gets at most two sentences and at most one question back', async () => {
  const user = await insertUser(db);
  const r = await converse(user, 'Today was long. The demo slipped, I argued with Sam about scope, then walked home the long way and felt a bit better by the river, which surprised me a little.', { now, contract, search: async () => [], guard: allSupported,
    model: async () => ({ data: { intent: 'fyi', sentences: ['The walk by the river doing its work is worth knowing.', 'What was the argument about?', 'How did Sam take it?', 'Will the demo move?'] }, usage: u }) });
  assert.equal(r.reply, 'The walk by the river doing its work is worth knowing. What was the argument about?');
  assert.ok(r.cut.some((c) => /second question|budget/.test(c.reason)));
});

test('F358: every citation a reply carries is one the backend can store; a context line it could not map is never numbered', async () => {
  const user = await insertUser(db);
  const p1 = (await db.query<{ id: string }>(`INSERT INTO behavior_patterns (user_id, slug, label, status, grouping_key) VALUES ($1, 'f358-run', 'Skips the Saturday run after a late Friday', 'live', 'f358-run') RETURNING id`, [user])).rows[0]!.id;
  const live = { ...contract, patterns: [{ ...contract.patterns[0]!, id: p1 }, { ...contract.patterns[0]!, id: '' }] } as typeof contract;
  const ctx = buildContext(live, [{ kind: 'weird' as never, id: 'x1', snippet: 'something', happened_at: null } as never, { kind: 'fact', id: '', snippet: 'no id', happened_at: null } as never], true);
  assert.deepEqual(ctx.map((l) => [l.n, l.kind, l.id]), [[1, 'pattern', p1]], 'the empty id and the unknown kind never get a number');
  for (const k of CITATION_KINDS) assert.ok(BACKEND_KINDS.has(k), `the backend must know "${k}"`);
  const r = await converse(user, 'Do I usually skip the Saturday run?', { now, contract: live, search: async () => [], guard: allSupported,
    model: async () => ({ data: { intent: 'question', sentences: ['Yes, after a late Friday you usually do [1].', 'And this one cites nothing real [7].'] }, usage: u }) });
  assert.deepEqual(r.used, [{ kind: 'pattern', id: p1 }]);
  assert.equal(mappable(r.used), true);
  assert.equal(citable({ kind: 'pattern', id: '' }), false);
  assert.equal(citable({ kind: 'said_today', id: 'x' }), false, 'the brain no longer cites by timestamp');
});

test('bounded, and restating or stock comfort is cut; its own words never become their material', async () => {
  const user = await insertUser(db);
  // The cited pattern is a live row of theirs: a reply citing a claim that no longer exists is not saved (review 3 M4).
  const p1 = (await db.query<{ id: string }>(`INSERT INTO behavior_patterns (user_id, slug, label, status, grouping_key) VALUES ($1, 'saturday-run', 'Skips the Saturday run after a late Friday', 'live', 'saturday-run') RETURNING id`, [user])).rows[0]!.id;
  const live = { ...contract, patterns: contract.patterns.map((x) => ({ ...x, id: p1 })) } as typeof contract;
  const r = await converse(user, 'I skipped my run again because I stayed up late Friday', { now, contract: live, search: async () => [], guard: allSupported, model: async () => ({ data: { intent: 'chat', sentences: [
    'It sounds like you skipped your run because you stayed up late Friday.',
    'Be kind to yourself.',
    'That makes three Saturdays after a late Friday [1].',
    'Want me to keep Sunday mornings open instead?',
    'Fifth sentence over budget.',
  ] }, usage: u }) });
  assert.equal(r.reply, 'That makes three Saturdays after a late Friday. Want me to keep Sunday mornings open instead?');
  assert.deepEqual(r.cut.map((c) => c.reason.slice(0, 20)), ['restates their own w', 'stock comfort, not a', 'over the 2-sentence ']);
  assert.deepEqual(r.used, [{ kind: 'pattern', id: p1 }]);
  assert.equal((await db.query(`SELECT 1 FROM conversation_turns WHERE user_id = $1 AND role = 'companion'`, [user])).rows.length, 1, 'saved through the atomic save');
  const raw = await db.query<{ content: string }>(`SELECT content FROM raw_content WHERE user_id = $1`, [user]);
  assert.deepEqual(raw.rows.map((x) => x.content), ['I skipped my run again because I stayed up late Friday'], 'only their words are their material');
});

test('#170: a file they keep stays out of the reply unless they ask; search gives no trust, so it is looked up', async () => {
  const user = await insertUser(db);
  const kept = (await db.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'resume', 'Resume: led the Lisbon office move') RETURNING id`, [user])).rows[0]!.id;
  const hit = { kind: 'item' as const, id: kept, snippet: 'Resume: led the Lisbon office move', happened_at: null, score: 1 };
  const promptFor = async (text: string) => {
    let prompt = '';
    await converse(user, text, { now, contract, search: async () => [hit], guard: allSupported, model: async (_s, p) => { prompt = p; return { data: { intent: 'chat', sentences: [] }, usage: u }; } });
    return prompt;
  };
  assert.doesNotMatch(await promptFor('Thinking about the Lisbon office move today'), /led the Lisbon office move/, 'not volunteered');
  assert.match(await promptFor('What did my resume say about Lisbon?'), /led the Lisbon office move/, 'given when asked');
  // A lookup that fails leaves trust unknown, and unknown stays out even when asked.
  let prompt = '';
  await converse(user, 'What did my resume say about Lisbon?', { now, contract, search: async () => [hit], trustOf: async () => { throw new Error('down'); }, guard: allSupported, model: async (_s, p) => { prompt = p; return { data: { intent: 'chat', sentences: [] }, usage: u }; } });
  assert.doesNotMatch(prompt, /led the Lisbon office move/);
});

test('"that\'s wrong" goes to the corrections path', async () => {
  const user = await insertUser(db);
  let corrected = '';
  const r = await converse(user, "That's wrong, I don't skip runs after late Fridays", { now, contract, search: async () => [], guard: allSupported,
    model: async () => ({ data: { intent: 'correction', sentences: [] }, usage: u }),
    correct: async (_u, t) => { corrected = t; return { outcome: 'applied', target: { n: 1, kind: 'pattern', id: 'p1', text: 'Skips the Saturday run after a late Friday' }, retired: 1, echo: 'Got it. I\'ll stop saying "Skips the Saturday run after a late Friday".', usage: u }; } });
  assert.match(corrected, /don't skip runs/);
  assert.match(r.reply, /I'll stop saying/);
});
