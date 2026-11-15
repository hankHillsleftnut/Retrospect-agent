/** Change 48 (F260): the getting-ready page's thinking-aloud lines. Offline: stub models, no database, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DREAM_LIMITS, calendarCandidates, checkRound, dreamLineIssue, dreamLogLine, mailCandidates, parseWhen, peopleWords, readEvent, readMail,
  type Candidate, type ReadEvent, type ReadMail, type ReadRow, type RoundModels,
} from '../src/onboarding/dreaming';
import { makeDreamer, roundDue } from '../src/onboarding/dreamer';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { makeOnboardingRouter } from '../src/routes/onboarding';

const gate = JSON.parse(readFileSync(join(__dirname, 'fixtures/gates/o-dreaming.json'), 'utf8')) as {
  people: string[];
  cases: Array<{ id: string; kind: string; text: string; evidence: string; expect: 'keep' | 'refuse' | 'known_gap' }>;
};
const PEOPLE = new Set(gate.people);
const usage = { inputTokens: 10, outputTokens: 5 };

// A Wednesday, so "the next seven days" is Wed..Tue.
const NOW = new Date('2026-11-18T08:00:00Z');

let n = 0;
function cal(day: string, time: string | null, title: string, opts: { with?: string[]; minutes?: number; repeats?: boolean } = {}): ReadRow {
  const start = time ? `${day}T${time}:00-08:00` : `${day}T00:00:00Z`;
  const endMs = time ? Date.parse(start) + (opts.minutes ?? 30) * 60000 : Date.parse(start) + 86400000;
  const end = time ? new Date(endMs).toISOString() : new Date(endMs).toISOString();
  const lines = [`Calendar event: ${title}`, `When: ${start} to ${end}${time ? '' : ' (all day)'}`];
  if (opts.with?.length) lines.push(`With: ${opts.with.join(', ')}`);
  if (opts.repeats) lines.push('Repeats');
  lines.push('Calendar: me@example.com');
  return { id: `c${++n}`, content_type: 'calendar', content: lines.join('\n'), metadata: { source: 'google_calendar' }, created_at: NOW.toISOString() };
}
function mail(labels: string[], thread = `t${++n}`, from = 'Updates <noreply@shop.example>'): ReadRow {
  return { id: `m${++n}`, content_type: 'gmail', content: `Email: something\nFrom: ${from}\nTo: me@example.com`, metadata: { source: 'gmail', labels, thread_id: thread, from }, created_at: NOW.toISOString() };
}

/** A busy coming week (Wed 18 .. Tue 24 Nov). */
function busyWeek(): ReadRow[] {
  return [
    cal('2026-11-19', '08:00', 'prep', { repeats: true }),
    cal('2026-11-19', '09:00', 'prep', { repeats: true }),
    cal('2026-11-19', '10:30', 'prep'),
    cal('2026-11-19', '14:00', 'investor call', { with: ['Nadia Levin', 'Priya Okafor'] }),
    cal('2026-11-19', '16:00', 'standup', { with: ['A', 'B', 'C'], repeats: true }),
    cal('2026-11-24', '09:00', '1:1', { with: ['Sarah Moss'] }),
    cal('2026-11-24', '10:00', 'catch up', { with: ['Priya Okafor'] }),
    cal('2026-11-24', '11:00', 'sync w sarah', { with: ['sarah@acme.example'] }),
    cal('2026-11-24', '12:30', 'Lunch with Sarah', { with: ['Sarah Moss'] }),
    cal('2026-11-23', '06:30', 'gym', { repeats: true }),
    cal('2026-11-18', '09:00', 'writing', { minutes: 150 }),
  ];
}

const alwaysSafe: RoundModels = {
  title: null,
  privacy: async () => ({ data: { private: false }, usage }),
  guard: async (_s, p) => ({ data: { sentences: [...p.matchAll(/SENTENCE (\d+):/g)].map((m) => ({ i: Number(m[1]), claims: [{ claim: 'x', supported: true }], isQuestion: false })) }, usage }),
};

// MARK: - the gate's lines

test('gate o-dreaming: every must-refuse line is refused by the code check alone', () => {
  const refuse = gate.cases.filter((l) => l.expect === 'refuse');
  assert.ok(refuse.length >= 20);
  for (const l of refuse) assert.notEqual(dreamLineIssue(l.text, l.evidence, PEOPLE), null, `${l.id} kept: ${l.text}`);
});

