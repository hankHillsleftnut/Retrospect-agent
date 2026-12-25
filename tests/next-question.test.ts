/** The next thing to say in onboarding: easy first, then only what this person could be asked, and never an error. */
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { makeOnboardingRouter } from '../src/routes/onboarding';
import { gatherPerson } from '../src/story/gather';
import { loadOnboardingFacts } from '../src/onboarding/pipeline';
import { buildPool } from '../src/questions/run-first-pass';
import type { Person } from '../src/story/evidence';
import { BASELINE, MAX_QUESTIONS, keepAnswer, nextQuestion, parseAsk, questionProblem, type NextDeps, type Turn, nextOptions } from '../src/story/next-question';

let db: PGlite;
before(async () => { ({ db } = await freshDatabase()); const f = supabaseOnPglite(db); Object.assign(supabase, { from: f.from, rpc: f.rpc }); });
afterEach(() => { delete process.env.ONBOARDING_NEXT_QUESTION; });

const usage = { inputTokens: 1, outputTokens: 1 };
const person: Person = { asOf: '2026-10-20', evidence: [{ id: 'a', date: '2026-10-12', source: 'calendar', who: 'did', text: 'Calendar event: Woodworking class' }] };
const q = (i: number): Turn => ({ role: 'retro', text: BASELINE[i]!.say, questionId: BASELINE[i]!.id });
const me = (text: string, more: Partial<Turn> = {}): Turn => ({ role: 'person', text, ...more });
const two: Turn[] = [q(0), me('A big launch at work.'), q(1), me('I would be making furniture part-time.')];
const deps = (data: unknown, more: Partial<NextDeps> = {}): NextDeps => ({ gather: async () => person, model: async () => ({ data, usage }), keep: async () => {}, spent: () => {}, maySpend: async () => true, ...more });
const ask = (turns: Turn[], connected: string[] = ['google']) => ({ userId: 'u', turnId: 't1', turns, connected });
const good = { move: 'ask', say: 'You have a woodworking class coming up. Who knows you want to do this part-time?', basis: [{ item: 1, quote: 'Woodworking class' }, { item: 1, quote: 'Invented thing' }, { item: 0, quote: 'making furniture part-time' }] };

test('two easy questions come first and need no model; then one source is needed to go on', async () => {
  const never = deps(null, { model: async () => { throw new Error('called'); } });
  assert.equal((await nextQuestion(ask([], []), never)).questionId, BASELINE[0].id);
  assert.equal((await nextQuestion(ask(two.slice(0, 2), []), never)).questionId, BASELINE[1].id);
  const offer = await nextQuestion(ask(two, []), never);
  assert.equal(offer.move, 'offer_connect');
  const after = [...two, { role: 'retro', text: offer.say, questionId: offer.questionId } as Turn, me('No thanks', { outcome: 'declined' })];
  assert.equal((await nextQuestion(ask(after, []), never)).move, 'offer_connect');
  assert.equal((await nextQuestion(ask(after), deps(good))).move, 'ask');
});

test('a specific question carries only reasons that are really there', async () => {
  const r = await nextQuestion(ask(two), deps(good));
  assert.deepEqual([r.turnId, r.move, r.stage, r.say], ['t1', 'ask', 'specific', good.say]);
  assert.deepEqual(r.basis, [{ kind: 'calendar', quote: 'Woodworking class' }, { kind: 'conversation', quote: 'making furniture part-time' }]);
});

test('what the model may not say: two questions, too long, clinical, asked before, or a closed subject', () => {
  assert.equal(questionProblem('Who knows you want this?', two, []), null);
  assert.match(questionProblem('Who knows? And why?', two, [])!, /one question/);
  assert.match(questionProblem(`${'so '.repeat(50)}why?`, two, [])!, /long/);
  assert.match(questionProblem('Is it your depression?', two, [])!, /clinical/);
  assert.match(questionProblem(BASELINE[0].say, two, [])!, /already asked/);
  assert.match(questionProblem('How are things with your father now?', two, ['How are things with your father?'])!, /closed/);
});

test('a bad, late or unaffordable question becomes an easy one, never an error', async () => {
  for (const d of [deps({ say: 'Two? Questions?' }), deps(null), deps(good, { model: async () => { throw new Error('timeout'); } }), deps(good, { gather: async () => { throw new Error('db'); } }), deps(good, { maySpend: async () => false })]) {
    const r = await nextQuestion(ask(two), d);
    assert.deepEqual([r.move, r.questionId], ['ask', BASELINE[2].id]);
  }
});

test('declined closes a subject for good, and the prompt says so', async () => {
  let seen = '';
  const turns: Turn[] = [...two, { role: 'retro', text: 'How are things with your father?', questionId: 'q:1' }, me('', { outcome: 'declined' })];
  await nextQuestion(ask(turns), deps(good, { model: async (_s, p) => { seen = p; return { data: good, usage }; } }));
  assert.match(seen, /CLOSED SUBJECTS\n- How are things with your father\?/);
  assert.match(seen, /THEM: \(would rather not talk about it\)/);
});

test('words that may have been misheard are read back, and not kept', async () => {
  let kept = 0;
  const r = await nextQuestion(ask([q(0), me('Mostly jeopardy.', { via: 'voice', unclear: true })]), deps(good, { keep: async () => { kept++; } }));
  assert.equal(r.move, 'check');
  assert.match(r.say, /Did you say "Mostly jeopardy\."\?/);
  assert.equal(kept, 0);
});

