/** Change 48 (F260): the getting-ready page's thinking-aloud lines. Offline: stub models, no database, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DREAM_LIMITS, calendarCandidates, calendarWindow, checkRound, dreamLineIssue, dreamLogLine, dreamPrivateTopic, localDay, mailCandidates,
  parseWhen, peopleWords, personOffset, readEvent, readMail,
  type Candidate, type ReadEvent, type ReadMail, type ReadRow, type RoundModels,
} from '../src/onboarding/dreaming';
import { ROUND_MARK, claimRoundIn, connectedRows, loadConnectedRows, makeDreamer, roundDue, type DreamerDeps } from '../src/onboarding/dreamer';
import * as dreamingModule from '../src/onboarding/dreaming';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { makeOnboardingRouter } from '../src/routes/onboarding';

const gate = JSON.parse(readFileSync(join(__dirname, 'fixtures/gates/o-dreaming.json'), 'utf8')) as {
  people: string[];
  cases: Array<{ id: string; kind: string; text: string; evidence: string; expect: 'keep' | 'refuse' }>;
  title_reads: Array<{ id: string; about: string; title: string; attendees: number }>;
};
const PEOPLE = new Set(gate.people);
const usage = { inputTokens: 10, outputTokens: 5 };

// A Wednesday, so "the next seven days" is Wed..Tue.
const NOW = new Date('2026-11-18T08:00:00Z');

let n = 0;
function cal(day: string, time: string | null, title: string, opts: { with?: string[]; minutes?: number; repeats?: boolean; attendees?: number } = {}): ReadRow {
  const start = time ? `${day}T${time}:00-08:00` : `${day}T00:00:00Z`;
  const endMs = time ? Date.parse(start) + (opts.minutes ?? 30) * 60000 : Date.parse(start) + 86400000;
  const end = time ? new Date(endMs).toISOString() : new Date(endMs).toISOString();
  const lines = [`Calendar event: ${title}`, `When: ${start} to ${end}${time ? '' : ' (all day)'}`];
  if (opts.with?.length) lines.push(`With: ${opts.with.join(', ')}`);
  if (opts.repeats) lines.push('Repeats');
  lines.push('Calendar: me@example.com');
  return { id: `c${++n}`, content_type: 'calendar', content: lines.join('\n'), metadata: { source: 'google_calendar' }, created_at: NOW.toISOString(), attendees: opts.attendees ?? opts.with?.length ?? 0 };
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
  privacy: async () => ({ data: { private: false }, usage }),
  guard: async (_s, p) => ({ data: { sentences: [...p.matchAll(/SENTENCE (\d+):/g)].map((m) => ({ i: Number(m[1]), claims: [{ claim: 'x', supported: true }], isQuestion: false })) }, usage }),
};

// MARK: - the gate's lines

test('gate o-dreaming: every must-refuse line is refused by the code check alone', () => {
  const refuse = gate.cases.filter((l) => l.expect === 'refuse');
  assert.ok(refuse.length >= 25);
  // what production runs: every evidence is lowercase, and no refused name is an accident of capitals
  for (const l of gate.cases.filter((c) => c.id !== 'r18')) assert.equal(l.evidence, l.evidence.toLowerCase(), `${l.id}: evidence not lowercase`);
  for (const l of refuse) assert.notEqual(dreamLineIssue(l.text, l.evidence, PEOPLE), null, `${l.id} kept: ${l.text}`);
});

test('gate o-dreaming: every template line is kept by the code check', () => {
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
  return checkRound({ candidates: [...calendarCandidates(events, NOW), ...mailCandidates(mails)], people: peopleWords(rows), seen, asOf: '2026-11-18' }, models);
}

const words = (s: string) => s.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);
const PLAIN = new Set(['with', 'from', 'on', 'up', 'w', 'prep', 'board', 'school', 'sync', 'coffee', 'interview', 'lunch', 'farewell', 'pick']);

test('review D1/D2: no line is written from event titles, so no title word reaches the screen, in every title read', async () => {
  for (const tr of gate.title_reads) {
    const rows = [
      cal('2026-11-19', '09:00', tr.title, { attendees: tr.attendees }),
      cal('2026-11-19', '10:00', tr.title, { attendees: tr.attendees }),
      cal('2026-11-19', '11:00', tr.title, { attendees: tr.attendees }),
      cal('2026-11-19', '12:00', tr.title, { attendees: tr.attendees }),
    ];
    const r = await round(rows, alwaysSafe);
    const forbidden = words(tr.title).filter((w) => !PLAIN.has(w));
    for (const line of r.lines) {
      for (const w of forbidden) assert.ok(!words(line.text).includes(w), `${tr.id} (${tr.about}): "${w}" on screen in "${line.text}"`);
    }
  }
});

test('review D1: the title writer is gone: no writer export, no writer call, nothing of a title in a candidate or its evidence', () => {
  for (const name of ['TITLE_LINES_SYSTEM', 'fencedEvents', 'defaultTitleModel']) assert.ok(!(name in dreamingModule), `${name} still exported`);
  const rows = busyWeek();
  const events = rows.map(readEvent).filter((e): e is ReadEvent => e !== null);
  for (const e of events) assert.ok(!('title' in e), 'an event keeps its title');
  for (const c of calendarCandidates(events, NOW)) {
    for (const t of ['investor', 'lunch', 'sarah', 'gym', 'prep', 'writing', 'standup', 'catch']) {
      assert.ok(!c.text.includes(t) && !c.evidence.includes(t), `${c.key} carries ${t}`);
    }
  }
});

test('review D3: the calendar-word private topics are refused by code, the privacy model staying second', () => {
  for (const t of ['physio on tuesday.', 'physiotherapy at nine.', 'an aa meeting tonight.', 'an mri on friday.', 'ob gyn appt.', 'obgyn thursday.',
    'school pickup at three.', 'pick up lily from school.', 'nursery drop-off.', 'parents evening.']) {
    assert.notEqual(dreamPrivateTopic(t), null, t);
  }
  for (const t of gate.cases.filter((c) => c.expect === 'keep')) assert.equal(dreamPrivateTopic(t.text), null, t.text);
});

test('d1: a busy week shows lines, at most perRound a round, no writer call', async () => {
  const r = await round(busyWeek(), alwaysSafe);
  assert.ok(r.lines.length >= 1 && r.lines.length <= DREAM_LIMITS.perRound);
  assert.ok(r.calls.privacy <= DREAM_LIMITS.perRound && r.calls.guard <= 1, JSON.stringify(r.calls));
  assert.ok(!('writer' in r.calls));
  assert.equal(DREAM_LIMITS.rounds * DREAM_LIMITS.perRound, DREAM_LIMITS.lines, 'the line cap is structural');
});

test('d2: mail only shows lines', async () => {
  const rows = [...Array.from({ length: 12 }, () => mail(['CATEGORY_PROMOTIONS'])), ...Array.from({ length: 4 }, () => mail(['SENT']))];
  const r = await round(rows, alwaysSafe);
  assert.ok(r.lines.length >= 2);
});

test('d3: no rows shows nothing and calls no model', async () => {
  let calls = 0;
  const counting: RoundModels = { privacy: async () => { calls++; return { data: { private: false }, usage }; }, guard: async () => { calls++; return { data: {}, usage }; } };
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
  assert.match(line, /^\[dreaming\] new_lines=\d+ shown=\d+ refused=\d+ privacy_calls=\d+ guard_calls=\d+ usd=/);
});

// MARK: - reading only what is connected (L2, L3) and the person's own day (L4)

test('review L2: one-on-ones come from the connector\'s attendee count; a "Chen, Sarah" display name is one person', () => {
  const row = cal('2026-11-19', '09:00', 'x', { with: ['Chen, Sarah'], attendees: 1 });
  assert.equal(readEvent(row)!.others, 1);
  const unknown = { ...cal('2026-11-19', '09:00', 'x', { with: ['A B'] }), attendees: null };
  assert.equal(readEvent(unknown)!.others, -1, 'no count: never a one-on-one');
});

test('review L3: rows from a source no longer connected are never read', () => {
  const rows = [
    { ...cal('2026-11-19', '09:00', 'a'), source_item_id: 'i1' },
    { ...cal('2026-11-19', '10:00', 'b'), source_item_id: 'i2' },
    { ...mail(['INBOX']), source_item_id: 'i3' },
    { ...mail(['INBOX']), source_item_id: null },
  ];
  const items = [
    { id: 'i1', connection_id: 'live', normalized_data: { attendee_count: 1 } },
    { id: 'i2', connection_id: 'gone', normalized_data: { attendee_count: 3 } },
    { id: 'i3', connection_id: 'live', normalized_data: {} },
  ];
  const kept = connectedRows(rows, items, [{ id: 'live', status: 'connected' }, { id: 'gone', status: 'disconnected' }]);
  assert.equal(kept.length, 2);
  assert.equal(kept[0]!.attendees, 1);
  assert.ok(!kept.some((r) => 'source_item_id' in r));
});

test('review L4: "today" is the person\'s own day, from their calendar\'s offset', () => {
  // 07:30 UTC on Wed 18 Nov is still Tue 17 Nov in California
  const now = new Date('2026-11-18T07:30:00Z');
  const events = [cal('2026-11-17', '23:00', 'a'), cal('2026-11-18', '09:00', 'b'), cal('2026-11-19', '09:00', 'c'), cal('2026-11-20', '09:00', 'd')]
    .map(readEvent).filter((e): e is ReadEvent => e !== null);
  assert.equal(personOffset(events), -480);
  assert.equal(localDay(now, -480), '2026-11-17');
  const w = calendarWindow(events, now);
  assert.ok(w.ahead);
  assert.ok(w.events.some((e) => e.day === '2026-11-17'), 'tonight, local, is in the coming week');
  assert.equal(parseWhen('When: 2026-11-19T09:00:00+05:30 to 2026-11-19T10:00:00+05:30')?.offset, 330);
});

// MARK: - the poll, and the caps that survive restarts (M1)

function ledger() {
  let marks = 0;
  return {
    get marks() { return marks; },
    deps: {
      roundsUsed: async () => marks,
      claimRound: async () => { marks += 1; if (marks <= DREAM_LIMITS.rounds) return true; marks -= 1; return false; },
    } satisfies Pick<DreamerDeps, 'roundsUsed' | 'claimRound'>,
  };
}

/**
 * A tiny stand-in for the database client, enough for the dreamer's queries: tables of rows, eq / in / order /
 * limit filters, insert with select().single(), delete, and an exact head count. `in()` with 300 or more ids fails as
 * the API in front of the database does (a 414), and every awaited query yields first, so racers interleave.
 */