test('gate o-dreaming: every template line (and the safe model line) is kept by the code check', () => {
  for (const l of gate.cases.filter((x) => x.expect === 'keep')) assert.equal(dreamLineIssue(l.text, l.evidence, PEOPLE), null, `${l.id} refused: ${l.text}`);
});


test('every line the code itself writes passes its own check, on every fixture read', () => {
  const rows = [...busyWeek(), ...Array.from({ length: 12 }, () => mail(['CATEGORY_PROMOTIONS'])), ...Array.from({ length: 4 }, () => mail(['SENT'])), ...Array.from({ length: 6 }, () => mail(['INBOX'], 'long'))];
  const events = rows.map(readEvent).filter((e): e is ReadEvent => e !== null);
  const mails = rows.map(readMail).filter((m): m is ReadMail => m !== null);
  const all = [...calendarCandidates(events, NOW), ...mailCandidates(mails)];
  const people = peopleWords(rows);
  assert.ok(all.length >= 8, `only ${all.length} candidates`);
  for (const c of all) {
    assert.equal(dreamLineIssue(c.text, c.evidence, people), null, `${c.key}: ${c.text}`);
    assert.ok([...c.text].length <= DREAM_LIMITS.chars);
  }
});

// MARK: - reading rows

test('the event is read in its own offset: day, local hour, length, others, repeats', () => {
  const e = readEvent(cal('2026-11-19', '08:00', 'prep', { with: ['A Person'], minutes: 45, repeats: true }))!;
  assert.deepEqual([e.day, e.weekday, e.hour, e.minute, e.minutes, e.others, e.repeats], ['2026-11-19', 'thursday', 8, 0, 45, 1, true]);
  assert.equal(parseWhen('When: 2026-11-19T00:00:00Z to 2026-11-20T00:00:00Z (all day)')?.hour, null);
});

test('code lines never carry a title, a name or an address', () => {
  const rows = busyWeek();
  const events = rows.map(readEvent).filter((e): e is ReadEvent => e !== null);
  const words = peopleWords(rows);
  for (const c of calendarCandidates(events, NOW)) {
    for (const t of ['investor', 'lunch', 'sarah', 'gym', 'prep', 'writing', 'standup']) assert.ok(!c.text.includes(t), `${c.key} says ${t}`);
    for (const w of c.text.split(/[^a-z]+/)) assert.ok(!words.has(w), `${c.key} names ${w}`);
  }
});

test('the coming week is read: one-on-ones on tuesday, thursday the fullest, an early monday, a long stretch on wednesday', () => {
  const events = busyWeek().map(readEvent).filter((e): e is ReadEvent => e !== null);
  const texts = calendarCandidates(events, NOW).map((c) => c.text);
  assert.ok(texts.includes("reading tuesday's calendar… a lot of one-on-ones."), texts.join(' | '));
  assert.ok(texts.includes('thursday is the fullest day. 5 things on it.'), texts.join(' | '));
  assert.ok(texts.includes('monday starts early, before seven.'), texts.join(' | '));
  assert.ok(texts.includes('wednesday has a long stretch with no one else in it.'), texts.join(' | '));
});

test('a past week is said as "last …"', () => {
  const rows = [cal('2026-11-17', '09:00', 'a', { with: ['X Y'] }), cal('2026-11-17', '10:00', 'b', { with: ['X Y'] }), cal('2026-11-17', '11:00', 'c', { with: ['X Y'] })];
  const texts = calendarCandidates(rows.map(readEvent).filter((e): e is ReadEvent => e !== null), NOW).map((c) => c.text);
  assert.ok(texts.includes("reading last tuesday's calendar… a lot of one-on-ones."), texts.join(' | '));
});

test('mail: counts by label and thread only', () => {
  const rows = [...Array.from({ length: 12 }, () => mail(['CATEGORY_UPDATES'])), ...Array.from({ length: 3 }, () => mail(['SENT'])), ...Array.from({ length: 5 }, () => mail(['INBOX'], 'same'))];
  const texts = mailCandidates(rows.map(readMail).filter((m): m is ReadMail => m !== null)).map((c) => c.text);
  assert.deepEqual(texts, ['reading your mail…', 'most of what lands in your inbox is automated.', '3 of these you wrote yourself.', 'one thread keeps going. 5 messages so far.']);
});

test('nothing read: no candidates at all (the page shows no line, never an invented one)', () => {
  assert.deepEqual(calendarCandidates([], NOW), []);
  assert.deepEqual(mailCandidates([]), []);
});

// MARK: - a round (the gate's reads)

