/**
 * F347 / B57 (16 Nov 2026). The founder's first episode, "The Things That Keep
 * Coming Back", said: "Let's start with something that keeps showing up in
 * your life. Building channel." "It has come up many times. Not once, not
 * twice, but over and over." "Here's a second thing that keeps happening."
 * "Now, a quieter one, and this is a loose guess." His words: "What does that
 * even mean?"
 *
 * These fail on a raw pattern label, on the templated lines, and on a first
 * episode that is not built from the onboarding answers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { livedPattern, speakablePattern, rawLabelIssue, templatedIssue, patternLines, spokenIssue } from '../src/writer/spoken-check';
import { factLines, outlineFromPlan, writeEpisode, scriptText, writerPrompt, writerSystem, FIRST_EPISODE_NOTE_TO_WRITER } from '../src/writer/write-episode';
import { firstEpisodePlan, ownAnswersFromRows, ownAnswersFromProfile, ownWordsItem, FIRST_EPISODE_ANSWERS, type OwnAnswer } from '../src/writer/first-episode';
import { buildCandidates, planEpisode, type EpisodePlan, type PlanItem } from '../src/planner/plan';
import type { UnderstandingContract } from '../src/understanding/read';
import { buildContext, converse } from '../src/conversation/reply';

/** The lines he heard, as the script had them. */
const HEARD = [
  'The way you talk about yourself around channel has come up many times too.',
  "Let's start with something that keeps showing up in your life: building channel.",
  'It has come up many times.',
  'Not once, not twice, but over and over.',
  "Here's a second thing that keeps happening.",
  'Now, a quieter one, and this is a loose guess.',
];

const pattern = (id: string, label: string, instances = 9): UnderstandingContract['patterns'][number] =>
  ({ kind: 'pattern', id, label, confidence: 0.9, instances, firstSeenAt: '2026-11-01', lastSeenAt: '2026-11-16', trajectory: null, trajectoryDetail: null, register: 'stated' });
const contract = (patterns: UnderstandingContract['patterns']): UnderstandingContract => ({
  userId: 'u', asOf: '2026-11-16', answers: [], silent: [], whys: [], goals: [], shifts: [], patterns,
  time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] },
});

// ── raw labels ───────────────────────────────────────────────────────────────

test('F347: a machine label with no lived form has no spoken form at all', () => {
  for (const label of ['building — channel', 'said about self — channel', 'self talk — channel', 'communicated with around — channel', 'work plan — launch', 'money — invoice', 'consumed or followed — channel', 'building_channel', 'building -- channel']) {
    assert.equal(speakablePattern(label), null, label);
    assert.doesNotMatch(livedPattern(label), /channel|launch|invoice|building|—/, `livedPattern must not leak "${label}"`);
  }
});

test('F347: labels with a lived form, and labels already in plain words, are still spoken', () => {
  assert.equal(speakablePattern('scheduled — finish'), 'days that ran late into the evening');
  assert.equal(speakablePattern('skipped or avoided — gym'), 'skipping or putting off gym');
  assert.equal(speakablePattern('skips the gym'), 'skips the gym');
});

test('F347: a machine-label pattern never competes for a place in an episode', () => {
  const c = contract([pattern('p1', 'building — channel'), pattern('p2', 'skips the gym')]);
  assert.deepEqual(buildCandidates(c).map((b) => b.item.id), ['pattern:p2']);
  const plan = planEpisode(contract([pattern('p1', 'building — channel')]));
  assert.equal(plan.items.length, 0, 'nothing to say is a quiet week, not "building channel"');
});

test('F347: no fact line handed to the writer holds a raw label or a count to pad', () => {
  const lines = patternLines({ label: 'skips the gym', instances: 9 }).lines.join(' ');
  assert.doesNotMatch(lines, /come up|many times/i);
  const leaked = patternLines({ label: 'building — channel', instances: 9 }).lines.join(' ');
  assert.doesNotMatch(leaked, /channel|building/);
});