function fakeDb(tables: Record<string, Array<Record<string, unknown>>>, seen: { inSizes: number[] } = { inSizes: [] }) {
  let ids = 0;
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    let filters: Array<(r: Record<string, unknown>) => boolean> = [];
    let op: 'select' | 'insert' | 'delete' = 'select';
    let inserted: Record<string, unknown> | null = null;
    let head = false; let single = false; let limit = Infinity; let tooLong = false;
    const q: Record<string, unknown> = {
      select: (_c?: string, o?: { head?: boolean }) => { head = Boolean(o?.head); return q; },
      eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
      in: (k: string, vs: unknown[]) => { seen.inSizes.push(vs.length); if (vs.length >= 300) tooLong = true; const set = new Set(vs); filters.push((r) => set.has(r[k])); return q; },
      order: () => q,
      limit: (n: number) => { limit = n; return q; },
      single: () => { single = true; return q; },
      insert: (row: Record<string, unknown>) => { op = 'insert'; inserted = { id: `l${++ids}`, at: new Date().toISOString(), ...row }; return q; },
      delete: () => { op = 'delete'; return q; },
      then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve().then(() => {
        if (tooLong) return { data: null, error: { code: '414' } };
        if (op === 'insert') { rows.push(inserted!); return { data: single ? { id: inserted!.id } : [inserted], error: null }; }
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        if (op === 'delete') { filters = []; for (const r of hit) rows.splice(rows.indexOf(r), 1); return { data: null, error: null }; }
        if (head) return { data: null, count: hit.length, error: null };
        return { data: hit.slice(0, limit), error: null };
      }).then(ok, bad),
    };
    return q;
  };
  return { from } as unknown as Parameters<typeof loadConnectedRows>[0];
}

