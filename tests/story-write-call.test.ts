/** The story call, part 2: every line is checked, and what fails is replaced or cut. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { numbered, type Person } from '../src/story/evidence';
import type { PersonReading, StoryModel } from '../src/story/read-person';
import { checkLines, checkPrompt } from '../src/story/check-lines';
import { callText, lineProblem, safeTitle, tooMuch, writeCall, writerPrompt } from '../src/story/write-call';

const p: Person = { asOf: '2026-10-20', evidence: [
  { id: 'a', date: '2026-10-01', source: 'journal', who: 'said', text: 'Said yes to the launch.' },
  { id: 'b', date: '2026-10-12', source: 'calendar', who: 'did', text: 'Sold a walnut box for $180.' },
] };
const items = numbered(p), usage = { inputTokens: 2, outputTokens: 3 };
const reading: PersonReading = {
  tone: 'plain', since: null, items, thread: { wants: 'to leave', does: 'say yes', supports: items }, readings: [{ kind: 'pattern', claim: 'You say yes in the weeks you plan to leave.', supports: items }],
  guess: null, goal: null, decision: null, picks: [], refused: [], dropped: [], usage: { reader: usage, skeptic: usage },
};
const line = (beat: string, stance: string, text: string, because = [1]) => ({ beat, stance, text, because });
const passAll: StoryModel = async (_s, u) => ({ data: { lines: [...u.matchAll(/^(\d+)\. \[/gm)].map((m) => ({ i: Number(m[1]), ok: true })) }, usage });

test('a thought must sound like one, a question must ask, a fact must rest on something', () => {
  const l = (stance: any, text: string, supports = items) => lineProblem({ beat: 'tension', stance, text, supports });
  assert.equal(l('think', 'I think the yes comes easier than the number.'), null);
  assert.match(l('think', 'The yes comes easier than the number.')!, /as if it were a fact/);
  assert.match(l('ask', 'Tell me if that is close.')!, /question/);
  assert.match(l('fact', 'You sold a box.', [])!, /nothing behind it/);
  assert.equal(l('craft', 'You have a disorder.'), 'clinical');
});

test('failed lines go back twice with the reason, and a line that still fails is cut', async () => {
  const prompts: string[] = [];
  const bad = line('open', 'fact', 'You sold two boxes.', [2]);
  const call = await writeCall(reading, {
    asOf: p.asOf,
    writer: async (_s, u) => { prompts.push(u); return { data: { title: 'The number', lines: [bad, line('tension', 'think', 'I think the yes comes easier.')] }, usage }; },
    checker: async (_s, u) => ({ data: { lines: [{ i: 0, ok: false, why: 'one box' }, { i: 1, ok: true }] }, usage: (assert.match(u, /You sold two boxes/), usage) }),
  });
  assert.equal(prompts.length, 3);
  assert.match(prompts[1]!, /CAN'T BE SAID\n- "You sold two boxes." \(not supported: one box\)/);
  assert.equal(callText(call!), 'I think the yes comes easier.');
  assert.equal(call!.cut.length, 3);
  assert.deepEqual(call!.usage.writer, { inputTokens: 6, outputTokens: 9 });
});

test('a line the checker did not judge is not said', async () => {
  const { problems } = await checkLines([{ stance: 'fact', text: 'x', evidence: ['e'] }], async () => ({ data: {}, usage }), p.asOf);
  assert.deepEqual(problems, ['not checked']);
});

test('no reading, or nothing left of the heart of it: no call, so the ordinary episode runs', async () => {
  const never: StoryModel = async () => { throw new Error('called'); };
  assert.equal(await writeCall({ ...reading, thread: null, readings: [] }, { asOf: p.asOf, writer: never }), null);
  const only = await writeCall(reading, { asOf: p.asOf, writer: async () => ({ data: { lines: [line('open', 'fact', 'You said yes to the launch.')] }, usage }), checker: passAll });
  assert.equal(only, null);
});

test('one paragraph per beat; unknown beats and stances are ignored', async () => {
  const call = await writeCall(reading, { asOf: p.asOf, checker: passAll, writer: async () => ({ data: { title: 'T', lines: [
    line('open', 'fact', 'You said yes.'), line('open', 'fact', 'Then you sold a box.', [2]), line('advert', 'fact', 'Buy now.'), line('tension', 'shout', 'Hey.'), line('tension', 'think', 'I think both are true.'),
  ] }, usage }) });
  assert.equal(callText(call!), 'You said yes. Then you sold a box.\n\nI think both are true.');
});

test('evidence shared by several lines is sent once', () => {
  const s = checkPrompt([{ stance: 'fact', text: 'one', evidence: ['E1'] }, { stance: 'fact', text: 'two', evidence: ['E1', 'E2'] }], p.asOf);
  assert.equal(s.match(/E1/g)!.length, 1);
  assert.match(s, /1\. \[fact\] two \(rests on: 1, 2\)/);
});

test('the writer sees only what the reading rests on', () => {
  const extra: PersonReading = { ...reading, items: [...items, { ...items[0]!, id: 'q', n: 3, text: 'A private thing nobody used' }] };
  assert.ok(!writerPrompt(extra, p.asOf).includes('private thing'));
});

test('too many numbers, or too long: measured in code and sent back', () => {
  const l = (text: string) => ({ beat: 'open' as const, stance: 'fact' as const, text, supports: items });
  assert.deepEqual(tooMuch([l('You sold a box for $180 in October.')]), []);
  assert.match(tooMuch([l('4 of 26, 31 of 34, and 33 of 35.')])[0]!, /6 numbers/);
  assert.match(tooMuch([l(Array(400).fill('word').join(' '))])[0]!, /400 words/);
});

test('a question nobody approved is not asked, and a refused idea does not come back as a thought', async () => {
  const lines = [line('tension', 'think', 'I think the yes comes easier than the number.'), line('tension', 'think', 'I think saying yes is how you avoid choosing.'), line('guess', 'ask', 'Is it the money?')];
  let seen = '';
  const c = await writeCall({ ...reading, refused: ['Is saying yes how you avoid choosing?'] }, { asOf: '2026-10-20', writer: async () => ({ data: { title: 'T', lines }, usage }), checker: async (s, u) => { seen = u; return passAll(s, u); } });
  assert.deepEqual(c!.lines.map((l) => l.text), ['I think the yes comes easier than the number.']);
  assert.match(seen, /ALREADY REFUSED/);
});

test('the title comes from the final draft, and is plain when it is clinical or long', async () => {
  let n = 0;
  const writer: StoryModel = async () => ({ data: { title: n++ ? 'The easy yes' : 'Draft', lines: [line('tension', 'think', n > 1 ? 'I think the yes comes easier.' : 'The yes comes easier.')] }, usage });
  assert.equal((await writeCall(reading, { asOf: '2026-10-20', writer, checker: passAll }))!.title, 'The easy yes');
  assert.equal(safeTitle('Your burnout and depression'), 'Your week');
  assert.equal(safeTitle('a '.repeat(30)), 'Your week');
});

test('still far too long after the rewrite: no call, so nobody pays to voice it', async () => {
  const lines = Array.from({ length: 60 }, () => line('tension', 'think', 'I think the yes comes easier than the number does on most days.'));
  assert.equal(await writeCall(reading, { asOf: '2026-10-20', writer: async () => ({ data: { title: 'T', lines }, usage }), checker: passAll }), null);
});

test('when the step is cut, what was said about the step goes with it', async () => {
  const lines = [line('tension', 'think', 'I think the yes comes easier.'), line('next', 'suggest', 'Send the message on Tuesday.'), line('next', 'craft', 'That is the whole of it.'), line('close', 'craft', 'Then it is sent.')];
  const failStep: StoryModel = async (_s, u) => ({ data: { lines: [...u.matchAll(/^(\d+)\. \[(.*)$/gm)].map((m) => ({ i: Number(m[1]), ok: !m[2]!.includes('Send the message'), why: 'no message in the evidence' })) }, usage });
  const call = await writeCall(reading, { asOf: p.asOf, writer: async () => ({ data: { title: 'T', lines }, usage }), checker: failStep });
  assert.equal(callText(call!), 'I think the yes comes easier.');
});

test('the writer is told what they said no to, so it is never hinted at', () => {
  assert.match(writerPrompt({ ...reading, refused: ['The big plan is about his father.'] }, p.asOf), /SAID NO TO THESE.*\n- The big plan is about his father\./);
  assert.doesNotMatch(writerPrompt(reading, p.asOf), /SAID NO/);
});

test('a question too long to answer by ear is sent back', () => {
  const ask = (n: number) => ({ beat: 'guess' as const, stance: 'ask' as const, text: `${'so '.repeat(n)}why?`, supports: items });
  assert.match(tooMuch([ask(30)]).join(' '), /question is too long/);
  assert.deepEqual(tooMuch([ask(10)]), []);
});

test('the checker is told whose evidence it is', () => {
  const one = [{ stance: 'fact' as const, text: 'You rang Dana.', evidence: ['Maya rang Dana.'] }];
  assert.match(checkPrompt(one, p.asOf, [], 'Maya'), /\nTHE PERSON: Maya\n/);
  assert.doesNotMatch(checkPrompt(one, p.asOf), /THE PERSON/);
});

test('last week\'s step is asked about first when nothing shows what became of it', () => {
  assert.match(writerPrompt({ ...reading, openStep: 'Price one box.' }, p.asOf), /nothing shows what became of it\)\nPrice one box\.\nThe very first sentence/);
  assert.doesNotMatch(writerPrompt(reading, p.asOf), /LAST CALL'S STEP/);
});
