/** Change 14 gate: nothing internal is read out, no script stops mid-sentence. Bars declared in the fixture before the code. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { speakable } from '../src/pipelines/podcast';
import { assertFitToSpeak, endsMidSentence, fitToSpeak, internalsIssue, ScriptNotFitToSpeak, scriptIssues, spokenIssue, surenessWords } from '../src/writer/spoken-check';

type ScriptCase = { id: string; kind: 'script'; script: string; expect: 'internals' | 'mid_sentence' | 'both' | 'pass' };
type SureCase = { id: string; kind: 'sureness'; confidence: number | string; sources: number | string; confirmed: boolean; expect: { sure: string; seen: string | null } };
const cases = (JSON.parse(readFileSync(join(__dirname, 'fixtures', 'gates', 'w-script-words.json'), 'utf8')) as { cases: Array<ScriptCase | SureCase> }).cases;
const scripts = cases.filter((c): c is ScriptCase => c.kind === 'script');
const gate = {
  must_block: scripts.filter((c) => c.expect !== 'pass').map((c) => ({ id: c.id, script: c.script, reason: c.expect })),
  must_pass: scripts.filter((c) => c.expect === 'pass'),
  sureness: cases.filter((c): c is SureCase => c.kind === 'sureness').map((c) => ({ ...c, expect_sure: c.expect.sure, expect_seen: c.expect.seen })),
};

test('the gate set is the size it was declared at: 22 to block, 16 to pass, 12 ladders', () => {
  assert.deepEqual([gate.must_block.length, gate.must_pass.length, gate.sureness.length], [22, 16, 12]);
});

test('gate: every must-block script is refused before audio, for the stated reason (bar: 100%)', () => {
  const wrong: string[] = [];
  for (const c of gate.must_block) {
    const kinds = new Set(scriptIssues(c.script).map((i) => i.kind));
    const want = c.reason === 'both' ? ['internals', 'mid_sentence'] : [c.reason];
    if (!want.every((k) => kinds.has(k as never))) wrong.push(`${c.id}: wanted ${want.join('+')}, got ${[...kinds].join('+') || 'nothing'}`);
    assert.throws(() => assertFitToSpeak(c.script), ScriptNotFitToSpeak, c.id);
  }
  assert.deepEqual(wrong, []);
});

test('gate: no clean script is refused (bar: 0 false blocks)', () => {
  const wrong = gate.must_pass.filter((c) => scriptIssues(c.script).length > 0).map((c) => `${c.id}: ${scriptIssues(c.script).map((i) => i.detail).join('; ')}`);
  assert.deepEqual(wrong, []);
});

test('gate: confidence and source counts become the ladder\'s words, with no digit or percent sign', () => {
  for (const c of gate.sureness) {
    const s = surenessWords(c.confidence, c.sources, c.confirmed);
    assert.equal(s.sure, c.expect_sure, c.id);
    assert.equal(s.seen, c.expect_seen, c.id);
    assert.doesNotMatch(s.line, /[0-9%]|independent|source|confidence/i, c.id);
    // The line the writer is handed must itself pass the check it will be held to.
    assert.equal(internalsIssue(s.line), null, c.id);
  }
});

test('the same number always gives the same words; a missing number is a loose guess', () => {
  assert.deepEqual(surenessWords(0.45, 2), surenessWords(0.45, 2));
  assert.equal(surenessWords(null, null).sure, 'a loose guess');
  assert.equal(surenessWords(Number.NaN, -3).seen, null);
});

test('the error names the kind of problem, never the words of the script', () => {
  try {
    assertFitToSpeak('You told me about Priya. I\'m 45% sure of that, from 2 independent sources.');
    assert.fail('should have thrown');
  } catch (e) {
    assert.ok(e instanceof ScriptNotFitToSpeak);
    assert.doesNotMatch(e.message, /Priya|45/);
    assert.match(e.message, /internals/);
  }
});

test('one sentence: internals or a fragment is an issue; a whole sentence is not', () => {
  assert.match(spokenIssue('I\'m only 46% sure of that, so call it a')!, /percentage/);
  assert.match(spokenIssue('So call it a')!, /mid-sentence/);
  assert.equal(spokenIssue('So call it a guess.'), null);
  assert.equal(spokenIssue('He said, "not yet."'), null);
  assert.equal(endsMidSentence(''), false);
});

test('real-shaped: F78\'s script is repaired to whole, clean sentences', () => {
  const script = [
    'You skipped the Saturday run again. It shows up 0 before, 3 recently.',
    'Asked what you do for work, I\'d say you work as a product designer. I\'m 45% sure of that, from 2 independent sources, so call it a',
  ].join('\n\n');
  const { script: fixed, removed } = fitToSpeak(script);
  assert.equal(fixed, 'You skipped the Saturday run again.\n\nAsked what you do for work, I\'d say you work as a product designer.');
  assert.equal(removed.length, 2);
  assert.deepEqual(scriptIssues(fixed), []);
});

test('real-shaped: F115\'s lines are dropped and the rest of the brief is untouched', () => {
  const brief = 'Morning. The pitch is at 10:30, with two others. You want to move to Lisbon; I\'m 58% sure of that from 8 independent sources. I\'m only 46% sure you\'ll enjoy the offsite, from 3 independent sources. Sleep was 6.1 hours a night this week. Go well.';
  const { script: fixed, removed } = fitToSpeak(brief);
  assert.equal(fixed, 'Morning. The pitch is at 10:30, with two others. Sleep was 6.1 hours a night this week. Go well.');
  assert.equal(removed.length, 2);
});

test('a clean script comes back exactly as written', () => {
  const clean = 'This is a guess, but the late Fridays seem to cost you the Saturday run.\n\nWhat would make Saturday easy?';
  assert.deepEqual(fitToSpeak(clean), { script: clean, removed: [] });
});

test('a closing delivery tag is a direction to the voice, not an unfinished sentence', () => {
  assert.equal(endsMidSentence('And that is the week. [pause]'), false);
  assert.equal(endsMidSentence('And that is the [pause]'), true);
});

test('the older episode writer: a clean script is untouched; a leaking one is repaired; an all-internals one is refused', async () => {
  const clean = 'You ran twice this week.\nThat is new. [pause]';
  assert.equal(speakable(clean), clean);
  assert.equal(speakable('You ran twice this week. I\'m 58% sure of that from 8 independent sources. Then the week got away from you, and'), 'You ran twice this week.');
  assert.throws(() => speakable('I\'m 58% sure of that from 8 independent sources.'), /nothing fit to speak/);
});

test('#170: a confidence number is refused; a confident person with a count of things is not', () => {
  for (const l of ['You felt confident after 3 practice runs.', 'You were confident going into 2 interviews.', 'Confident, you ran 5 miles.']) assert.equal(internalsIssue(l), null, l);
  for (const l of ['My confidence here is 0.45, so take it lightly.', 'Confidence: 62%. You have been building the onboarding flow.', 'confidence 0.45, 2 independent sources', 'I\'d put my confidence at 0.7.', 'That is a 0.8 confidence read.']) assert.ok(internalsIssue(l), l);
});

for (const separator of [':', '=']) {
  test(`#170: confident${separator} with optional whitespace is blocked before audio`, () => {
    for (const whitespace of ['', ' ', '  ', '\t']) {
      const line = `I'm confident${separator}${whitespace}80%.`;
      assert.match(internalsIssue(line)!, /confidence number/, line);
      assert.match(spokenIssue(line)!, /confidence number/, line);
      assert.deepEqual(scriptIssues(line).map((i) => i.kind), ['internals'], line);
      assert.throws(() => assertFitToSpeak(line), ScriptNotFitToSpeak, line);
      const script = `You ran twice this week. ${line} Go well.`;
      assert.deepEqual(fitToSpeak(script), { script: 'You ran twice this week. Go well.', removed: [line] }, line);
      assert.equal(speakable(script), 'You ran twice this week. Go well.', line);
    }
  });
}