test('review f299: a full read (600 rows) is looked up in chunks of at most 100 ids, so a full inbox still gets its lines', async () => {
  const raw: Array<Record<string, unknown>> = [];
  const items: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 600; i++) {
    const row = i % 2 ? mail(['CATEGORY_UPDATES']) : cal('2026-11-19', '09:00', 'x', { attendees: 1 });
    raw.push({ ...row, user_id: 'u1', source_item_id: `i${i}` });
    items.push({ id: `i${i}`, connection_id: 'c1', normalized_data: { attendee_count: 1 } });
  }
  const seen = { inSizes: [] as number[] };
  const db = fakeDb({ raw_content: raw, source_items: items, integration_connections: [{ id: 'c1', user_id: 'u1', status: 'connected' }] }, seen);
  const rows = await loadConnectedRows(db, 'u1');
  assert.equal(rows.length, 600);
  assert.ok(seen.inSizes.every((n) => n <= 100), JSON.stringify(seen.inSizes));
  assert.ok(seen.inSizes.filter((n) => n === 100).length >= 6);
});

test('review f299: claims racing from many instances never pass the round cap', async () => {
  const db = fakeDb({ spend_ledger: [] });
  const results = await Promise.all(Array.from({ length: 12 }, () => claimRoundIn(db, 'u7')));
  const raced = results.filter(Boolean).length;
  assert.ok(raced <= DREAM_LIMITS.rounds, `${raced} claims held`);
  // refused racers take their marks back, so claims one at a time fill the cap exactly, and no further
  let held = raced;
  for (let i = 0; i < 12; i++) if (await claimRoundIn(db, 'u7')) held++;
  assert.equal(held, DREAM_LIMITS.rounds);
  assert.equal(await claimRoundIn(db, 'u7'), false);
  const left = await (db.from('spend_ledger') as unknown as { select: (c: string, o: { head: boolean }) => PromiseLike<{ count: number }> }).select('id', { head: true });
  assert.equal(left.count, DREAM_LIMITS.rounds);
});

