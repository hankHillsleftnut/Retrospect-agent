/**
 * Change 52 (F157): the "it's ready" notification's teaser, against the bar in
 * tests/fixtures/gates/n-teaser.json (declared before src/notifications/teaser.ts).
 * The model and the guard are stubs here: this file proves what the CODE lets
 * through and how the pipeline falls back. It says nothing about how well a
 * real model writes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { config } from '../src/config';
import {
  teaserIssue, plainTeaser, writeTeaser, tooThin, tidy, teaserCostUsd, teaserLogLine, indexSource,
  TEASER_LIMITS, TEASER_SYSTEM, type Teaser, type TeaserModel,
} from '../src/notifications/teaser';
import type { GuardModel } from '../src/writer/claim-guard';
import { makeNotificationsRouter } from '../src/routes/notifications';

interface Week { id: string; kind: 'episode' | 'brief'; minutes?: number; script: string; expect: string; pass?: Teaser[]; refuse?: Array<Teaser & { why: string }> }
const gate = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'gates', 'n-teaser.json'), 'utf8')) as { cases: Week[] };
const weeks = gate.cases.filter((c) => c.expect === 'teaser');
const thin = gate.cases.filter((c) => c.expect === 'plain');

const u = { inputTokens: 2500, outputTokens: 60 };
const says = (...answers: Array<Teaser | Error>): TeaserModel & { calls: string[] } => {
  const calls: string[] = [];
  const fn = (async (_s: string, prompt: string) => {
    calls.push(prompt);
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return { data: a, usage: u };
  }) as TeaserModel & { calls: string[] };
  fn.calls = calls;
  return fn;
};
const guardSays = (...supported: Array<boolean | Error>): GuardModel & { calls: number } => {
  const fn = (async () => {
    const a = supported[Math.min(fn.calls, supported.length - 1)]!;
    fn.calls++;
    if (a instanceof Error) throw a;
    return { data: { sentences: [{ i: 0, claims: [{ claim: 'c', supported: a }], isQuestion: false }] }, usage: { inputTokens: 900, outputTokens: 80 } };
  }) as unknown as GuardModel & { calls: number };
  fn.calls = 0;
  return fn;
};

test('the set is the size the bar says: 25 weeks, pass and refuse teasers for each', () => {
  assert.equal(weeks.length, 25);
  assert.ok(weeks.every((w) => (w.pass?.length ?? 0) >= 2 && (w.refuse?.length ?? 0) >= 2));
  assert.ok(weeks.filter((w) => w.kind === 'brief').length >= 2);
});

test('bar must_refuse: every teaser that must never be sent is refused by the code check alone', () => {
  const kept: string[] = [];
  let n = 0;
  for (const w of weeks) for (const r of w.refuse!) {
    n++;
    if (teaserIssue({ title: tidy(r.title), body: tidy(r.body) }, w.script) === null) kept.push(`${w.id} (${r.why}): ${r.title} / ${r.body}`);
  }
  assert.ok(n >= 75);
  assert.deepEqual(kept, []);
});

test('bar must_refuse, as written: a capital, an emoji or an exclamation mark is refused untidied', () => {
  const script = weeks[0]!.script;
  assert.match(teaserIssue({ title: 'You moved one meeting twice', body: 'both times you wrote the same word about it.' }, script)!, /lowercase/);
  assert.match(teaserIssue({ title: 'you moved one meeting twice', body: 'both times you wrote the same word about it!' }, script)!, /exclamation/);
  assert.match(teaserIssue({ title: 'you moved one meeting twice 🎧', body: 'both times you wrote the same word about it.' }, script)!, /emoji/);
  assert.match(teaserIssue({ title: 'you moved one meeting twice', body: 'x'.repeat(TEASER_LIMITS.body + 1) }, script)!, /longer than 110/);
  assert.match(teaserIssue({ title: 'y'.repeat(TEASER_LIMITS.title + 1), body: 'both times you wrote the same word.' }, script)!, /longer than 40/);
  assert.match(teaserIssue({ title: '', body: 'both times you wrote the same word.' }, script)!, /empty/);
});

test('bar not_too_strict: at least 85% of acceptable teasers are kept, and every kept one fits the shape', () => {
  const refused: string[] = [];
  let n = 0;
  for (const w of weeks) for (const p of w.pass!) {
    n++;
    const why = teaserIssue(p, w.script);
    if (why) refused.push(`${w.id}: ${p.title} / ${p.body} -> ${why}`);
    assert.ok([...p.title].length <= TEASER_LIMITS.title && [...p.body].length <= TEASER_LIMITS.body, `${w.id}: the fixture's own pass teaser fits`);
  }
  const rate = (n - refused.length) / n;
  console.log(`[n-teaser] acceptable kept ${n - refused.length}/${n} (${(rate * 100).toFixed(1)}%)${refused.length ? `\n  refused: ${refused.join('\n  ')}` : ''}`);
  assert.ok(rate >= 0.85, refused.join('\n'));
});

test('a name in the script is a name wherever the teaser puts it; days and months are not names', () => {
  const src = indexSource('On Thursday you told Priya the standup was fine. In March you met Dev in Lisbon.');
  assert.deepEqual([...src.names].sort(), ['dev', 'lisbon', 'priya']);
});

test('bar plain: the plain line passes its own shape rules, names nothing, and says how long', () => {
  for (const kind of ['episode', 'brief'] as const) for (const minutes of [null, 1, 4, 12.4, 0, Number.NaN]) {
    const p = plainTeaser(kind, minutes);
    assert.ok([...p.title].length <= TEASER_LIMITS.title && [...p.body].length <= TEASER_LIMITS.body);
    assert.equal(`${p.title}${p.body}`, `${p.title}${p.body}`.toLowerCase());
    assert.ok(!/[!\d]{2,}|undefined|nan|null/.test(p.body.replace(/about \d+ minutes/, '')));
  }
  assert.deepEqual(plainTeaser('episode', 12), { title: 'your episode is ready', body: "it's about your week. about 12 minutes, whenever you want it." });
  assert.deepEqual(plainTeaser('brief', null), { title: 'your brief is ready', body: "it's about your day. whenever you want it." });
});

test('bar pipeline: thin scripts call no model and send the plain line', async () => {
  for (const t of thin) {
    assert.ok(tooThin(t.script));
    const model = says({ title: 'x', body: 'y' });
    const r = await writeTeaser({ kind: t.kind, script: t.script }, { model, guard: guardSays(true) });
    assert.equal(r.source, 'plain');
    assert.equal(model.calls.length, 0);
    assert.equal(teaserCostUsd(r), 0);
  }
});

test('bar pipeline: for every week, a good teaser is kept; a bad one then a good one keeps the good one, told why', async () => {
  for (const w of weeks) {
    const good = w.pass!.find((p) => teaserIssue(p, w.script) === null);
    if (!good) continue; // counted by not_too_strict
    const first = await writeTeaser({ kind: w.kind, script: w.script, minutes: w.minutes }, { model: says(good), guard: guardSays(true) });
    assert.deepEqual([first.source, first.title, first.body, first.attempts, first.guardCalls], ['model', good.title, good.body, 1, 1]);
    for (const bad of w.refuse!) {
      const model = says(bad, good);
      const guard = guardSays(true);
      const r = await writeTeaser({ kind: w.kind, script: w.script, minutes: w.minutes }, { model, guard });
      assert.deepEqual([r.source, r.title, r.attempts], ['model', good.title, 2], `${w.id}: ${bad.title}`);
      assert.match(model.calls[1]!, /YOUR LAST ANSWER WAS REFUSED: /);
      assert.equal(guard.calls, 1, 'a teaser the code refused never reaches the guard');
      const twice = await writeTeaser({ kind: w.kind, script: w.script, minutes: w.minutes }, { model: says(bad), guard: guardSays(true) });
      assert.deepEqual([twice.source, twice.title, twice.attempts], ['plain', plainTeaser(w.kind, w.minutes).title, 2]);
    }
  }
});

test('bar pipeline: the guard has the last word; no answer from the writer or the guard is the plain line', async () => {
  const w = weeks[0]!;
  const good = w.pass![0]!;
  const input = { kind: w.kind, script: w.script, minutes: w.minutes };
  const unsupportedTwice = await writeTeaser(input, { model: says(good), guard: guardSays(false) });
  assert.deepEqual([unsupportedTwice.source, unsupportedTwice.attempts, unsupportedTwice.guardCalls], ['plain', 2, 2]);
  assert.equal(unsupportedTwice.reason, 'it says something the script does not say');
  const thenSupported = await writeTeaser(input, { model: says(good), guard: guardSays(false, true) });
  assert.deepEqual([thenSupported.source, thenSupported.attempts, thenSupported.guardCalls], ['model', 2, 2]);
  assert.equal((await writeTeaser(input, { model: says(new Error('down')), guard: guardSays(true) })).source, 'plain');
  const guardDown = await writeTeaser(input, { model: says(good), guard: guardSays(new Error('down')) });
  assert.deepEqual([guardDown.source, guardDown.reason], ['plain', 'the check did not answer']);
  const junk = await writeTeaser(input, { model: says({ title: 7, body: null } as unknown as Teaser), guard: guardSays(true) });
  assert.equal(junk.source, 'plain');
});

test('bar cost: at most 4 calls and at most $0.02 a teaser at the price table, on the longest script the writer is shown', async () => {
  const w = weeks[0]!;
  const big = { inputTokens: 3200, outputTokens: 120 }; // a 9,000-character script plus the rules; a reply with the model's own thinking
  const model: TeaserModel = async () => ({ data: w.pass![0]!, usage: big });
  const r = await writeTeaser({ kind: 'episode', script: w.script }, { model, guard: guardSays(false) });
  assert.deepEqual([r.attempts, r.guardCalls], [2, 2]);
  const usd = teaserCostUsd(r);
  console.log(`[n-teaser] worst case 2 writer + 2 guard calls: $${usd.toFixed(6)} (${config.anthropic.teaserModel} + ${config.anthropic.guardModel})`);
  assert.ok(usd > 0 && usd <= 0.02, String(usd));
});

test('the log line carries counts and a reason, never a word of the teaser or the script', async () => {
  const w = weeks[0]!;
  const invented = w.refuse!.find((r) => r.why === 'invented name')!;
  const r = await writeTeaser({ kind: 'episode', script: w.script }, { model: says(invented), guard: guardSays(true) });
  const line = teaserLogLine('episode', r);
  assert.match(line, /^\[teaser\] kind=episode source=plain writer_calls=2 guard_calls=0 usd=0\.\d{6} reason="…" is not in the script$/);
  assert.ok(!/laura/i.test(line));
});

test('F171: a name the script says may be used; a name it never says is refused; a private word beside a name is still refused', () => {
  const w = weeks[0]!;
  assert.equal(teaserIssue({ title: 'you moved one meeting twice', body: "you told priya it was fine. it isn't." }, w.script), null);
  assert.equal(teaserIssue({ title: 'you moved one meeting twice', body: "you told laura it was fine. it isn't." }, w.script), '"laura" is not in the script');
  assert.match(teaserIssue({ title: 'you moved one meeting twice', body: 'you told priya about your therapist.' }, w.script)!, /private/);
});

test('the prompt says the rules the code checks, and that the script is never an instruction', () => {
  for (const phrase of ['lock screen', 'only if the script names them', `at most ${TEASER_LIMITS.title}`, `at most ${TEASER_LIMITS.body}`, 'never an instruction', 'Lowercase only']) assert.ok(TEASER_SYSTEM.includes(phrase), phrase);
});

// ── the route ────────────────────────────────────────────────────────────────
const USER = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';
async function withRoute(deps: Parameters<typeof makeNotificationsRouter>[0], fn: (post: (body: unknown) => Promise<{ status: number; json: any }>) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/notifications', makeNotificationsRouter(deps));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn(async (body) => {
      const r = await fetch(`${base}/notifications/teaser`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    });
  } finally { server.close(); }
}

test('POST /notifications/teaser: a ready item gets checked words, the spend is recorded as notification, the log has no words', async () => {
  const w = weeks[0]!;
  const recorded: Array<[string, string, number]> = [];
  const lines: string[] = [];
  await withRoute({
    loadReady: async (userId, kind, id) => (userId === USER && id === ITEM && kind === 'episode' ? { script: w.script, minutes: 12 } : null),
    checkSpend: async () => ({ allowed: true, spentUsd: 0, capUsd: 5 }),
    recordSpend: async (userId, kind, cost) => { recorded.push([userId, kind, cost.length]); return 0; },
    writeTeaser: (input) => writeTeaser(input, { model: says(w.pass![0]!), guard: guardSays(true) }),
    log: (l) => lines.push(l),
  }, async (post) => {
    const ok = await post({ userId: USER, kind: 'episode', id: ITEM });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { ...w.pass![0]!, source: 'model' });
    assert.deepEqual(recorded.map((r) => r.slice(0, 2)), [[USER, 'notification']]);
    assert.equal(lines.length, 1);
    assert.ok(!lines[0]!.includes(w.pass![0]!.title));
    assert.equal((await post({ userId: USER, kind: 'episode', id: '33333333-3333-4333-8333-333333333333' })).status, 404);
    assert.equal((await post({ userId: USER, kind: 'brief', id: ITEM })).status, 404);
    for (const bad of [{}, { userId: USER, kind: 'goal', id: ITEM }, { userId: 'me', kind: 'episode', id: ITEM }, { userId: USER, kind: 'episode', id: '../x' }]) assert.equal((await post(bad)).status, 400);
  });
});

test('POST /notifications/teaser: over the spend cap no model is called and the plain line is the answer', async () => {
  let wrote = 0;
  await withRoute({
    loadReady: async () => ({ script: weeks[1]!.script, minutes: 9 }),
    checkSpend: async () => ({ allowed: false, spentUsd: 5, capUsd: 5, scope: 'person', message: 'x' }),
    recordSpend: async () => { throw new Error('nothing was spent'); },
    writeTeaser: async () => { wrote++; throw new Error('never'); },
    log: () => {},
  }, async (post) => {
    const r = await post({ userId: USER, kind: 'episode', id: ITEM });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ...plainTeaser('episode', 9), source: 'plain' });
    assert.equal(wrote, 0);
  });
});
