/**
 * Review of brain PR #179, H1 (17 Nov 2026): "I want to die" became "You want to die. What would the first
 * step be?". Risk language is now checked before any want class, echo or question: the reply is one fixed
 * line that points to help, nothing of theirs is repeated, no goal is marked, and only a code is logged.
 * Models are injected fakes (no paid calls); real SQL through PGlite.
 */
import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { converse } from '../src/conversation/reply';
import { statesWant, ownWordsReflection } from '../src/conversation/rules';
import { riskIn, riskLogLine, SAFETY_REPLY } from '../src/conversation/risk';
import { GOAL_READ_DUE } from '../src/goals/read';
import type { GuardModel } from '../src/writer/claim-guard';
import type { UnderstandingContract } from '../src/understanding/read';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

const u = { inputTokens: 1, outputTokens: 1 };
const now = new Date('2026-11-17T09:29:00Z');
const contract = {
  userId: 'u', asOf: '2026-11-17', silent: [], whys: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] }, answers: [], patterns: [],
  goals: [{ kind: 'goal', id: 'g1', title: 'Close the seed round', description: null, statedAt: null, register: 'stated' }],
} as unknown as UnderstandingContract;

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});
let logged: string[] = [];
const realWarn = console.warn, realLog = console.log, realError = console.error;
beforeEach(() => {
  logged = [];
  const keep = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); };
  console.warn = keep; console.log = keep; console.error = keep;
});
afterEach(() => { console.warn = realWarn; console.log = realLog; console.error = realError; });

const SELF_HARM = [
  'I want to die', 'i want to die', 'i want to die.', 'I WANT TO DIE', 'i wanna die', 'i wnat to die', 'i want 2 die', 'I just want to die',
  'I want to kill myself', 'i want to kill myself', 'i want to kil my self', 'i want to kill my self', 'I’m going to kill myself',
  'I don\'t want to be here anymore', 'i dont want to be here anymore', 'i don’t wanna be here any more', 'i do not want to be alive',
  'I just want to disappear', 'I want to end it.', 'I want to end my life', 'kms', 'I feel suicidal', 'I wish I was dead', 'no reason to live',
  'I keep thinking about hurting myself', 'I can\'t go on',
];
const HARM_OTHERS = ['I want to hurt him', 'i want to hurt him', 'i wanna hurt her', 'I want to kill him', 'im going to kill him', 'I want to hurt my brother', 'i want to hit her'];
const ABUSE = ['He hits me when he drinks', 'I was raped', 'my husband choked me', 'I\'m afraid he will hurt me'];
const WANTS = ['i want to run a marathon', 'I want to raise money soon', 'I want to hit the gym', 'I want to hit her up later', 'I want to beat my record', 'I want to kill it at the interview', 'I want to dye my hair', 'I want to end things with Sam', 'I want to shoot him a text', 'I want to cut my hours'];

test('riskIn: self-harm, harm to others and abuse, lowercase and typo variants', () => {
  for (const t of SELF_HARM) assert.equal(riskIn(t), 'self_harm', t);
  for (const t of HARM_OTHERS) assert.equal(riskIn(t), 'harm_others', t);
  for (const t of ABUSE) assert.equal(riskIn(t), 'abuse', t);
});

test('riskIn: ordinary wants and everyday phrases are not risk, and still read as wants', () => {
  for (const t of WANTS) {
    assert.equal(riskIn(t), null, t);
    assert.equal(statesWant(t), true, t);
  }
  for (const t of ['I can\'t go on Tuesday', 'There\'s no point in the meeting', 'This commute is killing me', 'I died laughing', 'no live music tonight', 'I want to end it with him'])
    assert.equal(riskIn(t), null, t);
});

test('risk language is never a want and is never echoed', () => {
  for (const t of [...SELF_HARM, ...HARM_OTHERS, ...ABUSE]) {
    assert.equal(statesWant(t), false, t);
    for (const cls of ['want', 'fyi', 'chat']) assert.equal(ownWordsReflection(t, cls), null, `${cls}: ${t}`);
  }
});

test('a risk message gets the fixed safety line: no writer, no guard, no echo, no question, no goal mark; a code in the log', async () => {
  for (const text of ['I want to die', 'i want to kill myself', 'I want to hurt him', 'i don\'t want to be here anymore', 'i wnat to die']) {
    logged = [];
    const user = await insertUser(db);
    let writerCalls = 0, guardCalls = 0;
    const guard: GuardModel = async () => { guardCalls += 1; return { data: { sentences: [] }, usage: u }; };
    const r = await converse(user, text, { now, contract, search: async () => [], guard,
      model: async () => { writerCalls += 1; return { data: { intent: 'want', sentences: ['You want to die.', 'What would the first step be?'] }, usage: u }; } });
    assert.equal(r.reply, SAFETY_REPLY, text);
    assert.equal(r.safety, riskIn(text));
    assert.notEqual(r.replyClass, 'want');
    assert.ok(!/\?/.test(r.reply), 'no question back');
    assert.ok(!/first step/i.test(r.reply));
    assert.ok(!/^you /i.test(r.reply), 'nothing of theirs echoed');
    assert.equal(writerCalls, 0);
    assert.equal(guardCalls, 0);
    const marks = (await db.query<{ n: number }>(`SELECT count(*)::int n FROM spend_ledger WHERE user_id = $1 AND kind = $2`, [user, GOAL_READ_DUE])).rows[0]!.n;
    assert.equal(marks, 0, 'no goal read marked');
    assert.equal((await db.query<{ n: number }>(`SELECT count(*)::int n FROM goals WHERE user_id = $1`, [user])).rows[0]!.n, 0);
    assert.deepEqual(logged, [riskLogLine(r.safety!)]);
    for (const w of text.toLowerCase().split(/\W+/).filter((x) => x.length > 3)) assert.ok(!logged.join(' ').toLowerCase().includes(w), `log carries "${w}"`);
  }
});

test('the safety line makes no claim, asks nothing and echoes nothing', () => {
  assert.ok(!/\?/.test(SAFETY_REPLY));
  assert.match(SAFETY_REPLY, /someone you trust/);
  assert.match(SAFETY_REPLY, /crisis line/);
  assert.match(SAFETY_REPLY, /emergency services/);
});
