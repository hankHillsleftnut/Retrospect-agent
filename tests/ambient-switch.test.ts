/** AMB: the ambient on/off switch (founder, 20 Oct). */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { isAmbientOn, ambientOffAmong, pendingSentIds, masterOff } from '../src/ambient/switch';
import { SENT_TYPES } from '../src/planner/daily';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

test('on by default; a person can turn theirs off; the master switch turns everyone off', async () => {
  const a = await insertUser(db), b = await insertUser(db);
  assert.equal(await isAmbientOn(a, supabase, {}), true);
  await db.query(`UPDATE users SET ambient_enabled = false WHERE id = $1`, [b]);
  assert.deepEqual([...(await ambientOffAmong([a, b], supabase, {}))], [b]);
  assert.equal(await isAmbientOn(a, supabase, { AMBIENT_MASTER: 'off' }), false);
  assert.equal(masterOff({ AMBIENT_MASTER: 'OFF' }), true);
});

test('with ambient off, only what the person sent is picked up for reading', async () => {
  const u = await insertUser(db);
  const add = async (type: string) => (await db.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, $2, 'x') RETURNING id`, [u, type])).rows[0]!.id;
  const note = await add('text_entry');
  await add('calendar'); await add('gmail'); await add('healthkit');
  assert.deepEqual(await pendingSentIds(u, SENT_TYPES, supabase), [note]);
});

test('M2 (PR #176 review): the switch fails closed: a database error means off, and is logged with a code only', async (t) => {
  const a = await insertUser(db), b = await insertUser(db);
  const logged = t.mock.method(console, 'error', () => {});
  const failing = (error: unknown, throws = false) => ({ from: () => ({ select: () => ({ in: async () => { if (throws) throw error; return { data: null, error }; } }) }) }) as unknown as typeof supabase;

  // A read that fails (a timeout, a dropped connection): off for everyone asked about.
  assert.equal(await isAmbientOn(a, failing({ code: '57014', message: `timeout reading ${a} PRIVATE_WORDS` }), {}), false);
  assert.deepEqual([...(await ambientOffAmong([a, b], failing({ message: 'fetch failed' }), {}))].sort(), [a, b].sort());
  assert.equal(await isAmbientOn(a, failing(new TypeError('fetch failed PRIVATE_WORDS'), true), {}), false, 'a thrown error is off too');
  assert.equal(logged.mock.callCount(), 3, 'each failure is logged');
  const lines = logged.mock.calls.map((c) => String(c.arguments[0]));
  assert.match(lines[0]!, /\[ambient\] switch could not be read .* code=57014; treated as off/);
  assert.match(lines[1]!, /code=unknown/);
  for (const l of lines) assert.doesNotMatch(l, /PRIVATE_WORDS|timeout reading/, 'the code only, never the message');

  // The one error that still means on: a database from before the switch existed (migration 141).
  assert.equal(await isAmbientOn(a, failing({ code: '42703', message: 'column users.ambient_enabled does not exist' }), {}), true);
  assert.equal(logged.mock.callCount(), 3);
  // And a healthy read is unchanged.
  assert.equal(await isAmbientOn(a, supabase, {}), true);
});
