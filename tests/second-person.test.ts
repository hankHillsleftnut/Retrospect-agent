/** Change 20 gate (F99): what the brain knows about a person is written to them. Bars declared in the fixture before the code. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { thirdPersonIssue, toSecondPerson } from '../src/text/second-person';
import { FIRST_PASS_SYSTEM, vetFirstPass, type PoolItem, type Question } from '../src/questions/first-pass';
import { RESEARCH_SYSTEM, vetResearch, type QuestionState } from '../src/questions/research';
import { makeUnderstandingRouter, makeClaimsRouter } from '../src/routes/understanding';
import type { UnderstandingContract } from '../src/understanding/read';

type Case = { id: string; kind: 'detect' | 'rewrite'; text: string; expect: string };
const cases = (JSON.parse(readFileSync(join(__dirname, 'fixtures', 'gates', 'w-you-voice.json'), 'utf8')) as { cases: Case[] }).cases;
const detect = cases.filter((c) => c.kind === 'detect'), rewrite = cases.filter((c) => c.kind === 'rewrite');

test('the gate set is the size it was declared at: 14 third-person lines, 13 fine lines, 41 rewrite cases (all left exactly as written, #170)', () => {
  assert.deepEqual([detect.filter((c) => c.expect === 'third_person').length, detect.filter((c) => c.expect === 'ok').length, rewrite.length, rewrite.filter((c) => c.expect === c.text).length], [14, 13, 41, 41]);
});

test('gate: every third-person reference to the person is caught; no line that says "you" is (bars: 100%, 0)', () => {
  const wrong = detect.filter((c) => (thirdPersonIssue(c.text) ? 'third_person' : 'ok') !== c.expect).map((c) => `${c.id}: ${c.text}`);
  assert.deepEqual(wrong, []);
});

test('gate: automatic they-to-you rewriting is disabled; every line stays exactly as written', () => {
  for (const c of rewrite) assert.equal(toSecondPerson(c.text), c.expect, c.id);
});

test('fail safe: every third-person line stays exactly as written and is still flagged (#170)', () => {
  for (const c of [...detect.filter((x) => x.expect === 'third_person'), ...rewrite.filter((x) => !/\b(you|your)\b/i.test(x.text))]) {
    const out = toSecondPerson(c.text);
    assert.equal(out, c.text, c.id);
    if (/\bthe(y|m|ir|irs|mselves|mself)\b/i.test(c.text)) assert.ok(thirdPersonIssue(out), c.id);
  }
});

test('#170 re-review: names, possessives, it\'s and copula groups stay unchanged and flagged', () => {
  for (const text of [
    'They hired Will, and they quit within a month.',
    'They hired May, and they quit within a month.',
    'They hired Per, and they quit within a month.',
    "It's Sam; they decide.",
    'It’s Sam; they decide.',
    "it's sam; they decide.",
    "They are Sam's roommates; they split the rent.",
    'They are Sam’s roommates; they split the rent.',
    "They are sam's roommates; they split the rent.",
    'They are twins.',
    'They are cofounders.',
    "They're twins.",
    'They’re cofounders.',
    'They are cofounders and they raise money together.',
    'They are Will.',
    'They hired Will.',
  ]) {
    assert.equal(toSecondPerson(text), text, text);
    assert.ok(thirdPersonIssue(text), text);
  }
});

test('#170 review probes: a "they" that could be someone else never becomes "you", so no fact changes', () => {
  for (const t of [
    'They work with two designers; they report to them weekly.',
    'Sam visits on Sundays; they bring lunch.',
    'Their recruiter called twice; they want an answer by Friday.',
    'The interviewers liked their portfolio and they asked for a second round.',
  ]) assert.equal(toSecondPerson(t), t);
});

// ── The writers ──────────────────────────────────────────────────────────────

test('neither answer-writing prompt asks for third person; both ask for "you" (fails on main)', () => {
  for (const [name, prompt] of [['first pass', FIRST_PASS_SYSTEM], ['research', RESEARCH_SYSTEM]] as const) {
    assert.doesNotMatch(prompt, /third person|as "they"/i, name);
    assert.match(prompt, /second person/, name);
    assert.match(prompt, /"You work as a product designer\."/, name);
  }
});

const q = (id: number): Question => ({ id, domainId: 'who', text: 'What do they do for work, concretely?', requiresOwnWords: false, hypothesisOnly: false });
const pool = [{ handle: 'E1', ref: { raw_content_id: 'r1' }, ownWords: true, label: 'journal', text: 'I work as a product designer at a small studio.', quotable: 'I work as a product designer at a small studio.' }] as unknown as PoolItem[];
const cite = [{ handle: 'E1', quote: 'I work as a product designer' }];

test('the first pass preserves third-person answers so the voice check can flag them', () => {
  const [o] = vetFirstPass([q(1)], pool, { answers: [{ question: 1, answer: 'They work as a product designer, and their studio is small.', evidence: cite }] });
  assert.equal(o!.status, 'guessed');
  if (o!.status !== 'guessed') return;
  assert.equal(o.guess.answer, 'They work as a product designer, and their studio is small.');
  assert.ok(thirdPersonIssue(o.guess.answer));
});

test('the researcher preserves third person for a first answer and for a revised one', () => {
  for (const verdict of ['answer', 'revise']) {
    const state = { question: q(1), current: verdict === 'revise' ? { answer: 'They work independently.', evidence: [] } : null, newItems: pool, competing: 0 } as unknown as QuestionState;
    const a = vetResearch(state, pool, { verdict, answer: 'They work as a product designer.', evidence: cite });
    assert.equal(a.kind, verdict === 'revise' ? 'revise' : 'first_answer');
    if (a.kind !== 'first_answer' && a.kind !== 'revise') return;
    assert.equal(a.answer, 'They work as a product designer.');
    assert.ok(thirdPersonIssue(a.answer));
  }
});

// ── The doors the app reads ──────────────────────────────────────────────────

const USER = '11111111-1111-4111-8111-111111111111', ID = '22222222-2222-4222-8222-222222222222';
const contract = {
  userId: USER, asOf: '2026-11-14', silent: [], patterns: [], whys: [], goals: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] },
  answers: [
    { kind: 'answer', id: ID, questionId: 1, question: 'What do they do for work, concretely?', domainId: 'who', answer: 'They work as a product designer.', confidence: 0.45, sources: 2, confirmed: false, register: 'asked', lastMovedAt: null },
    { kind: 'answer', id: ID, questionId: 5, question: 'Where do they live, and does it matter to them?', domainId: 'who', answer: 'You live in Pune with your parents; they would like you to stay.', confidence: 0.7, sources: 3, confirmed: false, register: 'stated', lastMovedAt: null },
  ],
} as unknown as UnderstandingContract;

let server: Server, base: string;
before(() => {
  const app = express();
  app.use('/understanding', makeUnderstandingRouter({ readUnderstanding: async () => structuredClone(contract) }));
  app.use('/claims', makeClaimsRouter({ readClaim: async (_u, kind) => ({
    claim: kind === 'answer'
      ? { kind, id: ID, text: 'They work as a product designer.', question: 'What do they do for work, concretely?', questionId: 1, confidence: 0.45, sources: 2, movedAt: null, confirmed: false, register: 'asked' }
      : { kind, id: ID, text: 'they said the deck was late', confidence: 0.9, sources: 0, movedAt: null, confirmed: false, register: 'stated' },
    evidence: [], total: 0,
  }) }));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

test('GET /understanding: stored third-person answers and questions reach the app unchanged', async () => {
  const body = await (await fetch(`${base}/understanding/${USER}`)).json() as UnderstandingContract;
  assert.equal(body.answers[0]!.answer, 'They work as a product designer.');
  assert.equal(body.answers[0]!.question, 'What do they do for work, concretely?');
  assert.ok(thirdPersonIssue(body.answers[0]!.answer));
  // Already written to them: "they" here is the parents, and stays.
  assert.equal(body.answers[1]!.answer, 'You live in Pune with your parents; they would like you to stay.');
  assert.equal(body.answers[1]!.question, 'Where do they live, and does it matter to them?');
  assert.equal(thirdPersonIssue(body.answers[1]!.answer), null);
});

test('GET /claims: answers, questions and facts stay exactly as written', async () => {
  const answer = await (await fetch(`${base}/claims/${USER}/answer/${ID}`)).json() as { claim: { text: string; question: string } };
  assert.equal(answer.claim.text, 'They work as a product designer.');
  assert.equal(answer.claim.question, 'What do they do for work, concretely?');
  assert.ok(thirdPersonIssue(answer.claim.text));
  const fact = await (await fetch(`${base}/claims/${USER}/fact/${ID}`)).json() as { claim: { text: string } };
  assert.equal(fact.claim.text, 'they said the deck was late');
});