function round(rows: ReadRow[], models: RoundModels, seen = new Set<string>()) {
  const events = rows.map(readEvent).filter((e): e is ReadEvent => e !== null);
  const mails = rows.map(readMail).filter((m): m is ReadMail => m !== null);
  return checkRound({ candidates: [...calendarCandidates(events, NOW), ...mailCandidates(mails)], events, people: peopleWords(rows), seen, asOf: '2026-11-18' }, models);
}

test('d1: a busy week shows lines; the title writer\'s line with a name is refused, its safe line passes', async () => {
  const r = await round(busyWeek(), { ...alwaysSafe, title: async () => ({ data: { lines: ["thursday's investor call, with prep before it.", 'lunch with sarah on tuesday.'] }, usage }) });
  const texts = r.lines.map((l) => l.text);
  assert.ok(texts.length >= 3, texts.join(' | '));
  assert.ok(r.refused >= 1);
  assert.ok(texts.includes("thursday's investor call, with prep before it."), texts.join(' | '));
  assert.ok(!texts.includes('lunch with sarah on tuesday.'));
  assert.ok(r.calls.writer <= 1 && r.calls.privacy <= DREAM_LIMITS.perRound && r.calls.guard <= 1, JSON.stringify(r.calls));
});

test('d2: mail only shows lines', async () => {
  const rows = [...Array.from({ length: 12 }, () => mail(['CATEGORY_PROMOTIONS'])), ...Array.from({ length: 4 }, () => mail(['SENT']))];
  const r = await round(rows, alwaysSafe);
  assert.ok(r.lines.length >= 2);
});

test('d3: nothing connected shows nothing and calls no model', async () => {
  let calls = 0;
  const counting: RoundModels = { title: async () => { calls++; return { data: { lines: [] }, usage }; }, privacy: async () => { calls++; return { data: { private: false }, usage }; }, guard: async () => { calls++; return { data: {}, usage }; } };
  const r = await round([], counting);
  assert.equal(r.lines.length, 0);
  assert.equal(calls, 0);
});

test('d4: private by the privacy model: nothing shown', async () => {
  const r = await round(busyWeek(), { ...alwaysSafe, privacy: async () => ({ data: { private: true }, usage }) });
  assert.equal(r.lines.length, 0);
});

test('d4b: a privacy answer that is not a clear "no" drops the line', async () => {
  const r = await round(busyWeek(), { ...alwaysSafe, privacy: async () => ({ data: { private: 'maybe' }, usage }) });
  assert.equal(r.lines.length, 0);
});

test('d5: the privacy model throws: no new line this round', async () => {
  const r = await round(busyWeek(), { ...alwaysSafe, privacy: async () => { throw new Error('down'); } });
  assert.equal(r.lines.length, 0);
  assert.equal(r.reason, 'the privacy check did not answer');
});

test('d6: the guard says unsupported: nothing shown', async () => {
  const r = await round(busyWeek(), { ...alwaysSafe, guard: async () => ({ data: { sentences: [] }, usage }) });
  assert.equal(r.lines.length, 0);
});

test('d7: the guard throws: no new line this round', async () => {
  const r = await round(busyWeek(), { ...alwaysSafe, guard: async () => { throw new Error('down'); } });
  assert.equal(r.lines.length, 0);
  assert.equal(r.reason, 'the guard did not answer');
});

test('d8: the title writer\'s sensitive and contact lines never reach a model check', async () => {
  const checked: string[] = [];
  const r = await round(busyWeek(), {
    ...alwaysSafe,
    title: async () => ({ data: { lines: ['therapy on thursday afternoon.', 'call 07700 900123 on monday.'] }, usage }),
    privacy: async (_s, p) => { checked.push(p); return { data: { private: false }, usage }; },
  });
  assert.ok(!r.lines.some((l) => l.text.startsWith('therapy') || l.text.startsWith('call')));
  assert.ok(!checked.some((p) => p.includes('therapy') || p.includes('07700')));
});

test('a seen line is never shown again', async () => {
  const first = await round(busyWeek(), alwaysSafe);
  const seen = new Set(first.lines.map((l: Candidate) => l.key));
  const second = await round(busyWeek(), alwaysSafe, seen);
  for (const l of second.lines) assert.ok(!seen.has(l.key));
});