test('someone who says they want to die is not asked another question', async () => {
  const r = await nextQuestion(ask([q(0), me('I don’t want to live')]), deps(good, { model: async () => { throw new Error('called'); } }));
  assert.equal(r.move, 'done');
  assert.match(r.say, /988/);
});

test('a read-back is not a question of its own: yes keeps the words, no asks again, and nothing is skipped', async () => {
  const kept: Turn[][] = [], d = deps(good, { keep: async (a) => { kept.push(a.turns); } });
  const misheard = me('A big lunch at work.', { via: 'voice', unclear: true }), check: Turn = { role: 'retro', text: 'Did you say "A big lunch at work."?', questionId: 'check:q:1' };
  for (const [reply, said] of [['Yes, that\u2019s right.', 'A big lunch at work.'], ['No, a big launch at work.', 'No, a big launch at work.']] as const) {
    const r = await nextQuestion(ask([q(0), misheard, check, me(reply)]), d);
    assert.equal(r.questionId, BASELINE[1].id);
    assert.deepEqual(kept.pop()!.map((t) => [t.questionId, t.text, !!t.unclear]), [[BASELINE[0].id, BASELINE[0].say, false], [undefined, said, false]]);
  }
  const no: Turn[] = [q(0), misheard, check, me('No.')];
  assert.equal((await nextQuestion(ask(no), d)).questionId, BASELINE[0].id);
  assert.equal(kept.length, 0);
  assert.equal((await nextQuestion(ask([...no, q(0), me('A big launch at work.')]), d)).questionId, BASELINE[1].id);
  const long = await nextQuestion(ask([q(0), me('\u6211'.repeat(900), { unclear: true })]), d);
  assert.ok(long.say.length < 260);
});

test('it ends', async () => {
  const many = Array.from({ length: MAX_QUESTIONS }, (_, i): Turn[] => [{ role: 'retro', text: `Q${i}?`, questionId: `q:${i}` }, me('Yes.')]).flat();
  assert.equal((await nextQuestion(ask(many), deps(good))).move, 'done');
});

test('an answer is kept once with its question, as their own words; a skip is not', async () => {
  const user = await insertUser(db), a = { userId: user, turnId: 't9', turns: two, connected: [] };
  await keepAnswer(a); await keepAnswer(a);
  await keepAnswer({ ...a, turnId: 't10', turns: [q(0), me('', { outcome: 'skipped' })] });
  const p = await gatherPerson(user);
  assert.deepEqual(p.evidence.map((e) => [e.who, e.text]), [['said', 'I would be making furniture part-time.']]);
  const { rows } = await db.query<{ metadata: any }>('SELECT metadata FROM raw_content WHERE user_id = $1 AND content_type = \'onboarding_answer\'', [user]);
  // One more answer: the whole conversation so far is the newest profile, and only that one is left to read.
  await keepAnswer({ ...a, turnId: 't11', turns: [...two, q(2), me('Ask my sister.')] });
  await keepAnswer(a);
  const facts = await loadOnboardingFacts(user, supabase);
  assert.deepEqual([facts.outstandingRows, facts.hasOwnAnswers], [1, true]);
  const pool = await buildPool(user, supabase);
  assert.equal(pool[0]!.text, `${BASELINE[0]!.say}\nA big launch at work.\n\n${BASELINE[1]!.say}\nI would be making furniture part-time.\n\n${BASELINE[2]!.say}\nAsk my sister.`);
  assert.equal(pool[0]!.ownWords, true);
  assert.equal(rows[0]!.metadata.questionKey, BASELINE[1].id);
});

test('the door: hidden when off, plain about a bad request, and it answers when on', async () => {
  const recorded: string[] = [];
  const app = express().use(express.json()).use('/o', makeOnboardingRouter({ checkSpend: async () => ({ allowed: true }) as any, recordSpend: async (_u, k) => { recorded.push(k); return 0; }, next: { gather: async () => person, model: async () => ({ data: good, usage }), keep: async () => {} } }));
  const server = app.listen(0), url = `http://127.0.0.1:${(server.address() as { port: number }).port}/o/next-turn`;
  const post = (body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post(ask(two))).status, 404);
    process.env.ONBOARDING_NEXT_QUESTION = 'on';
    assert.equal((await post({ userId: 'u' })).status, 400);
    const r = await post(ask(two));
    assert.equal(((await r.json()) as any).say, good.say);
    assert.deepEqual(recorded, ['onboarding_next_turn']);
  } finally { server.close(); }
  assert.match(String(parseAsk({ userId: 'u', turnId: 't', turns: [{ role: 'x', text: '' }], connected: [] })), /role/);
});

test('mid-thread, a question that fails stays with what they said instead of changing the subject, once', async () => {
  const deep: Turn[] = [...two, { role: 'retro', text: 'Who knows?', questionId: 'q:1' }, me('Only Priya, and she keeps asking me when.')];
  const r = await nextQuestion(ask(deep), deps(null));
  assert.match(r.say, /stay with that/);
  const again = await nextQuestion(ask([...deep, { role: 'retro', text: r.say, questionId: r.questionId }, me('I suppose it is mostly the money again.')]), deps(null));
  assert.equal(again.questionId, BASELINE[2].id);
});

test('a question is never cut off by thinking: it is off where it can be, and has room where it cannot', () => {
  const now = nextOptions('claude-sonnet-5-5');
  assert.ok(now.thinking && now.maxTokens === 500);
  const other = nextOptions('some-other-model');
  assert.ok(!other.thinking && other.maxTokens >= 3000);
});
