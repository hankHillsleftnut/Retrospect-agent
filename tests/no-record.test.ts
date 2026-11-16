/** F261 gate: Retro speaks about a life, not its records; no pattern on a tiny count. Bars declared in the fixture first. Offline, no model. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertFitToSpeak, databaseSpeakIssue, fitToSpeak, internalsIssue, livedPattern, patternLines, ScriptNotFitToSpeak, scriptIssues, SPOKEN_PATTERN_MIN, spokenIssue } from '../src/writer/spoken-check';
import { factLines, outlineFromPlan, writeEpisode, scriptText } from '../src/writer/write-episode';
import { writeBrief } from '../src/writer/write-brief';
import { evidenceLines } from '../src/hypotheses/propose';
import type { EpisodePlan, PlanItem } from '../src/planner/plan';

type LineCase = { id: string; kind: 'line'; text: string; expect: 'database' | 'pass' };
type PatternCase = { id: string; kind: 'pattern'; label: string; instances: number; trajectory: string | null; counts: { prior: number; recent: number } | null; expect: { lived: string; spokenAsPattern: boolean } };
const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'gates', 'w-no-record.json'), 'utf8')) as { threshold: { spoken_as_pattern_from: number }; cases: Array<LineCase | PatternCase> };
const lines = fixture.cases.filter((c): c is LineCase => c.kind === 'line');
const block = lines.filter((c) => c.expect === 'database');
const pass = lines.filter((c) => c.expect === 'pass');
const patterns = fixture.cases.filter((c): c is PatternCase => c.kind === 'pattern');
const changed14 = (JSON.parse(readFileSync(join(__dirname, 'fixtures', 'gates', 'w-script-words.json'), 'utf8')) as { cases: Array<{ kind: string; script?: string; expect: unknown }> }).cases.filter((c) => c.kind === 'script' && c.expect === 'pass');

const pat = (id: string, label: string, instances: number, trajectory: string | null = null, counts: { prior: number; recent: number } | null = null): PlanItem =>
  ({ id: `pattern:${id}`, kind: 'pattern', register: 'stated', facts: { label, instances, trajectory, counts }, evidence: [id] });

test('the gate set is the size it was declared at: his 2 lines + 14 variants to block, 13 to pass, 8 patterns', () => {
  assert.deepEqual([block.length, pass.length, patterns.length], [16, 13, 8]);
  assert.ok(block.some((c) => c.text === 'Your calendar keeps showing up in the record.') && block.some((c) => c.text === 'Pattern has been recorded.'));
  assert.equal(SPOKEN_PATTERN_MIN, fixture.threshold.spoken_as_pattern_from);
});

test('gate: every database line is refused before audio and dropped from a script (bar: 100%)', () => {
  const missed = block.filter((c) => !databaseSpeakIssue(c.text) || !scriptIssues(c.text).some((i) => i.kind === 'internals')).map((c) => c.id);
  assert.deepEqual(missed, []);
  for (const c of block) {
    assert.throws(() => assertFitToSpeak(c.text), ScriptNotFitToSpeak, c.id);
    assert.match(spokenIssue(c.text)!, /F261/, c.id);
  }
});

test('gate: no lived line is refused, and change 14\'s clean scripts still pass (bar: 0 false blocks)', () => {
  const wrong = [...pass.map((c) => [c.id, c.text] as const), ...changed14.map((c, i) => [`c14-p${i + 1}`, c.script!] as const)]
    .filter(([, t]) => scriptIssues(t).length > 0).map(([id, t]) => `${id}: ${scriptIssues(t).map((i) => i.detail).join('; ')}`);
  assert.deepEqual(wrong, []);
});

test('gate: promoter labels become lived words; too few times is never handed over as a pattern', () => {
  for (const c of patterns) {
    assert.equal(livedPattern(c.label), c.expect.lived, c.id);
    const p = patternLines(c);
    assert.equal(p.spokenAsPattern, c.expect.spokenAsPattern, c.id);
    for (const l of p.lines) {
      assert.doesNotMatch(l, /\d|record|pattern|instance|scheduled|health metric|—/i, `${c.id}: ${l}`);
      // What the writer is handed must pass the check its sentences are held to.
      assert.equal(internalsIssue(l), null, `${c.id}: ${l}`);
    }
    if (!c.expect.spokenAsPattern) {
      assert.doesNotMatch(p.lines[0]!, /keeps happening/, c.id);
      assert.ok(!p.lines.some((l) => /often lately/.test(l)), `${c.id}: no trajectory on a thin pattern`);
    }
  }
});

test('the cause: factLines never says "recorded" or hands over a raw label', () => {
  const all = [
    ...factLines(pat('late', 'scheduled — finish', 3, 'insufficient', { prior: 0, recent: 3 })),
    ...factLines({ id: 'shift:health:sleep_hours', kind: 'shift', register: 'stated', facts: { what: 'hours of sleep', direction: 'down', thisWeek: 6.1, usual: 7.2, days: 5 }, evidence: [] }),
    ...factLines({ id: 'goal:g', kind: 'said_vs_did', register: 'stated', facts: { goal: 'Run more', said: { statedAt: '2026-09-01' }, did: { hoursThisWeek: 1, hoursUsualWeek: 3, events: 2, contentItems: 0, patterns: ['scheduled — finish'] } }, evidence: [] }),
  ];
  for (const l of all) {
    assert.doesNotMatch(l, /record|pattern|scheduled —/i, l);
    assert.equal(databaseSpeakIssue(l), null, l);
  }
  assert.match(all.join(' '), /days that ran late into the evening/);
});

test('no "why" is asked about something seen too few times to be a pattern', () => {
  const plan = (n: number): EpisodePlan => {
    const p = pat('late', 'scheduled — finish', n, 'insufficient', { prior: 0, recent: n });
    return { spine: p, items: [p], reflection: { whyId: 'w', patternId: 'late', mechanism: 'capacity' }, withheld: [], silent: [] };
  };
  assert.deepEqual(outlineFromPlan(plan(3)).map((s) => s.id), ['pattern:late']);
  assert.deepEqual(outlineFromPlan(plan(4)).map((s) => s.id), ['pattern:late', 'why:w']);
});

test('hypothesis evidence is lived words, never a label and a count', () => {
  const ev = evidenceLines({ answers: [], patterns: [{ id: 'p', label: 'scheduled — heavy', instances: 11 }] } as never);
  assert.equal(ev[0]!.text, 'days packed with meetings (it has happened many times)');
});

const allSupported = async (_s: string, prompt: string) => ({ data: { sentences: prompt.split('SENTENCE ').slice(1).map((_c, i) => ({ i, claims: [], isQuestion: false })) }, usage: { inputTokens: 1, outputTokens: 1 } });

test('episode writer: his two lines are cut with the F261 reason even when the guard supports them', async () => {
  const p = pat('heavy', 'scheduled — heavy', 11, 'strengthening', { prior: 2, recent: 9 });
  const e = await writeEpisode({ spine: p, items: [p], reflection: null, withheld: [], silent: [] }, {
    asOf: '2026-11-14',
    writer: async () => ({ data: { title: 'Full days', sections: [{ id: 'pattern:heavy', sentences: ['Your calendar keeps showing up in the record.', 'Pattern has been recorded.', 'You have had a lot of days packed with meetings, more than the month before.'] }] }, usage: { inputTokens: 1, outputTokens: 1 } }),
    guard: allSupported,
  });
  assert.equal(scriptText(e), 'You have had a lot of days packed with meetings, more than the month before.');
  assert.deepEqual(e.sections[0]!.cut.map((c) => /F261/.test(c.reason)), [true, true]);
});

test('brief writer: a source speaking is cut; the same event said as their day is kept', async () => {
  const b = await writeBrief([{ id: 'today', kind: 'today', facts: ['On their calendar today: "Pitch" at 10:00.'] }], {
    asOf: '2026-11-14',
    writer: async () => ({ data: { title: 'Pitch day', sentences: [{ section: 'today', text: 'Your calendar says the pitch is at ten.' }, { section: 'today', text: 'You\'ve got the pitch at ten.' }] }, usage: { inputTokens: 1, outputTokens: 1 } }),
    guard: allSupported,
  });
  assert.equal(b.text, 'You\'ve got the pitch at ten.');
  assert.match(b.cut[0]!.reason, /source the speaker/);
});

test('real-shaped: the episode he heard is repaired to the lines about his life', () => {
  const heard = 'You had three late nights this week. Your calendar keeps showing up in the record. Pattern has been recorded.\n\nWhat would make Thursday end earlier?';
  const { script, removed } = fitToSpeak(heard);
  assert.equal(script, 'You had three late nights this week.\n\nWhat would make Thursday end earlier?');
  assert.equal(removed.length, 2);
});

test('#170: "kept showing up" is only database-speak in a database context', () => {
  for (const l of ['You kept showing up at the gym.', 'You keep showing up early on Mondays.', 'Priya kept turning up late to standup.']) assert.equal(databaseSpeakIssue(l), null, l);
  for (const l of ['Late nights keep showing up in the data.', 'Your runs kept popping up in our records.', 'Your calendar keeps showing up in the record.', 'Meetings keep showing up in your calendar after nine.']) assert.ok(databaseSpeakIssue(l), l);
});