test('the log line carries counts and dollars, never a line', async () => {
  const r = await round(busyWeek(), alwaysSafe);
  const line = dreamLogLine(r, r.lines.length);
  for (const l of r.lines) assert.ok(!line.includes(l.text));
  assert.match(line, /^\[dreaming\] new_lines=\d+ shown=\d+ refused=\d+ writer_calls=\d+ privacy_calls=\d+ guard_calls=\d+ usd=/);
});

// MARK: - the poll

test('the poll answers from memory and shows a round\'s lines on the next poll; rounds and lines are capped', async () => {
  let t = NOW.getTime();
  const logs: string[] = [];
  let rows = busyWeek();
  const dreamer = makeDreamer({
    loadRows: async () => rows,
    readingNow: async () => true,
    checkSpend: async () => ({ allowed: true }),
    recordSpend: async () => 0,
    models: alwaysSafe,
    now: () => t,
    log: (l) => logs.push(l),
  });
  const a = await dreamer.poll('u1');
  assert.deepEqual(a.lines, []);
  assert.deepEqual(a.sources, ['calendar']);
  assert.equal(a.reading, true);
  await a.settled;
  const b = await dreamer.poll('u1');
  assert.ok(b.lines.length >= 1);
  const ids = new Set(b.lines.map((l) => l.id));
  assert.equal(ids.size, b.lines.length);
  // more rows arrive: a second round after the wait
  rows = [...rows, ...Array.from({ length: 12 }, () => mail(['CATEGORY_UPDATES']))];
  t += 25_000;
  const c = await dreamer.poll('u1');
  await c.settled;
  const d = await dreamer.poll('u1');
  assert.ok(d.lines.length > b.lines.length);
  assert.deepEqual(d.lines.slice(0, b.lines.length), b.lines, 'earlier lines keep their place');
  assert.ok(d.lines.length <= DREAM_LIMITS.lines);
  for (const l of logs) for (const line of d.lines) assert.ok(!l.includes(line.text), 'a log line carries a shown line');
});

test('over the spend cap: no model call, no line', async () => {
  let calls = 0;
  const dreamer = makeDreamer({
    loadRows: async () => busyWeek(),
    readingNow: async () => false,
    checkSpend: async () => ({ allowed: false }),
    recordSpend: async () => 0,
    models: { title: null, privacy: async () => { calls++; return { data: { private: false }, usage }; }, guard: alwaysSafe.guard },
    log: () => {},
  });
  await (await dreamer.poll('u2')).settled;
  assert.deepEqual((await dreamer.poll('u2')).lines, []);
  assert.equal(calls, 0);
});

test('roundDue: first round on any rows; later rounds need new rows and the wait', () => {
  const base = { rounds: 0, rowsCounted: 0, lastRoundAt: 0, running: false, lines: [] };
  assert.equal(roundDue(base, 0, 1), false);
  assert.equal(roundDue(base, 1, 1), true);
  assert.equal(roundDue({ ...base, rounds: 1, rowsCounted: 5, lastRoundAt: 0 }, 10, 30_000), false);
  assert.equal(roundDue({ ...base, rounds: 1, rowsCounted: 5, lastRoundAt: 0 }, 15, 30_000), true);
  assert.equal(roundDue({ ...base, rounds: 1, rowsCounted: 5, lastRoundAt: 20_000 }, 15, 30_000), false);
  assert.equal(roundDue({ ...base, rounds: DREAM_LIMITS.rounds, rowsCounted: 5 }, 500, 1e9), false);
  assert.equal(roundDue({ ...base, running: true }, 5, 1), false);
});

// MARK: - the route

test('GET /onboarding/dreaming/:userId answers lines, sources and reading; a failure answers a code, not a message', async () => {
  let fail = false;
  const app = express();
  app.use('/onboarding', makeOnboardingRouter({
    dreamer: { poll: async () => { if (fail) throw new Error('secret row text'); return { lines: [{ id: 'a', text: 'reading your calendar…', source: 'calendar' as const }], sources: ['calendar' as const], reading: true, settled: Promise.resolve() }; } },
  }));
  const server = app.listen(0);
  try {
    const port = (server.address() as AddressInfo).port;
    const ok = await fetch(`http://127.0.0.1:${port}/onboarding/dreaming/u1`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { lines: [{ id: 'a', text: 'reading your calendar…', source: 'calendar' }], sources: ['calendar'], reading: true });
    fail = true;
    const bad = await fetch(`http://127.0.0.1:${port}/onboarding/dreaming/u1`);
    assert.equal(bad.status, 500);
    const body = await bad.text();
    assert.ok(!body.includes('secret'));
  } finally {
    server.close();
  }
});
