import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractStatedGoals, MAX_STATED_GOALS, STATED_GOALS_SYSTEM, type StatedGoalsModel } from '../src/onboarding/stated-goals';

const ANSWERS = `Q: What are you hoping changes in your life right now?
A: I want to raise money for Retrospect and move to New York by spring.

Q: What feels like the biggest thing standing in your way?
A: Honestly I go quiet when I feel inadequate and stop reaching out to people.`;

const usage = { inputTokens: 100, outputTokens: 50 };
const replying = (goals: unknown[]): StatedGoalsModel => async () => ({ data: { goals }, usage });

test('a goal quoting the answers is kept', async () => {
  const r = await extractStatedGoals(ANSWERS, replying([
    { title: 'Raise for Retrospect', description: 'Fund the company.', reasoning: '', quote: 'raise money for Retrospect and move to New York' },
  ]));
  assert.equal(r.goals.length, 1);
  assert.equal(r.goals[0]!.title, 'Raise for Retrospect');
  assert.equal(r.dropped, 0);
});

test('a goal whose quote is not in the answers is dropped, and counted', async () => {
  const r = await extractStatedGoals(ANSWERS, replying([
    { title: 'Run a marathon', description: 'x', reasoning: '', quote: 'I want to run a marathon this year' },
    { title: 'Stay in touch', description: 'x', reasoning: '', quote: 'stop reaching out to people' },
  ]));
  assert.deepEqual(r.goals.map((g) => g.title), ['Stay in touch']);
  assert.equal(r.dropped, 1);
});

test('no more than the cap, however many come back', async () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ title: `Goal ${i}`, description: '', reasoning: '', quote: 'raise money for Retrospect' }));
  const r = await extractStatedGoals(ANSWERS, replying(many));
  assert.equal(r.goals.length, MAX_STATED_GOALS);
});

test('em dashes never reach the person', async () => {
  const r = await extractStatedGoals(ANSWERS, replying([
    { title: 'Move — New York', description: 'Big city — big step.', reasoning: '', quote: 'move to New York by spring' },
  ]));
  assert.equal(r.goals[0]!.title.includes('—'), false);
  assert.equal(r.goals[0]!.description.includes('—'), false);
});

test('empty answers make no model call', async () => {
  let called = false;
  const r = await extractStatedGoals('   ', async () => { called = true; return { data: {}, usage }; });
  assert.equal(called, false);
  assert.deepEqual(r.goals, []);
});

test('a malformed reply yields no goals rather than an error', async () => {
  const r = await extractStatedGoals(ANSWERS, async () => ({ data: { goals: 'nope' }, usage }));
  assert.deepEqual(r.goals, []);
});

// ── Q6 (F390): up to 8, with "why" and "what done looks like" only when the person said so ──

const RICH = `Q: A year from now, what do you want to be true?
A: I want to run the Berlin marathon because my dad ran it at my age, and I will know I made it when I cross the line in under four hours.
I also want to write a novel. And learn Spanish, save for a flat, sleep better, cook at home, read more, call my sister weekly, and paint again.`;

test('Q6: the cap is 8', async () => {
  assert.equal(MAX_STATED_GOALS, 8);
  const nine = ['run the Berlin marathon', 'write a novel', 'learn Spanish', 'save for a flat', 'sleep better', 'cook at home', 'read more', 'call my sister weekly', 'paint again']
    .map((q, i) => ({ title: `Goal ${i}`, description: '', reasoning: '', quote: q }));
  const r = await extractStatedGoals(RICH, replying(nine));
  assert.deepEqual(r.goals.map((g) => g.title), ['Goal 0', 'Goal 1', 'Goal 2', 'Goal 3', 'Goal 4', 'Goal 5', 'Goal 6', 'Goal 7']);
});