test('F347: a sentence that reads out a machine label is cut, whatever the writer was handed', async () => {
  const plan: EpisodePlan = { spine: null, items: [{ id: 'pattern:gym', kind: 'pattern', register: 'stated', facts: { label: 'skips the gym', instances: 9, trajectory: null, counts: null }, evidence: ['gym'] }], reflection: null, withheld: [], silent: [] };
  const e = await writeEpisode(plan, {
    asOf: '2026-11-16', rawLabels: ['building — channel'],
    writer: async () => ({ data: { title: 't', sections: [{ id: 'pattern:gym', sentences: ['You keep skipping the gym.', 'And then there is building channel.', 'It sits around building — channel most days.'] }] }, usage: { inputTokens: 1, outputTokens: 1 } }),
    guard: async (_s, prompt) => ({ data: { sentences: prompt.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: { inputTokens: 1, outputTokens: 1 } }),
  });
  assert.equal(scriptText(e), 'You keep skipping the gym.');
  assert.ok(e.sections[0]!.cut.every((c) => /machine label/.test(c.reason)));
  assert.equal(rawLabelIssue('You have been building your channel all month.', ['building — channel']), null, 'their own words about a channel are not the label');
});

// ── templated lines ──────────────────────────────────────────────────────────

test('F347: every line he heard is refused', () => {
  for (const line of HEARD) assert.ok(templatedIssue(line) ?? rawLabelIssue(line, ['building — channel']), `should be refused: ${line}`);
  for (const line of HEARD.slice(0, 5)) assert.ok(spokenIssue(line), `the sentence check itself refuses: ${line}`);
});

test('F347: ordinary sentences about a life are not mistaken for filler', () => {
  for (const line of [
    'You said the launch is going slower than you want.',
    'You kept showing up at the gym even in the bad weeks.',
    'There is one thing you said twice: that you are tired.',
    'Now, about the move to Lisbon.',
    'What would make this week go well?',
  ]) assert.equal(templatedIssue(line), null, line);
});

test('F347: the writer is told not to count out loud or announce the outline', () => {
  for (const style of ['heavy', 'medium', 'light'] as const) {
    assert.match(writerSystem(style), /Never count out loud/);
    assert.match(writerSystem(style), /Never say a label/);
  }
});

test('F347: the whole of his script, handed back by a writer, makes no episode', async () => {
  const plan: EpisodePlan = { spine: null, items: [{ id: 'pattern:p', kind: 'pattern', register: 'stated', facts: { label: 'skips the gym', instances: 9, trajectory: null, counts: null }, evidence: ['p'] }], reflection: null, withheld: [], silent: [] };
  const e = await writeEpisode(plan, {
    asOf: '2026-11-16', rawLabels: ['building — channel'],
    writer: async () => ({ data: { title: 'The Things That Keep Coming Back', sections: [{ id: 'pattern:p', sentences: HEARD }] }, usage: { inputTokens: 1, outputTokens: 1 } }),
    guard: async (_s, prompt) => ({ data: { sentences: prompt.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: { inputTokens: 1, outputTokens: 1 } }),
  });
  assert.equal(scriptText(e), '');
  assert.equal(e.stats.cut, HEARD.length);
});

// ── the first episode is their answers ───────────────────────────────────────

const answers: OwnAnswer[] = [
  { key: 'name.place', asked: 'what to call them, and where they are based', said: 'Sam, in Lisbon.', sourceId: 'a1' },
  { key: 'working.on', asked: 'what they are working on right now, and how it is going', said: 'An app that listens to my week. It is slower than I want.', sourceId: 'a2' },
  { key: 'on.your.mind', asked: 'what has been taking up most of their head lately', said: 'Whether the first episode feels real.', sourceId: 'a3' },
  { key: 'care.most', asked: 'what they care about most', said: 'My family and doing work I am proud of.', sourceId: 'a4' },
  { key: 'struggle', asked: 'one thing they are struggling with these days', said: 'Sleeping enough.', sourceId: 'a5' },
];
const inboxPlan: EpisodePlan = (() => {
  const items: PlanItem[] = [
    { id: 'pattern:p1', kind: 'pattern', register: 'stated', facts: { label: 'communicated with — newsletter', instances: 12, trajectory: null, counts: null }, evidence: ['p1'] },
    { id: 'answer:a', kind: 'answer', register: 'asked', facts: { question: 'What do they avoid?', answer: 'email', confidence: 0.3, sources: 1, confirmedByYou: false, domainId: 'd' }, evidence: ['a'] },
    { id: 'content:0', kind: 'content', register: 'stated', facts: { topic: 'design talks', items: 6 }, evidence: ['c'] },
  ];
  return { spine: items[0]!, items, reflection: { whyId: 'w', patternId: 'p1', mechanism: 'avoidance' }, hypothesis: null, withheld: [], silent: [] };
})();

test('F347: the first episode leads with their answers; patterns, guesses and the "why" are left out', () => {
  const plan = firstEpisodePlan(inboxPlan, answers);
  assert.deepEqual(plan.items.map((i) => i.kind), ['own_words', 'own_words', 'own_words', 'own_words', 'own_words', 'content']);
  assert.deepEqual(plan.items.slice(0, 5).map((i) => i.id), ['said:working-on', 'said:on-your-mind', 'said:struggle', 'said:care-most', 'said:name-place']);
  assert.equal(plan.spine!.id, 'said:working-on');
  assert.equal(plan.reflection, null);
  assert.equal(plan.hypothesis, null);
  assert.ok(plan.withheld.some((w) => w.id === 'pattern:p1') && plan.withheld.some((w) => w.id === 'answer:a'));
  assert.ok(plan.items.filter((i) => i.kind === 'own_words').length <= FIRST_EPISODE_ANSWERS);
});

test('F347: with no answers on record the ordinary plan is used untouched', () => {
  assert.equal(firstEpisodePlan(inboxPlan, []), inboxPlan);
});

test('F347: the writer is handed their words, with what was asked, and told it is a first episode', () => {
  const outline = outlineFromPlan(firstEpisodePlan(inboxPlan, answers));
  const prompt = writerPrompt(outline, { first: true });
  assert.ok(prompt.startsWith(FIRST_EPISODE_NOTE_TO_WRITER));
  assert.match(prompt, /They were asked what they are working on right now, and how it is going\. They answered, in their own words: "An app that listens to my week\. It is slower than I want\."/);
  assert.match(prompt, /SECTION said:working-on \[own words, spine, STATED\]/);
  assert.doesNotMatch(prompt, /newsletter|keeps happening in their life/);
  assert.ok(factLines(ownWordsItem(answers[1]!)).length === 2);
});

test('F347: a first-episode script made of their answers passes; padding around it is cut', async () => {
  const e = await writeEpisode(firstEpisodePlan(inboxPlan, answers.slice(1, 3)), {
    asOf: '2026-11-16', listener: { first: true },
    writer: async (_system, prompt) => {
      assert.match(prompt, /THIS IS THEIR FIRST EPISODE/);
      return { data: { title: 'Slower than you want', sections: [
        { id: 'said:working-on', sentences: ['You are building an app that listens to your week, and it is going slower than you want.', 'It has come up many times.'] },
        { id: 'said:on-your-mind', sentences: ['What is on your mind is whether the first episode feels real.'] },
      ] }, usage: { inputTokens: 1, outputTokens: 1 } };
    },
    guard: async (_s, prompt) => ({ data: { sentences: prompt.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: { inputTokens: 1, outputTokens: 1 } }),
  });
  assert.equal(scriptText(e), 'You are building an app that listens to your week, and it is going slower than you want.\n\nWhat is on your mind is whether the first episode feels real.');
});

test('F347: answers are read newest-first per question; skipped and style answers are not spoken', () => {
  const rows = [
    { id: 'r5', content: '', metadata: { questionKey: 'struggle', given: 'skipped' } },
    { id: 'r4', content: 'A newer answer about work.', metadata: { questionKey: 'working.on', given: 'voice' } },
    { id: 'r3', content: 'An older answer about work.', metadata: { questionKey: 'working.on', given: 'typed' } },
    { id: 'r2', content: 'Sleeping enough.', metadata: { questionKey: 'struggle', given: 'voice' } },
    { id: 'r1', content: 'Straight.', metadata: { questionKey: 'how.straight', given: 'typed' } },
    { id: 'r0', content: 'Something new.', metadata: { questionKey: 'a.new.key', given: 'typed' } },
  ];
  const got = ownAnswersFromRows(rows);
  assert.deepEqual(got.map((a) => [a.key, a.said]), [['working.on', 'A newer answer about work.'], ['a.new.key', 'Something new.']]);
  assert.equal(got[1]!.asked, 'something about themselves', 'a key this repo has not seen still reaches the writer');
});

test('F347: the composed profile is the fallback, question line then answer', () => {
  const got = ownAnswersFromProfile({ id: 'p', content: "what's been taking up most of your head lately?\nThe launch.\n\nwhat are you working on right now, and how is it actually going?\nAn app.\nSlowly." });
  assert.deepEqual(got.map((a) => [a.asked, a.said]), [['"what\'s been taking up most of your head lately"', 'The launch.'], ['"what are you working on right now, and how is it actually going"', 'An app. Slowly.']]);
  assert.deepEqual(ownAnswersFromProfile(null), []);
});

// ── PR #173 review, findings 4 and 6 ─────────────────────────────────────────

test('#173 finding 4: an anchor with punctuation is still caught, in the sentence or in the label', () => {
  const labels = ['emailed — acme.com', 'building — side-project', 'money — r&d', 'work plan — q4_launch'];
  for (const line of [
    'You have emailed acme.com a lot.', 'You keep emailed acme com.', 'There is building side-project again.', 'And building side project.',
    'Then money r&d.', 'Work plan q4 launch is back.', 'It sits under building — side-project.',
  ]) assert.ok(rawLabelIssue(line, labels), line);
  assert.equal(rawLabelIssue('You emailed the people at Acme about the side project you are building.', labels), null);
  // A known family's label written out with its dash is machine text too.
  assert.ok(rawLabelIssue('That is felt — tired for you.', ['felt — tired']));
  assert.equal(rawLabelIssue('You have been feeling tired.', ['felt — tired']), null);
});

test('#173 finding 6: a companion reply is never handed a machine label, and a sentence that says one is cut', async () => {
  const c = contract([pattern('p1', 'building — channel', 7), pattern('p2', 'skips the gym', 5), pattern('p3', 'felt — tired', 6)]);
  const ctx = buildContext(c, [], true);
  assert.deepEqual(ctx.map((l) => l.text), ['skips the gym (it has happened a few times)', 'feeling tired (it has happened many times)']);
  assert.ok(ctx.every((l) => !/—|channel|\d/.test(l.text)), 'no dash label, no raw count');
  // Even if a writer says it anyway, the sentence is cut (no database: the save falls back and is not what is tested).
  const noDb = { from: () => ({ insert: () => ({ select: () => ({ single: async () => ({ data: { id: 'r' }, error: null }), maybeSingle: async () => ({ data: null, error: null }) }) }),
    select: () => ({ eq: () => ({ gte: () => ({ order: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }) }), in: async () => ({ data: [], error: null }) }) }) }),
    rpc: async () => ({ data: { saved: true }, error: null }) } as never;
  const r = await converse('u', 'What have you noticed about me?', { db: noDb, contract: c, search: async () => [], tombstones: [],
    model: async () => ({ data: { intent: 'question', sentences: ['You have been building channel a lot.', 'You skip the gym fairly often [1].'] }, usage: { inputTokens: 1, outputTokens: 1 } }),
    guard: async (_s, prompt) => ({ data: { sentences: prompt.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: { inputTokens: 1, outputTokens: 1 } }) });
  assert.equal(r.reply, 'You skip the gym fairly often.');
  assert.match(r.cut[0]!.reason, /machine label/);
});
