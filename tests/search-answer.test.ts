/** S1.2: "here's what we found", with sources below; abstains; every claim checked against what it cites. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_SYSTEM, citations, innerLifeIssue, mergeHits, searchAndAnswer } from '../src/search/answer';
import type { SearchHit } from '../src/search/search';

const hit = (id: string, score: number, snippet = id): SearchHit => ({ kind: 'item', id, snippet, happened_at: '2026-10-01T00:00:00Z', score });
const u = { inputTokens: 1, outputTokens: 1 };

test('citations come off the sentence; merged hits keep each item once, best score', () => {
  assert.deepEqual(citations('You want to raise money [2][4].'), { text: 'You want to raise money.', cites: [2, 4] });
  assert.deepEqual(mergeHits([[hit('a', 0.1), hit('b', 0.3)], [hit('a', 0.5)]]).map((h) => [h.id, h.score]), [['a', 0.5], ['b', 0.3]]);
});

test('the rewritten searches are run too, and the synthesis keeps only what its sources support', async () => {
  const asked: string[] = [];
  const r = await searchAndAnswer('u', 'what am I afraid of', {
    search: async (q) => { asked.push(q); return q === 'fear' ? [hit('n1', 0.4, 'My fear is running out of money.')] : []; },
    rewrite: async () => ({ data: { queries: ['fear', 'worried'] }, usage: u }),
    write: async () => ({ data: { abstain: false, sentences: ['You wrote that your fear is running out of money [1].', 'You are terrified of failing [1].'] }, usage: u }),
    guard: async (_s, p) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((c, i) => ({ i, claims: c.includes('terrified') ? [{ claim: 'terrified of failing', supported: false }] : [], isQuestion: false })) }, usage: u }),
  });
  assert.deepEqual(asked, ['what am I afraid of', 'fear', 'worried']);
  assert.equal(r.summary, 'You wrote that your fear is running out of money [1].');
  assert.equal(r.cut.length, 1);
  assert.deepEqual(r.sources.map((s) => [s.n, s.id, s.date]), [[1, 'n1', '2026-10-01']]);
});

test('nothing found, or nothing that answers it: it says so plainly', async () => {
  const none = await searchAndAnswer('u', 'zebra', { search: async () => [], rewrite: async () => ({ data: { queries: [] }, usage: u }) });
  assert.deepEqual([none.abstained, none.summary], [true, 'Nothing in your bank speaks to this yet.']);
  const no = await searchAndAnswer('u', 'q', { search: async () => [hit('x', 0.1)], rewrite: async () => ({ data: {}, usage: u }), write: async () => ({ data: { abstain: true, why: 'Your notes mention it but never say.' }, usage: u }) });
  assert.deepEqual([no.abstained, no.summary, no.sources.length], [true, 'Your notes mention it but never say.', 1], 'sources still shown');
});

test('the guard sees each source with its date, as the writer did', async () => {
  let guardSaw = '';
  const dated = { ...hit('d', 0.5, 'Signed up for the half.'), happened_at: '2026-08-04T12:00:00Z' };
  await searchAndAnswer('u', 'q', {
    search: async () => [dated], rewrite: async () => ({ data: {}, usage: u }),
    write: async () => ({ data: { sentences: ['On 2026-08-04 you signed up for the half. [1]'] }, usage: u }),
    guard: async (_s, p) => { guardSaw = p; return { data: { sentences: [{ i: 0, claims: [], isQuestion: false }] }, usage: u }; },
  });
  assert.match(guardSaw, /2026-08-04\) Signed up for the half\./);
});

test('an answer that fails twice still returns the sources', async () => {
  const r = await searchAndAnswer('u', 'q', { search: async () => [hit('x', 0.1)], rewrite: async () => ({ data: {}, usage: u }), write: async () => { throw new Error('No JSON object found'); } });
  assert.equal(r.abstained, true);
  assert.equal(r.sources.length, 1);
});

test('automated sources are labelled for the writer and the guard', async () => {
  let wrote = '';
  await searchAndAnswer('u', 'q', {
    search: async () => [hit('m', 0.5, '5 signs you are burned out')], rewrite: async () => ({ data: {}, usage: u }),
    trustOf: async () => new Map([['m', 'automated']]),
    write: async (_s, p) => { wrote = p; return { data: { abstain: true, why: 'Only a newsletter mentions it.' }, usage: u }; },
  });
  assert.match(wrote, /\[1\] \(item, automated, 2026-10-01\) 5 signs/);
});

test('sources reach the writer oldest first, keeping their numbers', async () => {
  let wrote = '';
  const at = (id: string, d: string, sc: number) => ({ ...hit(id, sc, id), happened_at: `${d}T00:00:00Z` });
  await searchAndAnswer('u', 'q', {
    search: async () => [at('dropped', '2026-09-16', 0.9), at('signed', '2026-08-04', 0.5)], rewrite: async () => ({ data: {}, usage: u }), trustOf: async () => new Map(),
    write: async (_s, p) => { wrote = p; return { data: { abstain: true, why: 'x' }, usage: u }; },
  });
  assert.ok(wrote.indexOf('[2] (item, 2026-08-04) signed') < wrote.indexOf('[1] (item, 2026-09-16) dropped'));
});

// ── Change 19 (F101): the person's own files are theirs; "someone else" is only for someone else ──

test('change 19: a file they keep and a saved link are labelled for the writer and the guard; mail from a person stays "someone else"', async () => {
  let wrote = '', system = '', guarded = '';
  const r = await searchAndAnswer('u', 'where have I worked?', {
    search: async () => [hit('resume', 0.9, '# Resume: product designer at Northwind, 2020 to 2024'), hit('mail', 0.5, 'Email: lunch? From: Priya'), hit('saved', 0.4, 'How to price a design sprint')],
    rewrite: async () => ({ data: {}, usage: u }),
    trustOf: async () => new Map([['resume', 'own_material'], ['mail', 'third_party'], ['saved', 'reference']]),
    write: async (s, p) => { system = s; wrote = p; return { data: { abstain: false, sentences: ['Your resume says you were a product designer at Northwind from 2020 to 2024 [1].'] }, usage: u }; },
    guard: async (_s, p) => { guarded = p; return { data: { sentences: [{ i: 0, claims: [{ claim: 'resume says product designer at Northwind', supported: true }], isQuestion: false }] }, usage: u }; },
  });
  assert.match(wrote, /\[1\] \(item, a file you keep, 2026-10-01\) # Resume/);
  assert.match(wrote, /\[2\] \(item, someone else, 2026-10-01\) Email: lunch/);
  assert.match(wrote, /\[3\] \(item, saved link, 2026-10-01\) How to price/);
  assert.match(guarded, /\(item, a file you keep, 2026-10-01\) # Resume/, 'the guard sees the source exactly as the writer did');
  assert.equal(r.abstained, false);
  assert.match(r.summary, /Your resume says/);
  // The writer is told what each label means, that such a file is theirs to ask about, and what it can't say.
  assert.match(system, /Sources marked "a file you keep" are documents, uploads, a profile or an export that the person keeps/);
  assert.match(system, /answer from them about work, history and plans/);
  assert.match(system, /NOT known to be written by the person/);
  assert.match(system, /a first-person line in it \("I'm exhausted", "I want to leave"\) is not the person speaking/);
  assert.match(system, /only an unmarked source in their own words counts/);
  assert.match(system, /Sources marked "saved link" are things the person chose to keep/);
  assert.match(system, /"automated" \(newsletters, app summaries\) or "someone else" are things that arrived/);
});

// ── Review R3: "no feelings from a file" is held in code, not only asked for in the prompt ──

const passAll = async (_s: string, p: string) => ({ data: { sentences: p.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [{ claim: 'x', supported: true }], isQuestion: false })) }, usage: u });

test('review R3: a friend\'s first-person doc kept by the person cannot say how the person feels, even when the writer writes it and the guard passes it', async () => {
  const r = await searchAndAnswer('u', 'am I burned out?', {
    search: async () => [hit('doc', 0.9, 'Notes: I\'m exhausted and thinking of leaving the company.')],
    rewrite: async () => ({ data: {}, usage: u }),
    trustOf: async () => new Map([['doc', 'own_material']]),
    write: async () => ({ data: { abstain: false, sentences: ['You are exhausted and thinking of leaving the company [1].', 'A file you keep has notes dated in October [1].'] }, usage: u }),
    guard: passAll,
  });
  assert.equal(r.summary, 'A file you keep has notes dated in October [1].');
  assert.equal(r.cut.length, 1);
  assert.match(r.cut[0]!.reason, /feelings, wants or motives, resting only on sources that are not their own words/);
});

test('review R3: when every sentence is such a claim, search says nothing rather than something untrue', async () => {
  const r = await searchAndAnswer('u', 'do I want to quit?', {
    search: async () => [hit('doc', 0.9, 'I want to quit.'), hit('link', 0.5, 'Why people quit')],
    rewrite: async () => ({ data: {}, usage: u }),
    trustOf: async () => new Map([['doc', 'own_material'], ['link', 'reference']]),
    write: async () => ({ data: { abstain: false, sentences: ['You want to quit [1][2].'] }, usage: u }),
    guard: passAll,
  });
  assert.equal(r.abstained, true);
  assert.equal(r.summary, 'Nothing in your bank really answers this.');
});

test('review R3: the same sentence stands when one of its sources is the person\'s own words; work history from a file is untouched', async () => {
  const r = await searchAndAnswer('u', 'do I want to quit?', {
    search: async () => [hit('journal', 0.9, 'I want to quit, honestly.'), hit('doc', 0.5, 'Resume: product designer at Northwind 2020-2024')],
    rewrite: async () => ({ data: {}, usage: u }),
    trustOf: async () => new Map([['journal', 'own_words'], ['doc', 'own_material']]),
    write: async () => ({ data: { abstain: false, sentences: ['You wrote that you want to quit [1].', 'A resume you keep says you were a product designer at Northwind from 2020 to 2024 [2].'] }, usage: u }),
    guard: passAll,
  });
  assert.equal(r.cut.length, 0);
  assert.match(r.summary, /want to quit \[1\]\. A resume you keep says/);
});

test('review R3: the rule, case by case', () => {
  const cases: Array<[string, Array<string | undefined>, boolean]> = [
    ['You are exhausted and thinking of leaving.', ['own_material'], true],
    ['You feel stuck at work.', ['third_party'], true],
    ['You love design systems.', ['own_material', 'reference'], true],
    ['You moved to Berlin because you wanted a change.', ['own_material'], true],
    ['You believe remote work is better.', ['automated'], true],
    ['You feel stuck at work.', ['own_words'], false],
    ['You feel stuck at work.', ['own_material', 'own_words'], false],
    ['You feel stuck at work.', [undefined], false],            // a fact or pattern: not an item with a class
    ['You feel stuck at work.', ['record'], false],             // a record is judged by the claim guard, as before
    ['You were a product designer at Northwind from 2020 to 2024.', ['own_material'], false],
    ['A resume you keep lists six years of design work.', ['own_material'], false],
    ['You saved an article about pricing on 3 October.', ['reference'], false],
    ['Priya emailed about lunch on Thursday.', ['third_party'], false],
    // #170: ordinary inner-state words, resting only on a file they keep.
    ['You were miserable at work.', ['own_material'], true],
    ['You disliked the new role.', ['own_material'], true],
    ['You were nervous before the pitch.', ['own_material'], true],
    ['You were disappointed with the offer.', ['own_material'], true],
    // #170: a subject the file is about is not the person's feelings; the person's own state still is.
    ['Your resume lists research on anxiety treatments [1].', ['own_material'], false],
    ['You saved an article about stress at work.', ['reference'], false],
    ['Your anxiety got worse in March.', ['own_material'], true],
    ['You fear the move.', ['own_material'], true],
    ['You live with a lot of anxiety.', ['own_material'], true],
  ];
  for (const [text, classes, cut] of cases) assert.equal(innerLifeIssue(text, classes) !== null, cut, `${text} ${JSON.stringify(classes)}`);
});

test('the prompt no longer calls a kept file "your file", and still keeps "someone else" for what arrived', () => {
  assert.doesNotMatch(ANSWER_SYSTEM, /"your file"/);
  assert.match(ANSWER_SYSTEM, /"automated" \(newsletters, app summaries\) or "someone else" are things that arrived/);
});
