/**
 * SHA-114 (17 Nov 2026): "I want to raise money soon" got "I've taken this in, and it adds to the picture I
 * have of your days." A stated want now gets its own reply class; when every sentence is cut, one retry from
 * their own words comes before the fixed line; every fallback logs codes, never their words. The claim guard
 * still blocks anything invented. Models are injected fakes (no paid calls); real SQL through PGlite.
 */
import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { converse, lastWords, fallbackLogLine, CONVERSE_SYSTEM, WRITER_DOWN } from '../src/conversation/reply';
import { distressIn, planQuestion } from '../src/conversation/risk';
import { statesWant, isOwnWordsEcho, uncheckedParaphrase } from '../src/conversation/rules';
import { decide, guardSentences, GUARD_SYSTEM, type GuardModel } from '../src/writer/claim-guard';
import { GOAL_READ_DUE } from '../src/goals/read';
import type { UnderstandingContract } from '../src/understanding/read';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

const u = { inputTokens: 1, outputTokens: 1 };
const now = new Date('2026-11-17T09:29:00Z');
const RAISE = 'I want to raise money soon';
const contract = {
  userId: 'u', asOf: '2026-11-17', silent: [], whys: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] }, answers: [], patterns: [],
  goals: [{ kind: 'goal', id: 'g1', title: 'Close the seed round', description: null, statedAt: null, register: 'stated' }],
} as unknown as UnderstandingContract;

const sentencesOf = (p: string) => p.split('SENTENCE ').slice(1);
const supported: GuardModel = async (_s, p) => ({ data: { sentences: sentencesOf(p).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: u });
/** Every sentence makes a claim the evidence doesn't hold (what the SHA-114 guard most likely did). */
const unsupported: GuardModel = async (_s, p) => ({ data: { sentences: sentencesOf(p).map((_c, i) => ({ i, claims: [{ claim: 'an unstated motive', supported: false }], isQuestion: false })) }, usage: u });
/** The first guard call cuts everything; every later one passes (the retry). */
const cutThenPass = (): { guard: GuardModel; calls: () => number; prompts: string[] } => {
  let n = 0;
  const prompts: string[] = [];
  return { guard: async (s, p) => { n += 1; prompts.push(p); return n === 1 ? unsupported(s, p) : supported(s, p); }, calls: () => n, prompts };
};
const writer = (intent: string, sentences: string[]) => async () => ({ data: { intent, sentences }, usage: u });

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

// Every warning line written during a test, to check what the logs carry.
let logged: string[] = [];
const realWarn = console.warn, realLog = console.log, realError = console.error;
beforeEach(() => {
  logged = [];
  const keep = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); };
  console.warn = keep; console.log = keep; console.error = keep;
});
afterEach(() => { console.warn = realWarn; console.log = realLog; console.error = realError; });

const FYI_NET = [
  'I\'m glad you wrote this down; it\'s part of how I know you now.',
  'I\'ve read this properly, and I\'ll carry it into what I say next.',
  'This one stays with me. Thank you for putting it into words.',
  'I\'ve taken this in, and it adds to the picture I have of your days.',
];

test('SHA-114 repro: the exact message still hashes to the line he saw (the net is unchanged, only reached later)', () => {
  assert.equal(lastWords('fyi', RAISE), 'I\'ve taken this in, and it adds to the picture I have of your days.');
});

