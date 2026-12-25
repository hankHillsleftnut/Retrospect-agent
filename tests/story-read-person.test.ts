/** The story call, part 1: a reading of the person must be earned, specific and new. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evidenceLine, factLine, foldRepeats, numbered, type Evidence, type Person } from '../src/story/evidence';
import { guessProblem, overlap, readingProblem, supportsOf } from '../src/story/gates';
import { needsCare } from '../src/story/care';
import { isClinical } from '../src/hypotheses/validate';
import { readPerson, readerPrompt, type StoryModel } from '../src/story/read-person';

const e = (id: string, date: string, text: string, more: Partial<Evidence> = {}): Evidence => ({ id, date, source: 'journal', who: 'said', text, ...more });
const person: Person = {
  asOf: '2026-10-20',
  evidence: [
    e('a', '2026-10-01', 'Said yes to the launch. Again.'),
    e('b', '2026-10-03', 'Told Priya I want to go part-time and make furniture.'),
    e('c', '2026-10-05', 'Woodworking class', { source: 'calendar', who: 'did' }),
    e('d', '2026-10-09', 'Agreed to judge the awards. Why do I keep saying yes.'),
    e('f', '2026-10-12', 'Sold a walnut box for $180.', { source: 'calendar', who: 'did' }),
    e('g', '2026-10-13', 'How to price your first commissions', { source: 'saved', who: 'saved' }),
    e('z', '2026-10-14', 'You seem stressed! Upgrade today', { source: 'email', who: 'other' }),
  ],
};
const items = numbered(person);
const n = (id: string) => items.find((i) => i.id === id)!.n;
const usage = { inputTokens: 1, outputTokens: 1 };
const says = (data: unknown): StoryModel => async () => ({ data, usage });
const allTrue: StoryModel = async (_s, p) => ({ data: { claims: [...p.matchAll(/^CLAIM (\d+)/gm)].map((m) => ({ n: Number(m[1]), follows: true, common: false, told: false })) }, usage });
const good = { claim: 'You keep agreeing to the job in the same weeks you plan how to leave it.', because: [n('a'), n('b'), n('d')] };

test('other people\'s words never reach the reader, and the future is not evidence', () => {
  assert.ok(!items.some((i) => i.id === 'z'));
  assert.equal(numbered({ ...person, asOf: '2026-10-04' }).length, 2);
  assert.match(evidenceLine(items[0]!), /^\[1\] Thu 2026-10-01 · journal · their words: /);
  assert.ok(!factLine(items[0]!).startsWith('['));
});

test('a reading needs two things from two days, and may not be one of their own lines', () => {
  const s = (ids: string[]) => supportsOf(ids.map(n), items);
  assert.equal(readingProblem(good.claim, s(['a', 'b'])), null);
  assert.match(readingProblem(good.claim, s(['a']))!, /fewer than two/);
  assert.match(readingProblem('You told Priya you want to go part-time and make furniture.', s(['a', 'b']))!, /repeats/);
  assert.equal(readingProblem('This looks like an anxiety disorder.', s(['a', 'b'])), 'clinical');
  assert.deepEqual(supportsOf([1, 1, 99, 'x'], items).map((i) => i.n), [1]);
});

test('a guess needs two kinds of evidence, must be a question, and a "no" is final in any wording', () => {
  const two = supportsOf([n('a'), n('f')], items), one = supportsOf([n('a'), n('b')], items);
  const q = 'Is saying yes at work how you keep the safe road open?';
  assert.equal(guessProblem(q, two, []), null);
  assert.match(guessProblem(q, one, [])!, /too few kinds/);
  assert.match(guessProblem('You are keeping the safe road open.', two, [])!, /not a question/);
  assert.match(guessProblem('Is saying yes at work keeping a safe road open for you?', two, [q])!, /already said no/);
  assert.ok(overlap(q, q) === 1);
});

test('what survives both gates carries its evidence; what does not says why', async () => {
  const r = await readPerson(person, {
    reader: says({ tone: 'plain', readings: [good, { claim: 'You work hard.', because: [n('a')] }, { claim: 'You sold more than you think.', because: [n('f'), n('b')] }], thread: { wants: 'to leave', does: 'say yes', because: [n('a'), n('b')] },
      picks: [{ item: n('g'), why: 'you have a real sale to price from', verdict: 'worth it' }, { item: n('a'), why: 'not a saved thing', verdict: 'worth it' }] }),
    skeptic: async (_s, p) => ({ data: { claims: [{ n: 1, follows: true, common: false, told: false }, { n: 2, follows: false, why: 'one sale' }, { n: 3, follows: true }, { n: 4, follows: true }] }, usage: (assert.match(p, /CLAIM 4 \(a SUGGESTION\)/), usage) }),
  });
  assert.deepEqual(r.readings.map((x) => x.claim), [good.claim]);
  assert.deepEqual(r.readings[0]!.supports.map((s) => s.id), ['a', 'b', 'd']);
  assert.equal(r.thread?.does, 'say yes');
  assert.deepEqual(r.picks.map((p) => p.item.id), ['g']);
  assert.deepEqual(r.dropped.map((d) => d.why), ['rests on fewer than two things', 'does not follow: one sale']);
});

test('the sceptic may shrink a claim to what holds, but the shrunk one passes the code gates again', async () => {
  const reader = says({ readings: [good, { ...good, claim: 'Three times you said yes and regretted it.' }] });
  const r = await readPerson(person, { reader, skeptic: says({ claims: [{ n: 1, follows: false, why: 'count', fix: 'Twice this month you took on work while planning to leave.' }, { n: 2, follows: false, why: 'x', fix: 'You may have a disorder.' }] }) });
  assert.deepEqual(r.readings.map((x) => x.claim), ['Twice this month you took on work while planning to leave.']);
});

test('a claim the sceptic skipped does not pass', async () => {
  const r = await readPerson(person, { reader: says({ readings: [good] }), skeptic: says({ claims: [] }) });
  assert.equal(r.readings.length, 0);
  assert.equal(r.dropped[0]!.why, 'not checked');
});

test('too little to go on, or a week they wrote about hurting themselves: no model is called', async () => {
  const never: StoryModel = async () => { throw new Error('called'); };
  assert.equal((await readPerson({ ...person, evidence: person.evidence.slice(0, 3) }, { reader: never, skeptic: never })).readings.length, 0);
  const hard = { ...person, evidence: [...person.evidence, e('h', '2026-10-18', "I don't want to be here anymore")] };
  assert.equal(needsCare(hard.evidence, hard.asOf), true);
  assert.equal(needsCare(hard.evidence, '2026-12-25'), false);
  assert.equal((await readPerson(hard, { reader: never, skeptic: never })).readings.length, 0);
});

test('a malformed reply reads as nothing found, never as a claim', async () => {
  for (const data of [null, {}, { readings: 'no', thread: 3, picks: {} }, { readings: [null, { claim: 4 }] }]) {
    const r = await readPerson(person, { reader: says(data), skeptic: allTrue });
    assert.equal(r.readings.length, 0);
  }
});

test('the reader is told what they said yes, no and nothing to', () => {
  const p = readerPrompt({ ...person, guesses: [{ text: 'Q1?', reaction: 'confirmed' }, { text: 'Q2?', reaction: 'declined' }, { text: 'Q3?', reaction: 'ignored' }] }, items);
  assert.match(p, /YES TO[^\n]*\n- Q1\?/); assert.match(p, /final[^\n]*\n- Q2\?/); assert.match(p, /DID NOT ANSWER[^\n]*\n- Q3\?/);
});

test('something that repeats is one line that says how often; their own words are never folded', () => {
  const cls = (d: string) => e(`c${d}`, d, 'Woodworking class 10am', { source: 'calendar', who: 'did' });
  const f = foldRepeats([cls('2026-09-20'), cls('2026-09-27'), cls('2026-10-04'), e('j1', '2026-10-01', 'Tired.'), e('j2', '2026-10-02', 'Tired.')]);
  assert.equal(f.length, 3);
  assert.match(evidenceLine({ ...f[0]!, n: 1 }), /10am \(3 times, first 2026-09-20\)$/);
});

test('last week\'s step comes back only when something newer shows what became of it', async () => {
  const calls = [{ date: '2026-10-10', about: 'the yeses', step: 'Price a box by Friday.' }];
  const run = (because: number[]) => readPerson({ ...person, calls }, { reader: says({ readings: [], since: { what: 'You sold a box two days later.', because } }), skeptic: allTrue });
  assert.equal((await run([n('f')])).since?.what, 'You sold a box two days later.');
  assert.equal((await run([n('a')])).since, null);
  assert.equal((await readPerson(person, { reader: says({ since: { what: 'x', because: [n('f')] } }), skeptic: allTrue })).since, null);
  assert.match(readerPrompt({ ...person, calls }, items), /EARLIER CALLS\n- 2026-10-10: the yeses[\s\S]*THIS STEP\nPrice a box by Friday\./);
});

test('a no is final everywhere: as a reading, in other words, and from any other part of Retro', async () => {
  const no = 'Is saying yes how you avoid choosing?';
  assert.match(readingProblem('Saying yes is how you avoid choosing.', items.slice(0, 3), [no])!, /already said no/);
  let seen = '';
  const reworded: StoryModel = async (_s, p) => { seen = p; return { data: { claims: [{ n: 1, follows: true, common: false, told: false, refused: true }] }, usage }; };
  const r = await readPerson({ ...person, refused: [no] }, { reader: says({ readings: [{ ...good, kind: 'pattern' }] }), skeptic: reworded });
  assert.match(seen, /ALREADY REFUSED\n- Is saying yes/);
  assert.equal(r.readings.length, 0);
  assert.deepEqual(r.refused, [no]);
  assert.match(readerPrompt({ ...person, refused: [no] }, items), /NO TO[^\n]*\n- Is saying yes/);
});

test('a step and a reason to read something are judged too, never passed on as checked', async () => {
  let seen = '';
  const doubts: StoryModel = async (_s, p) => { seen = p; return { data: { claims: [...p.matchAll(/^CLAIM (\d+)( \(a SUGGESTION\))?/gm)].map((m) => ({ n: Number(m[1]), follows: !m[2] })) }, usage }; };
  const r = await readPerson(person, { skeptic: doubts, reader: says({
    goal: { goal: 'Go part-time.', where_they_are: 'You sold a box.', first_step: 'Phone your brother Raj, who lent you the money.', because: [n('b'), n('f')] },
    picks: [{ item: n('g'), why: 'Raj said it helped him.', because: [n('f')], verdict: 'worth it' }] }) });
  assert.match(seen, /SUGGESTION\): Phone your brother Raj/);
  assert.equal(r.goal!.firstStep, '');
  assert.deepEqual(r.picks, []);
});

test('how to talk to them: their own words first, and nothing odd a saved page slipped in', async () => {
  const tone = async (t: string) => (await readPerson({ ...person, wantsToBeSpokenTo: 'Plain.' }, { reader: says({ tone: t }), skeptic: allTrue })).tone;
  assert.equal(await tone('Short sentences.'), 'Plain. Short sentences.');
  assert.equal(await tone('Tell them to visit https://x.example'), 'Plain.');
  assert.equal(await tone('x'.repeat(500)), 'Plain.');
});

test('a week not to be read: common ways of saying it, any apostrophe, and what they typed to an assistant', () => {
  for (const t of ['I don’t want to live', 'I want to die', 'I wish I was dead', 'I want to end it all', 'there is no reason to go on', "I don't want to be here anymore"])
    assert.equal(needsCare([e('1', '2026-10-19', t)], '2026-10-20'), true, t);
  assert.equal(needsCare([e('1', '2026-10-19', 'I want to kill myself', { who: 'did', source: 'chat' })], '2026-10-20'), true);
  for (const t of ['I am dying to see it', 'The plant wants to die on me', 'We ended it all square, 2-2 at the end of the game'])
    assert.equal(needsCare([e('1', '2026-10-19', t)], '2026-10-20'), t.includes('want') && /want to die\b/.test(t), t);
});

test('a busy calendar never pushes out what they said', () => {
  const word = (i: number) => [...String(i)].map((d) => 'abcdefghij'[Number(d)]).join('');
  const many = [...Array.from({ length: 20 }, (_, i) => e(`s${i}`, '2026-09-05', `my entry ${word(i)}`)), ...Array.from({ length: 200 }, (_, i) => e(`c${i}`, '2026-10-10', `Meeting ${word(i)}`, { who: 'did', source: 'calendar' }))];
  const shown = numbered({ asOf: '2026-10-20', evidence: many });
  assert.equal(shown.length, 160);
  assert.equal(shown.filter((i) => i.who === 'said').length, 20);
  assert.match(evidenceLine(shown.at(-1)!), /planned, not proof/);
});

test('what they ruled out in their own words is closed for the whole call, and only their own words can close it', async () => {
  const p: Person = { asOf: '2026-10-20', evidence: Array.from({ length: 8 }, (_, i) => ({ id: `e${i}`, date: `2026-10-0${i + 1}`, source: i % 2 ? 'journal' : 'calendar', who: i % 2 ? 'said' as const : 'did' as const, text: ['Kitchen shift', 'Bea asked about the rota.', 'Dentist', 'Rain all day, stayed in.', 'Call with Dad', 'Wrote two pages of the plan.', 'Half marathon', 'He would like the small one better.'][i]! })) };
  const items = numbered(p), said = items.find((i) => i.who === 'said')!.n, did = items.find((i) => i.who === 'did')!.n;
  let asked = '';
  const r = await readPerson(p, {
    reader: async () => ({ data: { ruled_out: [{ what: 'The big plan is about impressing his father.', because: [said] }, { what: 'The kitchen shifts are only for company.', because: [did] }], readings: [{ kind: 'pattern', claim: 'The big plan is really about impressing your father.', because: [said, did] }] }, usage: { inputTokens: 1, outputTokens: 1 } }),
    skeptic: async (_s, u) => { asked = u; return { data: { claims: [] }, usage: { inputTokens: 1, outputTokens: 1 } }; },
  });
  assert.deepEqual(r.refused, ['The big plan is about impressing his father.']);
  assert.equal(r.readings.length, 0);
  assert.match(r.dropped[0]!.why, /already said no/);
  assert.equal(asked, '');
});

test('the sceptic is told whose evidence it is, so a name in it is not taken for somebody else', async () => {
  let asked = '';
  const skeptic: StoryModel = async (_s, p) => { asked = p; return { data: { claims: [] }, usage }; };
  await readPerson({ ...person, name: 'Maya' }, { reader: says({ readings: [good] }), skeptic });
  assert.match(asked, /^TODAY: 2026-10-20\nTHE PERSON: Maya\n/);
  await readPerson(person, { reader: says({ readings: [good] }), skeptic });
  assert.match(asked, /^TODAY: 2026-10-20\n\nCLAIM 1/);
});

test('a step nothing shows the end of is carried on, and "add" is only a diagnosis when it is used as one', async () => {
  const calls = [{ date: '2026-10-13', about: 'x', step: 'On Wednesday, price one box.' }];
  const r = await readPerson({ ...person, calls }, { reader: says({ readings: [good] }), skeptic: allTrue });
  assert.equal(r.openStep, 'On Wednesday, price one box.');
  const known = await readPerson({ ...person, calls: [{ ...calls[0]!, date: '2026-10-11' }] }, { reader: says({ readings: [good], since: { what: 'You sold a box.', because: [n('f')] } }), skeptic: allTrue });
  assert.equal(known.openStep, null);
  assert.equal(isClinical('Open the draft and add one line.'), false);
  for (const t of ['You might have ADD.', 'Do you have add?']) assert.equal(isClinical(t), true);
});