test('the poll answers from memory and shows a round\'s lines on the next poll; earlier lines keep their place', async () => {
  let t = NOW.getTime();
  const logs: string[] = [];
  let rows = busyWeek();
  const l = ledger();
  const dreamer = makeDreamer({
    loadRows: async () => rows,
    readingNow: async () => true,
    checkSpend: async () => ({ allowed: true }),
    recordSpend: async () => 0,
    ...l.deps,
    models: alwaysSafe,
    now: () => t,
    log: (x) => logs.push(x),
  });
  const a = await dreamer.poll('u1');
  assert.deepEqual(a.lines, []);
  assert.deepEqual(a.sources, ['calendar']);
  assert.equal(a.reading, true);
  await a.settled;
  assert.equal(l.marks, 1, 'the round was marked in the ledger before it ran');
  const b = await dreamer.poll('u1');
  assert.ok(b.lines.length >= 1);
  assert.equal(new Set(b.lines.map((x) => x.id)).size, b.lines.length);
  rows = [...rows, ...Array.from({ length: 12 }, () => mail(['CATEGORY_UPDATES']))];
  t += 25_000;
  await (await dreamer.poll('u1')).settled;
  const d = await dreamer.poll('u1');
  assert.ok(d.lines.length > b.lines.length);
  assert.deepEqual(d.lines.slice(0, b.lines.length), b.lines, 'earlier lines keep their place');
  for (const x of logs) for (const line of d.lines) assert.ok(!x.includes(line.text), 'a log line carries a shown line');
});

