/** W6.2: typed outline from the plan; every sentence guarded against its own section. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outlineFromPlan, writeEpisode, scriptText, factLines, writerSystem } from '../src/writer/write-episode';
import type { EpisodePlan } from '../src/planner/plan';

const plan: EpisodePlan = {
  spine: null,
  items: [
    { id: 'pattern:gym', kind: 'pattern', register: 'stated', facts: { label: 'skips the gym', instances: 9, trajectory: 'weakening', counts: { prior: 6, recent: 1 } }, evidence: ['gym'] },
    { id: 'shift:health:steps', kind: 'shift', register: 'stated', facts: { what: 'steps', direction: 'up', thisWeek: 5006, usual: 2566, days: 5 }, evidence: ['h1'] },
  ],
  reflection: { whyId: 'w1', patternId: 'gym', mechanism: 'avoidance' },
  withheld: [], silent: [],
};
plan.spine = plan.items[0]!;

test('gate (goal 13): the outline is typed, in order, and every section carries its evidence', () => {
  const o = outlineFromPlan(plan);
  assert.deepEqual(o.map((s) => [s.id, s.role, s.register]), [['pattern:gym', 'spine', 'stated'], ['shift:health:steps', 'item', 'stated'], ['why:w1', 'question', 'asked']]);
  assert.ok(o.every((s) => s.facts.length > 0));
  // F261: the trajectory in words, no counts.
  assert.match(factLines(plan.items[0]!).join(' '), /less often lately than in the month before/);
});

test('sentences the guard rejects are cut and counted; the rest make the script', async () => {
  const e = await writeEpisode(plan, {
    asOf: '2026-10-20',
    writer: async () => ({ data: { title: 'A quieter gym habit', sections: [
      { id: 'pattern:gym', sentences: ['Six times last month, once this month.', 'You must feel proud.'] },
      { id: 'shift:health:steps', sentences: ['Your steps nearly doubled this week.'] },
      { id: 'why:w1', sentences: ['I wonder whether the gym was something to avoid.'] },
    ] }, usage: { inputTokens: 10, outputTokens: 10 } }),
    guard: async (_s, prompt) => ({ data: { sentences: prompt.split('SENTENCE ').slice(1).map((chunk, i) => ({
      i, claims: chunk.includes('proud') ? [{ claim: 'feels proud', supported: false }] : [], isQuestion: chunk.includes('wonder'),
    })) }, usage: { inputTokens: 5, outputTokens: 5 } }),
  });
  assert.deepEqual({ ...e.stats, words: undefined }, { sentences: 4, kept: 3, cut: 1, sectionsWithEvidence: 3, sections: 3, words: undefined });
  assert.equal(e.sections[0]!.cut[0]!.reason, 'not in the evidence: feels proud');
  assert.ok(!scriptText(e).includes('proud'));
});

test('W6.3: a woven script keeps spoken order; a "craft" line that claims something about the listener is cut', async () => {
  const e = await writeEpisode(plan, {
    asOf: '2026-10-20', style: 'medium',
    writer: async () => ({ data: { title: 't', sentences: [
      { section: 'craft', text: 'Let me start somewhere small.' },
      { section: 'pattern:gym', text: 'Six times last month, once this month.' },
      { section: 'craft', text: 'You have clearly found your discipline.' },
      { section: 'nonsense', text: 'And your steps doubled.' },
    ] }, usage: { inputTokens: 1, outputTokens: 1 } }) as never,
    guard: async (_s, prompt) => ({ data: { sentences: prompt.split('SENTENCE ').slice(1).map((chunk, i) => ({
      i, claims: /discipline|steps/.test(chunk) && !/EVIDENCE \d+:\n- A recurring/.test(chunk) ? [{ claim: 'x', supported: false }] : [], isQuestion: false,
    })) }, usage: { inputTokens: 1, outputTokens: 1 } }),
  });
  assert.deepEqual(e.sections.map((s) => s.id), ['craft', 'pattern:gym', 'craft']);
  assert.equal(e.stats.cut, 2, 'the unsupported craft line and the unknown-section line');
});

test('goal 9: stock comfort is cut even when the guard finds no claim in it', async () => {
  const e = await writeEpisode(plan, {
    asOf: '2026-10-20',
    writer: async () => ({ data: { title: 't', sections: [
      { id: 'pattern:gym', sentences: ['Six times last month, once this month.', 'Remember to be kind to yourself.'] },
    ] }, usage: { inputTokens: 1, outputTokens: 1 } }),
    guard: async (_s, prompt) => ({ data: { sentences: prompt.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: { inputTokens: 1, outputTokens: 1 } }),
  });
  assert.equal(e.sections[0]!.kept.length, 1);
  assert.match(e.sections[0]!.cut[0]!.reason, /stock comfort/);
});

// ── Change 14 (F78, F115): the writer is never handed a number it could read out ──

const answerItem = (confidence: number, sources: number, confirmedByYou = false) => ({
  id: 'answer:a1', kind: 'answer' as const, register: 'asked' as const,
  facts: { question: 'What do they do for work, concretely?', answer: 'They work as a product designer.', confidence, sources, confirmedByYou, domainId: 'who' }, evidence: ['a1'],
});

test('change 14: an answer\'s facts say how sure in plain words: no percentage, no source count', () => {
  for (const [c, n] of [[0.45, 2], [0.58, 8], [0.46, 3], [0.91, 12], [0.1, 0]] as const) {
    const how = factLines(answerItem(c, n) as never)[1]!;
    assert.doesNotMatch(how, /[0-9%]|independent|source/i, `${c}/${n}: ${how}`);
  }
  assert.match(factLines(answerItem(0.45, 2) as never)[1]!, /a guess.*a couple of times/);
  assert.match(factLines(answerItem(0.9, 7) as never)[1]!, /fairly sure.*many times/);
  assert.match(factLines(answerItem(0.3, 1, true) as never)[1]!, /confirmed this themselves/);
  // Often seen but still a guess: both are said, so it doesn't read as a slip.
  assert.match(factLines(answerItem(0.58, 8) as never)[1]!, /a guess, even though it has come up many times/);
  // The answer's own full stop isn't doubled.
  assert.equal(factLines(answerItem(0.45, 2) as never)[0], 'Asked "What do they do for work, concretely?", the evidence points to: They work as a product designer.');
});

test('change 14 + F261: a pattern too new to call is moments in words, not "(0 before, 3 recently)" or a count', () => {
  const lines = factLines({ id: 'pattern:p', kind: 'pattern', register: 'stated', facts: { label: 'skips the run', instances: 3, trajectory: 'not_enough_evidence', counts: { prior: 0, recent: 3 } }, evidence: [] } as never);
  assert.doesNotMatch(lines.join(' '), /\d+ before, \d+ recent/);
  assert.match(lines[0]!, /happened a few times lately: skips the run/);
  assert.match(lines[1]!, /too few times to call it a habit/);
  assert.doesNotMatch(lines.join(' '), /\d/);
});

const passGuard = async (_s: string, prompt: string) => ({ data: { sentences: prompt.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: true })) }, usage: { inputTokens: 1, outputTokens: 1 } });

test('change 14: a line that reads out internals, or stops mid-sentence, is cut even when the fact check passes it', async () => {
  const p: EpisodePlan = { spine: null, items: [answerItem(0.45, 2) as never], withheld: [], silent: [] } as never;
  const e = await writeEpisode(p, {
    asOf: '2026-11-14',
    writer: async () => ({ data: { title: 't', sections: [{ id: 'answer:a1', sentences: [
      'Is it fair to say you work as a product designer?',
      'I\'m 45% sure of that, from 2 independent sources.',
      'It\'s a guess, so call it a',
    ] }] }, usage: { inputTokens: 1, outputTokens: 1 } }),
    guard: passGuard,
  });
  assert.equal(scriptText(e), 'Is it fair to say you work as a product designer?');
  assert.deepEqual(e.sections[0]!.cut.map((c) => c.reason.replace(/ \(change 14\)/, '')), ['reads out a percentage of sureness, which is ours, not theirs', 'stops mid-sentence']);
});

test('change 14: the writer is told, in every style, to keep numbers of sureness out and to write whole sentences', async () => {
  for (const style of ['heavy', 'medium', 'light'] as const) {
    assert.match(writerSystem(style), /never as a percentage, a score or a count of sources/);
    assert.match(writerSystem(style), /one whole sentence/);
  }
});