test('Q6: why and done-looks-like are kept when the person said so, each with its own verified quote', async () => {
  const r = await extractStatedGoals(RICH, replying([{
    title: 'Run the Berlin marathon', description: 'A marathon in Berlin.', reasoning: 'Your dad ran it.', quote: 'I want to run the Berlin marathon',
    why: 'Your dad ran it at your age.', whyQuote: 'because my dad ran it at my age',
    doneLooksLike: 'You cross the line in under four hours.', doneQuote: 'when I cross the line in under four hours',
  }]));
  assert.deepEqual(r.goals[0], {
    title: 'Run the Berlin marathon', description: 'A marathon in Berlin.', reasoning: 'Your dad ran it.', quote: 'I want to run the Berlin marathon',
    why: 'Your dad ran it at your age.', whyQuote: 'because my dad ran it at my age',
    doneLooksLike: 'You cross the line in under four hours.', doneQuote: 'when I cross the line in under four hours',
  });
  assert.equal(r.detailsDropped, 0);
});

test('Q6: a why or a target the person never said is left off; the goal itself is kept', async () => {
  const r = await extractStatedGoals(RICH, replying([
    { title: 'Write a novel', description: 'A book.', reasoning: '', quote: 'I also want to write a novel', why: 'You want to be remembered.', whyQuote: 'so that people remember me', doneLooksLike: 'A finished draft by June.', doneQuote: 'a finished draft by June' },
    { title: 'Learn Spanish', description: 'A language.', reasoning: '', quote: 'learn Spanish', why: 'For travel.' },
    { title: 'Sleep better', description: 'Rest.', reasoning: '', quote: 'sleep better', why: '', whyQuote: '', doneLooksLike: '   ' },
  ]));
  assert.equal(r.goals.length, 3);
  assert.equal(r.dropped, 0);
  for (const g of r.goals) for (const k of ['why', 'whyQuote', 'doneLooksLike', 'doneQuote']) assert.equal(k in g, false, `${g.title} has no ${k}`);
  assert.equal(r.detailsDropped, 3, 'two with a quote that is not in the answers, one with no quote at all; empty ones are not counted');
});

test('Q6: backward-compatible: the four old fields are always strings, the new ones are extra keys only', async () => {
  const r = await extractStatedGoals(RICH, replying([
    { title: 'Read more', quote: 'read more' },
    { title: 'Run the Berlin marathon', description: 'A marathon.', reasoning: 'x', quote: 'run the Berlin marathon', why: 'Your dad — he ran it.', whyQuote: 'because my dad ran it at my age' },
  ]));
  // What the backend (AgentStatedGoal) and the app's decoder read today.
  for (const g of JSON.parse(JSON.stringify(r.goals)) as Array<Record<string, unknown>>) {
    for (const k of ['title', 'description', 'reasoning', 'quote']) assert.equal(typeof g[k], 'string', `${k} is a string`);
  }
  assert.deepEqual(Object.keys(r.goals[0]!), ['title', 'description', 'reasoning', 'quote'], 'a goal with nothing extra has exactly the old shape');
  assert.equal(r.goals[1]!.why, 'Your dad, he ran it.', 'no em dashes in the new fields either');
});

test('Q6: a very long why is cut to one short passage', async () => {
  const r = await extractStatedGoals(RICH, replying([{ title: 'Run', description: '', reasoning: '', quote: 'run the Berlin marathon', why: 'because '.repeat(200), whyQuote: 'because my dad ran it at my age' }]));
  assert.ok(r.goals[0]!.why!.length <= 300);
});

test('Q6: the prompt asks for why and done only when said, and never to set a target', () => {
  assert.ok(STATED_GOALS_SYSTEM.includes('At most 8'));
  assert.ok(STATED_GOALS_SYSTEM.includes('Never guess a reason'));
  assert.ok(STATED_GOALS_SYSTEM.includes('Never set a target for them'));
  assert.ok(STATED_GOALS_SYSTEM.includes('"whyQuote"') && STATED_GOALS_SYSTEM.includes('"doneQuote"'));
});