test('review M1: the round cap holds across an hour\'s gap, a restart and a second instance (ledger-counted)', async () => {
  let t = NOW.getTime();
  const l = ledger();
  let rows = busyWeek();
  let privacyCalls = 0;
  const models: RoundModels = { ...alwaysSafe, privacy: async () => { privacyCalls++; return { data: { private: false }, usage }; } };
  const make = () => makeDreamer({
    loadRows: async () => rows, readingNow: async () => true, checkSpend: async () => ({ allowed: true }), recordSpend: async () => 0,
    ...l.deps, models, now: () => t, log: () => {},
  });
  const instances = [make(), make()];
  for (let i = 0; i < 24; i++) {
    rows = [...rows, ...Array.from({ length: 12 }, () => mail(['CATEGORY_UPDATES']))];
    t += i % 6 === 5 ? 61 * 60_000 : 25_000; // an hour's gap now and then: memory forgets
    if (i === 12) instances[0] = make(); // a restart
    await (await instances[i % 2]!.poll('u9')).settled;
  }
  assert.ok(l.marks <= DREAM_LIMITS.rounds, `${l.marks} rounds`);
  assert.ok(privacyCalls <= DREAM_LIMITS.rounds * DREAM_LIMITS.perRound, `${privacyCalls} privacy calls`);
});

test('review M1: rounds that can\'t be counted or marked don\'t run (fail closed)', async () => {
  let calls = 0;
  const base = {
    loadRows: async () => busyWeek(), readingNow: async () => true, checkSpend: async () => ({ allowed: true }), recordSpend: async () => 0,
    models: { ...alwaysSafe, privacy: async () => { calls++; return { data: { private: false }, usage }; } }, log: () => {},
  };
  const unreadable = makeDreamer({ ...base, roundsUsed: async () => { throw new Error('db'); }, claimRound: async () => true });
  await (await unreadable.poll('u3')).settled;
  const unmarkable = makeDreamer({ ...base, roundsUsed: async () => 0, claimRound: async () => { throw new Error('db'); } });
  await (await unmarkable.poll('u4')).settled;
  assert.equal(calls, 0);
  assert.equal(ROUND_MARK, 'dreaming_round');
});

