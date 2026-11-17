/**
 * F345 / B54 (16 Nov 2026): the welcome "who you are" card showed four
 * paragraphs that said the same two things in four wordings. The letter is
 * two short paragraphs with nothing said twice.
 *
 * The fixture has the shape of what was on the founder's phone (four answers
 * written from the same few onboarding answers), about an invented baker.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composeLetter, withoutRepeats, contentWords, LETTER_CHARS, LETTER_SENTENCES } from '../src/understanding/letter';
import type { AnswerItem } from '../src/understanding/read';

const answer = (questionId: number, text: string, over: Partial<AnswerItem> = {}): AnswerItem => ({
  kind: 'answer', id: `00000000-0000-4000-8000-00000000000${questionId}`, questionId, question: `q${questionId}`, domainId: 'who',
  answer: text, confidence: 0.8, sources: 1, confirmed: false, register: 'stated', lastMovedAt: null, ...over,
});

const FOUR = [
  answer(1, "You're opening your own bakery, one meant to give the neighbourhood a place to sit and talk. You're at the point of deciding when to stop renovating and start hiring staff."),
  answer(2, "You're opening a bakery: a shop that gives the neighbourhood somewhere to sit and talk with each other. Right now you're deciding when to stop renovating and start hiring staff."),
  answer(3, "You're a first-time owner in Porto, still renovating your bakery and deciding when to start hiring staff. You're picturing a calmer next chapter with a garden, a dog you may adopt, and a second home in Braga."),
  answer(4, "You're based in Porto right now, but the life you picture a year out is in Braga, where you want a second home and a garden. Family clearly matters to you, mainly through Sunday lunches and the sister you live near."),
];

test('F345: four paragraphs that repeat each other become a letter of at most two', () => {
  const letter = composeLetter(FOUR);
  assert.ok(letter.paragraphs.length >= 1 && letter.paragraphs.length <= 2, `got ${letter.paragraphs.length} paragraphs`);
  const text = letter.paragraphs.join(' ');
  assert.ok(text.length <= LETTER_CHARS + LETTER_SENTENCES, `letter is ${text.length} characters`);
  const before = FOUR.map((a) => a.answer).join(' ').length;
  assert.ok(text.length < before * 0.6, `the letter (${text.length}) is well under the four paragraphs (${before})`);
});

test('F345: nothing is said twice', () => {
  const text = composeLetter(FOUR).paragraphs.join(' ');
  for (const phrase of [/bakery/gi, /hiring staff/gi, /renovating/gi, /sit and talk/gi]) {
    assert.equal((text.match(phrase) ?? []).length, 1, `${phrase} should appear once in: ${text}`);
  }
  // What only the later answers knew is still there.
  assert.match(text, /garden/);
  assert.match(text, /Family clearly matters/);
});

test('F345: every sentence of the letter is a whole sentence one of the answers already carries', () => {
  const letter = composeLetter(FOUR);
  const source = FOUR.map((a) => a.answer).join(' ');
  for (const p of letter.paragraphs) for (const s of p.match(/[^.!?]+[.!?]/g) ?? []) assert.ok(source.includes(s.trim()), `not from an answer: ${s}`);
  assert.ok(letter.answerIds.length >= 2);
});

test('F345: one answer is one paragraph; no answers is no letter', () => {
  assert.deepEqual(composeLetter([FOUR[0]!]).paragraphs, [FOUR[0]!.answer]);
  assert.deepEqual(composeLetter([]), { paragraphs: [], answerIds: [] });
});

test('F345: what the brain may state comes before a guess; silent areas and other areas stay out', () => {
  const guess = answer(1, 'You might be thinking about moving to Lisbon next spring for the weather.', { register: 'asked', confidence: 0.3 });
  const sure = answer(2, 'You run a small ceramics studio with two kilns and a waiting list.', { confidence: 0.9 });
  const other = answer(3, 'You speak to your brother every single Tuesday evening by phone.', { domainId: 'people' });
  const letter = composeLetter([guess, sure, other]);
  assert.ok(letter.paragraphs[0]!.startsWith('You run a small ceramics studio'));
  assert.doesNotMatch(letter.paragraphs.join(' '), /brother/);
  // #173 finding 5: with something sure on record, a guess never fills a leftover slot (it would read as fact).
  assert.doesNotMatch(letter.paragraphs.join(' '), /Lisbon/);
  assert.match(composeLetter([guess]).paragraphs.join(' '), /Lisbon/, 'only when nothing surer exists');
  assert.deepEqual(composeLetter([sure], ['who']).paragraphs, []);
});

test('F345: a reworded sentence counts as a repeat; a sentence with new facts does not', () => {
  const kept = withoutRepeats(['You are building a boat in the shed behind the house.', 'You are building your boat inside the shed, behind your house. Your daughter sails competitively in Cork every summer.']);
  assert.deepEqual(kept.map((k) => k.text), ['You are building a boat in the shed behind the house.', 'Your daughter sails competitively in Cork every summer.']);
  assert.ok(contentWords('You are building boats').has('build'));
});
