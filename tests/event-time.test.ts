/**
 * B09 (16 Nov 2026): `facts FAILED: invalid input syntax for type timestamp
 * with time zone: "2026"`. A fact's date was a bare year, and the failed write
 * lost every fact in that batch.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEventTime } from '../src/brain/event-time';
import { writeJournalFacts } from '../src/brain/write-journal-facts';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

test('B09: a bare year is the first moment of that year, marked as a year', () => {
  assert.deepEqual(normalizeEventTime('2026'), { iso: '2026-01-01T00:00:00.000Z', precision: 'year' });
  assert.deepEqual(normalizeEventTime(2026), { iso: '2026-01-01T00:00:00.000Z', precision: 'year' });
  assert.deepEqual(normalizeEventTime(' 1998 '), { iso: '1998-01-01T00:00:00.000Z', precision: 'year' });
});

test('B09: a year and a month, however written, is the first of that month', () => {
  for (const s of ['2026-03', '2026/03', '2026-3', '03/2026', '3-2026', 'March 2026', 'Mar 2026', 'march, 2026', '2026 March', 'Mar. 2026']) {
    assert.deepEqual(normalizeEventTime(s), { iso: '2026-03-01T00:00:00.000Z', precision: 'month' }, s);
  }
});

test('B09: whole dates and date-times are kept, in UTC', () => {
  for (const s of ['2026-03-14', '2026/3/14', '14 March 2026', 'March 14, 2026', 'March 14th 2026', 'Mar 14 2026']) {
    assert.deepEqual(normalizeEventTime(s), { iso: '2026-03-14T00:00:00.000Z', precision: 'day' }, s);
  }
  assert.deepEqual(normalizeEventTime('2026-03-14T09:30:00Z'), { iso: '2026-03-14T09:30:00.000Z', precision: 'instant' });
  assert.deepEqual(normalizeEventTime('2026-03-14T09:30:00+02:00'), { iso: '2026-03-14T07:30:00.000Z', precision: 'instant' });
  assert.equal(normalizeEventTime(new Date('2026-03-14T09:30:00Z'))!.iso, '2026-03-14T09:30:00.000Z');
});

test('#173 finding 8: Postgres offsets are read, and a time with no zone is UTC on every machine', () => {
  // What raw_content.content_date looks like when Postgres prints it.
  for (const s of ['2026-03-14 09:30:00+00', '2026-03-14T09:30:00+00', '2026-03-14 09:30:00+0000', '2026-03-14 09:30:00+00:00', '2026-03-14 09:30:00.000+00', '2026-03-14T09:30:00.000000Z']) {
    assert.deepEqual(normalizeEventTime(s), { iso: '2026-03-14T09:30:00.000Z', precision: 'instant' }, s);
  }
  assert.equal(normalizeEventTime('2026-03-14 15:00:00+0530')!.iso, '2026-03-14T09:30:00.000Z');
  assert.equal(normalizeEventTime('2026-03-14 04:30:00-05')!.iso, '2026-03-14T09:30:00.000Z');
  assert.equal(normalizeEventTime('2026-03-14 09:30:00.123456+00')!.iso, '2026-03-14T09:30:00.123Z');
  // No zone: UTC, whatever TZ this process runs in.
  const before = process.env.TZ;
  try {
    for (const tz of ['America/Los_Angeles', 'Asia/Kolkata', 'UTC']) {
      process.env.TZ = tz;
      for (const s of ['2026-03-14T09:30', '2026-03-14 09:30', '2026-03-14T09:30:00']) assert.equal(normalizeEventTime(s)!.iso, '2026-03-14T09:30:00.000Z', `${s} in ${tz}`);
    }
  } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
  for (const s of ['2026-03-14T24:00', '2026-03-14T09:60', '2026-02-30T09:30', '2026-03-14T09:30+15', '2026-03-14T09:30 PST']) assert.equal(normalizeEventTime(s), null, s);
});

test('B09: what is not a date is null, never a guess and never passed through', () => {
  for (const s of ['', '   ', 'last spring', 'Q3 2026', 'next week', 'yesterday', '2026-13', '2026-02-31', '20266', '0000', '9999', '26', 'Smarch 2026', '2026-03-14T99:99', null, undefined, {}, NaN]) {
    assert.equal(normalizeEventTime(s as never), null, String(s));
  }
});

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});
after(async () => { await db?.close(); });

test('B09: facts dated "2026", "March 2024" and "last spring" are all saved; none fails the batch', async () => {
  const userId = await insertUser(db);
  const content = 'I moved here in 2026. I started the studio in March 2024. Last spring I stopped running. I felt tired on 2026-11-02.';
  const raw = (await db.query<{ id: string }>(
    `INSERT INTO raw_content (user_id, content_type, content, content_date, processing_status) VALUES ($1, 'journal_entry', $2, '2026-11-16T14:20:00Z', 'processing') RETURNING id`, [userId, content])).rows[0]!.id;
  const result = await writeJournalFacts({
    userId,
    sources: [{ id: raw, content, content_type: 'journal_entry', content_date: '2026-11-16T14:20:00Z' }],
    candidates: [
      { subject: 'Self', predicate: 'history', object: 'moved here', excerpt: 'I moved here in 2026', source_index: 0, event_time: '2026' },
      { subject: 'Self', predicate: 'building', object: 'the studio', excerpt: 'I started the studio in March 2024', source_index: 0, event_time: 'March 2024' },
      { subject: 'Self', predicate: 'quit_or_stopped', object: 'running', excerpt: 'Last spring I stopped running', source_index: 0, event_time: 'last spring' },
      { subject: 'Self', predicate: 'felt', object: 'tired', excerpt: 'I felt tired on 2026-11-02', source_index: 0, event_time: '2026-11-02' },
    ] as never,
  });
  assert.equal(result.written, 4);
  const rows = (await db.query<{ predicate: string; event_time: string; precision: string | null }>(
    `SELECT predicate, to_char(event_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') AS event_time, metadata->>'event_time_precision' AS precision FROM assertions WHERE user_id = $1 ORDER BY predicate`, [userId])).rows;
  assert.deepEqual(rows, [
    { predicate: 'building', event_time: '2024-03-01T00:00', precision: 'month' },
    { predicate: 'felt', event_time: '2026-11-02T00:00', precision: null },
    { predicate: 'history', event_time: '2026-01-01T00:00', precision: 'year' },
    // Not a date: it happened "when the entry was written", as far as the record can say.
    { predicate: 'quit_or_stopped', event_time: '2026-11-16T14:20', precision: null },
  ]);
});