test('over the spend cap: no model call, no line', async () => {
  let calls = 0;
  const dreamer = makeDreamer({
    loadRows: async () => busyWeek(),
    readingNow: async () => false,
    checkSpend: async () => ({ allowed: false }),
    recordSpend: async () => 0,
    ...ledger().deps,
    models: { privacy: async () => { calls++; return { data: { private: false }, usage }; }, guard: alwaysSafe.guard },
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

// MARK: - the app's contract (B203, audit C4)

/**
 * The backend door's own shape check, copied (app repo backend/src/onboarding/dreaming.ts `shownLine`): a line
 * that fails it is dropped before the app sees it, so a brain line that fails here would never show.
 * The app decodes exactly { lines: [{ id, text }], sources: [String], reading: Bool } (OnboardingDreaming.swift).
 */
function backendShows(raw: { id: unknown; text: unknown }): boolean {
  if (typeof raw.id !== 'string' || !/^[0-9a-f]{8,64}$/.test(raw.id) || typeof raw.text !== 'string') return false;
  const t = raw.text.trim();
  if (!t || [...t].length > 72) return false;
  return !(t !== t.toLowerCase() || /[\n\r!@#*_<>{}[\]]|https?:|\p{Extended_Pictographic}/u.test(t));
}

test('B203: what the route answers is what the backend door passes and the app decodes', async () => {
  let t = NOW.getTime();
  let rows = busyWeek();
  const dreamer = makeDreamer({
    loadRows: async () => rows, readingNow: async () => true, checkSpend: async () => ({ allowed: true }), recordSpend: async () => 0,
    ...ledger().deps, models: alwaysSafe, now: () => t, log: () => {},
  });
  const app = express();
  app.use('/onboarding', makeOnboardingRouter({ dreamer }));
  const server = app.listen(0);
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/onboarding/dreaming/u-contract`;
    const first = await (await fetch(url)).json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(first).sort(), ['lines', 'reading', 'sources'], 'exactly the three fields, nothing internal (no `settled`)');
    assert.deepEqual(first, { lines: [], sources: ['calendar'], reading: true }, 'the first ask answers at once, before any line is checked');
    await (await dreamer.poll('u-contract')).settled;
    rows = [...rows, ...Array.from({ length: 12 }, () => mail(['CATEGORY_UPDATES']))];
    t += 25_000;
    await (await dreamer.poll('u-contract')).settled;
    const res = await fetch(url);
    assert.equal(res.status, 200);
    const body = await res.json() as { lines: Array<{ id: unknown; text: unknown }>; sources: unknown[]; reading: unknown };
    assert.ok(body.lines.length >= 2, 'calendar and mail lines');
    for (const line of body.lines) assert.ok(backendShows(line), 'a line the backend door would drop');
    assert.equal(new Set(body.lines.map((l) => l.id)).size, body.lines.length, 'ids are unique (the door drops repeats)');
    assert.ok(body.sources.every((x) => x === 'calendar' || x === 'mail'));
    assert.deepEqual([...body.sources].sort(), ['calendar', 'mail']);
    assert.equal(typeof body.reading, 'boolean');
  } finally {
    server.close();
  }
});

test('PR #174 M2: after the caps, reading and sources stay the database\'s; only the line-making stops', async () => {
  let t = NOW.getTime();
  let reading = true;
  let rows = busyWeek();
  let loads = 0, privacyCalls = 0;
  const l = ledger();
  const models: RoundModels = { ...alwaysSafe, privacy: async () => { privacyCalls++; return { data: { private: false }, usage }; } };
  const make = () => makeDreamer({
    loadRows: async () => { loads++; return rows; }, readingNow: async () => reading, checkSpend: async () => ({ allowed: true }), recordSpend: async () => 0,
    ...l.deps, models, now: () => t, log: () => {},
  });
  const dreamer = make();
  // use every round while the read is still going
  for (let i = 0; i < 12; i++) {
    rows = [...rows, ...Array.from({ length: 12 }, () => mail(['CATEGORY_UPDATES']))];
    t += 25_000;
    await (await dreamer.poll('u-m2')).settled;
  }
  assert.equal(l.marks, DREAM_LIMITS.rounds, 'the fixture reached the round cap');
  const capped = await dreamer.poll('u-m2');
  assert.equal(capped.reading, true);
  const shown = capped.lines;

  // Scenario 1: the read finishes after the cap. The very next ask says so.
  reading = false;
  const paidBefore = privacyCalls, marksBefore = l.marks;
  t += 10_000;
  const after = await dreamer.poll('u-m2');
  assert.equal(after.reading, false, 'not "still reading" for good');
  assert.deepEqual(after.lines, shown, 'the lines keep their place');
  // the rows are not read on every ask after the cap, only once a minute for the sources
  const loadsBefore = loads;
  for (let i = 0; i < 5; i++) { t += 10_000; await (await dreamer.poll('u-m2')).settled; }
  assert.ok(loads - loadsBefore <= 1, `${loads - loadsBefore} row reads in 50 s after the cap`);
  assert.equal(privacyCalls, paidBefore, 'no paid check after the cap');
  assert.equal(l.marks, marksBefore, 'no new round after the cap');

  // Scenario 2: a restart with every round already used. The first ask still says what is connected and whether it is reading.
  reading = true;
  const restarted = make();
  const first = await restarted.poll('u-m2');
  assert.deepEqual([...first.sources].sort(), ['calendar', 'mail'], 'never "nothing connected" when sources have arrived');
  assert.equal(first.reading, true);
  assert.deepEqual(first.lines, [], 'a restarted brain has no lines in memory, and makes none');
  await first.settled;
  assert.equal(privacyCalls, paidBefore);
  assert.equal(l.marks, marksBefore);

  // A failed read after the cap keeps the last answer instead of failing the ask.
  const flaky = makeDreamer({
    loadRows: async () => { throw new Error('db'); }, readingNow: async () => { throw new Error('db'); }, checkSpend: async () => ({ allowed: true }), recordSpend: async () => 0,
    ...l.deps, models, now: () => t, log: () => {},
  });
  assert.deepEqual({ ...(await flaky.poll('u-m2')), settled: undefined }, { lines: [], sources: [], reading: false, settled: undefined });
});