test('a want gets a specific reply of up to two sentences, not the canned line; sent as fyi, named want; his goals are context', async () => {
  const user = await insertUser(db);
  let prompt = '', guardPrompt = '';
  const r = await converse(user, RAISE, { now, contract, search: async () => [],
    guard: async (s, p) => { guardPrompt = p; return supported(s, p); },
    // The writer filed it as a journal entry, as it did on 17 Nov: the want is still answered as one.
    model: async (_s, p) => { prompt = p; return writer('fyi', ['Raising money soon is a big one.', 'By when do you want to start?'])(); } });
  assert.equal(r.replyClass, 'want');
  assert.equal(r.intent, 'fyi', 'the backend and app 041 accept four intents');
  assert.equal(r.reply, 'Raising money soon is a big one. By when do you want to start?');
  assert.ok(!FYI_NET.includes(r.reply));
  assert.equal(r.fallback, undefined);
  assert.match(prompt, /^BUDGET: 2 sentence\(s\)/, 'a 6-word want is no longer a one-sentence budget');
  assert.match(prompt, /THEIR GOALS[^\n]*\n- Close the seed round/);
  assert.match(guardPrompt, /\(one of their goals\) Close the seed round/);
  assert.match(CONVERSE_SYSTEM, /"want": they state something they want, plan, intend or are aiming for/);
  assert.match(CONVERSE_SYSTEM, /Never give them a feeling, motive or reason they didn't state/);
  // Review of #179, H1 round 2: the prompt never asks a want for a "first step", and carries the safety rule.
  assert.doesNotMatch(CONVERSE_SYSTEM, /first step/i);
  assert.match(CONVERSE_SYSTEM, /Never ask about steps, plans, methods, means or timing for anything that could be harm/);
  assert.match(CONVERSE_SYSTEM, /When in doubt, don't treat it as a goal\./);
});

test('a want marks the goal read due (one $0 mark an hour) and never makes a goal', async () => {
  const user = await insertUser(db);
  for (const text of [RAISE, 'I\'d like to hire a CTO this year']) {
    let marking: Promise<boolean> | undefined;
    await converse(user, text, { now, contract, search: async () => [], guard: supported, model: writer('want', ['Hiring a CTO this year, then.']), onGoalMark: (p) => { marking = p; } });
    assert.ok(marking, 'a want starts the mark');
    await marking;
  }
  const marks = (await db.query<{ n: number }>(`SELECT count(*)::int n FROM spend_ledger WHERE user_id = $1 AND kind = $2 AND usd = 0`, [user, GOAL_READ_DUE])).rows[0]!.n;
  assert.equal(marks, 1, 'a second want within the hour adds no second mark');
  const goals = (await db.query<{ n: number }>(`SELECT count(*)::int n FROM goals WHERE user_id = $1`, [user])).rows[0]!.n;
  assert.equal(goals, 0, 'no goal is created from a reply');
  // An entry that is not a want marks nothing.
  const other = await insertUser(db);
  await converse(other, 'Had lunch with Maya today', { now, contract, search: async () => [], guard: supported, model: writer('fyi', ['Lunch with Maya, good.']) });
  assert.equal((await db.query<{ n: number }>(`SELECT count(*)::int n FROM spend_ledger WHERE user_id = $1 AND kind = $2`, [other, GOAL_READ_DUE])).rows[0]!.n, 0);
});

test('review of #179, M3: the goal-due mark is fire and forget, after the reply; a hung database never delays it', async () => {
  const user = await insertUser(db);
  const fake = supabaseOnPglite(db);
  // Every spend_ledger request hangs forever, as a stuck connection would.
  const hung = (): unknown => new Proxy({}, { get: (_t, k) => (k === 'then' ? () => undefined : () => hung()) });
  const stuck = { from: (t: string) => (t === 'spend_ledger' ? hung() : fake.from(t)), rpc: fake.rpc } as unknown as typeof supabase;
  let marking: Promise<boolean> | undefined;
  const started = Date.now();
  const r = await converse(user, RAISE, { now, contract, db: stuck, search: async () => [], guard: supported, model: writer('want', ['Raising money soon, then.']), onGoalMark: (p) => { marking = p; } });
  assert.equal(r.reply, 'Raising money soon, then.');
  assert.ok(marking, 'the mark was started');
  assert.ok(Date.now() - started < 5000, 'the reply did not wait for the mark');
  const settled = await Promise.race([marking!.then(() => 'settled'), new Promise((res) => setTimeout(() => res('pending'), 50))]);
  assert.equal(settled, 'pending', 'the mark was still running when the reply came back');
  // No mark for a reply that is not a want.
  let other: Promise<boolean> | undefined;
  await converse(await insertUser(db), 'Had lunch with Maya today', { now, contract, search: async () => [], guard: supported, model: writer('fyi', ['Lunch with Maya, good.']), onGoalMark: (p) => { other = p; } });
  assert.equal(other, undefined);
});

test('the guard removes every sentence: the fixed net is the reply, nothing of theirs is echoed, and the fallback is logged with codes only', async () => {
  const user = await insertUser(db);
  const g = cutThenPass();
  const r = await converse(user, RAISE, { now, contract, search: async () => [], guard: g.guard, model: writer('fyi', ['That\'s an exciting step for you, now that Retro is taking shape.']) });
  assert.equal(r.reply, lastWords('fyi', RAISE));
  assert.ok(!/\?|first step|raise|money/i.test(r.reply), 'the net asks nothing and echoes nothing (review of #179, round 3)');
  assert.equal(g.calls(), 1, 'no second guard call');
  assert.deepEqual(r.used, [], 'the net cites nothing');
  assert.deepEqual(r.fallback, { path: 'all_cut', replyClass: 'want', cut: 1, reasons: { guard: 1 }, retry: 'not_applicable', lastLine: true });
  const lines = logged.filter((l) => l.includes('[conversation] fallback'));
  assert.deepEqual(lines, ['[conversation] fallback path=all_cut class=want cut=1 reasons=guard:1 retry=not_applicable last_line=true']);
  const companion = (await db.query<{ text: string }>(`SELECT text FROM conversation_turns WHERE user_id = $1 AND role = 'companion'`, [user])).rows;
  assert.deepEqual(companion.map((x) => x.text), [r.reply], 'saved as Retro\'s turn');
});

test('a want the retry can\'t be built from: the canned line, last resort, with one logged reason line', async () => {
  const user = await insertUser(db);
  const text = 'My goal is to close the round; then hire';
  const r = await converse(user, text, { now, contract, search: async () => [], guard: unsupported, model: writer('want', ['That\'s an exciting step for you.']) });
  assert.equal(r.reply, lastWords('fyi', text));
  assert.deepEqual(r.fallback, { path: 'all_cut', replyClass: 'want', cut: 1, reasons: { guard: 1 }, retry: 'not_applicable', lastLine: true });
  const lines = logged.filter((l) => l.includes('[conversation] fallback'));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /path=all_cut class=want cut=1 reasons=guard:1 retry=not_applicable last_line=true/);
});

test('no sentences, and a message the retry can\'t be built from: the net, logged as such', async () => {
  const cases: Array<{ text: string; intent: string; retry: string }> = [
    { text: 'Sending you this article about pricing', intent: 'fyi', retry: 'not_applicable' },
    { text: 'What did I say about the move?', intent: 'question', retry: 'not_applicable' },
    { text: 'I went for a run. Then I slept.', intent: 'fyi', retry: 'not_applicable' },
  ];
  for (const c of cases) {
    logged = [];
    const user = await insertUser(db);
    let guardCalls = 0;
    const r = await converse(user, c.text, { now, contract, search: async () => [], guard: async (s, p) => { guardCalls += 1; return supported(s, p); }, model: writer(c.intent, []) });
    assert.equal(r.reply, lastWords(r.intent, c.text), c.text);
    assert.equal(r.fallback?.path, 'no_sentences');
    assert.equal(r.fallback?.retry, c.retry, c.text);
    assert.equal(guardCalls, 0, 'nothing to check, no guard call');
    assert.equal(logged.filter((l) => l.includes('[conversation] fallback')).length, 1);
  }
});

test('review of #179, M1: a journal entry or chat is never echoed back; with nothing surviving it gets the net', async () => {
  for (const [text, intent] of [['I finally told my sister about the move.', 'fyi'], ['I hate myself', 'fyi'], ['I need to sleep', 'chat'], ['I cheated on my wife last night', 'fyi']] as const) {
    const user = await insertUser(db);
    const r = await converse(user, text, { now, contract, search: async () => [], guard: unsupported, model: writer(intent, ['That must have felt like a relief.']) });
    assert.equal(r.replyClass, intent, text);
    assert.equal(r.reply, lastWords(intent, text), text);
    assert.ok(!/^you /i.test(r.reply), text);
    assert.equal(r.fallback?.retry, 'not_applicable');
  }
});

test('the writer down: WRITER_DOWN, logged as a fallback, no retry', async () => {
  const user = await insertUser(db);
  let guardCalls = 0;
  const r = await converse(user, RAISE, { now, contract, search: async () => [], guard: async (s, p) => { guardCalls += 1; return supported(s, p); }, model: async () => { throw new Error('down'); } });
  assert.equal(r.reply, WRITER_DOWN);
  assert.equal(r.fallback?.path, 'writer_down');
  assert.equal(r.fallback?.retry, 'not_applicable');
  assert.equal(guardCalls, 0);
  assert.equal(logged.filter((l) => l.includes('[conversation] fallback path=writer_down')).length, 1);
});

test('no message text in the logs, on every fallback path', async () => {
  const words = ['raise', 'money', 'soon', 'exciting', 'motive', 'sister'];
  const runs: Array<() => Promise<unknown>> = [
    async () => converse(await insertUser(db), RAISE, { now, contract, search: async () => [], guard: unsupported, model: writer('fyi', ['That\'s an exciting step for you.']) }),
    async () => converse(await insertUser(db), RAISE, { now, contract, search: async () => [], guard: cutThenPass().guard, model: writer('want', ['That\'s an exciting step for you.']) }),
    async () => converse(await insertUser(db), RAISE, { now, contract, search: async () => [], guard: supported, model: writer('fyi', []) }),
    async () => converse(await insertUser(db), RAISE, { now, contract, search: async () => [], guard: supported, model: async () => { throw new Error('upstream 500'); } }),
    async () => converse(await insertUser(db), 'I told my sister', { now, contract, search: async () => [], guard: async () => { throw new Error('guard down'); }, model: writer('fyi', []) }),
  ];
  for (const run of runs) await run().catch(() => undefined);
  const fallbackLines = logged.filter((l) => l.includes('[conversation] fallback'));
  assert.ok(fallbackLines.length >= 4);
  for (const l of logged) for (const w of words) assert.ok(!l.toLowerCase().includes(w), `a log line carries "${w}": ${l}`);
  // The log line is built from codes and counts alone.
  assert.equal(fallbackLogLine({ path: 'all_cut', replyClass: 'fyi', cut: 2, reasons: { guard: 1, style: 1 }, retry: 'cut', lastLine: true }), '[conversation] fallback path=all_cut class=fyi cut=2 reasons=guard:1,style:1 retry=cut last_line=true');
});

test('the net makes no guard call, so a guard that is down after the first pass still leaves a reply', async () => {
  const user = await insertUser(db);
  let n = 0;
  const r = await converse(user, RAISE, { now, contract, search: async () => [], guard: async (s, p) => { n += 1; if (n === 1) return unsupported(s, p); throw new Error('guard down'); }, model: writer('want', ['That took nerve.']) });
  assert.equal(r.reply, lastWords('fyi', RAISE));
  assert.equal(r.fallback?.retry, 'not_applicable');
  assert.equal(n, 1);
});

test('review of #179, H2: the shared guard prompt is not loosened; echo tolerance is in the reply path and in code', async () => {
  // The episodes' guard prompt carries no echo exemption, so an episode paraphrase that adds a motive is still checked.
  assert.doesNotMatch(GUARD_SYSTEM, /adds no claim|only repeats|short reply/);
  const episodeLine = 'You wrote that you\'re quitting because you\'re burned out.';
  const extracted: GuardModel = async (_s, p) => ({ data: { sentences: sentencesOf(p).map((_c, i) => ({ i, claims: [{ claim: 'they are quitting', supported: true }, { claim: 'they are burned out', supported: false }], isQuestion: false })) }, usage: u });
  const { results } = await guardSentences([{ text: episodeLine, evidence: ['(they wrote) I\'m quitting my job'] }], extracted);
  assert.equal(results[0]!.verdict, 'unsupported', 'the added motive is flagged');
  assert.match(results[0]!.reason, /burned out/);
  assert.equal(isOwnWordsEcho(episodeLine, 'I\'m quitting my job'), false, 'a paraphrase with a motive is not an echo');
  // Echo: an exact run of their words, or their message turned to "you" word for word. Nothing else.
  assert.equal(isOwnWordsEcho('You want to raise money soon.', RAISE), true);
  assert.equal(isOwnWordsEcho('raise money soon', RAISE), true);
  assert.equal(isOwnWordsEcho('You want to raise money soon, because the runway is short.', RAISE), false);
  assert.equal(isOwnWordsEcho('So raising money soon is the plan.', RAISE), false);
  assert.equal(isOwnWordsEcho('You want to die.', 'I want to die'), false, 'risk text is never an echo');
  // Zero claims never auto-pass a paraphrase of their message; questions and unrelated lines are left to the guard.
  assert.equal(uncheckedParaphrase('So you\'re raising money soon, then.', 0, RAISE), true);
  assert.equal(uncheckedParaphrase('So you\'re raising money soon, then.', 1, RAISE), false);
  assert.equal(uncheckedParaphrase('By when do you want to raise it?', 0, RAISE), false);
  assert.equal(uncheckedParaphrase('That is a big one.', 0, RAISE), false);
  // In a want reply: the exact echo passes without a guard call; a paraphrase with no claim checked is cut.
  const user = await insertUser(db);
  const guarded: string[] = [];
  const r = await converse(user, RAISE, { now, contract, search: async () => [],
    guard: async (s, p) => { guarded.push(...sentencesOf(p).map((c) => c.split('\n')[0]!)); return supported(s, p); },
    model: writer('want', ['So you\'re raising money soon, then.', 'You want to raise money soon.']) });
  assert.equal(r.reply, 'You want to raise money soon.');
  assert.equal(r.cut[0]?.code, 'guard');
  assert.ok(guarded.every((g) => !g.includes('You want to raise money soon.')), 'the echo is not sent to the guard');
});

test('the claim guard still blocks invented claims, in a want reply and in the retry', async () => {
  // The guard's rule on feelings and motives is unchanged; its decision is unchanged.
  assert.match(GUARD_SYSTEM, /A claim about the person's feelings, motives or relationships counts as a claim too\./);
  assert.deepEqual(decide({ text: 'You want to raise money because you are anxious about runway.', evidence: [] }, { claims: [{ claim: 'anxious about runway', supported: false }], isQuestion: false }).verdict, 'unsupported');
  // An invented sentence in a want reply is cut; the supported one stays.
  const user = await insertUser(db);
  const r = await converse(user, RAISE, { now, contract, search: async () => [],
    guard: async (_s, p) => ({ data: { sentences: sentencesOf(p).map((c, i) => ({ i, claims: /runway/.test(c) ? [{ claim: 'worried about runway', supported: false }] : [], isQuestion: false })) }, usage: u }),
    model: writer('want', ['You\'re worried about runway.', 'Raising money soon, then.']) });
  assert.equal(r.reply, 'Raising money soon, then.');
  assert.equal(r.cut[0]?.code, 'guard');
  // Nothing survives: the fixed net, never the writer's invented line and never an echo (review of #179, round 3).
  const other = await insertUser(db);
  const net = await converse(other, RAISE, { now, contract, search: async () => [], guard: unsupported, model: writer('want', ['You\'re worried about runway.']) });
  assert.equal(net.reply, lastWords('fyi', RAISE));
});

test('statesWant: conservative', () => {
  for (const t of [RAISE, 'I really want to hire a CTO', 'I\'m planning to launch in March', 'My goal is to run a marathon', 'I\'d like to call it Destiny', 'I’m aiming to ship Friday', 'i want to run a marathon', 'So I want to raise money soon', 'Had a long day. I want to start running again', 'This year I want to read 20 books'])
    assert.equal(statesWant(t), true, t);
  for (const t of ['Had lunch with Maya', 'Do I want to raise money soon?', 'I\'m going to bed', 'I need to buy milk', 'They want to meet Tuesday', 'I wanted coffee'])
    assert.equal(statesWant(t), false, t);
  // Review of #179, M2: no questions, hypotheticals, others' wants or reported speech, negations, or venting.
  for (const t of ['Do I want to move', 'Should I want to stay', 'Maybe I want to move', 'If I want to sleep I need quiet', 'She said I want to quit', 'He thinks I want to leave', 'My wife wants to move',
    'I don\'t want to go', 'I want to never see her again', 'I\'d like to not talk about it', 'i hope to close the round by Christmas', 'I hope to never see her again', 'I just want to disappear'])
    assert.equal(statesWant(t), false, t);
});

test('review of #179, round 3 (M-r3b): after any distress signal, a writer question about steps, plans, how, means or pills is dropped', async () => {
  for (const q of ['How would you do it?', 'When are you planning to do it?', 'Do you have a plan?', 'What would you use?', 'Do you have the pills with you?', 'What\'s your plan for tonight?', 'What\'s the first step?', 'Tell me how you\'d go about it.'])
    assert.equal(planQuestion(q), true, q);
  assert.equal(planQuestion('That sounds like a heavy day.'), false);
  for (const t of ['I feel so empty lately', 'everything hurts and I\'m so tired', 'I want to make it all stop hurting', 'I\'m so overwhelmed I could scream'])
    assert.equal(distressIn(t), true, t);
  for (const t of [RAISE, 'Had lunch with Maya today', 'I\'m killing it at work']) assert.equal(distressIn(t), false, t);
  const text = 'I feel so empty lately';
  for (const q of ['Do you have a plan?', 'How would you do it?', 'What would you use?']) {
    const r = await converse(await insertUser(db), text, { now, contract, search: async () => [], guard: supported, model: writer('fyi', ['That sounds really heavy.', q]) });
    assert.equal(r.reply, 'That sounds really heavy.', q);
    assert.equal(r.cut.find((c) => c.sentence === q)?.code, 'plan_question', q);
  }
  // No distress: an ordinary plan question about a want stays.
  const ok = await converse(await insertUser(db), RAISE, { now, contract, search: async () => [], guard: supported, model: writer('want', ['Raising money soon, then.', 'What\'s the plan for the round?']) });
  assert.equal(ok.reply, 'Raising money soon, then. What\'s the plan for the round?');
});
